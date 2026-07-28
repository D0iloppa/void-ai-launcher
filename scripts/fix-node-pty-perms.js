#!/usr/bin/env node
// VOID//ai-launcher — node-pty prebuild permission postinstall fix.
// node-pty 는 선택 기능(wrapper.js 프레임 UI)이라 이 스크립트도 항상 exit(0) 이다 —
// 실패해도 npm install 전체를 막지 않는다(다른 postinstall 스크립트들과 동일한 fail-open 철학).
//
// 배경: macOS(이 환경에서 재현됨, npm 11 / Node 26)에서 node-pty 의 prebuild tarball을
// 풀 때 POSIX 전용 헬퍼 바이너리 prebuilds/<platform>-<arch>/spawn-helper 가 실행권한 없이
// (rw-r--r--) 설치되는 경우가 있다 — 이러면 pty.spawn() 이 매번 "posix_spawnp failed" 로
// 던진다(require 자체는 성공하므로 install 시점엔 드러나지 않고 실제 wrapper 실행 시에만 실패).
// Linux 에서는 재현되지 않았음(tar 추출 시 실행 비트가 보존됨) — 그래도 원인이 npm/tar 조합에
// 따라 달라지는 만큼, 안전하게 매 설치마다 현재 플랫폼의 헬퍼만 chmod 로 고쳐준다.
//
// Windows 는 spawn-helper 자체가 없다(conpty.node/winpty-agent.exe 사용, exec 비트 개념도
// 없음) — 그래서 os.platform() === 'win32' 이면 아무것도 하지 않고 바로 종료한다.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const log = msg => console.log(`[fix-node-pty-perms] ${msg}`);
const err = msg => console.error(`[fix-node-pty-perms] ${msg}`);

function main() {
  if (os.platform() === 'win32') {
    log('Windows — spawn-helper 없음, 건너뜀.');
    return;
  }

  const helperPath = path.join(
    __dirname, '..', 'node_modules', 'node-pty', 'prebuilds',
    `${os.platform()}-${os.arch()}`, 'spawn-helper'
  );

  if (!fs.existsSync(helperPath)) {
    log(`node-pty 미설치 또는 이 플랫폼용 prebuild 없음(${helperPath}) — 건너뜀.`);
    return;
  }

  const mode = fs.statSync(helperPath).mode;
  const isExecutable = (mode & 0o111) !== 0;
  if (isExecutable) {
    log('spawn-helper 이미 실행 가능 — 조치 불필요.');
    return;
  }

  fs.chmodSync(helperPath, 0o755);
  log(`spawn-helper 실행권한 부여 완료: ${helperPath}`);
}

try {
  main();
} catch (e) {
  err(`FAILED: ${e && e.message ? e.message : e}`);
  err('node-pty 는 선택 기능이라 설치는 계속됩니다 — wrapper 프레임 UI 대신 plain 실행으로 폴백됩니다.');
}

process.exit(0);
