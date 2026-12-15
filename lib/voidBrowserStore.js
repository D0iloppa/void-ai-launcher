'use strict';

// void browser 프로필 저장소 — 프로필은 저장 시 AES-256-GCM 암호화 아카이브(profile.vbx)로만 존재한다.
// 호출자(voidBrowser.js)는 이 파일의 prepare/finalize/init/importPlain/removeData 만 안다.
//
//  • 키: 마스터 패스프레이즈 1개(프로세스 메모리에만, 디스크 캐시 없음) + 프로필별 랜덤 salt 로
//        scrypt(N=2^15,r=8,p=1) → 프로필별 32바이트 키. meta.json 에는 salt/파라미터/검증자(verifier =
//        HMAC(key,'void-browser-verifier'))만 저장 — 키/패스프레이즈는 저장하지 않는다.
//  • 아카이브: [VBX1][iv 12][tag 16][ciphertext] , plaintext = gzip(자체 포맷: 매니페스트+파일들),
//        AAD = 'VBX1|<name>' (다른 프로필 아카이브로 바꿔치기 방지). 변조/오답은 GCM 인증 실패로 거부.
//  • start: 아카이브를 런타임 디렉터리(0700, Linux/WSL=/dev/shm=RAM, mac/win=OS temp=디스크!)에 복호화.
//  • stop : 런타임 디렉터리를 다시 아카이브 → tmp 에 쓰고 검증(복호화 후 해시 비교) → rename 으로 교체
//        (직전본은 .prev 로 1개 보관) → 그 다음에야 평문 디렉터리 삭제. 실패하면 평문을 지우지 않는다(데이터 보호).
//  • 캐시류(Cache/Code Cache/GPUCache …)는 아카이브에서 제외 — 로그인/쿠키/localStorage 와 무관하고 용량만 키운다.
// ponytail: 아카이브 전체를 메모리에서 처리(수백 MB 미만 전제). 더 커지면 스트리밍 포맷으로.
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');
const { storageDir } = require('./storage');

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const MAGIC = Buffer.from('VBX1');
const SKIP_DIRS = new Set(['Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'GraphiteDawnCache', 'DawnGraphiteCache',
  'DawnWebGPUCache', 'ShaderCache', 'Crashpad', 'component_crx_cache', 'extensions_crx_cache']);
const SKIP_FILE = /^(Singleton(Lock|Cookie|Socket)|lockfile)$/;

let _pass = null; // 마스터 패스프레이즈 — 메모리 전용
const isUnlocked = () => _pass !== null;
const lock = () => { _pass = null; };

const rootDir = (root) => root || path.join(storageDir(), 'browsers');
const profDir = (root, name) => {
  if (!NAME_RE.test(name || '')) throw new Error(`잘못된 프로필 이름: ${name} (영문/숫자/-/_, 최대 32자)`);
  return path.join(rootDir(root), name);
};
const archivePath = (root, name) => path.join(profDir(root, name), 'profile.vbx');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const writeJson = (f, v) => fs.writeFileSync(f, JSON.stringify(v, null, 2), { mode: 0o600 });
const readMeta = (root, name) => readJson(path.join(profDir(root, name), 'meta.json'));
const writeMeta = (root, name, m) => writeJson(path.join(profDir(root, name), 'meta.json'), m);

const deriveKey = (pass, k) => crypto.scryptSync(pass, Buffer.from(k.salt, 'base64'), 32, { N: k.N, r: k.r, p: k.p, maxmem: 128 * k.N * k.r * 2 });
const verifierOf = (key) => crypto.createHmac('sha256', key).update('void-browser-verifier').digest('base64');
const newKdf = () => ({ alg: 'scrypt', N: 1 << 15, r: 8, p: 1, salt: crypto.randomBytes(16).toString('base64') });

function keyFor(root, name) {
  if (!isUnlocked()) throw new Error('잠겨 있습니다 — 패스프레이즈가 필요합니다.');
  const m = readMeta(root, name);
  if (!m || !m.kdf) throw new Error(`없는 프로필: ${name}`);
  const key = deriveKey(_pass, m.kdf);
  if (verifierOf(key) !== m.verifier) throw new Error(`패스프레이즈가 이 프로필(${name})의 것과 다릅니다.`);
  return key;
}

// 기존 프로필이 있으면 첫 프로필의 verifier 로 패스프레이즈를 검증한다. 없으면(첫 사용) 그대로 채택.
function unlock(root, pass) {
  if (!pass || pass.length < 8) throw new Error('패스프레이즈는 8자 이상이어야 합니다.');
  const first = listNames(root)[0];
  if (first) {
    const m = readMeta(root, first);
    if (verifierOf(deriveKey(pass, m.kdf)) !== m.verifier) throw new Error('패스프레이즈가 틀렸습니다.');
  }
  _pass = pass;
}

function listNames(root) {
  try {
    return fs.readdirSync(rootDir(root), { withFileTypes: true })
      .filter(d => d.isDirectory() && NAME_RE.test(d.name)).map(d => d.name).sort();
  } catch { return []; }
}

// ── 아카이브 포맷 ──────────────────────────────────────────────────────────────
function pack(dir) {
  const man = [], bufs = [];
  (function walk(rel) {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${e.name}` : e.name, abs = path.join(dir, p);
      if (e.isDirectory()) { if (SKIP_DIRS.has(e.name)) continue; man.push({ p, t: 'd' }); walk(p); }
      else if (e.isFile() && !SKIP_FILE.test(e.name)) { // 심볼릭 링크/소켓은 제외(Singleton* 등 재생성됨)
        const b = fs.readFileSync(abs); man.push({ p, t: 'f', m: fs.statSync(abs).mode & 0o777, n: b.length }); bufs.push(b);
      }
    }
  })('');
  const mj = Buffer.from(JSON.stringify(man)), len = Buffer.alloc(4); len.writeUInt32BE(mj.length);
  return Buffer.concat([len, mj, ...bufs]);
}

function unpack(buf, dir) {
  const ml = buf.readUInt32BE(0), man = JSON.parse(buf.subarray(4, 4 + ml).toString());
  let off = 4 + ml;
  const base = path.resolve(dir);
  for (const e of man) {
    const target = path.resolve(base, e.p);
    if (!target.startsWith(base + path.sep)) throw new Error('아카이브 경로가 올바르지 않습니다.');
    if (e.t === 'd') { fs.mkdirSync(target, { recursive: true, mode: 0o700 }); continue; }
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, buf.subarray(off, off + e.n), { mode: e.m & 0o600 || 0o600 });
    off += e.n;
  }
}

function seal(plain, key, name) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`VBX1|${name}`));
  const ct = Buffer.concat([c.update(zlib.gzipSync(plain)), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), ct]);
}

function open(buf, key, name) {
  try {
    if (buf.length < 32 || !buf.subarray(0, 4).equals(MAGIC)) throw new Error('magic');
    const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(4, 16));
    d.setAAD(Buffer.from(`VBX1|${name}`)); d.setAuthTag(buf.subarray(16, 32));
    return zlib.gunzipSync(Buffer.concat([d.update(buf.subarray(32)), d.final()]));
  } catch { throw new Error(`아카이브가 손상되었거나 변조되었습니다 (${name}).`); }
}

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

// tmp 에 쓰고 → 다시 읽어 복호화/해시 검증 → rename 교체 (직전본은 .prev 보관).
function writeArchive(root, name, plain) {
  const key = keyFor(root, name), file = archivePath(root, name), tmp = file + '.tmp';
  fs.writeFileSync(tmp, seal(plain, key, name), { mode: 0o600 });
  if (sha(open(fs.readFileSync(tmp), key, name)) !== sha(plain)) { fs.rmSync(tmp, { force: true }); throw new Error('아카이브 검증 실패'); }
  if (fs.existsSync(file)) fs.renameSync(file, file + '.prev');
  fs.renameSync(tmp, file);
}

// ── 호출자용 API ───────────────────────────────────────────────────────────────
function runBase(env = process.env) {
  if (env.VOID_BROWSER_RUN_BASE) return env.VOID_BROWSER_RUN_BASE;
  if (process.platform === 'linux') for (const d of ['/dev/shm', env.XDG_RUNTIME_DIR]) { // RAM 기반 우선
    try { if (d) { fs.accessSync(d, fs.constants.W_OK); return d; } } catch {}
  }
  return os.tmpdir(); // mac/win: 디스크 — 평문이 디스크에 잠깐 존재함(삭제 후에도 SSD 잔존 가능)
}

// 새 프로필: 디렉터리(0700) + kdf/verifier + 빈 아카이브. 마스터 패스프레이즈가 풀려 있어야 한다.
function init(root, name, meta = {}) {
  if (!isUnlocked()) throw new Error('잠겨 있습니다 — 패스프레이즈가 필요합니다.');
  const dir = profDir(root, name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  const kdf = newKdf();
  writeMeta(root, name, { ...meta, kdf, verifier: verifierOf(deriveKey(_pass, kdf)) });
  writeArchive(root, name, emptyDir());
}
function emptyDir() { // 빈 트리 — pack 이 읽을 임시 빈 디렉터리
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vb-empty-'));
  try { return pack(d); } finally { fs.rmSync(d, { recursive: true, force: true }); }
}

// start 직전: 0700 런타임 dir 생성(→ onDir 로 즉시 알림: 크래시 복구용 기록) 후 아카이브 복호화.
function prepare(root, name, onDir) {
  const key = keyFor(root, name);
  const runDir = fs.mkdtempSync(path.join(runBase(), `void-browser-${name}-`));
  fs.chmodSync(runDir, 0o700);
  if (onDir) onDir(runDir);
  try { unpack(open(fs.readFileSync(archivePath(root, name)), key, name), runDir); }
  catch (e) { wipe(runDir); throw e; }
  return runDir;
}

// stop 직후: 재암호화(+검증) 성공 시에만 평문 삭제. 실패하면 throw — 평문은 남겨 데이터 유실을 막는다.
function finalize(root, name, runDir) {
  if (fs.existsSync(runDir)) writeArchive(root, name, pack(runDir));
  wipe(runDir);
}
const wipe = (dir) => fs.rmSync(dir, { recursive: true, force: true });

// 기존 평문 프로필 dir 을 암호화 등록하고 평문을 삭제한다(confirm 필수). Chrome 이 쓰는 중이면 거부.
function importPlain(root, name, srcDir, { confirm } = {}) {
  if (confirm !== true) throw new Error('평문 원본 삭제에는 확인(confirm)이 필요합니다.');
  if (!fs.statSync(srcDir).isDirectory()) throw new Error('디렉터리가 아닙니다.');
  try { const pid = parseInt(String(fs.readlinkSync(path.join(srcDir, 'SingletonLock'))).split('-').pop(), 10);
    if (pid) { process.kill(pid, 0); throw new Error('이 프로필을 쓰는 Chrome 이 실행 중입니다. 먼저 종료하세요.'); } } catch (e) { if (/Chrome/.test(e.message)) throw e; }
  const plain = pack(srcDir);
  init(root, name);
  try { writeArchive(root, name, plain); } catch (e) { removeData(root, name); throw e; }
  wipe(srcDir);
}

// 주인 없는 평문 런타임 dir 을 프로필 옆 별도 아카이브(orphan-<ts>.vbx, profile.vbx 는 건드리지 않음)로 구조한다. 파일 경로 반환.
function saveOrphan(root, name, dir) {
  const key = keyFor(root, name), plain = pack(dir), file = path.join(profDir(root, name), `orphan-${Date.now()}.vbx`);
  fs.writeFileSync(file, seal(plain, key, name), { mode: 0o600 });
  if (sha(open(fs.readFileSync(file), key, name)) !== sha(plain)) { fs.rmSync(file, { force: true }); throw new Error('아카이브 검증 실패'); }
  return file;
}

const removeData = (root, name) => fs.rmSync(profDir(root, name), { recursive: true, force: true });

module.exports = { NAME_RE, rootDir, profDir, readJson, writeJson, readMeta, writeMeta, listNames,
  unlock, lock, isUnlocked, init, prepare, finalize, wipe, saveOrphan, importPlain, removeData, runBase };
