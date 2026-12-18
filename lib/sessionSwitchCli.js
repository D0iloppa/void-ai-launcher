'use strict';
// void switch — 실행 중 계정 전환용 공유 대화 저장소 관리 + 자동 전환 설정. 사람이 치는 CLI 전용(MCP/자동 경로 없음).

const path = require('path');
const store = require('./sessionStore');
const SS = require('./sessionSwitch');

const HELP = [
  'void switch — 실행 중인 claude 를 다른 프로필 로그인으로 바꿔 같은 대화를 이어갑니다(컨트롤 패널 Ctrl+\\ → S → 2: hard 프로세스 교체. 1: soft 로그인만 교체는 다음 업데이트).',
  '',
  '  void switch status                 프로필별 공유 저장소 연결 상태와 자동 전환 설정',
  '  void switch migrate                프로필의 대화 폴더(' + store.SHARED_ENTRIES.join(', ') + ')를 공유 저장소로 합치고 링크로 바꿈',
  '  void switch undo                   링크를 지우고 백업(없으면 저장소 내용)으로 프로필 폴더를 원래대로 되돌림',
  '  void switch auto on|off            한도 도달 시 자동 전환 — hard(프로세스 교체) 방식 (기본 off)',
  '  void switch priority <프로필...>   자동 전환 우선순위(앞이 먼저). 인자 없이 쓰면 현재 값 표시',
  '  void switch prompt <문장>|off      전환 후 자동으로 보낼 문장 (기본 "계속 진행해", off 면 보내지 않음)',
  '  void switch notify on|off|<채널>   자동 전환이 Claude 동의창 앞에서 멈추면 void notify 로 한 번 알림 (기본 on, 채널 미지정이면 켜진 첫 채널, 채널이 없으면 건너뜀)',
  '  void switch max <N>                한 시간에 자동 전환 최대 횟수 (기본 3)',
  '',
  '경계: 프로필 폴더(~/.claude-<이름>, 경로는 그대로)에는 신원/설정(' + store.PROFILE_KEEPS.join(', ') + ' 등)만 남고,',
  '      대화/이력(' + store.SHARED_ENTRIES.join(', ') + ')은 ' + '공유 저장소 하나를 가리키는 링크가 됩니다.',
  'migrate 는 claude 를 모두 종료한 뒤 실행하세요. 내용이 다른 같은 이름 파일은 덮어쓰지 않고 `.conflict-<프로필>` 로 둘 다 남깁니다.',
  '원본 폴더는 `<항목>' + store.BACKUP_TAG + '<시각>` 이름으로 프로필 안에 남습니다(확인 후 직접 삭제).',
].join('\n');

function show(log) {
  const shared = store.sharedDir();
  log(`공유 저장소: ${shared}`);
  for (const r of store.status(store.listProfiles())) {
    const per = store.SHARED_ENTRIES.map(e => `${e}:${r.entries[e]}`).join(' ');
    log(`  ${r.shared ? '✓' : '✗'} ${r.name}${r.orca ? ' (Orca 공유 — 대상 아님)' : ''}  ${per}`);
  }
  const c = SS.getConfig();
  log(`자동 전환: ${c.auto ? 'on' : 'off'} · 우선순위: ${c.priority.join(' > ') || '(없음)'} · 전환 후 문장: ${c.prompt ? JSON.stringify(c.prompt) : '(보내지 않음)'} · 시간당 최대 ${c.maxPerHour}회 · 동의 대기 알림: ${c.notify ? (c.notifyChannel || '켜진 첫 채널') : 'off'}`);
}

async function cli(rest, opts = {}) {
  const log = opts.log || console.log;
  const [sub, ...args] = rest;
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') { log(HELP); return 0; }
  const profiles = opts.profiles || store.listProfiles();
  if (sub === 'status') { show(log); return 0; }
  if (sub === 'migrate' || sub === 'undo') {
    const targets = profiles.filter(p => !p.orca);
    if (!targets.length) throw new Error('대상 claude 프로필이 없습니다.');
    const busy = process.platform === 'linux' && targets.filter(p => require('./voidBrowserLink').sessionInUse(p.dir, 'CLAUDE_CONFIG_DIR'));
    if (busy && busy.length) throw new Error(`실행 중인 claude 가 있습니다(${busy.map(p => p.name).join(', ')}) — 모두 종료한 뒤 다시 실행하세요.`);
    const io = opts.io || require('./voidImport').ttyIo();
    if (sub === 'migrate') {
      log('계획:');
      for (const it of store.plan(targets)) if (it.action !== 'skip' || it.state === 'foreign') log(`  ${it.action === 'merge' ? '병합+링크' : it.action === 'link' ? '링크' : '건너뜀(다른 곳을 가리키는 링크)'}  ${it.profile}/${it.entry}`);
      log(`  공유 저장소: ${store.sharedDir()}`);
      if (!(await io.confirm('실행할까요? (원본은 백업 이름으로 남습니다) [y/N] '))) { log('취소했습니다. 아무것도 바꾸지 않았습니다.'); return 0; }
      const r = store.migrate(targets, { log });
      log(`완료: ${r.done.length}개 항목 연결${r.conflicts.length ? ` · 충돌 ${r.conflicts.length}건(${path.join(store.sharedDir(), 'migration.log')} 참고)` : ''}`);
    } else {
      if (!(await io.confirm('모든 프로필의 공유 링크를 걷어내고 원래 폴더로 되돌립니다. 계속? [y/N] '))) { log('취소했습니다.'); return 0; }
      const r = store.undo(targets);
      for (const x of r) log(`  ${x.profile}/${x.entry}: ${x.restored ? '백업 복원' : '빈 폴더 생성'} + 새 파일 ${x.added}개 채움`);
      log(`완료: ${r.length}개 항목. 공유 저장소와 백업 폴더는 지우지 않았습니다.`);
    }
    return 0;
  }
  if (sub === 'auto') {
    if (!['on', 'off'].includes(args[0])) throw new Error('사용법: void switch auto on|off');
    SS.setConfig({ auto: args[0] === 'on' }); show(log); return 0;
  }
  if (sub === 'priority') {
    if (args.length) {
      const names = new Set(profiles.map(p => p.name));
      const bad = args.find(a => !names.has(a));
      if (bad) throw new Error(`등록되지 않은 claude 프로필: ${bad}`);
      SS.setConfig({ priority: [...new Set(args)] });
    }
    show(log); return 0;
  }
  if (sub === 'prompt') {
    if (!args.length) throw new Error('사용법: void switch prompt <문장>|off');
    SS.setConfig({ prompt: args.join(' ') === 'off' ? '' : args.join(' ') }); show(log); return 0;
  }
  if (sub === 'notify') {
    if (!args[0]) throw new Error('사용법: void switch notify on|off|<채널>');
    SS.setConfig(args[0] === 'on' ? { notify: true } : args[0] === 'off' ? { notify: false } : { notify: true, notifyChannel: args[0] }); show(log); return 0;
  }
  if (sub === 'max') {
    const n = Number(args[0]);
    if (!Number.isInteger(n) || n < 1) throw new Error('사용법: void switch max <1 이상의 정수>');
    SS.setConfig({ maxPerHour: n }); show(log); return 0;
  }
  throw new Error(`알 수 없는 하위 명령: ${sub} (void switch --help)`);
}

module.exports = { cli, HELP };
