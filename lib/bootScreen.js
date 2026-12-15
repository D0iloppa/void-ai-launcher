'use strict';

// bootScreen — 대화형 시작 직후 즉시 띄우는 "booting" 화면 + 부팅 중 키 입력 폐기.
// 부팅 구간(동기 require/DB open/git fetch)은 이벤트 루프를 막으므로 스피너는 step() 호출
// 시점에만 한 칸씩 돈다(비동기 틈이 있으면 interval 로도 돈다). 핵심은 (1) 즉시 raw/no-echo 로
// 전환해 `^[[B` 가 화면에 찍히지 않게 하고 (2) 부팅 중 눌린 키를 메뉴로 흘리지 않고 버리는 것.
const fs = require('fs');
const trace = require('./launchTrace');

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
let active = false, frame = 0, label = '', title = 'booting', timer = null;

const interactive = () => !!(process.stdin.isTTY && process.stdout.isTTY);

function draw() {
  frame = (frame + 1) % FRAMES.length;
  const prog = trace.progressLines().map(l => `  \x1b[2m${l}\x1b[0m\n`).join('');
  process.stdout.write(`\x1b[2J\x1b[H\x1b[?25l\n  \x1b[1mVOID\x1b[0m ${title}… ${FRAMES[frame]}\n  \x1b[2m${label}\x1b[0m\n${prog}`);
}

function begin(text = '시작 중', head) {
  if (!interactive()) return false;
  label = text;
  if (head) title = head;
  if (!active) {
    active = true;
    try { process.stdin.setRawMode(true); } catch { active = false; return false; }
    timer = setInterval(draw, 80); timer.unref();
  }
  draw();
  return true;
}

// step: 라벨 갱신 + 즉시 동기 repaint (interval 은 동기 작업에 막히므로 의존하지 않는다). trace 단계도 함께 기록.
function step(text) { trace.step(text); if (active) { label = text; draw(); } }

// 컨트롤링 터미널의 대기 입력을 논블로킹으로 읽어 버린다(EAGAIN = 비었음).
function drainInput() {
  let fd;
  try { fd = fs.openSync('/dev/tty', fs.constants.O_RDONLY | fs.constants.O_NONBLOCK); } catch { return 0; }
  let n = 0;
  try {
    const buf = Buffer.alloc(4096);
    for (let r; (r = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) n += r;
  } catch { /* EAGAIN/EOF — 끝 */ } finally { fs.closeSync(fd); }
  return n;
}

// 화면을 지우고 부팅 중 입력을 버린다. raw 는 유지(이후 ui 가 직접 관리). keepRaw=false 면 cooked 복귀.
function end({ keepRaw = true } = {}) {
  if (!active) return;
  active = false;
  clearInterval(timer);
  drainInput();
  process.stdout.write('\x1b[2J\x1b[H\x1b[?25h');
  if (!keepRaw) { try { process.stdin.setRawMode(false); } catch {} }
}

module.exports = { begin, step, end, drainInput, interactive, FRAMES };
