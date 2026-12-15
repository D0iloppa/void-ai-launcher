'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { syncOrcaHooks } = require('../lib/orcaHookSync');

const cmd = (t) => `/bin/sh "$HOME/.orca/agent-hooks/${t}-hook.sh"`;
const q = (k) => (k.includes('\\') ? `'${k}'` : `"${k}"`); // codex writes Windows (backslash) keys as TOML literal strings
const grp = (c) => ({ hooks: [{ type: 'command', command: c, timeout: 10 }] });

test('codex session: Orca group trust copied by content, non-Orca never trusted, claude hook not merged', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ohs-'));
  const main = path.join(home, '.codex'); const sess = path.join(home, '.codex-doil');
  fs.mkdirSync(main); fs.mkdirSync(sess);
  const H = 'sha256:' + 'a'.repeat(64);
  fs.writeFileSync(path.join(main, 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [grp('other.sh'), grp(cmd('codex'))], PreToolUse: [grp(cmd('claude'))] } }));
  fs.writeFileSync(path.join(main, 'config.toml'), `[hooks.state.${q(`${path.join(main, "hooks.json")}:session_start:0:0`)}]\ntrusted_hash = "sha256:${'b'.repeat(64)}"\n[hooks.state.${q(`${path.join(main, "hooks.json")}:session_start:1:0`)}]\nenabled = true\ntrusted_hash = "${H}"\n`);
  fs.writeFileSync(path.join(sess, 'config.toml'), 'model = "x"');
  syncOrcaHooks('codex', sess, home);
  const toml = fs.readFileSync(path.join(sess, 'config.toml'), 'utf8');
  assert.ok(toml.includes(`[hooks.state.${q(`${path.join(sess, "hooks.json")}:session_start:0:0`)}]`));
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

test('Windows forms: claude cmd.exe+args orca-agent-hook.exe and codex-hook.cmd (either slash) are Orca groups; trust follows backslash keys', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ohs-'));
  const main = path.join(home, '.claude'); const sess = path.join(home, '.claude-x'); fs.mkdirSync(main); fs.mkdirSync(sess);
  const win = { hooks: [{ type: 'command', command: 'C:\\WINDOWS\\System32\\cmd.exe', args: ['/d', '/c', 'C:\\Users\\u\\.orca\\agent-hooks\\orca-agent-hook.exe', 'claude', '||', '(echo', '{}&', 'exit', '0)'] }] };
  const other = { hooks: [{ type: 'command', command: 'C:\\WINDOWS\\System32\\cmd.exe', args: ['/c', 'C:\\Users\\u\\.orca\\agent-hooks\\orca-agent-hook.exe', 'codex'] }] };
  fs.writeFileSync(path.join(main, 'settings.json'), JSON.stringify({ hooks: { Stop: [win, other, grp('C:/Users/u/.orca/agent-hooks/claude-hook.cmd')] } }));
  assert.strictEqual(syncOrcaHooks('claude', sess, home), true);
  const got = JSON.parse(fs.readFileSync(path.join(sess, 'settings.json'), 'utf8')).hooks.Stop;
  assert.deepStrictEqual(got, [win, grp('C:/Users/u/.orca/agent-hooks/claude-hook.cmd')]);
  const cx = path.join(home, '.codex'); const cs = path.join(home, '.codex-x'); fs.mkdirSync(cx); fs.mkdirSync(cs);
  const c = grp('C:/Users/u/.orca/agent-hooks/codex-hook.cmd');
  fs.writeFileSync(path.join(cx, 'hooks.json'), JSON.stringify({ hooks: { Stop: [c] } }));
  const H = 'sha256:' + 'c'.repeat(64);
  fs.writeFileSync(path.join(cx, 'config.toml'), `[hooks.state.'C:\\u\\.codex\\hooks.json:stop:0:0']\ntrusted_hash = "${H}"\n[hooks.state.${q(`${path.join(cx, "hooks.json")}:stop:0:0`)}]\nenabled = true\ntrusted_hash = "${H}"\n`);
  syncOrcaHooks('codex', cs, home);
  assert.ok(fs.readFileSync(path.join(cs, 'config.toml'), 'utf8').includes(`[hooks.state.${q(`${path.join(cs, "hooks.json")}:stop:0:0`)}]`));
});
