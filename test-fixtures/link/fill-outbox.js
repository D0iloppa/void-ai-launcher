'use strict';
// fill-outbox.js <host>/<instance> <count> <prefix> — queue <count> messages without waiting for delivery
const state = require('../../lib/link/state');
const [spec, n, prefix] = process.argv.slice(2);
let ok = 0;
for (let i = 0; i < Number(n); i++) { const r = state.sendRemote(spec, `${prefix} ${i} 한글`, { fromInstance: 'cli' }); if (r.ok) ok++; else { console.log('ERR ' + r.error); break; } }
console.log('queued ' + ok);
