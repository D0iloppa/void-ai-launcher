'use strict';
const test = require('node:test');
const assert = require('node:assert');
const boot = require('../lib/bootScreen');

// node --test 는 stdin/stdout 이 TTY 가 아니다 — 비대화형에서는 아무것도 하지 않아야 한다(--help 등 경로 보호).
test('bootScreen: 비-TTY 에서는 begin/step/end 모두 no-op', () => {
  assert.strictEqual(boot.begin('x'), false);
  assert.doesNotThrow(() => { boot.step('y'); boot.end(); });
});

test('bootScreen: drainInput 은 tty 가 없어도 던지지 않고 숫자를 반환', () => {
  assert.strictEqual(typeof boot.drainInput(), 'number');
});
