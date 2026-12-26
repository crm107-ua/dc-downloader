const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { randomUUID } = require('node:crypto');
const { YT_DLP_BIN, resolveBin } = require('../utils/bins');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
// Discord unfurls ~100–350 MB external MP4s reliably; R2 sources under this skip re-encoding.
const HOSTED_PLAYABLE_BYTES = 350 * 1024 * 1024;

function isYtDlpCommand(command) {
  return command === 'yt-dlp' || /(^|[\\/])yt-dlp(\.exe)?$/i.test(String(command));
}

/**
 * Spawn a binary and collect its output.
 * `signal` aborts the process; the promise rejects with `signal.reason`.
 * A timeout rejects with code ETIMEDOUT.
 */
function run(command, args, options = {}) {
  const {
    onStdout,
    onStderr,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    rollingBuffer = false,
    signal,
    ...spawnOptions
  } = options;

  const resolvedCommand = resolveBin(command);
  const ownProcessGroup = process.platform !== 'win32' && isYtDlpCommand(command);

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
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
    let abortError = null;

    const append = (current, text) => {
      const next = current + text;
      if (!rollingBuffer) return next;
      return next.slice(-80000);
    };

    const kill = () => {
      try {
        if (ownProcessGroup && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // The process may already be closing.
      }
    };

    const onAbort = () => {
      abortError = signal.reason instanceof Error ? signal.reason : new Error('Proceso cancelado.');
      kill();
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(value);
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timeoutError = new Error(`${resolvedCommand} exceeded timeout (${Math.round(timeoutMs / 1000)}s)`);
        timeoutError.code = 'ETIMEDOUT';
        timeoutError.timeoutMs = timeoutMs;
        kill();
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
      if (abortError) {
        finish(reject, abortError);
        return;
      }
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
      'format=duration,format_name,bit_rate:stream=codec_type,codec_name,pix_fmt,sample_aspect_ratio,width,height,avg_frame_rate,r_frame_rate:stream_disposition=attached_pic:stream_side_data=rotation',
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
    codec: video.codec_name,
    fps: parseFrameRate(video.avg_frame_rate) || parseFrameRate(video.r_frame_rate),
    bitRate: Number(format.bit_rate) || null,
  };
}

function parseFrameRate(value) {
  const [num, den = 1] = String(value || '').split('/').map(Number);
  const fps = num / den;
  return Number.isFinite(fps) && fps > 0 ? fps : null;
}

/** Facts about a media file for the audit log. */
function streamSummary(probe, sizeBytes) {
  return {
    width: probe.width,
    height: probe.height,
    codec: probe.codec,
    fps: probe.fps,
    bitRate: probe.bitRate,
    sizeBytes,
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

function makeProgressHandler(duration, onProgress, passIndex, passCount, details = {}) {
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
        ...details,
      });
    }
  };
}

/** Rough x264 throughput relative to veryfast, used to pick a rescue preset. */
const PRESET_SPEED = { ultrafast: 2, superfast: 1.4, veryfast: 1, faster: 0.75, fast: 0.6, medium: 0.45, slow: 0.3 };
const RESCUE_PRESETS = ['superfast', 'ultrafast'];
const RESCUE_X264 = { superfast: 'aq-mode=3', ultrafast: '' };
const RESCUE_MARGIN = 0.85;
const SLOW_ENCODE_CODES = new Set(['ENCODE_TOO_SLOW', 'ETIMEDOUT']);

function slowEncodeError(projectedMs, budgetMs) {
  const estimate = projectedMs > 0 ? `≈${Math.round(projectedMs / 1000)} s estimados; ` : '';
  const error = new Error(
    `El vídeo es demasiado pesado para comprimirlo a tiempo en este servidor (${estimate}máximo ${Math.round(budgetMs / 1000)} s por pasada).`
  );
  error.code = 'ENCODE_TOO_SLOW';
  error.projectedMs = projectedMs;
  error.budgetMs = budgetMs;
  return error;
}

/** x264 runs the first pass of a two-pass encode with fast settings. */
function passSpeed(preset, twoPass, pass) {
  return twoPass && pass === 1 ? PRESET_SPEED.faster : PRESET_SPEED[preset] || 1;
}

/**
 * Best-quality preset fast enough to finish a pass projected at projectedMs within
 * budgetMs (with margin), or null when even the fastest preset cannot make it.
 */
function rescuePresetFor(currentSpeed, projectedMs, budgetMs) {
  if (!(projectedMs > 0) || !(budgetMs > 0)) return null;
  const required = (currentSpeed * projectedMs) / (budgetMs * RESCUE_MARGIN);
  return RESCUE_PRESETS.find((preset) => PRESET_SPEED[preset] > currentSpeed && PRESET_SPEED[preset] >= required) || null;
}

/**
 * Watch FFmpeg -progress output and abort the pass as soon as its projected
 * duration exceeds the budget, instead of holding the queue until the timeout.
 */
function createPaceGuard(durationSeconds, budgetMs, options = {}) {
  const { now = () => performance.now(), warmupMs = Math.max(10000, budgetMs * 0.08) } = options;
  const controller = new AbortController();
  const started = now();
  let buffer = '';
  let fraction = 0;
  const projection = () => (fraction > 0 ? (now() - started) / fraction : null);
  return {
    signal: controller.signal,
    projection,
    onStdout(text) {
      buffer += text;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        const percent = parseFfmpegProgress(`${line}\n`, durationSeconds);
        if (percent != null && percent < 100) fraction = Math.max(fraction, percent / 100);
      }
      if (controller.signal.aborted || fraction < 0.02 || now() - started < warmupMs) return;
      const projectedMs = projection();
      if (projectedMs > budgetMs) controller.abort(slowEncodeError(projectedMs, budgetMs));
    },
  };
}

const SLIDESHOW_FPS = 15;

/**
 * Photo post → H.264 MP4: each image for `secondsPerImage` on a canvas with the first
 * image's dimensions (the rest fit inside it), with the post's audio when it has one.
 */
async function renderSlideshow(imagePaths, audioPath, outputPath, { secondsPerImage = 3 } = {}) {
  const { stdout } = await run('ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x',
    imagePaths[0],
  ], { timeoutMs: 20000 });
  const [sourceWidth, sourceHeight] = String(stdout).trim().split('x').map(Number);
  if (!(sourceWidth > 1 && sourceHeight > 1)) {
    throw new Error('No se pudieron leer las dimensiones de la primera foto.');
  }
  // yuv420p needs even dimensions.
  const width = sourceWidth - (sourceWidth % 2);
  const height = sourceHeight - (sourceHeight % 2);
  const durationSeconds = imagePaths.length * secondsPerImage;
  const inputs = imagePaths.flatMap((file) => [
    '-loop', '1', '-framerate', String(SLIDESHOW_FPS), '-t', String(secondsPerImage), '-i', file,
  ]);
  const frames = imagePaths.map((_, i) =>
    `[${i}:v]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${SLIDESHOW_FPS},format=yuv420p[v${i}]`
  );
  const graph = `${frames.join(';')};${imagePaths.map((_, i) => `[v${i}]`).join('')}` +
    `concat=n=${imagePaths.length}:v=1:a=0[v]`;
  await run('ffmpeg', [
    '-y',
    ...inputs,
    ...(audioPath ? ['-i', audioPath] : []),
    '-filter_complex', graph,
    '-map', '[v]',
    ...(audioPath ? ['-map', `${imagePaths.length}:a:0?`, '-c:a', 'aac', '-b:a', '128k', '-ac', '2'] : []),
    '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'stillimage', '-crf', '20',
    '-t', String(durationSeconds),
    '-movflags', '+faststart',
    outputPath,
  ], { timeoutMs: Math.max(60000, durationSeconds * 3000), rollingBuffer: true });
  return { durationSeconds, width, height };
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
        videoBitrateKbps: Math.max(1, Math.floor(videoBitrateKbps * 0.96)),
        preset: 'veryfast',
        twoPass: false,
        x264: 'aq-mode=3:ref=2:me=hex:subme=4',
      },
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
 * options.report (object) receives source/output/encode facts for the audit log.
 */
async function compressToLimit(inputPath, outputPath, maxBytes, onProgress, options = {}) {
  const qualityMode = normalizeQualityMode(options.qualityMode);
  const trace = options.traceId ? ` request=${options.traceId}` : '';
  const report = options.report || {};
  const source = await probeVideo(inputPath);
  const { duration, safeToCopy, hasAudio } = source;
  const inputSize = fs.statSync(inputPath).size;
  const geometry = geometryForEncode(source);
  report.durationSeconds = duration;
  report.source = streamSummary(source, inputSize);
  let oversizedError;

  if (safeToCopy && inputSize <= maxBytes) {
    if (typeof onProgress === 'function') onProgress(15, { attempt: 1, attempts: 1 });
    const start = performance.now();
    try {
      const sizeBytes = await remuxVideo(inputPath, outputPath);
      await assertOutputGeometry(outputPath, source);
      if (sizeBytes <= maxBytes) {
        if (typeof onProgress === 'function') onProgress(100, { attempt: 1, attempts: 1 });
        report.encode = { mode: 'copy', elapsedMs: performance.now() - start };
        report.output = { ...report.source, sizeBytes, bitRate: null };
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

  const passLogBase = path.join(path.dirname(outputPath), `.dc-dlp-${randomUUID()}`);
  const inputArgs = ['-y', '-threads', '0', '-i', inputPath];
  const progressArgs = ['-progress', 'pipe:1', '-nostats'];
  const audioArgs = ['-c:a', 'aac', '-b:a', `${audioBitrateKbps}k`, '-ac', '2', '-ar', '44100'];
  let totalPasses = attempts.reduce((total, attempt) => total + (attempt.twoPass ? 2 : 1), 0);
  let passIndex = 0;
  let lastError = null;
  let rescue = null;
  let encodeMs = 0;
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
    const passCount = attempt.twoPass ? 2 : 1;
    const progressDetails = { attempt: i + 1, attempts: attempts.length };
    const passStartIndex = passIndex;
    passIndex += passCount;
    report.encode = {
      mode: 'encode',
      preset: attempt.preset,
      attempt: i + 1,
      attempts: attempts.length,
      passes: passCount,
      videoKbps: attempt.videoBitrateKbps,
      audioKbps: audioBitrateKbps,
      rescue: attempt.rescue ? attempt.preset : null,
      elapsedMs: encodeMs,
    };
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
      ...(attempt.x264 ? ['-x264-params', attempt.x264] : []),
    ];

    const encodePass = async (pass, args) => {
      const start = performance.now();
      const guard = createPaceGuard(duration, attemptTimeoutMs);
      const progress = makeProgressHandler(duration, onProgress, passStartIndex + pass - 1, totalPasses, {
        ...progressDetails, pass, passCount,
      });
      let status = 'failed';
      let projectedMs = null;
      try {
        await run('ffmpeg', [...inputArgs, ...args], {
          timeoutMs: attemptTimeoutMs,
          rollingBuffer: true,
          signal: guard.signal,
          onStdout: (text) => {
            guard.onStdout(text);
            progress(text);
          },
        });
        status = 'ok';
      } catch (err) {
        if (SLOW_ENCODE_CODES.has(err.code)) {
          status = err.code === 'ETIMEDOUT' ? 'timeout' : 'too_slow';
          projectedMs = err.projectedMs ?? guard.projection();
          err.projectedMs = projectedMs;
          err.passSpeed = passSpeed(attempt.preset, attempt.twoPass, pass);
        }
        throw err;
      } finally {
        const elapsedMs = performance.now() - start;
        encodeMs += elapsedMs;
        report.encode.elapsedMs = encodeMs;
        console.log(
          `[compress] pass${trace} quality=${qualityMode} attempt=${i + 1} pass=${pass}/${passCount} ` +
          `preset=${attempt.preset} elapsedMs=${Math.round(elapsedMs)} budgetMs=${attemptTimeoutMs}` +
          `${projectedMs ? ` projectedMs=${Math.round(projectedMs)}` : ''} status=${status}`
        );
      }
    };

    try {
      if (attempt.twoPass) {
        await encodePass(1, [
          '-map', '0:V:0',
          ...commonVideo,
          '-pass', '1', '-passlogfile', passlog,
          '-an',
          ...progressArgs,
          '-f', 'null', process.platform === 'win32' ? 'NUL' : '/dev/null',
        ]);
      }

      await encodePass(passCount, [
        ...MAP_VIDEO_AND_AUDIO,
        ...commonVideo,
        ...(attempt.twoPass ? ['-pass', '2', '-passlogfile', passlog] : []),
        ...audioArgs,
        '-movflags', '+faststart',
        ...progressArgs,
        outputPath,
      ]);

      if (!fs.existsSync(outputPath)) {
        lastError = new Error('FFmpeg no generó archivo de salida.');
        continue;
      }

      const size = fs.statSync(outputPath).size;
      await assertOutputGeometry(outputPath, geometry);
      report.output = { ...streamSummary({ ...source, ...geometry, codec: 'h264' }, size), bitRate: null };
      if (size <= maxBytes) {
        if (typeof onProgress === 'function') {
          onProgress(100, progressDetails);
        }
        return {
          outputPath,
          sizeBytes: size,
          durationSeconds: duration,
        };
      }
      console.log(`[compress] size over limit${trace} attempt=${i + 1} bytes=${size} limitBytes=${maxBytes}`);
      oversizedError = attachmentSizeError(maxBytes, size);
    } catch (err) {
      lastError = err;
      if (!SLOW_ENCODE_CODES.has(err.code)) continue;
      // Slower presets would only burn more queue time. Try one faster preset if the
      // measured pace says it can finish in time; otherwise fail now.
      const preset = rescue ? null : rescuePresetFor(err.passSpeed, err.projectedMs, attemptTimeoutMs);
      console.warn(
        `[compress] too slow${trace} attempt=${i + 1} preset=${attempt.preset} ` +
        `projectedMs=${Math.round(err.projectedMs || 0)} budgetMs=${attemptTimeoutMs} rescue=${preset || 'none'}`
      );
      if (!preset) throw slowEncodeError(err.projectedMs, attemptTimeoutMs);
      rescue = preset;
      attempts.splice(i + 1, attempts.length, {
        videoBitrateKbps: Math.max(1, Math.floor(attempt.videoBitrateKbps * (oversizedError ? 0.85 : 1))),
        preset,
        twoPass: false,
        x264: RESCUE_X264[preset],
        rescue: true,
      });
      totalPasses = passIndex + 1;
    } finally {
      if (attempt.twoPass) {
        for (const suffix of ['-0.log', '-0.log.mbtree', '.log', '.log.mbtree']) {
          fs.rmSync(`${passlog}${suffix}`, { force: true });
          fs.rmSync(`${passlog}${suffix}.temp`, { force: true });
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
async function prepareForHostedDelivery(inputPath, outputPath, onProgress, options = {}) {
  const report = options.report || {};
  const source = await probeVideo(inputPath);
  const { duration, safeToCopy, isMp4 } = source;
  const inputSize = fs.statSync(inputPath).size;
  report.durationSeconds = duration;
  report.source = streamSummary(source, inputSize);

  if (safeToCopy && inputSize <= HOSTED_PLAYABLE_BYTES) {
    const start = performance.now();
    try {
      const sizeBytes = isMp4 ? inputSize : await remuxVideo(inputPath, outputPath);
      if (sizeBytes <= HOSTED_PLAYABLE_BYTES) {
        if (!isMp4) await assertOutputGeometry(outputPath, source);
        if (typeof onProgress === 'function') onProgress(100);
        report.encode = { mode: 'copy', elapsedMs: performance.now() - start };
        report.output = { ...report.source, sizeBytes, bitRate: null };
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
  const guard = createPaceGuard(dur, timeoutMs);
  const progress = makeProgressHandler(duration, (pct) => {
    if (typeof onProgress === 'function') onProgress(pct);
  }, 0, 1);
  const ffmpegArgs = [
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
  ];
  report.encode = { mode: 'hosted', preset: 'ultrafast', passes: 1, videoKbps, audioKbps, elapsedMs: 0 };
  if (typeof onProgress === 'function') onProgress(5);
  const start = performance.now();
  try {
    await run('ffmpeg', ffmpegArgs, {
      timeoutMs,
      rollingBuffer: true,
      signal: guard.signal,
      onStdout: (text) => {
        guard.onStdout(text);
        progress(text);
      },
    });
  } catch (err) {
    if (err.code === 'ETIMEDOUT') throw slowEncodeError(guard.projection(), timeoutMs);
    throw err;
  } finally {
    report.encode.elapsedMs = performance.now() - start;
    const projectedMs = guard.projection();
    console.log(
      `[compress] hosted preset=ultrafast elapsedMs=${Math.round(report.encode.elapsedMs)} budgetMs=${timeoutMs}` +
      `${projectedMs ? ` projectedMs=${Math.round(projectedMs)}` : ''}`
    );
  }
  if (typeof onProgress === 'function') onProgress(100);
  if (!fs.existsSync(outputPath)) {
    throw new Error('FFmpeg no generó el MP4 para R2.');
  }
  await assertOutputGeometry(outputPath, geometry);
  const sizeBytes = fs.statSync(outputPath).size;
  report.output = { ...streamSummary({ ...source, ...geometry, codec: 'h264' }, sizeBytes), bitRate: null };
  return {
    outputPath,
    sizeBytes,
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
  createPaceGuard,
  rescuePresetFor,
  renderSlideshow,
  HOSTED_PLAYABLE_BYTES,
  QUALITY_MODES,
  YT_DLP_BIN,
};
