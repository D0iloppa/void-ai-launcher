'use strict';
// void export — 등록된 claude 프로필의 .credentials.json 을 zip 하나(무압축 stored)로 모은다.
// 사람이 치는 CLI 전용: MCP/자동 실행 경로에 노출하지 않는다. 토큰·이메일·파일 내용은 어디에도 출력하지 않는다.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getSessions, resolveSessionConfigDir } = require('./storage');

const HELP = [
  'void export — 프로필별 Claude 로그인 파일(.credentials.json)을 zip 하나로 내보냅니다.',
  '',
  '사용법:',
  '  void export                  등록된 모든 claude 프로필',
  '  void export <프로필>...      지정한 프로필만',
  '  void export --out <경로>     저장 위치 지정 (기본: 홈 폴더 void-credentials-<YYYYMMDD-HHmmss>.zip)',
  '  void export --with-default   등록 안 된 기본 로그인(~/.claude)도 포함 (기본은 제외하고 알리기만)',
  '',
  'zip 안 구조는 <프로필 이름>.credentials.json 과 manifest.json(형식 버전·이름 대응·도구 종류만)이며',
  '로그인 파일 내용은 바이트 그대로입니다. 다른 PC에서는 void import <zip> 으로 불러옵니다.',
  '이미 있는 파일은 덮어쓰지 않고 오류를 냅니다. 저장 위치가 git 저장소 안이면 거부합니다.',
  'zip 은 소유자만 읽을 수 있는 권한(0600)으로 만들어집니다.',
  '',
  '주의: 이 파일만 있으면 해당 계정으로 로그인한 것과 같습니다. 공유하지 말고 다 쓰면 지우세요.',
  '다른 PC에서 같은 로그인을 함께 쓰면 토큰이 갱신되면서 한쪽이 로그아웃될 수 있습니다.',
].join('\n');

const CRED = '.credentials.json';
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

// 경로 문자/Windows 예약문자/.. 를 안전하게 바꾼다. 충돌(대소문자 무시)은 -2, -3 … 으로 구분.
function safeName(name, used) {
  let s = String(name).replace(/[\x00-\x1f\x7f/\\:*?"<>|]/g, '_').replace(/^\.+$/, '_').replace(/\.\./g, '_').replace(/[. ]+$/, '');
  if (!s) s = '_';
  if (RESERVED.test(s)) s = '_' + s;
  let out = s;
  for (let i = 2; used.has(out.toLowerCase()); i++) out = `${s}-${i}`;
  used.add(out.toLowerCase());
  return out;
}

// ponytail: Node 18 에는 zlib.crc32 가 없어 작은 표 방식 CRC 를 쓴다.
const CRC_T = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC_T[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

// entries: [{name: 'a/b', data: Buffer}] → stored zip Buffer. 이름은 UTF-8 플래그(0x0800), 파일 모드 0600.
function buildZip(entries, now = new Date()) {
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = (Math.max(0, now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const locals = [], centrals = [];
  let off = 0;
  for (const { name, data } of entries) {
    const nm = Buffer.from(name, 'utf8'), crc = crc32(data);
    const l = Buffer.alloc(30); // local file header
    l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(20, 4); l.writeUInt16LE(0x0800, 6); l.writeUInt16LE(0, 8);
    l.writeUInt16LE(time, 10); l.writeUInt16LE(date, 12); l.writeUInt32LE(crc, 14);
    l.writeUInt32LE(data.length, 18); l.writeUInt32LE(data.length, 22); l.writeUInt16LE(nm.length, 26);
    const c = Buffer.alloc(46); // central directory header
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE((3 << 8) | 20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8);
    c.writeUInt16LE(0, 10); c.writeUInt16LE(time, 12); c.writeUInt16LE(date, 14); c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(data.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(nm.length, 28);
    c.writeUInt32LE((0o100600 << 16) >>> 0, 38); c.writeUInt32LE(off, 42);
    locals.push(l, nm, data); centrals.push(c, nm);
    off += 30 + nm.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const e = Buffer.alloc(22);
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(entries.length, 8); e.writeUInt16LE(entries.length, 10);
  e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cd, e]);
}

function stamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// 가장 가까운 기존 조상부터 위로 올라가며 .git 이 있으면 그 저장소 경로를 돌려준다.
function gitRootOf(file) {
  let d = path.dirname(path.resolve(file));
  while (!fs.existsSync(d)) { const up = path.dirname(d); if (up === d) return null; d = up; }
  try { d = fs.realpathSync(d); } catch {}
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

function parseArgs(rest) {
  const names = []; let out = null, withDefault = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--out') { out = rest[++i]; if (!out || out.startsWith('--')) throw new Error('사용법: void export --out <경로>'); }
    else if (a.startsWith('--out=')) out = a.slice(6);
    else if (a === '--with-default') withDefault = true;
    else if (a.startsWith('-')) throw new Error(`알 수 없는 옵션: ${a} (void export --help)`);
    else names.push(a);
  }
  return { names, out, withDefault };
}

// 프로필 하나를 담을 수 있는지 판단한다. 내용은 읽기만 하고 판단·출력에 쓰지 않는다.
function readCred(session, platform, store) {
  const dir = session.configDir || store.resolveDir('claude', session.name);
  const file = path.join(dir, CRED);
  try {
    if (!fs.statSync(file).isFile()) return { skip: '파일이 일반 파일이 아님' };
    return { dir, data: fs.readFileSync(file) };
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') return { skip: '읽을 수 없음 (' + (e.code || 'error') + ')' };
  }
  if (session.tokenService && session.tokenAlias) return { skip: '연결 토큰만 사용 (로그인 파일 없음)' };
  if (platform === 'darwin') return { skip: '파일 없음 (macOS 키체인에 저장됐을 수 있음)' };
  return { skip: '파일 없음' };
}

function defaultStore() {
  return { home: os.homedir(), platform: process.platform, sessions: getSessions, save: require('./storage').saveSession, resolveDir: resolveSessionConfigDir };
}

const realOf = (d, platform) => { let r = d; try { r = fs.realpathSync(d); } catch {} return platform === 'win32' ? r.toLowerCase() : r; };

// export/sync 공용: 보낼 프로필 수집. 반환 {items:[{name,default,file,data}], included[], skipped[[이름,이유]], defaultExcluded}
// items[].name 은 원래 프로필 이름(기본 로그인은 null), file 은 zip 안 파일명.
function collect(names, { withDefault = false, store = defaultStore() } = {}) {
  const platform = store.platform;
  const all = store.sessions().filter(s => (s.toolCommand || 'claude') === 'claude');
  const picked = [], skipped = [];
  if (names.length) {
    for (const n of new Set(names)) {
      const s = all.find(x => x.name === n);
      if (s) picked.push(s); else skipped.push([n, '등록되지 않은 claude 프로필']);
    }
  } else picked.push(...all);

  const used = new Set(), seenDirs = new Set(), items = [], included = [];
  for (const s of picked) {
    const r = readCred(s, platform, store);
    if (r.skip) { skipped.push([s.name, r.skip]); continue; }
    const real = realOf(r.dir, platform);
    if (seenDirs.has(real)) { skipped.push([s.name, '같은 폴더를 쓰는 다른 프로필과 중복 (한 번만 담음)']); continue; }
    seenDirs.add(real);
    const base = safeName(s.name, used);
    items.push({ name: s.name, default: false, file: `${base}${CRED}`, data: r.data });
    included.push(base === s.name ? s.name : `${s.name} → ${base}`);
  }

  // 등록 안 된 기본 로그인(~/.claude). 이미 담은 폴더와 같으면 그쪽이 곧 기본 로그인이다.
  let defaultExcluded = false;
  const dd = path.join(store.home, '.claude');
  const dr = readCred({ name: 'default', configDir: dd }, platform, store);
  if (!dr.skip && !seenDirs.has(realOf(dd, platform)) && !all.some(x => x.configDir && realOf(x.configDir, platform) === realOf(dd, platform))) {
    if (withDefault) {
      items.push({ name: null, default: true, file: `${safeName('default', used)}${CRED}`, data: dr.data });
      included.push('(기본 로그인)');
    } else defaultExcluded = true;
  }
  return { items, included, skipped, defaultExcluded };
}

// 형식 버전·파일명↔프로필 이름·도구 종류만 담는다(이메일/토큰/경로/호스트명 없음).
function buildManifest(items) {
  return Buffer.from(JSON.stringify({
    format: 'void-credentials', version: 1, tool: 'claude',
    profiles: items.map(i => i.default ? { file: i.file, name: null, default: true } : { file: i.file, name: i.name }),
  }, null, 2) + '\n');
}
const buildArchive = (items, now) => buildZip([...items.map(i => ({ name: i.file, data: i.data })), { name: 'manifest.json', data: buildManifest(items) }], now);

const DEFAULT_NOTE = '이 로그인을 두 PC에서 함께 쓰면 토큰이 갱신되면서 한쪽이 로그아웃될 수 있습니다.';

function cli(rest, opts = {}) {
  const log = opts.log || console.log;
  if (rest.includes('--help') || rest.includes('-h') || rest[0] === 'help') { log(HELP); return 0; }
  const { names, out, withDefault } = parseArgs(rest);
  const store = opts.store || defaultStore();
  if (opts.platform) store.platform = opts.platform;
  if (opts.home) store.home = opts.home;
  const now = opts.now || new Date();
  const outPath = path.resolve(out || path.join(store.home, `void-credentials-${stamp(now)}.zip`));

  const root = gitRootOf(outPath);
  if (root) throw new Error(`저장 위치가 git 저장소 안입니다 (${root}). 로그인 파일이 커밋될 위험이 있어 거부합니다. --out 으로 저장소 밖 경로를 지정하세요.`);

  const { items, included, skipped, defaultExcluded } = collect(names, { withDefault, store });
  if (defaultExcluded) skipped.push(['(기본 로그인)', '제외됨 — 포함하려면 --with-default']);

  if (!items.length) {
    for (const [n, why] of skipped) log(`건너뜀: ${n} — ${why}`);
    throw new Error('담을 로그인 파일이 없어 zip 을 만들지 않았습니다.');
  }

  const zip = buildArchive(items, now);
  let fd;
  try { fd = fs.openSync(outPath, 'wx', 0o600); } // 배타적 생성 + 처음부터 0600 (EEXIST 면 덮어쓰지 않음)
  catch (e) { throw new Error(e.code === 'EEXIST' ? `이미 있는 파일입니다: ${outPath} (덮어쓰지 않음)` : `저장 실패: ${e.code || e.message}`); }
  try { fs.writeFileSync(fd, zip); fs.closeSync(fd); fd = null; }
  catch (e) { // 우리가 만든 부분 파일만 지운다
    try { if (fd != null) fs.closeSync(fd); } catch {}
    try { fs.unlinkSync(outPath); } catch {}
    throw new Error(`저장 실패: ${e.code || e.message}`);
  }

  log(`포함된 프로필 (${included.length}): ${included.join(', ')}`);
  for (const [n, why] of skipped) log(`건너뜀: ${n} — ${why}`);
  log(`저장 경로: ${outPath}`);
  log('경고: 이 파일만 있으면 해당 계정으로 로그인한 것과 같습니다. 공유하지 말고 다 쓰면 지우세요.');
  log('      ' + DEFAULT_NOTE);
  log('      다른 PC에서는 `void import <zip>` 으로 불러옵니다.');
  return 0;
}

module.exports = { cli, buildZip, buildArchive, buildManifest, collect, defaultStore, safeName, crc32, stamp, HELP, DEFAULT_NOTE, CRED };
