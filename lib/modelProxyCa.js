'use strict';

/*
 * model-proxy CA — mints and persists the local certificate authority used by
 * lib/modelProxy.js to terminate TLS for intercepted hosts (see _spike/model-proxy-poc.js,
 * the proven-working ancestor of this module).
 *
 * ── Key algorithm: RSA-2048, not ECDSA ──────────────────────────────────────────────────────
 * The brief's preference was ECDSA P-256. node-forge (this repo's only CA dependency — see
 * CLAUDE.md's rationale for choosing it over shelling out to `openssl`) has no general EC
 * keypair/cert-signing support: forge.pki only special-cases Ed25519, and X.509 cert signing
 * for a plain EC key is not implemented. RSA-2048 is used instead — verified end-to-end here
 * (sign, verify, and a live node:tls handshake with `authorized: true`) and is still a
 * perfectly ordinary, widely-trusted leaf/CA algorithm for a local dev proxy.
 *
 * ── Root key never touches disk ─────────────────────────────────────────────────────────────
 * The root keypair is generated in memory, used once to sign both ca.crt (the root cert
 * itself, public) and tls.crt (the leaf), and then simply falls out of scope — never
 * written anywhere. Only ca.crt (root cert, public), tls.crt (leaf cert) and tls.key (leaf
 * private key) persist. A leaked tls.key only impersonates the intercepted hosts, not the CA.
 *
 * ── Reuse across restarts ───────────────────────────────────────────────────────────────────
 * ensureCa() reuses existing material unless: a file is missing/unreadable, the leaf/root
 * pair fails to parse or verify against each other (or leaf === root, which must never
 * happen — see _spike/model-proxy-poc.js:106-113's assertNoRootInChain), the leaf is within
 * 30 days of expiry, or the requested host set has grown beyond what the existing leaf's
 * SAN list covers. Shrinking the host set never triggers a remint.
 */

const fs = require('fs');
const path = require('path');
const forge = require('node-forge');
const { storageDir } = require('./storage');

const VALIDITY_DAYS = 365;
const CLOCK_SKEW_MS = 60 * 60 * 1000; // back-date notBefore by 1h
const RENEW_WITHIN_MS = 30 * 24 * 60 * 60 * 1000; // remint within 30 days of expiry
const RSA_BITS = 2048;

function caDir({ dir } = {}) {
  return dir || path.join(storageDir(), 'model-proxy');
}

function filePaths(dir) {
  return {
    caCertPath: path.join(dir, 'ca.crt'),
    leafCertPath: path.join(dir, 'tls.crt'),
    leafKeyPath: path.join(dir, 'tls.key'),
  };
}

function randomSerialHex(fRandom = forge.random) {
  // Leading byte must not have its high bit set, else DER encodes it as negative —
  // OpenSSL/BoringSSL/etc reject or warn on negative serials.
  let hex = forge.util.bytesToHex(fRandom.getBytesSync(16));
  if (parseInt(hex.slice(0, 2), 16) >= 0x80) hex = '00' + hex;
  return hex;
}

function pemsEqual(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.trim() === b.trim();
}

// Extract dNSName (type 2) subjectAltName entries from a parsed forge certificate.
function extractSanHosts(cert) {
  const ext = cert.getExtension('subjectAltName');
  if (!ext || !Array.isArray(ext.altNames)) return [];
  return ext.altNames.filter((n) => n.type === 2).map((n) => n.value);
}

function hostSetCovered(existingHosts, requestedHosts) {
  const have = new Set(existingHosts);
  return requestedHosts.every((h) => have.has(h));
}

// ── mint ─────────────────────────────────────────────────────────────────────────────────

function mintMaterial(hosts, { now = Date.now() } = {}) {
  const notBefore = new Date(now - CLOCK_SKEW_MS);
  const notAfter = new Date(now + VALIDITY_DAYS * 24 * 60 * 60 * 1000);

  const rootKeys = forge.pki.rsa.generateKeyPair(RSA_BITS);
  const root = forge.pki.createCertificate();
  root.publicKey = rootKeys.publicKey;
  root.serialNumber = randomSerialHex();
  root.validity.notBefore = notBefore;
  root.validity.notAfter = notAfter;
  const rootAttrs = [
    { name: 'commonName', value: 'void model-proxy local CA' },
    { name: 'organizationName', value: 'void-ai-launcher' },
  ];
  root.setSubject(rootAttrs);
  root.setIssuer(rootAttrs);
  root.setExtensions([
    { name: 'basicConstraints', cA: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true },
  ]);
  root.sign(rootKeys.privateKey, forge.md.sha256.create());

  const leafKeys = forge.pki.rsa.generateKeyPair(RSA_BITS);
  const leaf = forge.pki.createCertificate();
  leaf.publicKey = leafKeys.publicKey;
  leaf.serialNumber = randomSerialHex();
  leaf.validity.notBefore = notBefore;
  leaf.validity.notAfter = notAfter;
  leaf.setSubject([{ name: 'commonName', value: hosts[0] }]);
  leaf.setIssuer(root.subject.attributes);
  leaf.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: hosts.map((h) => ({ type: 2, value: h })) },
  ]);
  leaf.sign(rootKeys.privateKey, forge.md.sha256.create()); // signed by ROOT, once, in memory

  const caCertPem = forge.pki.certificateToPem(root);
  const leafCertPem = forge.pki.certificateToPem(leaf);
  const leafKeyPem = forge.pki.privateKeyToPem(leafKeys.privateKey);

  // The single most important correctness property (see _spike/model-proxy-poc.js:106-113):
  // never let the leaf and root collapse into the same cert.
  if (pemsEqual(leafCertPem, caCertPem)) {
    throw new Error('model-proxy: FATAL: minted leaf cert === root cert; refusing to serve self-signed root');
  }

  return { caCertPem, leafCertPem, leafKeyPem };
  // rootKeys.privateKey is never referenced again and is not returned — it is garbage after
  // this function returns.
}

function writeMaterial(dir, material, { fsImpl = fs } = {}) {
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fsImpl.chmodSync(dir, 0o700);
  const { caCertPath, leafCertPath, leafKeyPath } = filePaths(dir);
  fsImpl.writeFileSync(caCertPath, material.caCertPem, { mode: 0o644 });
  fsImpl.writeFileSync(leafCertPath, material.leafCertPem, { mode: 0o644 });
  fsImpl.writeFileSync(leafKeyPath, material.leafKeyPem, { mode: 0o600 });
  try { fsImpl.chmodSync(leafKeyPath, 0o600); } catch {}
}

// ── validate existing material ──────────────────────────────────────────────────────────

function readExisting(dir, { fsImpl = fs } = {}) {
  const { caCertPath, leafCertPath, leafKeyPath } = filePaths(dir);
  try {
    return {
      caCertPem: fsImpl.readFileSync(caCertPath, 'utf8'),
      leafCertPem: fsImpl.readFileSync(leafCertPath, 'utf8'),
      leafKeyPem: fsImpl.readFileSync(leafKeyPath, 'utf8'),
    };
  } catch {
    return null;
  }
}

function validateExisting(material, hosts, now = Date.now()) {
  if (!material) return { valid: false, reason: 'missing' };
  if (pemsEqual(material.caCertPem, material.leafCertPem)) {
    return { valid: false, reason: 'leaf-equals-root' };
  }
  let rootCert, leafCert;
  try {
    rootCert = forge.pki.certificateFromPem(material.caCertPem);
    leafCert = forge.pki.certificateFromPem(material.leafCertPem);
    forge.pki.privateKeyFromPem(material.leafKeyPem); // just confirm parseable
  } catch {
    return { valid: false, reason: 'unparseable' };
  }
  let verified = false;
  try { verified = rootCert.verify(leafCert); } catch { verified = false; }
  if (!verified) return { valid: false, reason: 'signature-mismatch' };

  if (leafCert.validity.notAfter.getTime() - now < RENEW_WITHIN_MS) {
    return { valid: false, reason: 'near-expiry' };
  }

  const existingHosts = extractSanHosts(leafCert);
  if (!hostSetCovered(existingHosts, hosts)) {
    return { valid: false, reason: 'host-set-grown' };
  }

  return { valid: true, existingHosts };
}

/*
 * ensureCa — the single entry point lib/modelProxy.js calls at startup.
 *   - hosts: array of hostnames that must be covered by the leaf's SAN list. Reuse mints a
 *     leaf covering ONLY the currently-requested hosts on first mint, or the union of the
 *     previously-covered hosts + newly-requested ones on a grown-set remint (so a host that
 *     was intercepted before but isn't requested this run still keeps working without forcing
 *     a fresh trust-anchor rollout, mirroring the "removing a host changes nothing" rule).
 * Returns { caCertPem, leafCertPem, leafKeyPem, reminted, reason, dir } so the CLI can print a
 * "clients must trust the new ca.crt" warning when reminted is true.
 */
function ensureCa({ hosts = ['api.anthropic.com'], dir, fsImpl = fs, now = Date.now() } = {}) {
  const targetDir = caDir({ dir });
  const existing = readExisting(targetDir, { fsImpl });
  const check = validateExisting(existing, hosts, now);

  if (check.valid) {
    return {
      caCertPem: existing.caCertPem,
      leafCertPem: existing.leafCertPem,
      leafKeyPem: existing.leafKeyPem,
      reminted: false,
      reason: 'reused',
      dir: targetDir,
    };
  }

  const mintHosts = check.reason === 'host-set-grown'
    ? Array.from(new Set([...(check.existingHosts || []), ...hosts]))
    : hosts;

  const material = mintMaterial(mintHosts, { now });
  writeMaterial(targetDir, material, { fsImpl });

  return {
    caCertPem: material.caCertPem,
    leafCertPem: material.leafCertPem,
    leafKeyPem: material.leafKeyPem,
    reminted: true,
    reason: check.reason,
    dir: targetDir,
  };
}

module.exports = {
  VALIDITY_DAYS,
  RENEW_WITHIN_MS,
  CLOCK_SKEW_MS,
  caDir,
  filePaths,
  mintMaterial,
  writeMaterial,
  readExisting,
  validateExisting,
  extractSanHosts,
  ensureCa,
  // exposed for tests
  pemsEqual,
  randomSerialHex,
};
