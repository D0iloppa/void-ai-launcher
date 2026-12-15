'use strict';
// send-file.js <host>/<instance> <utf8 text file> — like `link send` but the text comes from a UTF-8 file
// (lets a test push Korean text without any shell/console code page in the way). Prints the outcome.
const fs = require('fs');
const state = require('../../lib/link/state');
const [spec, file] = process.argv.slice(2);
const r = state.sendRemote(spec, fs.readFileSync(file, 'utf8').replace(/\r?\n$/, ''), { fromInstance: 'cli' });
if (!r.ok) { console.log('ERR ' + r.error); process.exit(1); }
const t0 = Date.now();
(async () => {
  while (Date.now() - t0 < 8000) { const o = state.getOutcome(r.peerId, r.entry.id); if (o && o.state !== 'queued') { console.log(o.state + (o.code ? ' ' + o.code : '')); process.exit(0); } await new Promise(x => setTimeout(x, 200)); }
  console.log('queued');
  process.exit(0);
})();
