'use strict';

/*
 * serve.js — `void link serve --stdio`: the ssh-launched side. Speaks the protocol on stdin/stdout
 * and offers ONLY what session.js's ops table offers (presence, msg, ping): no shell, no file
 * access, no session transfer. That makes it safe as an authorized_keys forced command:
 *
 *   command="/usr/local/bin/void link serve --stdio",restrict ssh-ed25519 AAAA… owner@mainpc
 *
 * Reached through bootstrap.js's early branch, so none of void's own startup runs: no boot
 * screen, no update check, no daemon autostart, no config DB. stdout carries frames only — any
 * stray console/stdout output from libraries is rerouted to stderr, and the start marker lets
 * the other side skip whatever a shell printed before we started.
 */

function main(args) {
  if (!args.includes('--stdio')) {
    process.stderr.write('usage: void link serve --stdio   (ssh 가 호출하는 내부 명령입니다. 사용법: void link help)\n');
    process.exit(2);
  }
  if (process.stdin.isTTY) {
    process.stderr.write('void link serve 는 터미널에서 직접 실행하는 명령이 아닙니다 (ssh 가 stdin/stdout 을 연결해 호출합니다)\n');
    process.exit(2);
  }

  const out = process.stdout;
  const rawWrite = out.write.bind(out);
  // From here on, nothing but the session may write to the real stdout.
  const toErr = (...a) => process.stderr.write(a.map(String).join(' ') + '\n');
  console.log = console.info = console.debug = toErr;
  process.stdout.write = (chunk, ...rest) => process.stderr.write(chunk, ...rest);

  const output = {
    write: s => rawWrite(s),
    on: (ev, fn) => out.on(ev, fn),
    end: () => {},
  };

  const { runLinkSession } = require('./runtime');
  const run = runLinkSession({
    input: process.stdin, output, role: 'serve',
    log: m => process.stderr.write(`[link serve] ${m}\n`),
  });
  process.stdin.resume();
  const stop = why => () => run.session.close(why);
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) { try { process.on(sig, stop('signal')); } catch {} }

  run.then(info => {
    if (info.reason !== 'stream-end') process.stderr.write(`[link serve] closed: ${info.reason}\n`);
    // flush the last frames (bye) before exiting; pipes can be async on some platforms
    let exited = false;
    const bye = () => { if (!exited) { exited = true; process.exit(0); } };
    try { rawWrite('', bye); } catch { bye(); }
    setTimeout(bye, 500).unref();
  }).catch(e => { process.stderr.write(`[link serve] fatal: ${e && e.message}\n`); process.exit(1); });
}

module.exports = { main };

// Entry used by bootstrap.js (and launcher.js as a fallback) for the two subcommands that must be
// side-effect free: `serve --stdio` and `version` (used by `void link test` to probe a remote).
function early(args) {
  if (args[0] === 'serve') return main(args.slice(1));
  const rt = require('./runtime');
  const id = require('./state').identity();
  const P = require('./protocol');
  process.stdout.write(`void-link ${id.version} proto=${P.PROTO_MIN}-${P.PROTO_MAX} store=${rt.storeAvailable() ? 'ok' : 'unavailable'} name=${id.name} id=${id.installId}\n`);
  process.exit(0);
}
module.exports.early = early;
