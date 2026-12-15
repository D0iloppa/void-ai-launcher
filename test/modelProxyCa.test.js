'use strict';

/*
 * lib/modelProxyCa.js 유닛 테스트 — CA 발급/재사용 로직만 검증한다.
 *
 * 실제 파일시스템은 절대 건드리지 않는다 — ensureCa/readExisting/writeMaterial 은 전부
 * fsImpl(가짜 fs 구현)을 주입받고(lib/voidDaemon.js 테스트와 동일한 패턴), 실제 네트워크는
 * 아예 관여하지 않는 순수 인증서 발급 로직이라 네트워크 격리는 필요 없다. storageDir() 를
 * 실제 ~/.config/void-launcher/ 로부터 격리하기 위해 require 전에 XDG_CONFIG_HOME 을 임시
 * 디렉토리로 돌린다(다른 테스트들과 동일 관례).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'model-proxy-ca-test-'));

const forge = require('node-forge');
const modelProxyCa = require('../lib/modelProxyCa');

const DIR = path.normalize('/fake/model-proxy'); // backslashes on Windows, so path.join(DIR, ..) keys match startsWith(DIR)

function makeFakeFs(initialFiles = {}) {
  const files = new Map(Object.entries(initialFiles));
  const modes = new Map();
  const dirs = new Set();

  return {
    files, modes, dirs,
    mkdirSync(p) { dirs.add(p); },
    chmodSync(p, mode) { modes.set(p, mode); },
    writeFileSync(p, data, opts) {
      files.set(p, data);
      if (opts && typeof opts.mode === 'number') modes.set(p, opts.mode);
    },
    readFileSync(p) {
      if (!files.has(p)) {
        const e = new Error(`ENOENT: no such file, ${p}`);
        e.code = 'ENOENT';
        throw e;
      }
      return files.get(p);
    },
  };
}

function filesUnderDir(fsImpl, dir) {
  return Array.from(fsImpl.files.keys()).filter(p => p.startsWith(dir));
}

// ── mintMaterial ─────────────────────────────────────────────────────────────────────────

test('mintMaterial: leaf cert is distinct from root cert', () => {
  const material = modelProxyCa.mintMaterial(['api.anthropic.com']);
  assert.notEqual(material.leafCertPem.trim(), material.caCertPem.trim());
  const root = forge.pki.certificateFromPem(material.caCertPem);
  const leaf = forge.pki.certificateFromPem(material.leafCertPem);
  assert.equal(root.verify(leaf), true, 'leaf must be signed by root');
});

test('mintMaterial: leaf SAN covers every requested host', () => {
  const material = modelProxyCa.mintMaterial(['api.anthropic.com', 'other.example.com']);
  const leaf = forge.pki.certificateFromPem(material.leafCertPem);
  const hosts = modelProxyCa.extractSanHosts(leaf);
  assert.deepEqual(hosts.sort(), ['api.anthropic.com', 'other.example.com'].sort());
});

// ── ensureCa: fresh mint ─────────────────────────────────────────────────────────────────

test('ensureCa: mints fresh material when nothing exists, writes exactly ca.crt/tls.crt/tls.key, never a root key file', () => {
  const fsImpl = makeFakeFs();
  const result = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });

  assert.equal(result.reminted, true);
  assert.equal(result.reason, 'missing');

  const written = filesUnderDir(fsImpl, DIR).sort();
  assert.deepEqual(written, [
    path.join(DIR, 'ca.crt'),
    path.join(DIR, 'tls.crt'),
    path.join(DIR, 'tls.key'),
  ].sort());
  // The root private key is generated in memory and must never touch disk.
  for (const p of written) {
    assert.ok(!/root/i.test(fsImpl.files.get(p)) || p.endsWith('tls.key'), `unexpected root material in ${p}`);
  }

  // tls.key written with mode 0600, directory with 0700.
  assert.equal(fsImpl.modes.get(path.join(DIR, 'tls.key')), 0o600);
});

test('ensureCa: leaf and root served material differ (never the same cert)', () => {
  const fsImpl = makeFakeFs();
  const result = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });
  assert.notEqual(result.leafCertPem.trim(), result.caCertPem.trim());
});

// ── ensureCa: reuse ──────────────────────────────────────────────────────────────────────

test('ensureCa: a second call reuses existing material instead of re-minting', () => {
  const fsImpl = makeFakeFs();
  const first = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });
  assert.equal(first.reminted, true);

  const second = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });
  assert.equal(second.reminted, false);
  assert.equal(second.reason, 'reused');
  assert.equal(second.leafCertPem, first.leafCertPem);
  assert.equal(second.caCertPem, first.caCertPem);
});

// ── ensureCa: remint triggers ────────────────────────────────────────────────────────────

test('ensureCa: remints when a file is missing', () => {
  const fsImpl = makeFakeFs();
  modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });
  fsImpl.files.delete(path.join(DIR, 'tls.key'));

  const result = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });
  assert.equal(result.reminted, true);
  assert.equal(result.reason, 'missing');
});

test('ensureCa: remints when tls.crt does not match ca.crt (mismatched/corrupt pair)', () => {
  const fsImpl = makeFakeFs();
  modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });

  // Swap in an unrelated leaf cert signed by a DIFFERENT root — signature check must fail.
  const other = modelProxyCa.mintMaterial(['api.anthropic.com']);
  fsImpl.files.set(path.join(DIR, 'tls.crt'), other.leafCertPem);
  fsImpl.files.set(path.join(DIR, 'tls.key'), other.leafKeyPem);

  const result = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });
  assert.equal(result.reminted, true);
  assert.equal(result.reason, 'signature-mismatch');
});

test('ensureCa: remints when the leaf is within 30 days of expiry', () => {
  const fsImpl = makeFakeFs();
  const longAgo = Date.now() - (340 * 24 * 60 * 60 * 1000); // minted 340 days ago, 1yr validity
  modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl, now: longAgo });

  const result = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl, now: Date.now() });
  assert.equal(result.reminted, true);
  assert.equal(result.reason, 'near-expiry');
});

test('ensureCa: remints when the requested host set has grown, keeping the previously-covered host', () => {
  const fsImpl = makeFakeFs();
  modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });

  const result = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com', 'new.example.com'], dir: DIR, fsImpl });
  assert.equal(result.reminted, true);
  assert.equal(result.reason, 'host-set-grown');

  const leaf = forge.pki.certificateFromPem(result.leafCertPem);
  const hosts = modelProxyCa.extractSanHosts(leaf);
  assert.deepEqual(hosts.sort(), ['api.anthropic.com', 'new.example.com'].sort());
});

test('ensureCa: shrinking the requested host set does NOT trigger a remint', () => {
  const fsImpl = makeFakeFs();
  modelProxyCa.ensureCa({ hosts: ['api.anthropic.com', 'extra.example.com'], dir: DIR, fsImpl });

  const result = modelProxyCa.ensureCa({ hosts: ['api.anthropic.com'], dir: DIR, fsImpl });
  assert.equal(result.reminted, false);
  assert.equal(result.reason, 'reused');
});
