#!/usr/bin/env node
// 테스트용 가짜 크롬(뷰 모드): 받은 인자/디스플레이 env 를 STUB_BROWSER_INFO 에 기록하고 상주. SIGTERM 으로 정상 종료.
const fs = require('fs');
const e = process.env;
if (e.STUB_BROWSER_INFO) fs.writeFileSync(e.STUB_BROWSER_INFO, JSON.stringify({ argv: process.argv.slice(2), env: { DISPLAY: e.DISPLAY, XAUTHORITY: e.XAUTHORITY, WAYLAND_DISPLAY: e.WAYLAND_DISPLAY } }));
setInterval(() => {}, 1000);
process.on('SIGTERM', () => process.exit(0));
