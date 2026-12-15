#!/usr/bin/env node
// 테스트용 가짜 window manager (상주, SIGTERM 으로 종료)
setInterval(() => {}, 1000);
process.on('SIGTERM', () => process.exit(0));
