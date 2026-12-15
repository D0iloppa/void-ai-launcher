'use strict';
// Runs only the link manager loop (what voidemon runs) — for tests; stops on SIGTERM.
let stop = false;
process.on('SIGTERM', () => { stop = true; });
process.on('SIGINT', () => { stop = true; });
require('../../lib/link/manager').runManager({ shouldStop: () => stop, pollMs: 200, log: m => console.error(m) }).then(() => process.exit(0));
