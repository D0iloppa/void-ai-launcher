'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const ssh = require('../lib/link/ssh');

test('argv: target and remote command are separate argv elements after "--", BatchMode on, no forwarding', () => {
  const a = ssh.buildSshArgs({ target: 'kdi@host.example', remoteVoid: null });
  assert.deepStrictEqual(a.slice(-3), ['--', 'kdi@host.example', 'void link serve --stdio']);
  assert.ok(a.includes('-T'));
  assert.ok(a.join(' ').includes('BatchMode=yes'));
  assert.ok(a.join(' ').includes('ClearAllForwardings=yes'));
  assert.ok(!a.join(' ').includes('StrictHostKeyChecking'), 'normal host key checking is left alone');
  assert.ok(!a.includes('-t') && !a.includes('-tt'));
});

test('argv: port from --port wins over host:port, bracketed IPv6 is unwrapped, alias passes through', () => {
  assert.deepStrictEqual(ssh.buildSshArgs({ target: 'u@h:2200', port: 2222 }).slice(-5, -3), ['-p', '2222']);
  assert.deepStrictEqual(ssh.buildSshArgs({ target: 'u@h:2200' }).slice(-5, -3), ['-p', '2200']);
  assert.strictEqual(ssh.buildSshArgs({ target: '[::1]:22' }).at(-2), '::1');
  assert.strictEqual(ssh.buildSshArgs({ target: 'mainpc' }).at(-2), 'mainpc');
});

test('argv: custom remote void path is inserted verbatim (single string, no quoting needed in bash/zsh/cmd.exe)', () => {
  assert.strictEqual(ssh.buildSshArgs({ target: 'h', remoteVoid: '/usr/local/bin/void' }).at(-1), '/usr/local/bin/void link serve --stdio');
  assert.strictEqual(ssh.buildSshArgs({ target: 'h', remoteVoid: 'F:\\DEV\\void.cmd' }).at(-1), 'F:\\DEV\\void.cmd link serve --stdio');
  assert.strictEqual(ssh.buildSshArgs({ target: 'h', remoteVoid: '~/bin/void' }).at(-1), '~/bin/void link serve --stdio');
});

test('bad ssh targets are rejected (option injection, shell metacharacters, whitespace, junk)', () => {
  const bad = ['-oProxyCommand=touch /tmp/x', '-p', 'host;rm -rf /', 'host && id', '$(id)', '`id`', 'a b', 'host\nProxyCommand x', 'u@@h', '', ' ', 'h:99999', 'a|b', "h'x", 'x'.repeat(300), '::1', '-'];
  for (const t of bad) {
    assert.strictEqual(ssh.parseTarget(t).ok, false, JSON.stringify(t));
    assert.throws(() => ssh.buildSshArgs({ target: t }), undefined, JSON.stringify(t));
  }
  for (const t of ['host', 'u@host', 'u@host:22', 'my-alias_1', '10.0.0.5', '[::1]:2222', 'user.name@a.b.c']) assert.ok(ssh.parseTarget(t).ok, t);
});

test('bad --remote-void values are rejected', () => {
  for (const v of ['void; id', 'void && x', '$(x)', '`x`', "a'b", 'a"b', 'a b', '-x', '', 'a\nb', 'a|b', 'a>b']) {
    assert.strictEqual(ssh.validateRemoteVoid(v).ok, false, JSON.stringify(v));
  }
  assert.deepStrictEqual(ssh.validateRemoteVoid(null), { ok: true, value: 'void' });
  assert.throws(() => ssh.buildSshArgs({ target: 'h', remoteVoid: 'x;y' }), /remote-void/);
});

test('win32: ssh.exe from System32\\OpenSSH if present, else PATH ssh.exe; posix: ssh; env override wins', () => {
  assert.strictEqual(ssh.sshCommand({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, existsSync: () => true }), 'C:\\Windows\\System32\\OpenSSH\\ssh.exe');
  assert.strictEqual(ssh.sshCommand({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, existsSync: () => false }), 'ssh.exe');
  assert.strictEqual(ssh.sshCommand({ platform: 'win32', env: {}, existsSync: () => true }), 'ssh.exe');
  assert.strictEqual(ssh.sshCommand({ platform: 'linux', env: {} }), 'ssh');
  assert.strictEqual(ssh.sshCommand({ platform: 'linux', env: { VOID_LINK_SSH: '/x/fake' } }), '/x/fake');
});

test('win32: spawn uses no shell, hidden window, piped stdio; kill falls back to taskkill /T /F', async () => {
  let spawned;
  const mk = () => { const c = new EventEmitter(); c.stdout = new PassThrough(); c.stderr = new PassThrough(); c.stdin = new PassThrough(); c.pid = 4242; c.exitCode = null; c.signalCode = null; c.kill = () => true; return c; };
  const child = mk();
  const spawnFn = (cmd, args, opts) => { spawned = { cmd, args, opts }; return child; };
  const h = ssh.spawnSsh({ target: 'kdi39@mainpc' }, { platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, spawnFn });
  assert.strictEqual(spawned.opts.shell, undefined);
  assert.strictEqual(spawned.opts.windowsHide, true);
  assert.deepStrictEqual(spawned.opts.stdio, ['pipe', 'pipe', 'pipe']);
  assert.ok(spawned.args.includes('kdi39@mainpc'));
  const calls = [];
  const orig = global.setTimeout;
  global.setTimeout = (fn, ms) => { const t = orig(fn, 5); return t; }; // shrink the 2s grace period
  try {
    ssh.killSsh(child, { platform: 'win32', spawnSyncFn: (...a) => calls.push(a) });
    await new Promise(r => orig(r, 40));
  } finally { global.setTimeout = orig; }
  assert.deepStrictEqual(calls[0].slice(0, 2), ['taskkill', ['/PID', '4242', '/T', '/F']]);
  child.emit('close', 255, null);
  assert.strictEqual((await h.exited).code, 255);
});

test('spawn error (ssh missing) resolves exited with the error and is classified', async () => {
  const h = ssh.spawnSsh({ target: 'h' }, { env: { VOID_LINK_SSH: '/nonexistent/ssh-binary' } });
  const ex = await h.exited;
  assert.strictEqual(ex.error.code, 'ENOENT');
  assert.strictEqual(ssh.classifySshFailure({ error: ex.error }).kind, 'no-ssh');
});

test('failure classification gives an actionable hint (key login, host key, void missing, dns…)', () => {
  const c = (code, stderr) => ssh.classifySshFailure({ code, stderr, target: 'me@box' });
  const auth = c(255, 'me@box: Permission denied (publickey,password).');
  assert.strictEqual(auth.kind, 'auth');
  assert.match(auth.hint, /ssh -o BatchMode=yes me@box true/);
  assert.match(auth.hint, /비밀번호/);
  assert.strictEqual(c(255, 'Host key verification failed.').kind, 'hostkey');
  assert.strictEqual(c(255, 'ssh: Could not resolve hostname box: Name or service not known').kind, 'dns');
  assert.strictEqual(c(255, 'ssh: connect to host box port 22: Connection refused').kind, 'refused');
  assert.strictEqual(c(255, 'ssh: connect to host box port 22: Connection timed out').kind, 'unreachable');
  const nv = c(127, 'zsh:1: command not found: void');
  assert.strictEqual(nv.kind, 'no-remote-void');
  assert.match(nv.hint, /--remote-void/);
  assert.strictEqual(c(1, "'void' is not recognized as an internal or external command").kind, 'no-remote-void');
  assert.strictEqual(c(3, 'weird').kind, 'exit');
});
