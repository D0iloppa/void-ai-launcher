#!/usr/bin/env node
// 테스트용 가짜 Xvnc: -rfbunixpath 소켓을 만들고 "RFB 003.008\n" 배너 후 에코. 인자를 소켓 옆 args.json 에 기록. SIGTERM 시 소켓 삭제.
const net = require('net'), fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
const sock = a[a.indexOf('-rfbunixpath') + 1];
if (process.env.STUB_XVNC_FAIL) { console.error('Fatal server error: (stub) cannot start'); process.exit(1); }
fs.writeFileSync(path.join(path.dirname(sock), 'args.json'), JSON.stringify(a));
net.createServer((c) => { c.write('RFB 003.008\n'); c.on('data', (d) => c.write(d)); c.on('error', () => {}); }).listen(sock);
process.on('SIGTERM', () => { try { fs.unlinkSync(sock); } catch {} process.exit(0); });
