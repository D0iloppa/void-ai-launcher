'use strict';

/*
 * ssh.js — the thin, platform-aware part: build the ssh argv, spawn it (never through a shell),
 * kill it, and turn its failures into something a human can act on. No protocol knowledge here.
 *
 * Remote command: `<remoteVoid> link serve --stdio`. ssh hands the string to the remote login
 * shell (bash/zsh/sh, or cmd.exe on a Windows server). `remoteVoid` is restricted to a charset
 * that needs no quoting in any of them, so there is exactly one string form for every shell.
 */

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const REMOTE_VOID_RE = /^[A-Za-z0-9_./~@%+=:,\\-]{1,200}$/;
const DEFAULT_REMOTE_VOID = 'void';

function validateRemoteVoid(s) {
  if (s == null) return { ok: true, value: DEFAULT_REMOTE_VOID };
  const v = String(s);
  if (!REMOTE_VOID_RE.test(v) || v.startsWith('-')) {
    return { ok: false, error: `--remote-void 경로에는 영문/숫자와 _ . / ~ @ % + = : , \\ - 만 쓸 수 있습니다 (공백·따옴표 불가 — 심볼릭 링크나 래퍼를 쓰세요): ${v.slice(0, 60)}` };
  }
  return { ok: true, value: v };
}

// "user@host[:port]" | "host" | ssh_config alias → {ok, user, host, port} (never starts with '-')
function parseTarget(raw) {
  const t = require('../sync').parseSshTarget(raw); // reuse the existing validator (rejects '-' prefix, shell metachars)
  if (!t) return { ok: false, error: `ssh 대상이 올바르지 않습니다: '${String(raw).slice(0, 80)}' (user@host 또는 ssh config 별칭, '-' 로 시작 불가)` };
  return { ok: true, ...t };
}

function remoteCommand(link) {
  const rv = validateRemoteVoid(link.remoteVoid);
  if (!rv.ok) throw new Error(rv.error);
  return `${rv.value} link serve --stdio`;
}

/*
 * Pure: the complete argv for `ssh`. `extra` is appended as a trailing remote command for
 * diagnostics (test steps) instead of the serve command.
 */
function buildSshArgs(link, { remoteCmd } = {}) {
  const t = parseTarget(link.target);
  if (!t.ok) throw new Error(t.error);
  const port = link.port || t.port;
  const host = t.host.replace(/^\[|\]$/g, '');
  const dest = t.user ? `${t.user}@${host}` : host;
  const args = [
    '-T',
    '-o', 'BatchMode=yes',                 // never prompt (a prompt would hang a background daemon)
    '-o', 'ConnectTimeout=15',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
  ];                                       // host key checking stays at ssh's default on purpose
  if (port) args.push('-p', String(port));
  args.push('--', dest, remoteCmd == null ? remoteCommand(link) : remoteCmd);
  return args;
}

function sshCommand({ platform = process.platform, env = process.env, existsSync = fs.existsSync } = {}) {
  if (env.VOID_LINK_SSH) return env.VOID_LINK_SSH; // test seam / custom ssh
  if (platform === 'win32') {
    const sys = env.SystemRoot || env.SYSTEMROOT;
    if (sys) {
      const p = path.win32.join(sys, 'System32', 'OpenSSH', 'ssh.exe');
      if (existsSync(p)) return p;
    }
    return 'ssh.exe';
  }
  return 'ssh';
}

// Terminate ssh. On Windows TerminateProcess is all child.kill() does and ssh.exe may have helper
// children (ProxyCommand), so follow up with taskkill /T if it is still alive.
function killSsh(child, { platform = process.platform, spawnSyncFn = spawnSync } = {}) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  try { child.stdin && child.stdin.destroy(); } catch {}
  try { child.kill(); } catch {}
  const t = setTimeout(() => {
    if (child.exitCode != null || child.signalCode != null) return;
    if (platform === 'win32' && child.pid) { try { spawnSyncFn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {} }
    else { try { child.kill('SIGKILL'); } catch {} }
  }, 2000);
  if (t.unref) t.unref();
}

/*
 * Spawn ssh with stdin/stdout piped to the protocol and stderr captured (bounded) for diagnosis.
 * Returns {child, input, output, stderrTail(), exited: Promise<{code,signal,error}>, kill()}.
 */
function spawnSsh(link, { remoteCmd, platform = process.platform, env = process.env, spawnFn = spawn } = {}) {
  const cmd = sshCommand({ platform, env });
  const args = buildSshArgs(link, { remoteCmd });
  const child = spawnFn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env });
  let err = '';
  child.stderr.on('data', c => { err = (err + c.toString('utf8')).slice(-4000); });
  const exited = new Promise(res => {
    let done = false;
    const fin = v => { if (!done) { done = true; res(v); } };
    child.on('error', e => fin({ code: null, signal: null, error: e }));
    child.on('close', (code, signal) => fin({ code, signal, error: null }));
  });
  return { child, input: child.stdout, output: child.stdin, stderrTail: () => err, exited, kill: () => killSsh(child, { platform }), cmd, args };
}

/*
 * Turn ssh's exit code + stderr into {kind, summary, hint}. Pure.
 */
function classifySshFailure({ code, stderr = '', error = null, target = '<target>' }) {
  const s = String(stderr);
  const check = `ssh -o BatchMode=yes ${target} true`;
  if (error && error.code === 'ENOENT') return { kind: 'no-ssh', permanent: true, summary: 'ssh 실행 파일을 찾을 수 없습니다', hint: 'OpenSSH 클라이언트를 설치하세요 (Windows: 설정 > 선택적 기능 > OpenSSH 클라이언트)' };
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(s)) {
    return { kind: 'hostkey', permanent: true, summary: '호스트 키 검증 실패', hint: `처음 접속이면 한 번 직접 접속해 키를 수락하세요: ssh ${target}   (키가 바뀐 경우라면 중간자 공격일 수 있으니 확인 후 known_hosts 를 정리)` };
  }
  if (/Permission denied|no mutual signature|Too many authentication failures/i.test(s)) {
    return { kind: 'auth', permanent: true, summary: 'ssh 키 로그인이 설정되어 있지 않습니다 (BatchMode 는 비밀번호를 묻지 않음)', hint: `확인: ${check}   — 비밀번호 없이 성공해야 합니다. void 는 비밀번호를 묻거나 저장하지 않습니다 (ssh-copy-id 등으로 공개키를 등록하세요)` };
  }
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(s)) return { kind: 'dns', summary: '호스트 이름을 찾을 수 없습니다', hint: '주소/ssh config 별칭 오타인지, DNS·Tailscale 이 켜져 있는지 확인하세요' };
  if (/Connection refused/i.test(s)) return { kind: 'refused', summary: '연결이 거부되었습니다', hint: '상대의 sshd 가 켜져 있는지, 포트가 맞는지 확인하세요' };
  if (/timed out|No route to host|Network is unreachable/i.test(s)) return { kind: 'unreachable', summary: '상대에 도달할 수 없습니다', hint: '상대 전원/네트워크/VPN(Tailscale) 상태를 확인하세요' };
  if (code === 127 || /command not found|not recognized as an internal or external command|No such file or directory/i.test(s)) {
    return { kind: 'no-remote-void', permanent: true, summary: '상대 쪽에서 void 를 찾을 수 없습니다', hint: `비대화형 ssh 셸의 PATH 에 void 가 없을 수 있습니다. 절대 경로를 지정하세요: void link add <이름> ${target} --remote-void /절대/경로/void   (zsh 는 ~/.zshenv, bash 는 ~/.bashrc 맨 위의 PATH 가 비대화형에 적용됨)` };
  }
  if (code === 255) return { kind: 'ssh-error', summary: 'ssh 연결 실패', hint: s.trim().split('\n').pop() || check };
  return { kind: 'exit', summary: `ssh 가 종료되었습니다 (code ${code})`, hint: s.trim().split('\n').pop() || '' };
}

module.exports = {
  REMOTE_VOID_RE, DEFAULT_REMOTE_VOID,
  validateRemoteVoid, parseTarget, remoteCommand, buildSshArgs, sshCommand, killSsh, spawnSsh, classifySshFailure,
};
