'use strict';
/*
 * THROWAWAY SPIKE — feasibility test for a local TLS-intercepting MITM proxy
 * ("model proxy layer"). NOT product code. Do not import from lib/.
 *
 * HYPOTHESIS: Claude Code (a Node app) can be routed through a local HTTP
 * CONNECT proxy that terminates TLS for api.anthropic.com with a locally
 * minted CA, using ONLY HTTPS_PROXY / NODE_EXTRA_CA_CERTS — no sudo, no
 * /etc/hosts edit, no port 443, no settings.json — and still work,
 * including SSE streaming.
 *
 * Design borrowed (not copied — GPL-3.0) from _ref/claude-code-model-proxy
 * (proxy.go, ca.go): CONNECT proxy that decrypts only the intercepted host;
 * every other target is a blind bidirectional TCP pipe. Root CA key lives
 * only in-process during signing, is unlinked from disk right after, and is
 * NEVER presented in the handshake — only the leaf cert/key are. Sending the
 * self-signed root too makes OpenSSL 3 / Node reject with
 * SELF_SIGNED_CERT_IN_CHAIN, which is the most likely non-hypothesis failure
 * here, hence the explicit assertNoRootInChain() check below.
 *
 * OUT OF SCOPE: model routing, request translation, provider adapters, auth,
 * persistent CA material across runs. Phase 0 only.
 *
 * Usage:
 *   node _spike/model-proxy-poc.js [port]     # default 8788, prints ca.crt path
 *
 *   HTTPS_PROXY=http://127.0.0.1:8788 HTTP_PROXY=http://127.0.0.1:8788 \
 *   NODE_EXTRA_CA_CERTS=<ca.crt path printed at startup> \
 *   claude -p "Reply with exactly: SPIKE OK"
 *
 *   Control (must be an untouched blind tunnel):
 *     curl -x http://127.0.0.1:8788 https://example.com
 *
 * CA material is minted by shelling out to the `openssl` CLI (stdlib
 * child_process only) — NOT node-forge, which is a Phase 1 dependency
 * decision deliberately kept out of this spike. Scratch dir mode 700, keys
 * mode 600.
 */

const net = require('net');
const tls = require('tls');
const http = require('http');
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const PORT = Number(process.argv[2]) || 8788;
const INTERCEPT_HOST = 'api.anthropic.com';
const SCRATCH_DIR = process.env.SPIKE_SCRATCH_DIR || path.join(os.tmpdir(), 'model-proxy-poc-ca');

function log(...args) {
  console.log(`[${new Date().toISOString()}]`, ...args);
}

// ── CA + leaf cert minting via openssl CLI ─────────────────────────────────
// Root key is generated, used once to sign, then unlinked — never kept
// around. Only ca.crt (root, public) and leaf.crt/leaf.key (server cert for
// INTERCEPT_HOST) persist, so a leaked leaf.key impersonates only that host.
function mintCA(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);

  const rootKey = path.join(dir, 'root.key');
  const rootCrt = path.join(dir, 'ca.crt');
  const leafKey = path.join(dir, 'leaf.key');
  const leafCsr = path.join(dir, 'leaf.csr');
  const leafCrt = path.join(dir, 'leaf.crt');
  const extFile = path.join(dir, 'leaf.ext');
  const run = (args) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });

  run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', rootKey]);
  run(['req', '-x509', '-new', '-key', rootKey, '-days', '365',
    '-subj', '/CN=model-proxy-poc local CA/O=void-ai-launcher-spike', '-out', rootCrt]);

  run(['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', leafKey]);
  run(['req', '-new', '-key', leafKey, '-subj', `/CN=${INTERCEPT_HOST}`, '-out', leafCsr]);
  fs.writeFileSync(extFile,
    `basicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\n` +
    `extendedKeyUsage=serverAuth\nsubjectAltName=DNS:${INTERCEPT_HOST}\n`);
  run(['x509', '-req', '-in', leafCsr, '-CA', rootCrt, '-CAkey', rootKey,
    '-CAcreateserial', '-days', '365', '-extfile', extFile, '-out', leafCrt]);

  fs.chmodSync(leafKey, 0o600);
  fs.chmodSync(rootKey, 0o600);
  // Root key is not needed again; remove it so nothing on disk after
  // startup can mint further certs (closest a CLI shell-out gets to the
  // reference's "generated in memory, discarded before serving").
  for (const f of [rootKey, leafCsr, extFile]) { try { fs.unlinkSync(f); } catch (_) {} }

  const leafCertPEM = fs.readFileSync(leafCrt, 'utf8');
  const leafKeyPEM = fs.readFileSync(leafKey, 'utf8');
  const rootCertPEM = fs.readFileSync(rootCrt, 'utf8');
  assertNoRootInChain(leafCertPEM, rootCertPEM);
  return { rootCertPath: rootCrt, leafCertPEM, leafKeyPEM };
}

function pemToDer(pem) {
  const b64 = pem.replace(/-----BEGIN CERTIFICATE-----/, '')
    .replace(/-----END CERTIFICATE-----/, '').replace(/\s+/g, '');
  return Buffer.from(b64, 'base64');
}

// CRITICAL: the chain we serve must be the leaf ALONE. Confirm leaf !== root
// so we never accidentally concatenate the self-signed root into the chain
// handed to tls.TLSSocket below (that triggers SELF_SIGNED_CERT_IN_CHAIN).
function assertNoRootInChain(leafCertPEM, rootCertPEM) {
  if (pemToDer(leafCertPEM).equals(pemToDer(rootCertPEM))) {
    throw new Error('FATAL: leaf cert === root cert; refusing to serve self-signed root');
  }
}

// ── body inspection only — never mutates what actually gets forwarded ──────
function decodeForInspection(rawBody, contentEncoding) {
  try {
    if (!contentEncoding || contentEncoding === 'identity') return rawBody.toString('utf8');
    if (contentEncoding.includes('gzip')) return zlib.gunzipSync(rawBody).toString('utf8');
    if (contentEncoding.includes('deflate')) return zlib.inflateSync(rawBody).toString('utf8');
    return null; // unrecognized encoding
  } catch (_) {
    return null; // decode failed
  }
}

function extractModel(jsonText) {
  try {
    const obj = JSON.parse(jsonText);
    return obj && obj.model ? obj.model : '(no model field)';
  } catch (_) {
    return null;
  }
}

// ── blind tunnel for everything except INTERCEPT_HOST ──────────────────────
// Bytes flow untouched in both directions; nothing here is decrypted or
// logged beyond the target name — this is what keeps unrelated HTTPS traffic
// safe from inspection.
function blindTunnel(clientSocket, host, port) {
  const upstream = net.connect(port, host, () => {
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', (err) => {
    log('TUNNEL upstream error', host, err.message);
    try { clientSocket.end(); } catch (_) {}
  });
  clientSocket.on('error', () => { try { upstream.end(); } catch (_) {} });
}

// ── intercepted path ─────────────────────────────────────────────────────
// The already-TLS-wrapped socket is handed directly to a reused
// http.Server's internal connection handling (server.emit('connection', ..))
// so real HTTP/1.1 parsing (chunked bodies, keep-alive, etc.) is done by the
// stdlib instead of a hand-rolled parser — this mirrors the reference
// implementation's singleConnListener trick without needing our own
// net.Server subclass.
function makeEmbeddedServer() {
  return http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks);
      const contentEncoding = req.headers['content-encoding'] || 'identity';
      const decoded = rawBody.length ? decodeForInspection(rawBody, contentEncoding) : null;
      let model;
      if (rawBody.length === 0) model = '(no body)';
      else if (decoded === null) model = null;
      else model = extractModel(decoded);

      if (model === null) {
        log(`INTERCEPT ${req.method} ${req.url} content-encoding=${contentEncoding} ` +
          `body_bytes=${rawBody.length} model=WARN_COULD_NOT_DECODE_BODY`);
      } else {
        log(`INTERCEPT ${req.method} ${req.url} content-encoding=${contentEncoding} ` +
          `body_bytes=${rawBody.length} model=${model}`);
      }

      // Forward the ORIGINAL bytes + ORIGINAL Content-Encoding untouched —
      // decoding above only produced an inspection copy.
      const upstreamHeaders = { ...req.headers, host: INTERCEPT_HOST };
      delete upstreamHeaders['content-length']; // let https.request recompute for rawBody
      const upstreamReq = https.request({
        hostname: INTERCEPT_HOST,
        port: 443,
        method: req.method,
        path: req.url,
        headers: upstreamHeaders,
        // PRODUCTION NOTE: this resolves the REAL api.anthropic.com via the
        // OS resolver, which is fine here because we do NOT redirect the
        // hostname (no /etc/hosts edit) — traffic reaches us only via
        // HTTPS_PROXY. A deployment that DOES redirect the hostname must
        // give this outbound connection its own resolver (Node's
        // dns.Resolver + setServers()) — dns.resolve*() queries
        // nameservers directly and ignores the hosts file, unlike
        // dns.lookup() — otherwise the proxy's own upstream connection
        // would loop back to itself.
      }, (upstreamRes) => {
        // No buffering, no transform: flush headers immediately and pipe
        // chunks through as they arrive — required for SSE to actually
        // stream instead of arriving as one lump at the end.
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        const t0 = Date.now();
        let first = true;
        upstreamRes.on('data', (chunk) => {
          if (first) { log(`INTERCEPT first response byte after ${Date.now() - t0}ms`); first = false; }
          res.write(chunk);
        });
        upstreamRes.on('end', () => res.end());
      });
      upstreamReq.on('error', (err) => {
        log('INTERCEPT upstream error:', err.message);
        try { res.destroy(); } catch (_) {}
      });
      upstreamReq.end(rawBody);
    });
  });
}

function interceptConnection(clientSocket, caBundle, embeddedServer) {
  clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  const tlsSocket = new tls.TLSSocket(clientSocket, {
    isServer: true,
    cert: caBundle.leafCertPEM, // leaf ONLY — no root in the chain
    key: caBundle.leafKeyPEM,
    ALPNProtocols: ['http/1.1'], // this PoC's embedded handler is HTTP/1.1 only
    minVersion: 'TLSv1.2',
  });
  tlsSocket.on('error', (err) => log('TLS error on intercepted conn:', err.message));
  tlsSocket.once('secure', () => {
    log(`INTERCEPT tls established, ALPN negotiated="${tlsSocket.alpnProtocol || '(none)'}"`);
    embeddedServer.emit('connection', tlsSocket);
  });
}

// ── CONNECT proxy front door ────────────────────────────────────────────
function main() {
  log('Minting CA + leaf certificate via openssl CLI ...');
  const caBundle = mintCA(SCRATCH_DIR);
  log('=================================================================');
  log(`CA cert (use as NODE_EXTRA_CA_CERTS): ${caBundle.rootCertPath}`);
  log('=================================================================');

  const embeddedServer = makeEmbeddedServer(); // reused across intercepted conns
  const front = http.createServer((_req, res) => {
    res.writeHead(400);
    res.end('CONNECT-only proxy (model-proxy-poc)\n');
  });

  front.on('connect', (req, clientSocket) => {
    const [host, portStr] = req.url.split(':');
    const port = Number(portStr) || 443;
    if (host === INTERCEPT_HOST) {
      log(`CONNECT ${host}:${port} -> INTERCEPTING`);
      interceptConnection(clientSocket, caBundle, embeddedServer);
    } else {
      log(`CONNECT ${host}:${port} -> blind tunnel (untouched)`);
      blindTunnel(clientSocket, host, port);
    }
  });

  front.listen(PORT, '127.0.0.1', () => {
    log(`model-proxy-poc listening on http://127.0.0.1:${PORT}`);
    log(`Only ${INTERCEPT_HOST} is decrypted; every other CONNECT target is a blind TCP pipe.`);
  });
}

main();
