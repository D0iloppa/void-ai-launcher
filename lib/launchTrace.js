'use strict';

// launchTrace — 메뉴 Enter → 도구 첫 출력까지의 단계별 소요(ms)를 기록한다.
// 항상 storageDir()/launch-trace.json 에 최근 20회만 남기고(회전), VOID_LAUNCH_TRACE=1 이면
// 사람이 읽는 줄을 launch-trace.log 에도 추가한다. 완전 fail-open.
// 읽는 법: launches[].steps = [[라벨, ms], ...] (순서대로), totalMs = Enter→첫 출력.
const fs = require('fs');
const path = require('path');

const KEEP = 20;
// 진행률 "단계 n/m" 의 m — 정상 경로의 단계 수. 라벨은 호출부에서 step('…') 로 넘긴다.
const TOTAL_STEPS = 7;

let cur = null; // { key, t0, last, label, steps:[[label,ms]], n }

const now = () => Date.now();
const file = () => path.join(require('./storage').storageDir(), 'launch-trace.json');

function load() {
  try { const j = JSON.parse(fs.readFileSync(file(), 'utf8')); return Array.isArray(j.launches) ? j.launches : []; }
  catch { return []; }
}

const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };

// 같은 key(tool+session) 의 최근 완료 launch 총 소요의 중앙값(ms). 기록 없으면 null.
function typicalMs(key, launches = load()) {
  return median(launches.filter(l => l.key === key && l.totalMs > 0).map(l => l.totalMs));
}

function start(key) {
  if (cur) return; // 이미 진행 중(launchTool → runTool 중복 호출) — 첫 시작을 유지
  const t = now();
  cur = { key, t0: t, last: t, label: null, steps: [], n: 0, typical: null };
  try { cur.typical = typicalMs(key); } catch {}
}

function step(label) {
  if (!cur) return;
  const t = now();
  if (cur.label) cur.steps.push([cur.label, t - cur.last]);
  cur.label = label; cur.last = t; cur.n++;
}

// 화면 표시용 스냅샷
function status() {
  if (!cur) return null;
  return { n: Math.min(cur.n, TOTAL_STEPS), m: TOTAL_STEPS, label: cur.label, elapsedMs: now() - cur.t0, typicalMs: cur.typical };
}

function finish() {
  if (!cur) return null;
  const t = now();
  if (cur.label) cur.steps.push([cur.label, t - cur.last]);
  const rec = { key: cur.key, at: new Date(cur.t0).toISOString(), totalMs: t - cur.t0, steps: cur.steps };
  cur = null;
  try {
    const launches = load().concat(rec).slice(-KEEP);
    fs.writeFileSync(file(), JSON.stringify({ launches }, null, 1), { mode: 0o600 });
    if (process.env.VOID_LAUNCH_TRACE === '1') {
      const line = `${rec.at} ${rec.key} total=${rec.totalMs}ms | ` + rec.steps.map(([l, ms]) => `${l}=${ms}ms`).join(' | ') + '\n';
      const log = path.join(path.dirname(file()), 'launch-trace.log');
      try { if (fs.statSync(log).size > 100000) fs.truncateSync(log, 0); } catch {}
      fs.appendFileSync(log, line, { mode: 0o600 });
    }
  } catch {}
  return rec;
}

// "단계 n/m · 경과 X.Xs · 보통 ~Ys" + (기록이 있을 때만) 결정형 바. 기록 없으면 바/퍼센트를 만들지 않는다.
function progressLines(st = status(), width = 24) {
  if (!st) return [];
  const sec = ms => (ms / 1000).toFixed(1) + 's';
  let line = `단계 ${st.n}/${st.m} · 경과 ${sec(st.elapsedMs)}`;
  if (st.typicalMs) line += ` · 보통 ~${sec(st.typicalMs)}`;
  const out = [line];
  if (st.typicalMs) {
    const f = Math.min(1, st.elapsedMs / st.typicalMs), k = Math.round(f * width);
    out.push('[' + '█'.repeat(k) + '░'.repeat(width - k) + ']');
  }
  return out;
}

module.exports = { start, step, finish, status, progressLines, typicalMs, median, TOTAL_STEPS };
