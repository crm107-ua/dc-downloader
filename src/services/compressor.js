const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { YT_DLP_BIN, resolveBin } = require('../utils/bins');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

function isYtDlpCommand(command) {
  return command === 'yt-dlp' || /(^|[\\/])yt-dlp(\.exe)?$/i.test(String(command));
}

function run(command, args, options = {}) {
  const {
    onStdout,
    onStderr,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    rollingBuffer = false,
    ...spawnOptions
  } = options;

  const resolvedCommand = resolveBin(command);
  const ownProcessGroup = process.platform !== 'win32' && isYtDlpCommand(command);

  return new Promise((resolve, reject) => {
    const child = spawn(resolvedCommand, args, {
      windowsHide: true,
      detached: ownProcessGroup,
      ...spawnOptions,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;
    let timeoutError = null;

    const append = (current, text) => {
      const next = current + text;
      if (!rollingBuffer) return next;
      return next.slice(-80000);
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timeoutError = new Error(`${resolvedCommand} exceeded timeout (${Math.round(timeoutMs / 1000)}s)`);
        try {
          if (ownProcessGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // The process may already be closing.
        }
      }, timeoutMs);
    }

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        const text = chunk.toString();
        stdout = append(stdout, text);
        if (typeof onStdout === 'function') onStdout(text);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderr = append(stderr, text);
        if (typeof onStderr === 'function') onStderr(text);
      });
    }

    child.on('error', (err) => {
      finish(reject, err);
    });

    child.on('close', (code) => {
      if (timeoutError) {
        finish(reject, timeoutError);
        return;
      }
      // yt-dlp exits 101 when --max-downloads is reached (intentional stop).
      if (code === 0 || (isYtDlpCommand(resolvedCommand) && code === 101)) {
        finish(resolve, { stdout, stderr, code });
      } else {
        const detail = (stderr || stdout || '').trim().slice(-2000);
        const err = new Error(
          `${resolvedCommand} exited with code ${code}${detail ? `: ${detail}` : ''}`
        );
        err.stderr = stderr;
        err.stdout = stdout;
        err.exitCode = code;
        finish(reject, err);
      }
    });
  });
}

async function probeVideo(filePath) {
  const { stdout } = await run(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration,format_name:stream=codec_type,codec_name,pix_fmt,sample_aspect_ratio,width,height:stream_disposition=attached_pic:stream_side_data=rotation',
      '-of',
      'json',
      filePath,
    ],
    { timeoutMs: 20000 }
  );
  const { streams, format } = JSON.parse(stdout);
  const video = streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  if (!video?.width || !video?.height) {
    throw new Error('El archivo descargado no contiene una pista de vídeo válida.');
  }
  const duration = Number(format.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('No se pudo leer la duración del video.');
  }
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const rotation = Number(video.side_data_list?.find((data) => data.rotation != null)?.rotation) || 0;
  const transpose = Math.abs(rotation) % 180 === 90;
  const [sarWidth, sarHeight] = String(video.sample_aspect_ratio).split(':').map(Number);
  const pixelAspect = sarWidth > 0 && sarHeight > 0 ? sarWidth / sarHeight : 1;
  const safeToCopy =
    video.codec_name === 'h264' &&
    video.pix_fmt === 'yuv420p' &&
    rotation % 360 === 0 &&
    (!audio || audio.codec_name === 'aac');
  return {
    duration,
    safeToCopy,
    hasAudio: Boolean(audio),
    isMp4: format.format_name.split(',').includes('mp4'),
    width: transpose ? video.height : video.width,
    height: transpose ? video.width : video.height,
    pixelAspect: transpose ? 1 / pixelAspect : pixelAspect,
  };
}

async function probeDuration(filePath, { requireAudio = false } = {}) {
  const { duration, hasAudio } = await probeVideo(filePath);
  if (requireAudio && !hasAudio) throw new Error('El archivo descargado no contiene una pista de audio válida.');
  return duration;
}

const MAP_VIDEO_AND_AUDIO = ['-map', '0:V:0', '-map', '0:a:0?'];

function geometryForEncode(source) {
  const width = source.width + source.width % 2;
  const height = source.height + source.height % 2;
  const padding = width !== source.width || height !== source.height;
  return {
    width,
    height,
    pixelAspect: source.pixelAspect,
    // H.264 yuv420p needs even edges. Pad only the odd edges without scaling.
    filterArgs: padding ? ['-vf', `format=yuv444p,pad=${width}:${height}:0:0`] : [],
  };
}

async function assertOutputGeometry(filePath, expected) {
  const output = await probeVideo(filePath);
  if (output.width !== expected.width || output.height !== expected.height ||
      Math.abs(output.pixelAspect / expected.pixelAspect - 1) > 0.001) {
    throw new Error(
      `La salida no conserva las dimensiones y proporción del vídeo (${expected.width}×${expected.height}).`
    );
  }
}

async function remuxVideo(inputPath, outputPath) {
  await run(
    'ffmpeg',
    ['-y', '-i', inputPath, ...MAP_VIDEO_AND_AUDIO, '-c', 'copy', '-movflags', '+faststart', outputPath],
    { timeoutMs: 60000 }
  );
  return fs.statSync(outputPath).size;
}

function parseTimestampToSeconds(value) {
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  const parts = value.split(':');
  if (parts.length < 2) return null;
  const nums = parts.map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return null;
  if (nums.length === 3) return nums[0] * 3600 + nums[1] * 60 + nums[2];
  if (nums.length === 2) return nums[0] * 60 + nums[1];
  return null;
}

function parseFfmpegProgress(chunk, durationSeconds) {
  if (!durationSeconds || durationSeconds <= 0) return null;
  if (/progress=end/.test(chunk)) return 100;

  const us = /out_time_us=(\d+)/.exec(chunk);
  if (us) {
    const seconds = Number(us[1]) / 1e6;
    if (Number.isFinite(seconds)) return Math.min(100, (seconds / durationSeconds) * 100);
  }

  const ms = /out_time_ms=(\d+)/.exec(chunk);
  if (ms) {
    const raw = Number(ms[1]);
    if (!Number.isFinite(raw)) return null;
    const seconds = raw > durationSeconds * 2000 ? raw / 1e6 : raw / 1e3;
    return Math.min(100, (seconds / durationSeconds) * 100);
  }

  const ot = /out_time=([0-9:.]+)/.exec(chunk);
  if (ot) {
    const seconds = parseTimestampToSeconds(ot[1]);
    if (seconds != null) return Math.min(100, (seconds / durationSeconds) * 100);
  }

  return null;
}

function makeProgressHandler(duration, onProgress, passIndex, passCount) {
  let buffer = '';
  return (text) => {
    if (typeof onProgress !== 'function') return;
    buffer += text;
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || '';
    for (const line of parts) {
      const local = parseFfmpegProgress(`${line}\n`, duration);
      if (local == null) continue;
      const base = (passIndex / passCount) * 100;
      const span = 100 / passCount;
      onProgress(base + (local / 100) * span, {
        attempt: passIndex + 1,
        attempts: passCount,
      });
    }
  };
}

const QUALITY_MODES = new Set(['rapida', 'auto', 'alta']);

function normalizeQualityMode(mode) {
  const m = String(mode || 'auto').toLowerCase();
  if (QUALITY_MODES.has(m)) return m;
  return 'auto';
}

function buildEncodeAttempts(videoBitrateKbps, qualityMode) {
  if (qualityMode === 'rapida') {
    return [
      { videoBitrateKbps, preset: 'veryfast', twoPass: false, x264: 'aq-mode=3:ref=2:me=hex:subme=4' },
      {
        videoBitrateKbps: Math.max(1, Math.floor(videoBitrateKbps * 0.85)),
        preset: 'veryfast',
        twoPass: false,
        x264: 'aq-mode=3:ref=2:me=hex:subme=4',
      },
      {
        videoBitrateKbps: Math.max(1, Math.floor(videoBitrateKbps * 0.7)),
        preset: 'faster',
        twoPass: false,
        x264: 'aq-mode=3:ref=2:me=hex:subme=5',
      },
    ];
  }
  if (qualityMode === 'auto') {
    return [
      {
        videoBitrateKbps,
        preset: 'medium',
        twoPass: true,
        x264: 'aq-mode=3:aq-strength=0.9:ref=3:me=umh:subme=7:trellis=1:bframes=3',
      },
      {
        videoBitrateKbps: Math.max(1, Math.floor(videoBitrateKbps * 0.88)),
        preset: 'medium',
        twoPass: true,
        x264: 'aq-mode=3:aq-strength=0.9:ref=3:me=umh:subme=7',
      },
      {
        videoBitrateKbps: Math.max(1, Math.floor(videoBitrateKbps * 0.72)),
        preset: 'fast',
        twoPass: false,
        x264: 'aq-mode=3:ref=3:me=hex:subme=6',
      },
    ];
  }
  // alta — current max-quality path
  return [
    {
      videoBitrateKbps,
      preset: 'slow',
      twoPass: true,
      x264: 'aq-mode=3:aq-strength=1.0:psy-rd=1.0:0.15:deblock=-1,-1:ref=4:me=umh:subme=9:trellis=2:bframes=3',
    },
    {
      videoBitrateKbps: Math.max(1, Math.floor(videoBitrateKbps * 0.9)),
      preset: 'slow',
      twoPass: true,
      x264: 'aq-mode=3:aq-strength=1.0:psy-rd=1.0:0.15:deblock=-1,-1:ref=4:me=umh:subme=9:trellis=2:bframes=3',
    },
    {
      videoBitrateKbps: Math.max(1, Math.floor(videoBitrateKbps * 0.75)),
      preset: 'medium',
      twoPass: false,
      x264: 'aq-mode=3:aq-strength=1.0:ref=3:me=umh:subme=7',
    },
  ];
}

function attachmentSizeError(maxBytes, size) {
  const limitMb = (maxBytes / 1024 / 1024).toFixed(2);
  const message = size == null
    ? `El límite de ${limitMb} MB es demasiado bajo para el vídeo.`
    : `El vídeo pesa ${(size / 1024 / 1024).toFixed(2)} MB con sus dimensiones originales. El límite es ${limitMb} MB.`;
  const error = new Error(message);
  error.code = 'ATTACHMENT_TOO_LARGE';
  return error;
}

/**
 * Compress under maxBytes.
 * qualityMode: rapida | auto | alta (default auto).
 */
async function compressToLimit(inputPath, outputPath, maxBytes, onProgress, options = {}) {
  const qualityMode = normalizeQualityMode(options.qualityMode);
  const source = await probeVideo(inputPath);
  const { duration, safeToCopy, hasAudio } = source;
  const inputSize = fs.statSync(inputPath).size;
  const geometry = geometryForEncode(source);
  let oversizedError;

  if (safeToCopy && inputSize <= maxBytes) {
    if (typeof onProgress === 'function') onProgress(15, { attempt: 1, attempts: 1 });
    try {
      const sizeBytes = await remuxVideo(inputPath, outputPath);
      await assertOutputGeometry(outputPath, source);
      if (sizeBytes <= maxBytes) {
        if (typeof onProgress === 'function') onProgress(100, { attempt: 1, attempts: 1 });
        return { outputPath, sizeBytes, durationSeconds: duration };
      }
      oversizedError = attachmentSizeError(maxBytes, sizeBytes);
    } catch {
      // Re-encode if FFmpeg could not remux the source.
    }
  }

  // Use almost the full Discord cap; leave a tiny safety margin
  const targetBytes = Math.floor(maxBytes * 0.985);
  const totalBitrateKbps = Math.floor((targetBytes * 8) / duration / 1000);
  if (totalBitrateKbps < 1) throw attachmentSizeError(maxBytes);

  // Starve audio a bit on long clips so video gets more bits (clarity > stereo richness)
  const preferredAudioKbps =
    totalBitrateKbps >= 500 ? 128 : totalBitrateKbps >= 320 ? 96 : totalBitrateKbps >= 220 ? 64 : 48;
  const audioBitrateKbps = hasAudio ? Math.min(preferredAudioKbps, Math.max(8, Math.floor(totalBitrateKbps / 3))) : 0;
  const videoBitrateKbps = Math.max(1, totalBitrateKbps - audioBitrateKbps);
  const attempts = buildEncodeAttempts(videoBitrateKbps, qualityMode);

  const passLogBase = path.join(os.tmpdir(), `dc-dlp-${process.pid}-${Date.now()}`);
  let lastError = null;
  const timeoutFactor = qualityMode === 'rapida' ? 900 : qualityMode === 'auto' ? 1400 : 2000;
  // A three-second VBV buffer can spend the entire byte budget on a short clip.
  const bufferSeconds = Math.min(3, Math.max(0.25, duration / 4));
  const peakBitrateFactor = duration < 3 ? 1.1 : 1.2;
  const attemptTimeoutMs = Math.min(
    13 * 60 * 1000,
    Math.max(90 * 1000, Math.ceil(duration * timeoutFactor))
  );

  for (let i = 0; i < attempts.length; i += 1) {
    const attempt = attempts[i];
    const passlog = `${passLogBase}-${i}`;
    const commonVideo = [
      ...geometry.filterArgs,
      '-c:v',
      'libx264',
      '-preset',
      attempt.preset,
      '-profile:v',
      'high',
      '-pix_fmt',
      'yuv420p',
      '-b:v',
      `${attempt.videoBitrateKbps}k`,
      '-maxrate',
      `${Math.floor(attempt.videoBitrateKbps * peakBitrateFactor)}k`,
      '-bufsize',
      `${Math.max(1, Math.floor(attempt.videoBitrateKbps * bufferSeconds))}k`,
      '-g',
      '60',
      '-keyint_min',
      '30',
      '-sc_threshold',
      '40',
      '-x264-params',
      attempt.x264,
    ];

    try {
      if (attempt.twoPass) {
        // Pass 1
        await run(
          'ffmpeg',
          [
            '-y',
            '-threads',
            '0',
            '-i',
            inputPath,
            '-map',
            '0:V:0',
            ...commonVideo,
            '-pass',
            '1',
            '-passlogfile',
            passlog,
            '-an',
            '-progress',
            'pipe:1',
            '-nostats',
            '-f',
            'null',
            process.platform === 'win32' ? 'NUL' : '/dev/null',
          ],
          {
            timeoutMs: attemptTimeoutMs,
            rollingBuffer: true,
            onStdout: makeProgressHandler(duration, onProgress, i * 2, attempts.length * 2),
          }
        );

        // Pass 2
        await run(
          'ffmpeg',
          [
            '-y',
            '-threads',
            '0',
            '-i',
            inputPath,
            ...MAP_VIDEO_AND_AUDIO,
            ...commonVideo,
            '-pass',
            '2',
            '-passlogfile',
            passlog,
            '-c:a',
            'aac',
            '-b:a',
            `${audioBitrateKbps}k`,
            '-ac',
            '2',
            '-ar',
            '44100',
            '-movflags',
            '+faststart',
            '-progress',
            'pipe:1',
            '-nostats',
            outputPath,
          ],
          {
            timeoutMs: attemptTimeoutMs,
            rollingBuffer: true,
            onStdout: makeProgressHandler(duration, onProgress, i * 2 + 1, attempts.length * 2),
          }
        );

      } else {
        await run(
          'ffmpeg',
          [
            '-y',
            '-threads',
            '0',
            '-i',
            inputPath,
            ...MAP_VIDEO_AND_AUDIO,
            ...commonVideo,
            '-c:a',
            'aac',
            '-b:a',
            `${audioBitrateKbps}k`,
            '-ac',
            '2',
            '-ar',
            '44100',
            '-movflags',
            '+faststart',
            '-progress',
            'pipe:1',
            '-nostats',
            outputPath,
          ],
          {
            timeoutMs: attemptTimeoutMs,
            rollingBuffer: true,
            onStdout: makeProgressHandler(duration, onProgress, i, attempts.length),
          }
        );
      }

      if (typeof onProgress === 'function') {
        onProgress(((i + 1) / attempts.length) * 100, {
          attempt: i + 1,
          attempts: attempts.length,
        });
      }

      if (!fs.existsSync(outputPath)) {
        lastError = new Error('FFmpeg no generó archivo de salida.');
        continue;
      }

      const size = fs.statSync(outputPath).size;
      await assertOutputGeometry(outputPath, geometry);
      if (size <= maxBytes) {
        if (typeof onProgress === 'function') {
          onProgress(100, { attempt: i + 1, attempts: attempts.length });
        }
        return {
          outputPath,
          sizeBytes: size,
          durationSeconds: duration,
        };
      }
      oversizedError = attachmentSizeError(maxBytes, size);
    } catch (err) {
      lastError = err;
    } finally {
      if (attempt.twoPass) {
        for (const suffix of ['-0.log', '-0.log.mbtree', '.log', '.log.mbtree']) {
          fs.rmSync(`${passlog}${suffix}`, { force: true });
        }
      }
    }
  }

  throw oversizedError || lastError || new Error('No se pudo comprimir el video bajo el límite.');
}

/**
 * Prepare a video for Discord link-player / R2 hosting: H.264 + AAC.
 * Discord only reliably unfurls playable MP4s around ~100–250 MB from external URLs.
 * - Safe streams under the cap → keep the source quality in MP4
 * - Larger → encode at the source dimensions with a smaller bitrate
 */
async function prepareForHostedDelivery(inputPath, outputPath, onProgress) {
  const source = await probeVideo(inputPath);
  const { duration, safeToCopy, isMp4 } = source;
  const inputSize = fs.statSync(inputPath).size;
  // Discord unfurls ~100–350 MB external MP4s reliably; skip slow re-encode when possible.
  const DISCORD_PLAYABLE_BYTES = 350 * 1024 * 1024;

  if (safeToCopy && inputSize <= DISCORD_PLAYABLE_BYTES) {
    try {
      const sizeBytes = isMp4 ? inputSize : await remuxVideo(inputPath, outputPath);
      if (sizeBytes <= DISCORD_PLAYABLE_BYTES) {
        if (!isMp4) await assertOutputGeometry(outputPath, source);
        if (typeof onProgress === 'function') onProgress(100);
        return {
          outputPath: isMp4 ? inputPath : outputPath,
          sizeBytes,
          durationSeconds: duration,
          remuxed: !isMp4,
          skipped: isMp4,
        };
      }
    } catch {
      // Re-encode if FFmpeg could not remux the source.
    }
  }

  const dur = Math.max(1, Number(duration) || 1);
  const targetBytes = 180 * 1024 * 1024;
  const totalKbps = Math.floor((targetBytes * 8) / dur / 1000);
  const audioKbps = 128;
  const videoKbps = Math.max(900, Math.min(6000, totalKbps - audioKbps));
  const geometry = geometryForEncode(source);

  const timeoutMs = Math.min(25 * 60 * 1000, Math.max(120000, Math.ceil(dur * 1200)));
  if (typeof onProgress === 'function') onProgress(5);
  await run(
    'ffmpeg',
    [
      '-y',
      '-threads',
      '0',
      '-i',
      inputPath,
      ...MAP_VIDEO_AND_AUDIO,
      ...geometry.filterArgs,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-b:v',
      `${videoKbps}k`,
      '-maxrate',
      `${Math.floor(videoKbps * 1.25)}k`,
      '-bufsize',
      `${Math.floor(videoKbps * 2)}k`,
      '-profile:v',
      'main',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      `${audioKbps}k`,
      '-ac',
      '2',
      '-ar',
      '44100',
      '-movflags',
      '+faststart',
      '-progress',
      'pipe:1',
      '-nostats',
      outputPath,
    ],
    {
      timeoutMs,
      rollingBuffer: true,
      onStdout: makeProgressHandler(duration, (pct) => {
        if (typeof onProgress === 'function') onProgress(pct);
      }, 0, 1),
    }
  );
  if (typeof onProgress === 'function') onProgress(100);
  if (!fs.existsSync(outputPath)) {
    throw new Error('FFmpeg no generó el MP4 para R2.');
  }
  await assertOutputGeometry(outputPath, geometry);
  return {
    outputPath,
    sizeBytes: fs.statSync(outputPath).size,
    durationSeconds: duration,
    remuxed: false,
    skipped: false,
  };
}

module.exports = {
  compressToLimit,
  prepareForHostedDelivery,
  probeDuration,
  run,
  parseFfmpegProgress,
  normalizeQualityMode,
  QUALITY_MODES,
  YT_DLP_BIN,
};
