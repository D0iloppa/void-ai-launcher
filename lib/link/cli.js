'use strict';

/* cli.js — `void link ...` commands and the small menu. Korean output, like `void browser`. */

const state = require('./state');
const ssh = require('./ssh');
const P = require('./protocol');
const { spawnSync } = require('child_process');

const HELP = `void link — 다른 기기의 void 와 상시 연결 (presence + 메시지)

사용법: void link <명령> [인자]

  add <이름> <ssh대상> [--port N] [--remote-void <경로>]   링크 등록 (ssh 대상: user@host 또는 ~/.ssh/config 별칭)
  list                       등록된 링크와 연결 상태
  status                     데몬/저장소/링크/큐 상세 상태
  test <이름>                연결 진단 (ssh → 원격 void → 버전 → hello → 왕복), 단계별 출력
  connect <이름>             링크 켜기 (데몬이 연결 유지) · 대기 중이면 즉시 재시도
  disconnect <이름>          링크 끄기 (설정은 유지)
  rm <이름> [--yes]          링크 삭제 (보내지 못한 메시지 큐도 삭제)
  peers                      연결된/알려진 원격 호스트와 그쪽 void 인스턴스
  send <호스트>/<인스턴스> <내용...>   원격 인스턴스에 메시지 보내기
  help, --help, -h           이 도움말

동작:
  • 이 쪽 데몬(void daemon)이 ssh 로 상대에 접속해 \`<void> link serve --stdio\` 를 실행하고, 그 한 연결로 양방향 통신합니다.
    포트를 열지 않고, 새 비밀번호/키도 만들지 않습니다 (기존 ssh 접근 사용). 연결은 키 로그인(BatchMode)만 씁니다.
  • 메시지는 상대의 받은 편지함(M 오버레이)에 도착하며, 에이전트에 자동 주입되지 않습니다 (수락은 상대가 직접).
  • 원격 명령 실행/파일 접근/세션 전송은 없습니다. resume 시드는 다른 호스트로 보낼 수 없습니다.
  • 오프라인이면 보낼 편지함(최대 200건/1MiB/24시간)에 쌓였다가 연결되면 전달됩니다. 끝 대상의 mailbox 저장 후에만 "전달됨" 이라고 표시합니다.
  • 양쪽이 서로를 add 해도 연결은 하나만 유지됩니다 (id 가 작은 쪽이 dial 한 연결 우선).

예시:
  void link add main mainpc                        ~/.ssh/config 의 mainpc 별칭
  void link add home me@10.0.0.5 --port 2222 --remote-void /usr/local/bin/void
  void link test main
  void link peers
  void link send main/DESKTOP-1234 "빌드 끝났어요"

상대(서버 쪽) authorized_keys 를 제한하고 싶다면 (선택, void 가 수정하지 않음):
  command="/usr/local/bin/void link serve --stdio",restrict ssh-ed25519 AAAA… 키주석
문서: docs/void-link.md`;

const ago = ms => { const s = Math.max(0, Math.round((Date.now() - ms) / 1000)); return s < 60 ? `${s}초 전` : s < 3600 ? `${Math.round(s / 60)}분 전` : `${Math.round(s / 3600)}시간 전`; };
const takeFlag = (args, name) => { const i = args.findIndex(a => a === name || a.startsWith(name + '=')); if (i === -1) return undefined; const a = args[i]; if (a.includes('=')) { args.splice(i, 1); return a.slice(name.length + 1); } const v = args[i + 1]; args.splice(i, v === undefined ? 1 : 2); return v === undefined ? null : v; };

function daemonInfo() {
  try { const d = require('../voidDaemon'); const pid = d.readPidFile(); return { running: !!(pid && d.isAlive(pid)), pid }; } catch { return { running: false, pid: null }; }
}
const storeLine = () => { const ok = require('./runtime').storeAvailable(); return ok ? '사용 가능' : '사용 불가 (better-sqlite3 로드 실패 — 메시지는 받을 수 없고 presence 만 교환됩니다)'; };

function linkStateText(l) {
  if (!l.enabled) return '꺼짐';
  const p = l.peerId ? state.readPeer(l.peerId) : null;
  if (p && state.peerIsOnline(p)) return `● 연결됨 (${ago(p.since || p.lastSeen)}부터)`;
  const st = state.readStatus(l.name);
  if (!st) return '대기 (데몬이 아직 시도하지 않음)';
  const d = daemonInfo();
  const stale = !d.running ? ' [데몬 꺼짐 — void daemon start]' : '';
  if (st.state === 'connecting') return '연결 중…' + stale;
  return `${st.state === 'standby' ? '대기(중복)' : '재시도'}: ${st.reason || ''}${st.nextAt ? ` (다음 시도 ${Math.max(0, Math.round((st.nextAt - Date.now()) / 1000))}초 후)` : ''}${stale}`;
}

function queueCounts(peerId) {
  if (!peerId) return { queued: 0, failed: 0 };
  return { queued: state.listOutbox(peerId).length, failed: state.listDone(peerId).filter(d => d.state === 'failed').length };
}

function listLines() {
  const links = state.loadLinks();
  if (!links.length) return ['(등록된 링크 없음) — void link add <이름> <ssh대상>'];
  return links.map(l => {
    const q = queueCounts(l.peerId);
    return `${l.name}\t${l.target}${l.port ? ':' + l.port : ''}\t${linkStateText(l)}${q.queued ? `  [대기 ${q.queued}]` : ''}${q.failed ? `  [실패 ${q.failed}]` : ''}`;
  });
}

function statusLines() {
  const id = state.identity();
  const d = daemonInfo();
  const out = [
    `이 설치본: ${id.name} (${id.installId})  void ${id.version}  protocol ${P.PROTO_MIN}-${P.PROTO_MAX}`,
    `메시지 저장소: ${storeLine()}`,
    `데몬: ${d.running ? `실행 중 (pid ${d.pid})` : '꺼짐 — 링크를 유지하려면 void daemon start (void 를 실행하면 자동 시작)'}`,
    '', '링크 (이 쪽에서 dial):',
  ];
  const links = state.loadLinks();
  if (!links.length) out.push('  (없음)');
  for (const l of links) {
    const q = queueCounts(l.peerId);
    out.push(`  ${l.name}  → ${l.target}${l.port ? ' -p ' + l.port : ''}${l.remoteVoid ? '  remote-void=' + l.remoteVoid : ''}`);
    out.push(`      상태: ${linkStateText(l)}`);
    out.push(`      상대: ${l.peerName ? `${l.peerName} (${l.peerId})` : '아직 연결된 적 없음'}   큐: 대기 ${q.queued} / 실패 ${q.failed}`);
  }
  const dialed = new Set(links.map(l => l.peerId).filter(Boolean));
  const inbound = state.listPeers().filter(p => !dialed.has(p.peerId));
  out.push('', '들어온 연결 (상대가 dial):');
  if (!inbound.length) out.push('  (없음)');
  for (const p of inbound) { const q = queueCounts(p.peerId); out.push(`  ${state.aliasFor(p.peerId, p.name)} (${p.peerId})  ${p.online ? '● 연결됨' : '○ 오프라인 (마지막 ' + ago(p.lastSeen) + ')'}   큐: 대기 ${q.queued} / 실패 ${q.failed}`); }
  return out;
}

function peerLines() {
  const peers = state.listPeers();
  if (!peers.length) return ['(아직 연결된 적 있는 원격 호스트가 없습니다)'];
  const out = [];
  for (const p of peers) {
    const alias = state.aliasFor(p.peerId, p.name);
    out.push(`${alias}  ${p.online ? '● 온라인' : '○ 오프라인 (마지막 ' + ago(p.lastSeen) + ')'}${p.peerStore === false ? '  [상대가 메시지를 저장할 수 없음 — 보낸 메시지는 대기]' : ''}`);
    for (const i of p.instances || []) out.push(`  ${alias}/${i.id}\t${[i.tool, i.session, i.cwd].filter(Boolean).join(' · ')}${p.online ? '' : '  (오프라인)'}`);
    if (!(p.instances || []).length) out.push('  (인스턴스 없음)');
  }
  return out;
}

// ── test ─────────────────────────────────────────────────────────────────────────────────────

async function runTest(link, out) {
  const step = (n, label) => out(`[${n}/5] ${label} …`);
  const ok = m => out(`      ✓ ${m}`);
  const bad = (m, hint) => { out(`      ✗ ${m}`); if (hint) out(`        → ${hint}`); return false; };
  const t = ssh.parseTarget(link.target);
  if (!t.ok) return bad(t.error);
  const dest = link.target;
  const opts = { windowsHide: true, encoding: 'utf8', timeout: 25000 };
  const run = rc => { const a = ssh.buildSshArgs(link, { remoteCmd: rc }); return spawnSync(ssh.sshCommand(), a, opts); };

  step(1, 'ssh 클라이언트');
  const v = spawnSync(ssh.sshCommand(), ['-V'], opts);
  if (v.error) { const f = ssh.classifySshFailure({ error: v.error, target: dest }); return bad(f.summary, f.hint); }
  ok(`${ssh.sshCommand()}  ${String(v.stderr || v.stdout).trim().split('\n')[0]}`);

  step(2, `ssh 접속 + 키 로그인 (BatchMode) — ${dest}`);
  const r2 = run('echo voidlink-ok');
  if (r2.error || r2.status !== 0 || !/voidlink-ok/.test(r2.stdout || '')) {
    const f = ssh.classifySshFailure({ code: r2.status, stderr: r2.stderr || '', error: r2.error, target: dest });
    return bad(f.summary, f.hint);
  }
  ok('접속 및 인증 성공');

  step(3, `원격 void 찾기/버전 — ${ssh.remoteCommand(link).replace(' link serve --stdio', '')}`);
  const r3 = run(ssh.remoteCommand(link).replace(' serve --stdio', ' version'));
  const line = String(r3.stdout || '').split('\n').map(s => s.trim()).find(s => s.startsWith('void-link '));
  if (r3.error || r3.status !== 0 || !line) {
    if (r3.status !== 0 && r3.status !== 127 && !/not found|not recognized/i.test(r3.stderr || '')) {
      return bad('원격 void 는 실행되지만 void link 를 지원하지 않습니다 (구버전)', '상대 void 를 업데이트하세요: void update');
    }
    const f = ssh.classifySshFailure({ code: r3.status === 0 ? 127 : r3.status, stderr: r3.stderr || '', target: dest });
    return bad(f.summary, f.hint);
  }
  ok(line);
  const remoteInfo = Object.fromEntries(line.split(' ').slice(2).map(kv => kv.split('=')));
  if (remoteInfo.store === 'unavailable') out('      ⚠ 원격 메시지 저장소(better-sqlite3)를 쓸 수 없습니다 — 이 호스트로 보낸 메시지는 저장/ack 되지 않고 대기열에 남습니다 (원격이 보내는 것은 받을 수 있음)');

  step(4, 'void link hello 교환');
  const { createSession } = require('./session');
  const rt = require('./runtime');
  const me = state.identity();
  const h = ssh.spawnSsh(link);
  const session = createSession({
    input: h.input, output: h.output, role: 'dial', self: me, requireMarker: true, caps: rt.storeAvailable() ? P.KNOWN_CAPS : ['presence'],
    hooks: { getPresence: rt.localInstances, onHello: peer => (peer.installId === me.installId ? { ok: false, code: 'self-link', reason: '자기 자신입니다' } : { ok: true }) },
    timers: { tickMs: 200 },
  });
  let presence = null;
  session.on('presence', i => { presence = i; });
  const t0 = Date.now();
  const finished = session.start();
  h.exited.then(() => session.close('ssh-exited'));
  const ready = await Promise.race([
    new Promise(res => session.once('ready', () => res(true))),
    finished.then(() => false),
    new Promise(res => setTimeout(() => res(false), 15000)),
  ]);
  if (!ready) {
    const info = session.state === 'closed' ? await finished : { reason: 'handshake-timeout', detail: null };
    h.kill();
    await Promise.race([h.exited, new Promise(r => setTimeout(r, 2000))]);
    const detail = info.detail && info.detail.reason ? `: ${info.detail.reason}` : '';
    return bad(`hello 실패 (${info.reason}${detail})`, h.stderrTail().trim().split('\n').pop() || '상대 serve 출력이 없습니다 — 원격 void 가 최신인지 확인하세요');
  }
  const pr = session.peer;
  ok(`상대: ${pr.name} (${pr.installId})  void ${pr.ver}  proto ${session.proto}  상대 기능: ${pr.caps.join(',') || '없음'}  (${Date.now() - t0}ms)`);
  const pinned = link.peerId && link.peerId !== pr.installId;
  if (pinned) out(`      ⚠ 이 링크에 기록된 상대 id(${link.peerId})와 다릅니다 — 데몬은 이 연결을 거부합니다`);
  if (!pr.caps.includes('msg')) out('      ⚠ 상대에 메시지 저장소가 없어 이쪽에서 보낸 메시지는 저장/ack 되지 않고 대기열에 남습니다 (상대가 보내는 것은 받을 수 있음)');
  if (!rt.storeAvailable()) out('      ⚠ 이쪽에 메시지 저장소(better-sqlite3)가 없어 상대가 보내는 메시지를 받을 수 없습니다 (보내기는 가능)');

  step(5, '왕복(ping/pong) + presence');
  const rtt = await Promise.race([
    new Promise(res => { const poll = setInterval(() => { if (session.rtt != null) { clearInterval(poll); res(session.rtt); } }, 50); setTimeout(() => { clearInterval(poll); res(null); }, 6000); }),
    finished.then(() => null),
  ]);
  const until = Date.now() + 3000;
  while (presence === null && session.effectiveCaps.has('presence') && Date.now() < until && session.state !== 'closed') await new Promise(r => setTimeout(r, 50));
  session.close('test-done');
  h.kill();
  await Promise.race([h.exited, new Promise(r => setTimeout(r, 2000))]);
  if (rtt == null) return bad('ping 응답 없음');
  ok(`왕복 ${rtt}ms · 원격 void 인스턴스 ${presence ? presence.length : '?'}개`);
  out('모든 단계 통과 ✓');
  return true;
}

// ── commands ─────────────────────────────────────────────────────────────────────────────────

async function cli(rest, io = {}) {
  const out = io.out || (m => console.log(m));
  const ensureDaemon = io.ensureDaemon || (() => { try { require('../voidDaemon').ensureDaemonRunning(); } catch {} });
  const askYesNo = io.askYesNo || (async q => { const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout }); const a = await new Promise(r => rl.question(q, r)); rl.close(); return /^y(es)?$/i.test(a.trim()); });
  const args = [...rest];
  const sub = (args.shift() || 'list').toLowerCase();
  const fail = m => { out(m); process.exitCode = 1; };
  const needLink = name => { const l = name && state.findLink(name); if (!l) { fail(name ? `알 수 없는 링크 '${name}' (void link list)` : `사용법: void link ${sub} <이름>`); return null; } return l; };

  switch (sub) {
    case 'add': {
      const port = takeFlag(args, '--port');
      const rv = takeFlag(args, '--remote-void');
      const [name, target, ...extra] = args;
      if (!name || !target || extra.length || port === null || rv === null) return fail('사용법: void link add <이름> <ssh대상> [--port N] [--remote-void <경로>]');
      if (!P.NAME_RE.test(name)) return fail(`이름은 영문/숫자/._- (최대 32자, 영문/숫자로 시작) 여야 합니다: ${name}`);
      const t = ssh.parseTarget(target);
      if (!t.ok) return fail(t.error);
      const portN = port === undefined ? null : Number(port);
      if (portN !== null && !(Number.isInteger(portN) && portN >= 1 && portN <= 65535)) return fail(`--port 가 올바르지 않습니다: ${port}`);
      const rvv = ssh.validateRemoteVoid(rv === undefined ? null : rv);
      if (!rvv.ok) return fail(rvv.error);
      const links = state.loadLinks();
      if (links.some(l => l.name === name)) return fail(`이미 있는 링크 이름입니다: ${name}`);
      const dup = links.find(l => l.target === target && (l.port || null) === portN);
      links.push({ name, target, port: portN, remoteVoid: rv === undefined ? null : rvv.value, enabled: true, peerId: null, peerName: null, addedAt: Date.now() });
      state.saveLinks(links);
      out(`✓ 링크 '${name}' 등록 (${target}${portN ? ' -p ' + portN : ''}) — 데몬이 켜져 있으면 곧 연결을 시도합니다`);
      if (dup) out(`  ⚠ '${dup.name}' 과 같은 대상입니다. 같은 상대로의 중복 연결은 하나만 유지됩니다`);
      out(`  다음: void link test ${name}   (연결이 안 되면 단계별 원인과 해결법을 보여줍니다)`);
      ensureDaemon();
      return;
    }
    case 'list': case 'ls': listLines().forEach(l => out(l)); return;
    case 'status': statusLines().forEach(l => out(l)); return;
    case 'peers': peerLines().forEach(l => out(l)); return;
    case 'test': { const l = needLink(args[0]); if (!l) return; const okk = await runTest(l, out); if (!okk) process.exitCode = 1; return; }
    case 'connect': { const l = needLink(args[0]); if (!l) return; state.updateLink(l.name, { enabled: true }); state.kick(l.name); ensureDaemon(); out(`✓ '${l.name}' 켜짐 — 데몬이 연결합니다 (void link status)`); return; }
    case 'disconnect': { const l = needLink(args[0]); if (!l) return; state.updateLink(l.name, { enabled: false }); out(`✓ '${l.name}' 꺼짐 — 데몬이 곧 연결을 끊습니다 (설정/큐는 유지)`); return; }
    case 'rm': case 'remove': {
      const yes = args.includes('--yes'); const l = needLink(args.filter(a => a !== '--yes')[0]); if (!l) return;
      const q = queueCounts(l.peerId);
      if (!yes && q.queued && !(await askYesNo(`보내지 못한 메시지 ${q.queued}건이 함께 삭제됩니다. 계속? [y/N] `))) return out('취소');
      state.removeLink(l.name);
      if (l.peerId) { const fs = require('fs'); try { fs.rmSync(require('path').join(state.linkDir(), 'outbox', l.peerId), { recursive: true, force: true }); } catch {} }
      out(`✓ '${l.name}' 삭제`); return;
    }
    case 'send': {
      const [spec, ...words] = args;
      const text = words.join(' ');
      if (!spec || !text.trim()) return fail('사용법: void link send <호스트>/<인스턴스> <내용...>');
      const r = state.sendRemote(spec, text, { fromInstance: 'cli' });
      if (!r.ok) return fail(`✗ ${r.error}`);
      const id = r.entry.id;
      const until = Date.now() + (io.waitMs == null ? 6000 : io.waitMs);
      let o = { state: 'queued' };
      while (Date.now() < until) { o = state.getOutcome(r.peerId, id) || o; if (o.state !== 'queued') break; await new Promise(res => setTimeout(res, 200)); }
      if (o.state === 'delivered') return out(`✓ 전달됨 — ${r.alias}/${r.entry.to} 의 받은 편지함에 저장 확인됨${o.dup ? ' (중복 수신 감지)' : ''}`);
      if (o.state === 'failed') return fail(`✗ 거부됨 (${o.code}): ${o.reason}`);
      const p = state.readPeer(r.peerId);
      if (state.peerIsOnline(p) && p.peerStore === false) return out(`⏳ 대기열에 보관 중 — 연결은 되어 있지만 상대(${r.alias})에 메시지 저장소(better-sqlite3)가 없어 보내지 않았습니다. 아직 전달되지 않았습니다 (id ${id.slice(0, 8)})`);
      out(state.peerIsOnline(p)
        ? `… 전송했지만 아직 수신 확인(ack)을 받지 못했습니다 — 큐에 남아 있으며 연결이 유지되는 동안 계속 시도합니다 (id ${id.slice(0, 8)})`
        : `⏳ 대기열에 저장됨 (상대 오프라인) — 연결되면 전송됩니다. 아직 전달되지 않았습니다 (id ${id.slice(0, 8)})`);
      return;
    }
    default: out(HELP);
  }
}

// ── menu ─────────────────────────────────────────────────────────────────────────────────────

async function linkMenu(ui, c) {
  while (true) {
    const links = state.loadLinks();
    const items = links.map((l, i) => ({ key: String(i + 1), label: l.name, desc: linkStateText(l).slice(0, 70) }));
    items.push({ key: 'n', label: '새 링크 추가', desc: '이름 + ssh 대상' });
    items.push({ key: 's', label: '상태 보기', desc: '데몬/저장소/큐 상세' });
    const sel = await ui.menu('원격 링크 (void link)', items, { back: true });
    if (!sel) return;
    try {
      if (sel.key === 's') { await ui.message(statusLines().join('\n')); continue; }
      if (sel.key === 'n') {
        const name = (await ui.input('링크 이름 (영문/숫자/-/_)') || '').trim();
        const target = name && (await ui.input('ssh 대상 (user@host 또는 ssh config 별칭)') || '').trim();
        if (name && target) { const lines = []; await cli(['add', name, target], { out: m => lines.push(m) }); await ui.message(lines.join('\n')); }
        continue;
      }
      const l = links[Number(sel.key) - 1];
      const act = await ui.menu(l.name, [
        { key: '1', label: l.enabled ? '끄기 (disconnect)' : '켜기 (connect)' },
        { key: '2', label: '삭제', desc: '보내지 못한 메시지도 삭제' },
        { key: '3', label: '진단 안내', desc: `터미널에서: void link test ${l.name}` },
      ], { back: true });
      if (!act) continue;
      const lines = [];
      if (act.key === '1') await cli([l.enabled ? 'disconnect' : 'connect', l.name], { out: m => lines.push(m) });
      else if (act.key === '2') await cli(['rm', l.name, '--yes'], { out: m => lines.push(m) });
      else lines.push(`연결 진단은 터미널에서 실행하세요:\n  void link test ${l.name}`);
      await ui.message(lines.join('\n'));
    } catch (e) { await ui.message(c.warn + e.message + c.RESET); }
  }
}

module.exports = { cli, HELP, linkMenu, statusLines, listLines, peerLines, runTest };
