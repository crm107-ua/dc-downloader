const { spawn } = require('node:child_process');

/**
 * Runs the bot's own Cloudflare Tunnel (cloudflared) as a child process, so the tunnel lives
 * and dies with the bot: when the bot is off, the Worker sees the tunnel down at once and
 * answers the user. The token goes in the environment, never in the arguments or the logs.
 */

const MAX_RESTART_DELAY_MS = 60000;

function startTunnel({ token, bin = 'cloudflared', spawnImpl = spawn }) {
  let child = null;
  let stopped = false;
  let delay = 1000;
  let timer = null;

  function relay(stream) {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (/Registered tunnel connection/.test(line)) {
          delay = 1000;
          console.log(`[tunnel] conectado ${line.match(/location=\S+/)?.[0] || ''}`.trim());
        } else if (/\b(ERR|WRN)\b/.test(line)) {
          console.warn(`[tunnel] ${line.replace(/^\S+\s+/, '').slice(0, 300)}`);
        }
      }
    });
  }

  function launch() {
    timer = null;
    child = spawnImpl(bin, ['tunnel', '--no-autoupdate', 'run'], {
      env: { ...process.env, TUNNEL_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    relay(child.stdout);
    relay(child.stderr);
    child.on('error', (err) => console.error(`[tunnel] no se pudo arrancar ${bin}: ${err.message}`));
    child.on('exit', (code, signal) => {
      child = null;
      if (stopped) return;
      console.warn(`[tunnel] cloudflared terminó (code=${code} signal=${signal}); reintento en ${delay / 1000}s`);
      timer = setTimeout(launch, delay);
      delay = Math.min(delay * 2, MAX_RESTART_DELAY_MS);
    });
  }

  launch();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (child) child.kill('SIGTERM');
    },
  };
}

module.exports = { startTunnel };
