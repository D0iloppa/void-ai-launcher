'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { syncOrcaHooks } = require('../lib/orcaHookSync');

const cmd = (t) => `/bin/sh "$HOME/.orca/agent-hooks/${t}-hook.sh"`;
const grp = (c) => ({ hooks: [{ type: 'command', command: c, timeout: 10 }] });

test('codex session: Orca group trust copied by content, non-Orca never trusted, claude hook not merged', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ohs-'));
  const main = path.join(home, '.codex'); const sess = path.join(home, '.codex-doil');
  fs.mkdirSync(main); fs.mkdirSync(sess);
  const H = 'sha256:' + 'a'.repeat(64);
  fs.writeFileSync(path.join(main, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [grp('other.sh'), grp(cmd('codex'))], PreToolUse: [grp(cmd('claude'))] } }));
  fs.writeFileSync(path.join(main, 'config.toml'), `[hooks.state."${main}/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:${'b'.repeat(64)}"\n[hooks.state."${main}/hooks.json:session_start:1:0"]\nenabled = true\ntrusted_hash = "${H}"\n`);
  fs.writeFileSync(path.join(sess, 'config.toml'), 'model = "x"');
  syncOrcaHooks('codex', sess, home);
  const toml = fs.readFileSync(path.join(sess, 'config.toml'), 'utf8');
  assert.ok(toml.includes(`[hooks.state."${sess}/hooks.json:session_start:0:0"]`));
  assert.ok(toml.includes(H) && !toml.includes('b'.repeat(64)));
  assert.ok(!fs.readFileSync(path.join(sess, 'hooks.json'), 'utf8').includes('claude-hook'));
  const before = toml; syncOrcaHooks('codex', sess, home); // idempotent
  assert.strictEqual(fs.readFileSync(path.join(sess, 'config.toml'), 'utf8'), before);
});

test('agy session: syncs nothing and touches nothing', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ohs-'));
  const sess = path.join(home, '.agy-x'); fs.mkdirSync(sess);
  assert.strictEqual(syncOrcaHooks('agy', sess, home), false);
  assert.deepStrictEqual(fs.readdirSync(sess), []);
});
