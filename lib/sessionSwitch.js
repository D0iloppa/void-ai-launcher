'use strict';

// 실행 중 Claude 계정 전환 — "대화는 공유 저장소(lib/sessionStore.js), 로그인만 교체".
// claude 를 끄고 같은 cwd 에서 다른 프로필의 CLAUDE_CONFIG_DIR 로 `claude --resume <세션id>` 를 다시 띄운다. 복사 없음.
// 이 파일은 순수 로직 + 설정 접근자 + runner.js 가 쓰는 createSwitcher 만 가진다(xtermFrame 은 얇은 UI 훅만).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ── 설정(configDb settings 에 얹는다. 기본: 자동 전환 꺼짐) ─────────────
const DEFAULTS = { auto: false, priority: [], prompt: '계속 진행해', maxPerHour: 3, notify: true, notifyChannel: '' };
function getConfig(settings) {
  const s = settings || require('./configDb').getSettings() || {};
  return {
    auto: s.session_switch_auto === true,
    priority: Array.isArray(s.session_switch_priority) ? s.session_switch_priority.map(String) : DEFAULTS.priority,
    prompt: typeof s.session_switch_prompt === 'string' ? s.session_switch_prompt : DEFAULTS.prompt, // '' = 보내지 않음
    maxPerHour: Number.isInteger(s.session_switch_max_per_hour) && s.session_switch_max_per_hour > 0 ? s.session_switch_max_per_hour : DEFAULTS.maxPerHour,
    notify: s.session_switch_notify !== false, // 자동 전환이 Claude 동의창 앞에서 멈추면 void notify 로 한 번 알림(기본 on)
    notifyChannel: typeof s.session_switch_notify_channel === 'string' ? s.session_switch_notify_channel : '', // 비우면 켜진 첫 채널
  };
}
function setConfig(patch) {
  const db = require('./configDb');
  const s = { ...db.getSettings() };
  for (const [k, v] of Object.entries(patch)) s['session_switch_' + ({ maxPerHour: 'max_per_hour', notifyChannel: 'notify_channel' }[k] || k)] = v;
  db.setSettings(s);
}

// ── 세션 id ─────────────────────────────────────────────────
// Claude 는 cwd 의 영숫자 아닌 문자를 모두 '-' 로 바꿔 projects/<인코딩>/<세션id>.jsonl 에 기록한다.
const encodeCwd = (cwd) => String(cwd || '').replace(/[^a-zA-Z0-9]/g, '-');

// 규칙(전환 시점에 호출):
//   1) 우리가 아는 id(`--session-id` 로 직접 시작했거나 `--resume <id>` 로 받은 것)의 jsonl 이 있고 그 폴더에서 가장 최근이면 그 id.
//   2) 아는 id 의 jsonl 이 더 오래됐으면(예: claude 안에서 /clear → 새 id) 그 폴더에서 mtime 이 가장 최근인 jsonl 의 id.
//   3) 아는 id 가 있는데 jsonl 이 아직 없으면(첫 메시지 전) 이어갈 내용이 없다 → { id: knownId, exists: false }.
//   4) 아는 id 가 없고(--continue / 선택창 resume) jsonl 도 없으면 { id: null }.
//   0) pidSession(우리 claude 의 sessions/<pid>.json 내용)에 sessionId 가 있고 그 jsonl 이 있으면 그 id — 아래 규칙보다 우선.
//      공유 저장소에서는 다른 void 의 같은 cwd 대화가 한 폴더에 모이고, 다른 계정 resume 은 새 id 로 복사돼 아는 id 가 낡는다.
// 한계: pidSession 이 없으면(파일 못 읽음 등) 같은 cwd 에서 다른 claude 가 동시에 쓸 때 2)가 그쪽 세션을 고를 수 있다.
function resolveSession({ projectsDir, cwd, knownId, pidSession }) {
  const dir = path.join(projectsDir, encodeCwd(cwd));
  const sid = pidSession && pidSession.sessionId;
  if (sid && UUID.test(sid) && fs.existsSync(path.join(dir, sid + '.jsonl'))) return { id: sid, exists: true, source: 'pidfile' };
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => {
      try { return { id: f.slice(0, -6), mtime: fs.statSync(path.join(dir, f)).mtimeMs }; } catch { return null; }
    }).filter(Boolean);
  } catch {}
  const newest = files.reduce((a, b) => (!a || b.mtime > a.mtime ? b : a), null);
  const known = knownId && files.find(f => f.id === knownId);
  if (known && (!newest || known.mtime >= newest.mtime)) return { id: knownId, exists: true, source: 'known' };
  if (newest) return { id: newest.id, exists: true, source: 'newest' };
  if (knownId) return { id: knownId, exists: false, source: 'known' };
  return { id: null, exists: false, source: 'none' };
}

// Claude Code 는 $CLAUDE_CONFIG_DIR/sessions/<pid>.json 에 {pid, sessionId, cwd, status, ...} 를 쓰고 현재 id 로 갱신한다
// (/clear·/resume·계정 간 복사 후에도). 정상 종료 때 지우므로 child 가 살아 있을 때 읽어야 한다. 못 읽으면 null.
function readPidSession(configDir, pid) {
  if (!configDir || !pid) return null;
  try {
    const o = JSON.parse(fs.readFileSync(path.join(configDir, 'sessions', pid + '.json'), 'utf8'));
    return o && String(o.pid) === String(pid) && typeof o.sessionId === 'string' ? o : null;
  } catch { return null; }
}
// child pid 를 받아 두고, 읽을 수 있을 때 읽은 마지막 내용을 기억한다(종료 후 해석 때 쓰려고).
// note(pid): 새 child. read(configDir): 살아 있으면 새로 읽고, 아니면 마지막 내용.
function pidTracker() {
  let pid = null, last = null;
  return {
    note(p) { pid = p || null; last = null; },
    read(configDir) { const o = readPidSession(configDir, pid); if (o) last = o; return last; },
  };
}

// ── 인자 ────────────────────────────────────────────────────
// 원래 인자에서 세션 지정 플래그(--resume/-r [값], --continue/-c, --session-id 값)만 뺀다.
function stripSessionArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--continue' || a === '-c') continue;
    if (a === '--resume' || a === '-r') { if (args[i + 1] && !args[i + 1].startsWith('-')) i++; continue; }
    if (a === '--session-id') { i++; continue; }
    if (/^--(resume|session-id)=/.test(a)) continue;
    out.push(a);
  }
  return out;
}
// 시작 시점에 이미 아는 세션 id: `--session-id X` / `--resume X`(uuid 일 때만). 없으면 null.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function knownIdFromArgs(args) {
  for (let i = 0; i < args.length; i++) {
    const m = /^--(?:resume|session-id)=(.+)$/.exec(args[i]);
    const v = m ? m[1] : (['--resume', '-r', '--session-id'].includes(args[i]) ? args[i + 1] : null);
    if (v && UUID.test(v)) return v;
  }
  return null;
}
const isPrint = (args) => args.includes('-p') || args.includes('--print');
const startsSession = (args) => args.some(a => /^(--resume|-r|--continue|-c|--session-id)(=|$)/.test(a));
// 새 세션으로 시작할 때 우리가 id 를 정해 준다(`--session-id`) — 전환 때 어떤 세션인지 추측하지 않으려고.
function withSessionId(args) {
  if (isPrint(args) || startsSession(args)) return { args, knownId: knownIdFromArgs(args) };
  const id = crypto.randomUUID();
  return { args: [...args, '--session-id', id], knownId: id };
}
// 전환 후 인자: 세션 플래그를 뺀 원래 인자 + (이어갈 내용이 있으면 --resume <id>, 첫 메시지 전이면 같은 id 로 새로 시작).
function resumeArgs(baseArgs, sess) {
  const base = stripSessionArgs(baseArgs);
  if (!sess || !sess.id) return baseArgs;
  return sess.exists ? [...base, '--resume', sess.id] : [...base, '--session-id', sess.id];
}

// ── 상태 판정 ───────────────────────────────────────────────
// claude 가 응답 중인가: 최근 출력이 있거나 화면에 "esc to interrupt" 가 보이면 바쁘다.
function looksBusy(screenText, msSinceOutput) {
  return msSinceOutput < 1500 || /esc to interrupt/i.test(screenText || '');
}

function loginState(dir, platform = process.platform) {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(dir, '.credentials.json'), 'utf8'));
    return c && c.claudeAiOauth && c.claudeAiOauth.accessToken ? 'ok' : 'none';
  } catch { return platform === 'darwin' ? 'unknown' : 'none'; } // macOS 는 로그인이 키체인에 있을 수 있다
}

// 캐시된 S/W 사용량이 한도인가(리셋 시각이 지났으면 아님). 캐시가 없으면 한도 아님으로 본다.
function atLimit(cached, now) {
  const hit = (w) => w && typeof w.usedPercent === 'number' && w.usedPercent >= 100 && !(typeof w.resetsAt === 'number' && w.resetsAt <= now);
  return !!(cached && (hit(cached.session) || hit(cached.weekly)));
}

// 우선순위 목록에서 현재를 뺀 첫 번째로, 로그인돼 있고 저장소를 공유하며 한도 아닌 프로필. 없으면 null.
// cands: [{ name, ok(로그인+공유), limited }]
function pickNext(priority, current, cands) {
  for (const n of priority) {
    if (n === current) continue;
    const c = cands.find(x => x.name === n);
    if (c && c.ok && !c.limited) return n;
  }
  return null;
}

// 선택기 순서: 이름 오름차순(코드 포인트 순) 후 현재 프로필만 맨 끝. 순환: 끝에서 →는 처음, 처음에서 ←는 끝.
function orderTargets(rows, current) {
  const sorted = [...rows].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return [...sorted.filter(r => r.name !== current), ...sorted.filter(r => r.name === current)];
}
const cycle = (i, dir, n) => (i + dir + n) % n;

// 알림 채널: 지정한 채널이 켜져 있으면 그것, 아니면 켜진 첫 채널. 없으면 null(조용히 건너뜀).
function pickNotifyChannel(channels, preferred) {
  const on = (channels || []).filter(c => c && c.enabled !== false);
  const hit = preferred && on.find(c => c.node_key === preferred);
  return hit ? hit.node_key : (on[0] ? on[0].node_key : null);
}
// 동의창 대기 알림 한 건을 void-notify 큐에 넣는다(실제 발송은 void daemon). 채널이 없거나 어떤 오류든 조용히 false.
function notifyConsentWait(text, cfg, vn) {
  try {
    if (!cfg.notify) return false;
    vn = vn || require('./voidNotify');
    const key = pickNotifyChannel(vn.listChannels(), cfg.notifyChannel);
    if (!key) return false;
    vn.notify({ when: 'now', subject: 'void 자동 전환', content: text, provider_key: key });
    return true;
  } catch { return false; }
}

// 한 시간에 maxPerHour 번까지(루프 방지). history: 전환 시각(ms) 배열.
function underCap(history, now, maxPerHour) {
  return history.filter(t => now - t < 3600e3).length < maxPerHour;
}

// 전환 대상 폴더의 .claude.json 에 이 cwd 의 "폴더 신뢰" 가 없으면 현재 프로필의 것을 옮겨 심는다(신뢰 프롬프트가 --resume 을 가로막지 않게).
// 그 cwd 항목의 hasTrustDialogAccepted 한 필드만 건드린다. 심었으면 true.
function seedTrust(fromDir, toDir, cwd) {
  try {
    const read = (d) => JSON.parse(fs.readFileSync(path.join(d, '.claude.json'), 'utf8'));
    const from = read(fromDir), to = read(toDir);
    if (!(from.projects && from.projects[cwd] && from.projects[cwd].hasTrustDialogAccepted)) return false;
    if (to.projects && to.projects[cwd] && to.projects[cwd].hasTrustDialogAccepted) return false;
    to.projects = to.projects || {};
    to.projects[cwd] = { ...(to.projects[cwd] || {}), hasTrustDialogAccepted: true };
    const f = path.join(toDir, '.claude.json'), tmp = f + '.void-tmp';
    fs.writeFileSync(tmp, JSON.stringify(to, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, f);
    return true;
  } catch { return false; }
}

// 세션 jsonl 꼬리에서 `since` 이후의 계정 한도 이벤트를 찾는다(replay 된 옛 메시지에 속지 않게 타임스탬프로 거른다).
function limitHitSince(file, since, now = Date.now()) {
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, len = Math.min(size, 65536), buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return null; }
  const { parseLogLine } = require('./void-persistent/localLogTier');
  for (const line of text.split('\n').reverse()) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(o && o.timestamp);
    if (!(ts >= since)) continue;
    const hit = parseLogLine(o, now);
    if (hit) return hit;
  }
  return null;
}

// ── 로그인 뷰 (soft 전환) ───────────────────────────────────
// 실행 프로필(CLAUDE_CONFIG_DIR: 설정·hooks·대화)과 로그인(.credentials.json 이 있는 폴더)을 가른다. claude 는
// CLAUDE_SECURESTORAGE_CONFIG_DIR 가 있으면 로그인을 거기서 읽고 쓴다(2.1.352 실측). void 는 그 값으로 프로세스마다 하나의
// "로그인 뷰" = 로그인 폴더를 가리키는 디렉터리 심링크를 준다. 로그인 파일을 복사하지 않는다 — 갱신(temp+rename)·잠금 파일이
// 심링크를 따라 진짜 로그인 폴더 안에서 일어나므로 그 로그인의 다른 프로세스와 갱신 토큰이 어긋나지 않는다.
// 실행 중 claude 는 요청마다 로그인 파일의 mtime 을 보고(바뀌면 다시 읽음), 401 이면 디스크에서 다시 읽어 재시도한다(실측) —
// 그래서 뷰만 다른 폴더로 바꾸면 프로세스를 내리지 않고 다음 요청부터 그 로그인을 쓴다(soft).
// Linux 전용(macOS 는 로그인이 키체인, Windows 는 디렉터리 링크 원자 교체 미검증).
const softSupported = (platform = process.platform) => platform === 'linux';
function loginViewBase() {
  return process.env.VOID_LOGIN_VIEW_DIR || path.join(require('./storage').storageDir(), 'login-views');
}
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
// 새 뷰를 만들어 target 폴더를 가리키게 한다. 죽은 프로세스의 뷰는 지운다(링크만 — 대상은 건드리지 않음).
function createLoginView(target, base = loginViewBase()) {
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  for (const f of fs.readdirSync(base)) {
    const pid = parseInt(f, 10);
    if (pid && pid !== process.pid && !pidAlive(pid)) try { fs.unlinkSync(path.join(base, f)); } catch {}
  }
  const view = path.join(base, `${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  fs.symlinkSync(target, view, 'dir');
  return view;
}
// 원자 교체: 새 링크를 만든 뒤 rename 으로 덮는다(읽는 쪽은 옛 대상 아니면 새 대상만 본다).
function pointLoginView(view, target) {
  const tmp = view + '.new';
  try { fs.unlinkSync(tmp); } catch {}
  fs.symlinkSync(target, tmp, 'dir');
  fs.renameSync(tmp, view);
}
function removeLoginView(view) { try { if (fs.lstatSync(view).isSymbolicLink()) fs.unlinkSync(view); } catch {} }

// ── runner.js 용 전환기 ─────────────────────────────────────
// ctx: { tool, baseArgs, current(이름), knownId, cwd, makeEnv(session)→env, labelFor(name, login)→label, pidSession(configDir)→readPidSession 결과,
//        sessions()→등록 세션들, usageOf(name)→캐시된 사용량, config()→getConfig 결과, now(),
//        loginView(로그인 뷰 경로, 없으면 soft 불가), login(시작 로그인 = 프로필 이름, 없으면 current — R 재기동이 override 를 넘길 때) }
// 바인딩: 실행 프로필의 기본 로그인 = 자기 폴더(저장 필드 없음 — 기존 프로필은 그대로). soft 는 이 프로세스의 뷰만 바꾸는 임시 override 이고
// 어디에도 저장하지 않는다 → 새로 실행하면 기본 로그인. hard(prepare)는 프로필째 바꾸므로 override 도 풀린다.
function createSwitcher(ctx) {
  const store = require('./sessionStore');
  const now = ctx.now || Date.now;
  const cwdNow = () => ctx.cwd || process.cwd(); // 전환 시점의 cwd — claude 도 child 를 띄운 cwd 로 기록한다
  const sw = { current: ctx.current, login: ctx.login || ctx.current, knownId: ctx.knownId || null, startedAt: now(), history: [], args: ctx.baseArgs };
  const byName = (n) => store.listProfiles(ctx.sessions()).find(p => p.name === n);
  const curDir = () => (byName(sw.current) || {}).dir;
  const projectsDir = () => path.join(curDir() || '', 'projects');

  // 전환 선택기 목록: 같은 도구(claude)의 프로필을 이름 오름차순으로, 현재 프로필만 맨 끝으로(음영·hard 불가).
  // ok/reason = hard(프로필째 교체), softOk/softReason = soft(이 세션의 로그인만 교체; 현재 프로필 줄은 override 중일 때 "기본 로그인으로 복귀").
  sw.targets = () => {
    const rec = (ctx.sessions() || []).find(x => x.name === sw.current && (x.toolCommand || 'claude') === 'claude') || {};
    const softBlock = !ctx.loginView ? (softSupported() ? 'soft 불가 세션' : 'soft 는 Linux 전용') : rec.tokenService && rec.tokenAlias ? '토큰 연결 세션' : '';
    const rows = store.listProfiles(ctx.sessions()).map(p => {
      const login = loginState(p.dir);
      const softReason = softBlock || (p.name === sw.login ? '현재 로그인' : login === 'none' ? '로그인 없음' : '');
      if (p.name === sw.current) return { name: p.name, current: true, ok: false, reason: '현재 세션', softOk: !softReason, softReason, limited: false };
      const shares = !p.orca && curDir() && store.sharesProjects(curDir(), p.dir);
      const reason = p.orca ? 'Orca 공유 프로필' : !shares ? '저장소 미공유 — void switch migrate' : login === 'none' ? '로그인 없음' : '';
      return { name: p.name, current: false, ok: !reason, reason, softOk: !softReason, softReason, limited: atLimit(ctx.usageOf(p.name), now()) };
    });
    return orderTargets(rows, sw.current);
  };
  sw.label = () => ctx.labelFor(sw.current, sw.login);
  // soft: 로그인 뷰를 name 프로필의 로그인 폴더로 돌린다(프로세스 유지, 다음 요청부터). 저장하지 않는다. 실패하면 null.
  sw.soft = (name) => {
    const to = byName(name);
    if (!to || !ctx.loginView) return null;
    pointLoginView(ctx.loginView, to.dir);
    sw.login = name;
    sw.startedAt = now(); // 자동 전환 판정이 옛 로그인의 한도 이벤트를 다시 보지 않게
    return { label: sw.label(), notice: name === sw.current ? `기본 로그인으로 복귀: ${name}` : `로그인 전환(soft): ${sw.current} · 로그인 ${name}` };
  };
  sw.rebootState = () => ({ profile: sw.current, login: sw.login, knownId: sw.knownId, projectsDir: projectsDir(), configDir: curDir() }); // 재기동(R)이 현재 프로필·로그인·세션을 읽는 곳
  sw.candidates = () => sw.targets().filter(t => !t.current);

  // child 가 종료된 뒤 호출 — 세션 id 를 해석해 다음 실행 정보를 돌려준다. 실패하면 null(호출자가 원래 프로필로 되돌린다).
  sw.prepare = (name, { auto = false } = {}) => {
    const to = byName(name);
    if (!to || !curDir()) return null;
    const cwd = cwdNow();
    const sess = resolveSession({ projectsDir: projectsDir(), cwd, knownId: sw.knownId, pidSession: ctx.pidSession && ctx.pidSession(curDir()) });
    const args = resumeArgs(sw.args, sess);
    const trusted = seedTrust(curDir(), to.dir, cwd);
    const from = sw.current;
    const cfg = ctx.config();
    sw.current = name;
    sw.login = name; // hard 는 프로필째 바뀐다 — soft override 도 끝
    if (ctx.loginView) try { pointLoginView(ctx.loginView, to.dir); } catch {}
    if (sess.id) sw.knownId = sess.id;
    sw.args = args;
    sw.startedAt = now();
    sw.history.push(now());
    sw.limitSeen = false;
    // env 는 등록된 세션 레코드(토큰 연결 등 포함)로 만든다.
    return {
      env: ctx.makeEnv(ctx.sessions().find(x => x.name === name && (x.toolCommand || 'claude') === 'claude')), args, label: sw.label(), sessionKey: name,
      prompt: auto && cfg.prompt ? cfg.prompt : '',
      consentNotice: auto && cfg.notify ? `자동 전환 ${from} → ${name}: Claude 동의 대기 중 (${cwd}, ${require('os').hostname()})` : '',
      notice: `${auto ? '한도 도달 → 자동 전환' : '프로필 전환'}: ${from} → ${name}${sess.exists ? '' : ' (새 세션)'}${trusted ? ' (폴더 신뢰 복사)' : ''}`,
    };
  };

  // 1초 틱마다 호출 — 자동 전환 대상 이름 또는 null. 꺼져 있으면 아무것도 읽지 않는다.
  let lastCheck = 0;
  sw.notifyConsent = (text) => notifyConsentWait(text, ctx.config());
  sw.pollAuto = () => {
    const cfg = ctx.config();
    if (!cfg.auto || !cfg.priority.length) return null;
    const t = now();
    if (t - lastCheck < 3000) return null;
    lastCheck = t;
    const cur = ctx.usageOf(sw.login); // 사용량은 실제로 쓰는 로그인 기준
    const meter = atLimit(cur, t) && cur.timestamp >= sw.startedAt - 1000; // 전환 직전의 오래된 캐시는 무시
    let hit = false;
    if (!meter && sw.knownId) {
      const cwd = cwdNow();
      const sess = resolveSession({ projectsDir: projectsDir(), cwd, knownId: sw.knownId, pidSession: ctx.pidSession && ctx.pidSession(curDir()) });
      hit = !!(sess.id && limitHitSince(path.join(projectsDir(), encodeCwd(cwd), sess.id + '.jsonl'), sw.startedAt, t));
    }
    if (!meter && !hit) return null;
    if (!underCap(sw.history, t, cfg.maxPerHour)) return null;
    return pickNext(cfg.priority, sw.current, sw.candidates()); // 자동 전환은 hard(동의창은 사람이 답함)
  };
  return sw;
}

module.exports = {
  DEFAULTS, getConfig, setConfig, encodeCwd, resolveSession, readPidSession, pidTracker, stripSessionArgs, knownIdFromArgs, withSessionId, resumeArgs,
  orderTargets, cycle, pickNotifyChannel, notifyConsentWait, looksBusy, loginState, atLimit, pickNext, underCap, seedTrust, limitHitSince, createSwitcher,
  softSupported, createLoginView, pointLoginView, removeLoginView,
};
