'use strict';
// `void link …` without launcher.js (no boot screen, no daemon waker) — for tests only.
require('../../lib/link/cli').cli(process.argv.slice(2), { ensureDaemon() {}, askYesNo: async () => true, waitMs: process.env.SEND_WAIT_MS == null ? undefined : Number(process.env.SEND_WAIT_MS) }).then(() => process.exit(process.exitCode || 0));
