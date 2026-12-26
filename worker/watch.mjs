// Entry of the «Ver juntos» Worker. Logic in watch-room.mjs; page in watch-page.html.
// Publish with: node scripts/deploy-watch-worker.js
import page from './watch-page.html';
import { WatchRoom, handleRequest } from './watch-room.mjs';

export { WatchRoom };

export default {
  fetch(request, env) {
    return handleRequest(request, env, page);
  },
};
