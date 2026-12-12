module.exports = {
  apps: [
    {
      name: 'dc-downloader',
      cwd: '/var/www/html/dc-downloader',
      script: 'src/index.js',
      interpreter: 'node',
      env: {
        PATH: '/home/carlos/.local/bin:/usr/local/bin:/usr/bin:/bin',
        // Keep the tested yt-dlp version scoped to this bot.
        YT_DLP_BIN: '/var/www/html/dc-downloader/bin/yt-dlp',
        // BOT_OFFLINE: '1', // uncomment → "Servidor apagado, prueba más tarde."
      },
    },
  ],
};
