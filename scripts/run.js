#!/usr/bin/env node
'use strict';
// `npm run check` / `npm test` without shell globbing (cmd.exe doesn't expand) and without
// `node --test <dir>` (rejected on node 24). Explicit file lists work on node 20 and 24.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const js = (dir, ok = (f) => f.endsWith('.js')) =>
  fs.readdirSync(path.join(root, dir)).filter(ok).sort().map((f) => path.join(dir, f));
const mode = process.argv[2];
let argv;
if (mode === 'test') argv = ['--test', ...js('test', (f) => f.endsWith('.test.js'))];
else if (mode === 'check') {
  const files = ['launcher.js', 'bootstrap.js', ...js('lib'), ...js('lib/void-persistent'), ...js('lib/messaging'), ...js('lib/link'), ...js('lib/pet')];
  for (const f of files) {
    const r = spawnSync(process.execPath, ['--check', f], { cwd: root, stdio: 'inherit' });
    if (r.status !== 0) process.exit(r.status || 1);
  }
  process.exit(0);
} else { console.error('usage: run.js check|test'); process.exit(2); }
process.exit(spawnSync(process.execPath, argv, { cwd: root, stdio: 'inherit' }).status ?? 1);
