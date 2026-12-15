#!/usr/bin/env node
'use strict';
/*
 * Fake `ssh` for the void link tests. Understands the argv shape lib/link/ssh.js builds:
 *   ssh -T -o … [-p N] -- <dest> <remote command string>
 * and "runs the remote command" locally through /bin/sh, inside the *remote* install's
 * environment (separate XDG_CONFIG_HOME + message DB), like sshd would for a login shell.
 *
 * env:
 *   FAKE_SSH_MODE      ok (default) | auth-fail | no-void | noise (banner on stdout first) | hang
 *   FAKE_SSH_REMOTE_XDG / FAKE_SSH_REMOTE_DB / FAKE_SSH_REMOTE_NAME   the remote install
 *   FAKE_SSH_PIDFILE   write our pid here (so a test can kill the "connection")
 *   FAKE_SSH_DROP_AFTER_BYTES   cut the connection after this many bytes came back from the remote
 *   FAKE_SSH_LOG       append the argv of every invocation here (one JSON per line)
 */
const { spawn } = require('child_process');
const fs = require('fs');

const argv = process.argv.slice(2);
if (process.env.FAKE_SSH_LOG) fs.appendFileSync(process.env.FAKE_SSH_LOG, JSON.stringify(argv) + '\n');
if (argv[0] === '-V') { process.stderr.write('OpenSSH_fake 9.9\n'); process.exit(0); }
const dd = argv.indexOf('--');
const dest = argv[dd + 1];
const cmd = argv.slice(dd + 2).join(' ');
const mode = process.env.FAKE_SSH_MODE || 'ok';
if (process.env.FAKE_SSH_PIDFILE) fs.writeFileSync(process.env.FAKE_SSH_PIDFILE, String(process.pid));

if (mode === 'auth-fail') { process.stderr.write(`${dest}: Permission denied (publickey).\n`); process.exit(255); }
if (mode === 'hang') { setInterval(() => {}, 1000); return; }
if (mode === 'noise') process.stdout.write('Welcome to FakeOS 1.0\nLast login: yesterday\n*** motd ***\n');

const env = { ...process.env, XDG_CONFIG_HOME: process.env.FAKE_SSH_REMOTE_XDG, VOID_MESSAGES_DB: process.env.FAKE_SSH_REMOTE_DB, VOID_LINK_NAME: process.env.FAKE_SSH_REMOTE_NAME };
if (mode === 'no-void' && /\blink\b/.test(cmd)) { process.stderr.write('sh: 1: void: not found\n'); process.exit(127); }
const child = spawn('/bin/sh', ['-c', cmd], { stdio: ['pipe', 'pipe', 'pipe'], env });
process.stdin.pipe(child.stdin);
child.stdin.on('error', () => {});
let sent = 0;
const limit = process.env.FAKE_SSH_DROP_AFTER_BYTES ? Number(process.env.FAKE_SSH_DROP_AFTER_BYTES) : Infinity;
child.stdout.on('data', c => {
  sent += c.length;
  if (sent > limit) { child.kill('SIGKILL'); process.exit(255); }
  process.stdout.write(c);
});
child.stderr.on('data', c => process.stderr.write(c));
child.on('close', code => process.exit(code == null ? 255 : code));
process.on('SIGTERM', () => { child.kill('SIGKILL'); process.exit(255); });
process.stdin.on('end', () => { try { child.stdin.end(); } catch {} });
