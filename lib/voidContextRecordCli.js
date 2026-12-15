'use strict';

// void-context 기록 전용 detached 자식 프로세스 진입점.
// better-sqlite3 호출은 동기라 DB 락/불가(busy_timeout 3s × 여러 번)면 호출 프로세스의 이벤트 루프를 수 초
// 멈춘다 — launcher(=래퍼 UI 호스트)에서 직접 돌리면 도구 실행/종료가 그만큼 지연되므로 별도 프로세스로 뺀다.
// usage: node voidContextRecordCli.js launch <session> <toolCommand> <workspace>
//        node voidContextRecordCli.js exit   <session>
// 완전 fail-open — 어떤 실패도 조용히 exit 0. VOID_LAUNCH_TRACE=1 이면 단계별 ms 를 launch-trace.log 에 남긴다.
const [, , action, session, toolCommand, workspace] = process.argv;
const t0 = Date.now();
const marks = [];
const mark = l => marks.push(`${l}=${Date.now() - t0}ms`);

function done(err) {
  if (process.env.VOID_LAUNCH_TRACE === '1') {
    try {
      const path = require('path'), fs = require('fs');
      fs.appendFileSync(path.join(require('./storage').storageDir(), 'launch-trace.log'),
        `${new Date().toISOString()} void-context(${action}:${session}) ${marks.join(' ')}${err ? ' ERR=' + String(err.message || err).split('\n')[0] : ''}\n`, { mode: 0o600 });
    } catch {}
  }
  process.exit(0);
}

try {
  const vc = require('./voidContext'); mark('require');
  vc.initVoidContext(); mark('init');
  if (action === 'launch') {
    const { computeContextUpdate } = require('./voidContextAutoRecord');
    const existing = vc.getContext(session); mark('get');
    const update = computeContextUpdate({ toolCommand, existingContext: existing, sessionName: session, workspace: workspace || process.cwd() });
    if (update) vc.putContext(update);
    mark('put');
  } else if (action === 'exit') {
    if (vc.getContext(session)) vc.putTaskContext(session, undefined, { event: 'exit', at: new Date().toISOString() });
    mark('exit-put');
  }
  done();
} catch (e) { done(e); }
