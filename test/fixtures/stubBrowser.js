#!/usr/bin/env node
// 테스트용 가짜 크롬: URL 인자(https://)를 받으면 STUB_LOG 에 기록하고 종료(= 실행 중인 크롬으로 URL 전달),
// 아니면 상주(CDP 포트가 주어지면 /json/version 응답). SIGTERM 으로 정상 종료.
const fs = require('fs'), http = require('http');
const a = process.argv.slice(2);
if (a.some(x => x.startsWith('https://'))) { fs.appendFileSync(process.env.STUB_LOG, `open ${(a.find(x => x.startsWith('--user-data-dir=')) || '').length > 0}\n`); process.exit(0); }
const p = a.find(x => x.startsWith('--remote-debugging-port='));
if (p) http.createServer((q, r) => r.end('{}')).listen(+p.split('=')[1], '127.0.0.1');
else setInterval(() => {}, 1000);
process.on('SIGTERM', () => process.exit(0));
