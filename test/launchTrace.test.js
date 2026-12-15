'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'lt-'));
const lt = require('../lib/launchTrace');
const tfile = () => path.join(require('../lib/storage').storageDir(), 'launch-trace.json');

test('median / 기록 없으면 진행 바를 만들지 않는다', () => {
  assert.strictEqual(lt.median([3, 1, 2]), 2);
  lt.start('claude:none');
  lt.step('a');
  const lines = lt.progressLines();
  assert.strictEqual(lines.length, 1);           // 바 없음 (가짜 퍼센트 금지)
  assert.match(lines[0], /^단계 1\/7 · 경과 \d+\.\ds$/);
  assert.doesNotMatch(lines[0], /보통/);
  lt.finish();
});

test('finish 는 최근 20회만 보존하고, 같은 key 의 중앙값으로 "보통" 과 바를 표시', () => {
  for (let i = 0; i < 25; i++) { lt.start('claude:s'); lt.step('x'); lt.finish(); }
  assert.strictEqual(JSON.parse(fs.readFileSync(tfile(), 'utf8')).launches.length, 20);
  const launches = [1000, 3000, 2000].map(totalMs => ({ key: 'k', totalMs }));
  assert.strictEqual(lt.typicalMs('k', launches), 2000);
  const lines = lt.progressLines({ n: 2, m: 7, elapsedMs: 1000, typicalMs: 2000 });
  assert.match(lines[0], /보통 ~2\.0s/);
  assert.match(lines[1], /^\[█{12}░{12}\]$/);
});
