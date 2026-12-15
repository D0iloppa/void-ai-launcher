'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { stripOrcaEnv } = require('../lib/runner');
const { syncOrcaHooks } = require('../lib/orcaHookSync');

test('stripOrcaEnv keeps hook vars, drops other ORCA_*', () => {
  const env = {
    ORCA_AGENT_HOOK_PORT: '1', ORCA_AGENT_HOOK_TOKEN: 't', ORCA_AGENT_HOOK_ENDPOINT: '/e', ORCA_PANE_KEY: 'p',
    ORCA_TAB_ID: 'a', ORCA_WORKTREE_ID: 'w', ORCA_AGENT_LAUNCH_TOKEN: 'l',
    ORCA_USER_DATA_PATH: '/x', ORCA_CODEX_HOME: '/c', ORCA_AGENT_SESSION_ID: 's', PATH: '/bin',
  };
  stripOrcaEnv(env);
  assert.deepStrictEqual(Object.keys(env).sort(), [
    'ORCA_AGENT_HOOK_ENDPOINT', 'ORCA_AGENT_HOOK_PORT', 'ORCA_AGENT_HOOK_TOKEN', 'ORCA_AGENT_LAUNCH_TOKEN',
    'ORCA_PANE_KEY', 'ORCA_TAB_ID', 'ORCA_WORKTREE_ID', 'PATH',
  ]);
});

test('syncOrcaHooks merges only Orca groups, idempotently, keeping session hooks', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orcahook-'));
  const sess = path.join(home, '.claude-s');
  fs.mkdirSync(path.join(home, '.claude')); fs.mkdirSync(sess);
  const orca = { hooks: [{ type: 'command', command: 'sh ~/.orca/agent-hooks/claude-hook.sh' }] };
  const other = { hooks: [{ type: 'command', command: 'other.py' }] };
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [other, orca] } }));
  const own = { hooks: [{ type: 'command', command: 'mine.sh' }] };
  fs.writeFileSync(path.join(sess, 'settings.json'), JSON.stringify({ model: 'x', hooks: { Stop: [own] } }));

  assert.strictEqual(syncOrcaHooks('claude', sess, home), true);
  assert.strictEqual(syncOrcaHooks('claude', sess, home), false);
  const out = JSON.parse(fs.readFileSync(path.join(sess, 'settings.json'), 'utf8'));
  assert.strictEqual(out.model, 'x');
  assert.deepStrictEqual(out.hooks.Stop, [own, orca]);
  fs.rmSync(home, { recursive: true, force: true });
});
