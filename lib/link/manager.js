'use strict';

/*
 * manager.js — runs inside the resident daemon (voidemon): keeps every *enabled* outgoing link
 * connected. Per link: spawn ssh → runLinkSession → on end, wait (capped exponential backoff with
 * jitter) → reconnect. Links.json is re-read every poll, so add/rm/connect/disconnect take effect
 * without restarting the daemon. Only state *changes* are logged, never every retry.
 *
 * Fail-open by construction: runManager never throws, and each link is its own async task, so a
 * broken link cannot stall the notify poller or the Telegram bridge that share the process.
 */

const state = require('./state');
const ssh = require('./ssh');
const { runLinkSession } = require('./runtime');

const envMs = (k, d) => { const n = parseInt(process.env[k], 10); return Number.isFinite(n) && n > 0 ? n : d; };
// env overrides exist for tests (VOID_LINK_BACKOFF_*_MS); defaults are what runs in production
const BACKOFF = { baseMs: envMs('VOID_LINK_BACKOFF_BASE_MS', 2000), capMs: envMs('VOID_LINK_BACKOFF_CAP_MS', 5 * 60 * 1000), permanentFloorMs: envMs('VOID_LINK_BACKOFF_PERM_MS', 60 * 1000), stableMs: 30 * 1000 };

// Equal-jitter exponential backoff: half deterministic, half random, so a fleet of links (or two
// installs that dial each other) does not retry in lockstep.
function backoffDelay(attempts, { permanent = false, rand = Math.random, cfg = BACKOFF } = {}) {
  const exp = Math.min(cfg.capMs, cfg.baseMs * 2 ** Math.max(0, attempts - 1));
  const d = exp / 2 + rand() * (exp / 2);
  return Math.round(permanent ? Math.max(cfg.permanentFloorMs, d) : d);
}

const REFUSAL_HINTS = {
  'self-link': { permanent: true, summary: '자기 자신에게 연결됨', hint: '대상이 이 기기 자신입니다. 링크를 지우세요' },
  'peer-changed': { permanent: true, summary: '상대 설치본이 바뀜', hint: "다른 기기에 연결되었습니다. 의도했다면 'void link rm' 후 다시 add" },
  'version-mismatch': { permanent: true, summary: '프로토콜 버전 불일치', hint: '양쪽 void 를 같은 버전으로 업데이트하세요' },
};

/*
 * One connection attempt. Resolves {ready, durationMs, reason, failure}. `failure` is
 * {kind, summary, hint, permanent} when something actionable went wrong.
 */
async function connectLink(link, { log = () => {}, onSession } = {}) {
  const t0 = Date.now();
  let h;
  try { h = ssh.spawnSsh(link); } catch (e) {
    return { ready: false, durationMs: 0, reason: 'bad-config', failure: { kind: 'config', summary: e.message, hint: '', permanent: true } };
  }
  let ready = false;
  const finished = runLinkSession({
    input: h.input, output: h.output, role: 'dial', link, log, requireMarker: true,
    onReady: () => { ready = true; },
  });
  if (onSession) onSession(finished.session, h);
  h.exited.then(() => finished.session.close('ssh-exited')); // idempotent if the session already ended
  const info = await finished;
  h.kill();
  const ex = await Promise.race([h.exited, new Promise(r => setTimeout(() => r({ code: null }), 3000))]);
  const durationMs = Date.now() - t0;
  const reason = info.reason || 'closed';
  let failure = null;
  const refusalCode = reason.startsWith('peer-bye:') ? reason.slice(9) : reason;
  if (refusalCode === 'duplicate') failure = { kind: 'duplicate', standby: true, summary: '같은 상대로 더 우선인 연결이 이미 있어 대기', hint: '' };
  else if (!ready && (REFUSAL_HINTS[refusalCode])) failure = { kind: refusalCode, ...REFUSAL_HINTS[refusalCode] };
  else if (!ready) {
    failure = ssh.classifySshFailure({ code: ex.code, stderr: h.stderrTail(), error: ex.error, target: link.target });
    if (['stream-end', 'no-marker', 'handshake-timeout', 'ssh-exited'].includes(reason) && failure.kind === 'exit') {
      failure = { kind: 'no-handshake', summary: 'ssh 는 연결됐지만 void link 응답이 없습니다', hint: `상대의 void 가 이 기능을 지원하는 버전인지 확인하세요: ssh ${link.target} ${ssh.remoteCommand(link).replace(' link serve --stdio', ' link help')}` };
    }
  }
  return { ready, durationMs, reason, failure, sshExit: ex.code, stderr: h.stderrTail().slice(-300) };
}

const sleepAbortable = async (ms, stop, step = 250) => {
  for (let w = 0; w < ms && !stop(); w += step) await new Promise(r => setTimeout(r, Math.min(step, ms - w)));
};

/*
 * runManager — long-running; resolves when shouldStop() turns true and every link task wound down.
 *   connect: injectable (tests) — same contract as connectLink.
 */
async function runManager({ shouldStop = () => false, log = (...a) => console.error(...a), pollMs = 1000, connect = connectLink, backoff = backoffDelay } = {}) {
  const tasks = new Map(); // name → {abort, session, handle}
  const lastLogged = new Map();

  // Every state is written to status/<name>.json, but only *meaningful changes* reach the log:
  // 'connecting' is never logged (it precedes every retry), and an identical retrying/standby
  // reason is logged once — a link that fails the same way for a week adds one line, not 10k.
  const setState = (name, st, reason, extra = {}) => {
    if (st !== 'connecting') {
      const key = `${st}|${reason || ''}`;
      if (lastLogged.get(name) !== key) {
        lastLogged.set(name, key);
        log(`[link] ${name}: ${st}${reason ? ' — ' + reason : ''}`);
      }
    }
    try { state.writeStatus(name, { state: st, reason: reason || '', since: Date.now(), ...extra }); } catch {}
  };

  async function linkLoop(name, task) {
    let attempts = 0;
    while (!task.abort && !shouldStop()) {
      const link = state.findLink(name);
      if (!link || !link.enabled) break;
      setState(name, 'connecting', '');
      let r;
      try {
        r = await connect(link, {
          log: m => log(`[link] ${name}: ${m}`),
          onSession: (sess, handle) => { task.session = sess; task.handle = handle; sess.once('ready', peer => setState(name, 'online', peer.name)); },
        });
      } catch (e) {
        r = { ready: false, durationMs: 0, reason: 'internal', failure: { kind: 'internal', summary: String(e && e.message || e), hint: '' } };
      }
      task.session = null; task.handle = null;
      if (task.abort || shouldStop()) break;
      if (r.ready && !(r.failure && r.failure.standby)) {
        if (r.durationMs >= BACKOFF.stableMs) attempts = 0;
        attempts++;
        setState(name, 'retrying', `연결 끊김 (${r.reason})`, { attempts, nextInMs: 0 });
      } else {
        attempts++;
        const f = r.failure || { summary: r.reason, hint: '' };
        const delay = backoff(attempts, { permanent: !!f.permanent, standby: !!f.standby });
        setState(name, f.standby ? 'standby' : 'retrying', f.summary + (f.hint ? ` — ${f.hint}` : ''), { attempts, nextAt: Date.now() + delay, kind: f.kind });
        await sleepAbortable(delay, () => task.abort || shouldStop() || state.takeKick(name));
        continue;
      }
      // brief pause after a dropped *established* link, then reconnect
      await sleepAbortable(backoff(attempts), () => task.abort || shouldStop() || state.takeKick(name));
    }
    tasks.delete(name);
    lastLogged.delete(name);
  }

  const sync = () => {
    let links = [];
    try { links = state.loadLinks(); } catch { return; }
    const want = new Set(links.filter(l => l.enabled).map(l => l.name));
    for (const name of want) {
      if (tasks.has(name)) continue;
      const task = { abort: false, session: null, handle: null };
      tasks.set(name, task);
      linkLoop(name, task).catch(() => tasks.delete(name));
    }
    for (const [name, task] of tasks) {
      if (!want.has(name) && !task.abort) {
        task.abort = true;
        if (task.session) task.session.close('link-disabled');
        if (task.handle) task.handle.kill();
        try { state.writeStatus(name, { state: 'disabled', reason: '', since: Date.now() }); } catch {}
      }
    }
  };

  try {
    while (!shouldStop()) {
      try { sync(); } catch {}
      await sleepAbortable(pollMs, shouldStop, Math.min(250, pollMs));
    }
  } finally {
    for (const task of tasks.values()) {
      task.abort = true;
      if (task.session) task.session.close('daemon-stop');
      if (task.handle) task.handle.kill();
    }
    const deadline = Date.now() + 4000;
    while (tasks.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  }
}

module.exports = { BACKOFF, backoffDelay, connectLink, runManager };
