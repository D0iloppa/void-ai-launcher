'use strict';
// void sync export|import — 서로 다른 PC 사이에서 Claude 로그인 파일을 "한 번만" 전달한다(상주 서버·자동 동기화 아님).
// 양쪽에서 사람이 각각 실행해 일회용 코드로 페어링한다. 전송 보안은 직접 만들지 않고 Node tls 의
// PSK(TLS 1.2 ECDHE-PSK-CHACHA20-POLY1305: 상호 인증 + 전방향 비밀성)에 맡긴다. 코드가 틀리면 핸드셰이크에서 끊겨
// 어떤 정보도 교환되지 않는다. lib/sync.js(세션 폴더 통째 동기화)와는 별개다.
// 로그인 내용은 메모리로만 오가며 디스크에 zip/임시 평문을 남기지 않는다. 확인 단계는 TTY 만 허용한다(--yes 없음).
const os = require('os');
const tls = require('tls');
const crypto = require('crypto');
const { collect, defaultStore, DEFAULT_NOTE, crc32 } = require('./voidExport');
const { checkItems, runImport, ttyIo } = require('./voidImport');

const CIPHER = 'ECDHE-PSK-CHACHA20-POLY1305'; // Node 18/20/22 에서 확인한 유일한 ECDHE-PSK AEAD 암호군
const IDENTITY = 'void-sync-v1';
const LIMITS = { expireMs: 5 * 60e3, sessionMs: 10 * 60e3, handshakeMs: 15e3, dialMs: 5e3, maxFails: 5, frame: 8 << 20 };

const HELP = [
  'void sync — 다른 PC 로 Claude 로그인 파일을 한 번만 전달합니다 (상주 서버·자동 동기화 아님).',
  '',
  '사용법:',
  '  [보내는 PC]  void sync export [프로필...] [--with-default]      포트를 열고 일회용 코드를 표시',
  '  [받는 PC]    void sync import [--with-default] [--force]         코드를 입력(숨김 입력)',
  '',
  '  방화벽/NAT 때문에 반대 방향만 연결되면:',
  '  [받는 PC]    void sync import --listen                           코드를 표시',
  '  [보내는 PC]  void sync export --connect [프로필...]              코드를 입력',
  '',
  '  --host <주소> --port <포트>   직접 지정(SSH 터널 사용 시). 코드를 만드는 쪽은 이 주소/포트로 열고,',
  '                                접속하는 쪽은 코드 안의 후보 대신 이 주소로 접속합니다.',
  '',
  '  --ssh <대상>                  코드를 입력하는 쪽에서 사용. 포트가 막혀 있어도 `ssh <대상>` 이 키로 접속되면',
  '                                그 SSH 터널로 연결합니다(비밀번호 로그인은 안 됨).',
  '',
  '  - 코드는 명령행 인자로 받지 않습니다(셸 기록에 남음). 5분 안에 쓰지 않으면 만료되고, 연결은 1회만 받습니다.',
  '  - 보내는 쪽이 목록을 보고 확인한 뒤에만 내용을 보내고, 받는 쪽도 신규/갱신/건너뜀 목록을 확인한 뒤 반영합니다.',
  '  - 대화형 터미널에서만 동작합니다(파이프/자동 실행 거부). 받는 쪽 규칙은 void import --help 와 같습니다.',
  '',
  DEFAULT_NOTE,
].join('\n');

// ── 페어링 코드: [ver][비밀16][포트2][n]{[len][host]}*[crc4] → base32 ───────
function encodeCode(secret, port, hosts) {
  const parts = [Buffer.from([1]), secret, Buffer.from([port >> 8, port & 255]), Buffer.from([hosts.length])];
  for (const h of hosts) { const b = Buffer.from(h, 'utf8'); parts.push(Buffer.from([b.length]), b); }
  const body = Buffer.concat(parts), c = Buffer.alloc(4); c.writeUInt32BE(crc32(body));
  const { base32Encode } = require('./sync');
  return (base32Encode(Buffer.concat([body, c])).match(/.{1,5}/g) || []).join('-');
}
function decodeCode(text) {
  const flat = String(text).toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  const buf = require('./sync').base32Decode(flat);
  const fail = () => { throw new Error('코드 형식이 올바르지 않습니다.'); };
  if (!buf || buf.length < 24 || buf[0] !== 1) fail();
  const n = buf[19], hosts = []; // [0]=버전 [1..16]=비밀 [17,18]=포트 [19]=후보 수, 이후 후보들
  let p = 20;
  for (let i = 0; i < n; i++) { const l = buf[p++]; if (l === undefined || p + l > buf.length - 4 || !l) fail(); hosts.push(buf.subarray(p, p + l).toString('utf8')); p += l; }
  const body = buf.subarray(0, p);
  if (buf.length < p + 4 || buf.readUInt32BE(p) !== crc32(body)) fail(); // 오타 감지(보안과 무관)
  return { secret: Buffer.from(buf.subarray(1, 17)), port: (buf[17] << 8) | buf[18], hosts };
}
const pskOf = (secret) => Buffer.from(crypto.hkdfSync('sha256', secret, Buffer.alloc(0), 'void-sync-psk-v1', 32));
const tlsBase = { ciphers: CIPHER, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ecdhCurve: 'X25519:prime256v1' };

function candidateHosts() {
  const sync = require('./sync');
  const v4 = sync.listInterfaces().filter(i => i.family === 'IPv4').map(i => i.address);
  const best = sync.pickAutoInterface(sync.listInterfaces().filter(i => i.family === 'IPv4'));
  const list = [...new Set([best && best.address, ...v4].filter(Boolean))].slice(0, 5); // WSL/도커/VPN 이 섞여도 접속 쪽이 모두 시도
  return list.length ? list : ['127.0.0.1'];
}

// ── 연결 ───────────────────────────────────────────────────
// 코드를 만드는 쪽: 인증된 연결 1개만 받는다. 반환 {code, port, accepted:Promise<socket>, close()}
function startListener({ host, port = 0, expireMs = LIMITS.expireMs, maxFails = LIMITS.maxFails } = {}) {
  const secret = crypto.randomBytes(16), psk = pskOf(secret);
  const conns = new Set();
  let fails = 0, settled = false, timer, resolve, reject;
  const accepted = new Promise((a, b) => { resolve = a; reject = b; });
  const end = (err, sock) => {
    if (settled) return; settled = true; clearTimeout(timer);
    for (const c of conns) if (!sock || c.remotePort !== sock.remotePort || c.remoteAddress !== sock.remoteAddress) c.destroy(); // 이긴 연결의 원시 소켓은 TLS 소켓과 포트로 식별
    server.close();
    err ? reject(err) : resolve(sock);
  };
  const server = tls.createServer({ ...tlsBase, handshakeTimeout: LIMITS.handshakeMs,
    pskCallback: (...a) => { const id = a.find(x => typeof x === 'string'); return id === IDENTITY ? psk : null; } });
  server.on('connection', (s) => { conns.add(s); s.on('close', () => conns.delete(s)); s.on('error', () => {}); });
  server.on('tlsClientError', () => { if (++fails >= maxFails) end(new Error('인증 실패가 너무 많아 대기를 중단했습니다.')); });
  server.on('secureConnection', (s) => { if (settled) return s.destroy(); s.on('error', () => {}); end(null, s); });
  server.on('error', (e) => end(new Error('포트를 열지 못했습니다: ' + (e.code || e.message))));
  return new Promise((ok, no) => {
    server.once('error', no);
    server.listen(port, host || '0.0.0.0', () => {
      server.removeListener('error', no);
      const p = server.address().port;
      timer = setTimeout(() => end(new Error('코드가 만료되었습니다(5분). 다시 실행하세요.')), expireMs);
      ok({ code: encodeCode(secret, p, host ? [host] : candidateHosts()), port: p, accepted, close: () => end(new Error('취소됨')) });
    });
  });
}

// 접속하는 쪽: 후보 주소를 동시에 시도해 먼저 인증된 연결을 쓴다. 틀린 코드/도달 불가는 구분하지 않고 같은 오류.
function dial(codeText, { host, port } = {}) {
  const c = decodeCode(codeText), psk = pskOf(c.secret);
  const hosts = host ? [host] : c.hosts, p = port || c.port;
  return new Promise((resolve, reject) => {
    let left = hosts.length, won = false; const socks = [];
    for (const h of hosts) {
      const s = tls.connect({ ...tlsBase, host: h, port: p, checkServerIdentity: () => undefined,
        pskCallback: () => ({ identity: IDENTITY, psk }) });
      socks.push(s);
      const t = setTimeout(() => s.destroy(), LIMITS.dialMs);
      s.on('secureConnect', () => { clearTimeout(t); if (won) return s.destroy(); won = true; socks.forEach(x => x !== s && x.destroy()); resolve(s); });
      s.on('error', () => {});
      s.on('close', () => { clearTimeout(t); if (!won && --left === 0) reject(new Error('연결하지 못했습니다. 코드가 틀렸거나 상대에 닿을 수 없습니다(방화벽/NAT면 --ssh <대상> 이나 반대 방향을 써 보세요).')); });
    }
  });
}

// 포트가 막힌 PC 사이: lib/sync.js 의 `ssh -L` 터널을 열고 그 안으로 dial 한다. 반환 {sock, stop}
async function dialSsh(codeText, target, tunnelOpts) {
  const sync = require('./sync');
  const t = sync.parseSshTarget(target);
  if (!t) throw new Error('--ssh 대상 형식이 올바르지 않습니다 (예: 이름, user@host, user@host:2222).');
  const { port } = decodeCode(codeText), localPort = await sync.getFreeLocalPort();
  const tunnel = sync.spawnSshTunnel(sync.buildSshForwardArgs({ target: t.user ? `${t.user}@${t.host}` : t.host, sshPort: t.port, localPort, remotePort: port }), null, tunnelOpts);
  const bye = () => tunnel.stop();
  process.once('exit', bye);
  const stop = () => { process.removeListener('exit', bye); bye(); };
  try {
    const ready = await sync.waitForTunnelReady(tunnel, localPort);
    if (!ready.ok) throw new Error('SSH 터널을 열지 못했습니다. `ssh ' + target + '` 이 비밀번호 없이(키로) 되는지 확인하세요.');
    return { sock: await dial(codeText, { host: '127.0.0.1', port: localPort }), stop };
  } catch (e) { stop(); throw e; }
}

// 길이(4B)+JSON 프레임. 크기 상한 초과/끊김이면 이후 recv 는 실패한다.
class Chan {
  constructor(sock) {
    this.sock = sock; this.buf = Buffer.alloc(0); this.q = []; this.w = []; this.err = null;
    sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.pump(); });
    sock.on('error', () => this.fail('연결 오류'));
    sock.on('close', () => this.fail('상대가 연결을 끊었습니다'));
    this.closed = new Promise(r => { this.onClosed = r; });
  }
  get dead() { return !!this.err; }
  fail(m) { if (this.err) return; this.err = new Error(m); this.onClosed(); this.sock.destroy(); this.w.splice(0).forEach(w => w.rej(this.err)); }
  pump() {
    for (;;) {
      if (this.buf.length < 4) return;
      const n = this.buf.readUInt32BE(0);
      if (n > LIMITS.frame) return this.fail('메시지가 너무 큼');
      if (this.buf.length < 4 + n) return;
      let m; try { m = JSON.parse(this.buf.subarray(4, 4 + n).toString('utf8')); } catch { return this.fail('메시지 형식 오류'); }
      this.buf = this.buf.subarray(4 + n);
      const w = this.w.shift(); w ? w.res(m) : this.q.push(m);
    }
  }
  recv() { if (this.q.length) return Promise.resolve(this.q.shift()); if (this.err) return Promise.reject(this.err); return new Promise((res, rej) => this.w.push({ res, rej })); }
  send(o) {
    if (this.err) return Promise.reject(this.err);
    const b = Buffer.from(JSON.stringify(o)), h = Buffer.alloc(4); h.writeUInt32BE(b.length);
    return new Promise((res, rej) => this.sock.write(Buffer.concat([h, b]), (e) => e ? rej(new Error('전송 실패')) : res()));
  }
}

// 상대가 끊기면 대기 중인 확인 입력을 포기하고 false 를 돌려준다.
function guardedIo(io, chan) {
  return { ...io, confirm: async (q) => { const r = await Promise.race([io.confirm(q), chan.closed.then(() => false)]); if (chan.dead) { io.cancel && io.cancel(); return false; } return r; } };
}

async function hello(chan, role) {
  await chan.send({ t: 'hello', v: 1, role });
  const h = await chan.recv();
  if (!h || h.t !== 'hello' || h.v !== 1 || h.role === role) throw new Error('상대와 방향/버전이 맞지 않습니다(한쪽은 export, 다른 쪽은 import 여야 합니다).');
}

async function sendSide(chan, { items, io, log, peer }) {
  await hello(chan, 'export');
  log(`연결됨${peer ? ' (' + peer + ')' : ''}. 보낼 프로필 ${items.length}개:`);
  for (const i of items) log(`  - ${i.default ? '(기본 로그인)' : i.name}`);
  const g = guardedIo(io, chan);
  if (!(await g.confirm('위 프로필의 로그인 내용을 상대에게 보냅니다. 계속? [y/N] '))) {
    if (!chan.dead) await chan.send({ t: 'abort' }).catch(() => {});
    throw new Error(chan.dead ? '상대가 연결을 끊어 보내지 않았습니다.' : '취소했습니다. 아무것도 보내지 않았습니다.');
  }
  await chan.send({ t: 'profiles', items: items.map(i => ({ name: i.name, default: i.default, data: i.data.toString('base64') })) });
  let r;
  try { r = await chan.recv(); } catch { throw new Error('전송은 마쳤지만 상대의 결과를 받지 못했습니다. 받는 쪽 화면에서 결과를 확인하세요.'); }
  if (!r || r.t !== 'result' || !Array.isArray(r.results)) throw new Error('상대의 응답 형식이 올바르지 않습니다.');
  if (r.error) throw new Error('받는 쪽 오류: ' + String(r.error).slice(0, 100));
  log('받는 쪽 결과:');
  const KO = { created: '신규', updated: '갱신', skipped: '건너뜀', failed: '실패', declined: '취소' };
  for (const x of r.results) log(`  ${KO[x.status] || String(x.status).slice(0, 12)}  ${String(x.label).slice(0, 80)}${x.reason ? ' — ' + String(x.reason).slice(0, 120) : ''}`);
  log('경고: ' + DEFAULT_NOTE);
}

async function receiveSide(chan, { io, log, store, withDefault, force }) {
  await hello(chan, 'import');
  const m = await chan.recv();
  if (m && m.t === 'abort') { log('상대가 전송을 취소했습니다.'); return; }
  let items;
  try {
    if (!m || m.t !== 'profiles' || !Array.isArray(m.items)) throw new Error('x');
    items = checkItems(m.items.map(i => {
      if (!i || typeof i.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(i.data)) throw new Error('x');
      return { name: i.name, default: i.default === true, data: Buffer.from(i.data, 'base64') };
    }));
  } catch {
    await chan.send({ t: 'result', results: [], error: '받은 데이터 형식이 올바르지 않음' }).catch(() => {});
    throw new Error('받은 데이터 형식이 올바르지 않아 아무것도 쓰지 않았습니다.');
  }
  const res = await runImport(items, { store, io: guardedIo(io, chan), log, withDefault, force });
  if (chan.dead) { log('연결이 끊겨 결과를 보내지 못했습니다.'); return; }
  await chan.send({ t: 'result', results: res.map(({ label, status, reason }) => ({ label, status, reason })) }).catch(() => {});
}

function parseFlags(rest, allowed) {
  const f = {}, pos = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const [k, v] = a.split(/=(.*)/s);
    if (!allowed.includes(k)) throw new Error(`알 수 없는 옵션: ${k} (void sync --help)`);
    if (k === '--host' || k === '--port' || k === '--ssh') { const val = v ?? rest[++i]; if (!val || val.startsWith('--')) throw new Error(`${k} 값이 필요합니다.`); f[k.slice(2)] = val; }
    else f[k.slice(2).replace(/-(\w)/g, (_, c) => c.toUpperCase())] = true;
  }
  if (f.port !== undefined) { const n = Number(f.port); if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('--port 는 1~65535 정수여야 합니다.'); f.port = n; }
  return { f, pos };
}

async function cli(rest, opts = {}) {
  const log = opts.log || console.log;
  const [sub, ...args] = rest;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h' || args.includes('--help') || args.includes('-h')) { log(HELP); return 0; }
  const store = opts.store || defaultStore();
  const isExp = sub === 'export';
  if (!isExp && sub !== 'import') throw new Error('사용법: void sync <export|import> (void sync --help)');
  const { f, pos } = parseFlags(args, isExp ? ['--connect', '--with-default', '--host', '--port', '--ssh'] : ['--listen', '--with-default', '--force', '--host', '--port', '--ssh']);
  if (!isExp && pos.length) throw new Error('void sync import 는 인자를 받지 않습니다(코드는 실행 후 숨김 입력으로 넣습니다).');
  const io = opts.io || ttyIo(); // 비대화형이면 여기서 거부 — 네트워크를 열기 전에
  const listener = isExp ? !f.connect : !!f.listen;
  if (f.ssh && (listener || f.host || f.port)) throw new Error('--ssh 는 코드를 입력하는 쪽에서만, --host/--port 없이 씁니다' + (isExp ? ' (void sync export --connect --ssh <대상>).' : '.'));

  let items;
  if (isExp) {
    const c = collect(pos, { withDefault: !!f.withDefault, store });
    for (const [n, why] of c.skipped) log(`건너뜀: ${n} — ${why}`);
    if (c.defaultExcluded) log('제외됨: 기본 로그인(~/.claude) — 포함하려면 --with-default');
    if (!c.items.length) throw new Error('보낼 로그인 파일이 없습니다.');
    items = c.items;
  }

  let sock, srv, tunnel;
  const timers = [];
  try {
    if (listener) {
      srv = await (opts.listen || startListener)({ host: f.host, port: f.port, ...(opts.listenOpts || {}) });
      srv.accepted.catch(() => {});
      log(`일회용 코드(5분 유효, 1회 연결): ${srv.code}`);
      log(isExp ? '다른 PC 에서 `void sync import` 를 실행하고 이 코드를 입력하세요.' : '다른 PC 에서 `void sync export --connect` 를 실행하고 이 코드를 입력하세요.');
      log('대기 중… (Ctrl-C 로 취소)');
      sock = await srv.accepted;
    } else {
      const code = await io.askSecret('코드 입력(화면에 표시되지 않음): ');
      if (f.ssh) { tunnel = await dialSsh(code, f.ssh, opts.tunnelOpts); sock = tunnel.sock; }
      else sock = await dial(code, { host: f.host, port: f.port });
    }
    timers.push(setTimeout(() => sock.destroy(), LIMITS.sessionMs));
    const chan = new Chan(sock);
    const peer = listener ? (sock.remoteAddress || '').replace(/^::ffff:/, '') : (f.ssh || f.host || '');
    if (isExp) await sendSide(chan, { items, io, log, peer });
    else await receiveSide(chan, { io, log, store, withDefault: !!f.withDefault, force: !!f.force });
  } finally {
    timers.forEach(clearTimeout);
    if (srv) srv.close();
    if (sock) sock.destroy();
    if (tunnel) tunnel.stop();
    io.cancel && io.cancel();
  }
  return 0;
}

module.exports = { cli, startListener, dial, dialSsh, encodeCode, decodeCode, Chan, sendSide, receiveSide, CIPHER, LIMITS, HELP };
