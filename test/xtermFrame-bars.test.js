'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { topBar, bottomBar, textWidth } = require('../lib/xtermFrame');

test('top/bottom bars are exactly cols wide for long Korean paths and emoji labels', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bars-'));
  const deep = path.join(dir, '한글디렉터리', '아주아주아주긴경로이름', 'project-with-a-very-long-name');
  fs.mkdirSync(deep, { recursive: true });
  const prev = process.cwd();
  process.chdir(deep);
  try {
    const label = '✳ 👾🚀 매우매우 긴 세션 라벨 '.repeat(4);
    for (const cols of [20, 24, 30, 40, 60, 80, 120, 200]) {
      assert.equal(textWidth(topBar(cols, label, '')), cols, `top ${cols}`);
      for (const hint of ['', 'Ctrl+\\: 컨트롤 패널', ' ✅ 복사 요청 전송 (123자, OSC 52) '.repeat(3)]) {
        assert.equal(textWidth(bottomBar(cols, hint)), cols, `bottom ${cols} ${hint.length}`);
      }
    }
    // roomy terminal keeps the clock and the hint
    const wide = bottomBar(200, 'Ctrl+\\: 컨트롤 패널').replace(/\x1b\[[0-9;]*m/g, '');
    assert.match(wide, /\d\d:\d\d:\d\d/);
    assert.ok(wide.includes('Ctrl+\\'));
    assert.ok(wide.includes('project-with-a-very-long-name'));
    // 80 cols: path loses its head first, clock + hint survive
    const mid = bottomBar(80, 'Ctrl+\\: 컨트롤 패널').replace(/\x1b\[[0-9;]*m/g, '');
    assert.match(mid, /\d\d:\d\d:\d\d/);
    assert.ok(mid.includes('Ctrl+\\') && mid.includes('…'));
  } finally { process.chdir(prev); }
});
