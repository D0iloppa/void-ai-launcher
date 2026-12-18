#!/usr/bin/env node
'use strict';

const path = require('path');
const fs = require('fs');

// 대화형(인자 없음) 시작이면 무거운 require/DB open 이전에 즉시 raw+부팅 화면 — 부팅 중 키 echo(^[[B) 방지.
const boot = require('./lib/bootScreen');
if (process.argv.length <= 2) boot.begin('설정 불러오는 중');

// 설정 소스는 lib/configDb.js (dJinn/SQLite) 로 통합됨 — 레거시 config.yml /
// config.json 은 configDb 최초 초기화 시 흡수 후 *.migrated 로 rename 된다.
// 다운스트림(theme/runner/cliPreflight/sessions 및 아래 config.tools 참조부)은
// 예전과 동일한 { tools, theme, settings } 모양만 읽으므로 출처는 무관하다.
const configDb = require('./lib/configDb');
const config = {
  tools:    configDb.getTools(),
  theme:    configDb.getTheme(),
  settings: configDb.getSettings(),
};

const { loadTheme, makeColors } = require('./lib/theme');
const {
  getLast, saveLast, appendHistory, getHistory,
  resolveSessionConfigDir, resolveToolStateDir, getSession,
} = require('./lib/storage');
const { runTool, runCommandLine, runHostShell } = require('./lib/runner');
const ui = require('./lib/ui');
const assistantCommands = require('./lib/assistantCommands');

// config.json 미존재 시 기본 스키마 자동 생성
require('./lib/config');

boot.step('테마/화면 준비 중');
const palette = loadTheme(config);
const c = makeColors(palette);
ui.setColors(c, palette);
// wrapper.js/xtermFrame.js draw their own frame chrome with raw ANSI outside
// ui.js's render path and previously hardcoded void-signature green
// regardless of the active theme pack — applyTheme() lets them follow it too.
try { require('./lib/wrapper').applyTheme(palette); } catch {}
try { require('./lib/xtermFrame').applyTheme(palette); } catch {}
ui.setFrameConfig({
  hpad: typeof config.settings?.wrapper_hpad === 'number' ? config.settings.wrapper_hpad : 2,
  vpad: typeof config.settings?.wrapper_vpad === 'number' ? config.settings.wrapper_vpad : 1,
  double_width_emoji: typeof config.settings?.double_width_emoji === 'boolean' ? config.settings.double_width_emoji : true,
});

const argv = process.argv.slice(2);
// Embedded hosts (such as Console's browser terminal) own lifecycle and
// workspace persistence. Keep Void's interactive menu/tool choices, but do
// not start background services or write automatic launcher telemetry.
const embedded = argv.includes('--embedded');
if (embedded) argv.splice(argv.indexOf('--embedded'), 1);
// `void link serve|version` is an ssh-launched protocol endpoint: nothing background, no instance registration.
const linkServe = argv[0] === 'link' && (argv[1] === 'serve' || argv[1] === 'version');
const SESSION_CAPABLE_COMMANDS = new Set(['claude', 'codex', 'agy']);

// ── --sudo 재실행 ─────────────────────────────────────────
// void --sudo 를 실행하면 sudo 권한으로 void 를 재시작한다.
// void 바이너리는 /usr/local/bin/void (cmd_generator.sh 기준)
if (argv.includes('--sudo')) {
  if (process.getuid && process.getuid() !== 0) {
    const { spawnSync: _sx } = require('child_process');
    const voidBin = process.env._VOID_BIN || '/usr/local/bin/void';
    const rest = argv.filter(a => a !== '--sudo');
    const res = _sx('sudo', [voidBin, ...rest], { stdio: 'inherit' });
    process.exit(res.status ?? 0);
  }
  // 이미 root이면 --sudo 플래그만 제거하고 계속 진행
  argv.splice(argv.indexOf('--sudo'), 1);
}

// ── void-to-void 메시징: 실행 중인 void 프로세스 registry ──
// 시작 시 자기 자신을 registry 에 등록하고, 죽은 프로세스의 흔적을 정리한다.
// require 자체가 실패하거나 (모듈 누락 등) 파일시스템 문제가 있어도 launch 를
// 절대 막아서는 안 되므로 전체를 try/catch 로 감싼다.
if (!embedded && !linkServe) try {
  const messagingRegistry = require('./lib/messaging/registry');
  messagingRegistry.registerSelf();
  messagingRegistry.pruneRegistry();
  messagingRegistry.hookExit();
} catch {}

// ── 유틸 ─────────────────────────────────────────────────

function timeSince(ts) {
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  return `${Math.floor(m / 60)}h ago`;
}

function findTool(name) {
  return config.tools.find(t =>
    t.name.toLowerCase() === name.toLowerCase() ||
    t.command.toLowerCase() === name.toLowerCase()
  );
}

function toolSupportsSessions(tool) {
  return SESSION_CAPABLE_COMMANDS.has((tool.command || '').toLowerCase());
}

function describeLaunch(entry) {
  const parts = [entry.toolName];
  if (entry.sessionName) parts.push(`[${entry.sessionName}]`);
  else if (entry.isAnon) parts.push('[익명]');
  if (entry.extraArgs && entry.extraArgs.length > 0) parts.push(entry.extraArgs.join(' '));
  return parts.join(' ');
}

// 60/80% 경계로 녹색/황색/강조 밴드 (theme 에 별도 red 키가 없어 warn 재사용).
const bandColor = (pct) =>
  pct >= 80 ? (c.BOLD + c.warn) : pct >= 60 ? c.warn : c.ok;

// 리셋 시각 표시 — showUsageMenu 와 buildHomeDashboardLines 가 공유.
const fmtReset = (resetsAt) => {
  if (!resetsAt) return '';
  const d = new Date(resetsAt);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const opts = d.toDateString() === now.toDateString()
    ? { hour: 'numeric', minute: '2-digit' }
    : { weekday: 'short', hour: 'numeric', minute: '2-digit' };
  return c.muted2 + '  (리셋: ' + d.toLocaleString(undefined, opts) + ')' + c.RESET;
};

// fmtReset 의 초압축 버전 — 홈 대시보드처럼 한 줄에 두 윈도우의 리셋 시각을
// 함께 넣어야 할 때, 라벨/괄호 없이 시각만 반환한다. Links 박스는 폭이 좁아
// (보통 40컬럼 미만) toLocaleString 의 "Sun 9:00 AM" 류 가변 길이 출력 대신
// 고정 폭의 24시간제(HH:mm, 오늘이 아니면 M/D HH:mm)를 직접 포맷한다.
const fmtResetCompact = (resetsAt) => {
  if (!resetsAt) return '';
  const d = new Date(resetsAt);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const now = new Date();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
};

// 고정 형식 타임스탬프: YYYY-MM-DD HH:mm:ss (로케일 비의존).
function fmtFixedTimestamp(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// 홈 화면 Links 박스 하단의 사용량 대시보드 위젯 라인 생성.
// 읽기 전용 — void_init 이 데워둔 캐시(lib/usageDb.js)와 init-status 마커만 읽고,
// 절대 새 조회(네트워크/PTY)를 트리거하지 않는다. 넓은 화면에서 Links 박스를
// 실제로 그릴 때만 ui.js 가 lazy 하게 호출한다.
function buildHomeDashboardLines() {
  const lines = [];

  let init = null;
  try { init = require('./lib/storage').getInitStatus(); } catch {}
  if (init && init.ranAt) {
    const t = new Date(init.ranAt).toTimeString().slice(0, 8);
    const mark = init.ok ? c.ok + '✓' + c.RESET : c.warn + '✗' + c.RESET;
    lines.push(` ${c.muted2}⚡ init${c.RESET} ${mark} ${c.muted2}${t} · 세션 ${init.sessionsWarmed || 0}개${c.RESET}`);
  } else {
    lines.push(` ${c.muted2}⚡ init · 아직 실행 전${c.RESET}`);
  }

  const last = getLast();
  const tool = last ? findTool(last.toolName) : null;
  const toolCmd = ((last && last.sessionToolCommand) || (tool && tool.command) || '').toLowerCase();
  if (!last || (toolCmd !== 'claude' && toolCmd !== 'codex')) {
    lines.push(` ${c.muted}사용량 데이터 없음${c.RESET}`);
    return lines;
  }

  let entry = null;
  try { entry = require('./lib/usageDb').getUsageCacheEntry(toolCmd, last.sessionName || 'default'); } catch {}

  const tsPart = entry && entry.timestamp ? ` - ${fmtFixedTimestamp(entry.timestamp)}` : '';
  lines.push(` ${c.signal}📊 ${describeLaunch(last)}${c.muted2}${tsPart}${c.RESET}`);

  if (!entry || (!entry.session && !entry.weekly)) {
    lines.push(`    ${c.muted}사용량 데이터 없음${c.RESET}`);
    return lines;
  }

  const pctPart = (label, win) => {
    if (!win) return c.muted2 + label + ' --%' + c.RESET;
    const pct = Math.round(win.usedPercent);
    return c.muted2 + label + ' ' + c.RESET + bandColor(pct) + pct + '%' + c.RESET;
  };
  const resetPart = (win) => {
    if (!win || !win.resetsAt) return '';
    const t = fmtResetCompact(win.resetsAt);
    return t ? c.muted2 + '(' + t + ')' + c.RESET : '';
  };
  const sessionResetStr = resetPart(entry.session);
  const weeklyResetStr = resetPart(entry.weekly);
  lines.push('    ' + pctPart('세션', entry.session) + (sessionResetStr ? ' ' + sessionResetStr : '') +
    c.muted2 + ' · ' + c.RESET + pctPart('주간', entry.weekly) + (weeklyResetStr ? ' ' + weeklyResetStr : ''));
  return lines;
}

function getHelpText() {
  const toolList = config.tools.map(t => `  void ${t.command} [args...]`).join('\n');
  return [
    'VOID//ai-launcher 도움말',
    '',
    'Usage:',
    '  void',
    '  void --help',
    '  void host',
    '  void prompt',
    '  void tokens',
    '  void sessions',
    '  void update',
    '  void notify --add-channel <alias> --api-key <token> --send-to <chatId[,chatId2]>',
    '  void notify --list-channels',
    '  void notify --send --to <alias> --subject <subject> --content <content>',
    '  void notify-worker',
    '  void daemon <start|stop|status|restart>',
    '  void proxy <start|stop|status|restart>',
    '  void browser <list|new|import|start|view|stop|debug|rm> [name]   (자세히: void browser help)',
    '  void export [프로필...] [--out <경로>]   (프로필별 Claude 로그인 파일을 zip 하나로 — void export --help)',
    '  void import <zip> [--yes] [--force] [--with-default]   (void export 로 만든 zip 을 이 PC 프로필에 반영 — void import --help)',
    '  void sync <export|import> ...   (다른 PC 와 일회성 로그인 전달, 코드 페어링 — void sync --help)',
    '  void switch <status|migrate|undo|auto|priority|prompt|notify|max>   (실행 중 claude 계정 전환 — 공유 대화 저장소·자동 전환 설정, void switch --help)',
    '  void orca <status|pull|push>   (같은 PC 의 Orca Claude 계정과 로그인 파일 하나를 공유 — void orca --help)',
    '  void mcp <list|sync [--apply]>',
    '  void <tool> [args...] [--anon] [--browser <프로필>]',
    '  void <tool> --profile <세션> [--resume <id>] [args...]   (메뉴 없이 그 프로필로 직행)',
    '  void <tool> --profile <세션> --login <프로필> ...         (이 실행만 다른 프로필의 로그인 사용 — soft, 저장 안 함)',
    '',
    'Configured tools:',
    toolList,
    '',
    'Examples:',
    '  void codex --help',
    '  void codex exec "review this repo"',
    '  void claude --anon',
    '  void host',
    '  void notify --send --to my-telegram --subject "빌드 완료" --content "성공"',
    '  void daemon start',
    '  void proxy start',
    '',
    '1. 주요 메뉴 설명',
    '   - History: 최근에 실행했던 도구와 인수들을 간편하게 재실행합니다.',
    '   - VOID 설정: 테마와 프레임 여백을 메뉴에서 직접 바꾸고 즉시 적용합니다.',
    '   - LLM CLI 세션관리: AI 클라이언트(Claude, Codex, agy)의 개별 세션을 관리합니다.',
    '   - 토큰 및 인증 관리: API 토큰이나 외부 서비스 자격 증명을 관리합니다.',
    '   - Personal Assistant(고급 모드): 상주 AI 어시스턴트 프로필을 만들고 채팅 화면에서 대화합니다.',
    '',
    '2. 터미널 조작 방법',
    '   - ↑ / ↓ : 메뉴 항목 이동',
    '   - ← / → : 가로 캐러셀 옵션 변경 (일반 실행의 대상 모델 등)',
    '   - Enter / 단축키 : 선택한 항목 즉시 실행',
    '   - ESC / 0 : 이전 메뉴로 돌아가기',
    '   - : (콜론) : svc 스타일의 셸 명령어 모드로 즉시 진입',
    '   - Ctrl + C : 언제든지 런처 강제 종료',
    '   - Ctrl + D (또는 exit 입력) : tmux 세션이나 호스트 셸 실행 중 런처 메뉴(svc)로 안전하게 복귀',
    '',
    '3. 텍스트 복사 (클립보드)',
    '   - tmux 세션 내에서는 mouse on 모드로 인해 마우스 드래그 선택이 tmux 내부 버퍼로 들어갑니다.',
    '   - Shift + 마우스 드래그 : tmux를 우회하여 터미널이 직접 선택 → OS 클립보드에 복사',
  ].join('\n');
}

function printHelp() {
  process.stdout.write(getHelpText() + '\n');
}

// void-context 자동 기록 — named session 실행(launch)에서만 동작한다. 일반/익명 실행은
// 절대 건드리지 않는다. 완전 fail-open: void-context/dJinn 이 없거나 어떤 이유로든 예외를
// 던지면 이 함수는 그냥 조용히 아무 일도 하지 않은 것처럼 리턴한다 — 실행(launch) 흐름에는
// 절대 영향을 주지 않는다(HARD INVARIANT). lib/voidContext.js 는 "노출 전용" 설계상 provider
// 가 PROVIDERS={anthropic,openai,google} 밖이면 putContext 가 throw 하므로, agy 처럼 매핑
// 불가능한 toolCommand 는 lib/voidContextAutoRecord.js#computeContextUpdate 가 null 을 반환해
// putContext 호출 자체를 건너뛴다(순수 판단 로직은 그 파일에 있고, 여기서는 실제 그래프 I/O +
// 에러 스월로우만 담당한다).
function autoRecordVoidContextLaunch(sessionName, toolCommand) {
  spawnVoidContextRecorder(['launch', sessionName, toolCommand || '', process.cwd()]);
}

// 세션 종료 시각을 task_context 엔트리로 남기는 선택적 마커 — 역시 detached 자식이 처리(종료 지연 없음).
function autoRecordVoidContextExit(sessionName) {
  spawnVoidContextRecorder(['exit', sessionName]);
}

// void-context 기록은 동기 DB 호출(락이면 수 초 블로킹)이라 launcher 프로세스에서 직접 돌리지 않는다 —
// 도구 실행/종료의 critical path 밖에서 별도 detached 프로세스로 fire-and-forget. 완전 fail-open.
function spawnVoidContextRecorder(args) {
  try {
    const child = require('child_process').spawn(process.execPath, [path.join(__dirname, 'lib', 'voidContextRecordCli.js'), ...args], {
      detached: true, stdio: 'ignore', windowsHide: true,
      timeout: 15000, // launch 기록은 부모가 오래 살아 있으므로 하드 타임아웃이 실제로 적용된다(exit 기록은 부모 종료와 함께 자식이 자체 완료)
    });
    child.on('error', () => {});
    child.unref();
  } catch { /* fail-open */ }
}

// 터미널 창/탭 타이틀을 OSC 로 설정한다. void 는 자식 CLI 출력을 @xterm/headless
// 로 흡수해 프레임에 재렌더하므로 자식(claude 등)의 타이틀 시퀀스가 실제 터미널에
// 닿지 않는다 — 따라서 여기서 쓴 타이틀이 세션 내내 유지된다. 여러 탭이 모두
// "void" 로만 보여 구분이 안 되던 문제 해결(예: void-claude[wellconn]).
function setTermTitle(title) {
  try { process.stdout.write(`\x1b]0;${title}\x07`); } catch {}
}

// mode: false = 일반 | 'anon' = 익명 | string = 세션명
// opts.browser: void browser 프로필 이름 — 이번 실행에 한해 헤드리스 브라우저 MCP 를 붙인다(opt-in, 기본 없음).
async function launchTool(tool, mode, extraArgs = [], opts = {}) {
  let attached = null;
  if (opts.browser) {
    const link = require('./lib/voidBrowserLink');
    attached = await link.attach(opts.browser, tool.command, { io: opts.io || link.menuIo(ui) });
    if (attached.abort) return;
    if (attached.skip) attached = null;
  }
  try { await launchToolInner(tool, mode, extraArgs, attached ? attached.args : []); }
  finally { if (attached) await attached.cleanup(); }
}

async function launchToolInner(tool, mode, extraArgs = [], attachArgs = []) {
  const isAnon = mode === 'anon';
  const session = (mode && typeof mode === 'object' && mode.type === 'session') ? mode.session : null;
  const sessionName = session ? session.name : ((mode && typeof mode === 'string' && mode !== 'anon') ? mode : null);
  const sessionToolCommand = session ? session.toolCommand : null;
  // 메뉴 종료 직후 raw/no-echo + launching 화면 즉시 — 아래 저장/기록/래퍼 준비 동안 키 echo(^[[B) 방지.
  require('./lib/launchTrace').start(`${sessionToolCommand || tool.command}:${sessionName || (isAnon ? 'anon' : '')}`);
  boot.begin('기록 저장 중', `launching ${tool.name}${sessionName ? ` [${sessionName}]` : ''}`);
  boot.step('기록 저장 (last/history)');
  saveLast({ toolName: tool.name, isAnon, sessionName, sessionToolCommand, extraArgs });
  appendHistory({ toolName: tool.name, isAnon, sessionName, sessionToolCommand, extraArgs });

  // 탭 구분용 타이틀: void-<cli>[<session>] (익명은 [anon], 일반은 접미사 없음).
  const titleCli = sessionToolCommand || tool.command || tool.name;
  const titleSuffix = sessionName ? `[${sessionName}]` : (isAnon ? '[anon]' : '');
  setTermTitle(`void-${titleCli}${titleSuffix}`);
  try { require('./lib/messaging/registry').updateSelf({ tool: titleCli, session: sessionName || null }); } catch {}

  boot.step('void-context 기록');
  if (!embedded && sessionName) {
    autoRecordVoidContextLaunch(sessionName, sessionToolCommand || tool.command);
  }

  boot.step('세션 환경 준비 중');
  await runTool(tool, mode, c, config, [...extraArgs, ...attachArgs], extraArgs); // attachArgs 는 임시 경로를 담으므로 history 에 넣지 않는다
  boot.end({ keepRaw: false });
  require('./lib/launchTrace').finish(); // 첫 출력 전에 끝난 경우(실패 등)에도 기록 마감 — 이미 마감됐으면 no-op

  if (!embedded && sessionName) {
    autoRecordVoidContextExit(sessionName);
  }
  setTermTitle('void');
  try { require('./lib/messaging/registry').updateSelf({ tool: null, session: null }); } catch {}
}

// ── args 직행 ─────────────────────────────────────────────

async function handleArgs(argv) {
  const [cmd, ...restArgs] = argv;
  let rest = restArgs;

  if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return;
  }

  switch (cmd.toLowerCase()) {
    case 'prompt': {
      const { promptMode } = require('./lib/prompt');
      await promptMode(rest.join(' '), config, c);
      return;
    }
    case 'tokens': {
      const { tokensMenu } = require('./lib/tokens');
      await tokensMenu(c);
      return;
    }
    case 'sessions': {
      const { terminalSessionsMenu } = require('./lib/sessions');
      await terminalSessionsMenu(config, c);
      return;
    }
    case 'host': {
      await runHostShell(c, config);
      return;
    }
    case 'notify-worker': {
      // 1분 간격 cron/데몬이 호출하는 순수 1회 실행 — 대화형 메뉴 없이 헤드리스로 끝난다.
      // runWorkerOnce 자체는 드라이버(cron 한 줄이든, 상주 데몬의 setInterval 루프든)를
      // 전혀 몰라도 되게 설계돼 있다 — 여기서는 그중 "1회 수동/스크립트 실행" 드라이버 역할만 한다.
      const { runWorkerOnce } = require('./lib/voidNotify');
      const summary = await runWorkerOnce();
      console.log(
        `processed=${summary.processed} sent=${summary.sent} failed=${summary.failed} deferred=${summary.deferred ?? 0}` +
        (summary.error ? ` error=${summary.error}` : '')
      );
      return;
    }
    case 'notify': {
      await handleNotifyCli(rest);
      return;
    }
    case 'daemon': {
      await handleDaemonCli(rest);
      return;
    }
    case 'link': {
      if (rest[0] === 'serve' || rest[0] === 'version') { require('./lib/link/serve').early(rest); return new Promise(() => {}); }
      await require('./lib/link/cli').cli(rest);
      return;
    }
    case 'browser': {
      const vb = require('./lib/voidBrowser');
      await vb.cli(rest).catch(e => { console.error(e.message); process.exitCode = 1; });
      return;
    }
    case 'export': {
      try { require('./lib/voidExport').cli(rest); } catch (e) { console.error(e.message); process.exitCode = 1; }
      return;
    }
    case 'import': {
      try { await require('./lib/voidImport').cli(rest); } catch (e) { console.error(e.message); process.exitCode = 1; }
      return;
    }
    case 'orca': {
      try { await require('./lib/voidOrca').cli(rest); } catch (e) { console.error(e.message); process.exitCode = 1; }
      return;
    }
    case 'switch': {
      try { await require('./lib/sessionSwitchCli').cli(rest); } catch (e) { console.error(e.message); process.exitCode = 1; }
      return;
    }
    case 'sync': {
      try { await require('./lib/voidSync').cli(rest); } catch (e) { console.error(e.message); process.exitCode = 1; }
      return;
    }
    case 'proxy': {
      await handleProxyCli(rest);
      return;
    }
    case 'mcp': {
      await handleMcpCli(rest);
      return;
    }
    case 'update': {
      // 인수 직행(void update) — 대화형 메뉴가 아니므로 확인 프롬프트 없이
      // checkUpdate → (뒤처져 있으면) applyUpdate 를 그대로 실행한다. 이미
      // void update 를 명시적으로 입력한 것 자체가 사용자의 동의다.
      const selfUpdate = require('./lib/selfUpdate');
      const check = selfUpdate.checkUpdate();
      if (!check.available) {
        console.log('git 저장소가 아니어서 자동 업데이트를 사용할 수 없습니다.');
        return;
      }
      if (!check.clean) {
        console.log('로컬에 커밋되지 않은 변경 사항이 있어 업데이트를 건너뜁니다.');
        return;
      }
      if (!check.behind) {
        console.log('이미 최신 버전입니다.');
        return;
      }
      console.log(`업데이트가 있습니다 (${check.behind}개 커밋 뒤처짐) — 적용 중...`);
      const result = selfUpdate.applyUpdate();
      if (result.ok) {
        console.log('업데이트 완료' + (result.npmFailed ? ' (npm install 실패 — 수동 확인 필요)' : ''));
      } else {
        console.log(`업데이트 실패: ${result.reason || '알 수 없는 오류'}`);
      }
      return;
    }
    default: {
      const tool = findTool(cmd);
      if (!tool) {
        process.stderr.write(c.warn + `오류: '${cmd}' 를 찾을 수 없습니다.\n` + c.RESET);
        process.exit(1);
      }
      // void <tool> --profile <이름> [--resume <id> ...]: 메뉴 없이 그 네임드 세션 프로필로 직행(--profile 만 void 가 소비, 나머지는 도구로 통과).
      const pa = require('./lib/voidReboot').parseProfileArg(rest);
      if (pa.error) { process.stderr.write(c.warn + '사용법: void <tool> --profile <프로필이름> [도구 인자...]\n' + c.RESET); process.exit(1); }
      let profileSession = null;
      if (pa.profile) {
        profileSession = require('./lib/storage').getSession(pa.profile, tool.command);
        if (!profileSession) {
          const names = require('./lib/storage').getSessions().filter(s => (s.toolCommand || 'claude') === tool.command).map(s => s.name);
          process.stderr.write(c.warn + `오류: ${tool.command} 프로필 '${pa.profile}' 이 없습니다.${names.length ? ' (있는 프로필: ' + names.join(', ') + ')' : ''}\n` + c.RESET);
          process.exit(1);
        }
        if (pa.rest.includes('--anon') || pa.rest.includes('-a')) { process.stderr.write(c.warn + '오류: --profile 과 --anon 은 함께 쓸 수 없습니다.\n' + c.RESET); process.exit(1); }
        rest = pa.rest;
      } else if (pa.login) { process.stderr.write(c.warn + '오류: --login 은 --profile 과 함께 씁니다.\n' + c.RESET); process.exit(1); }
      const isAnon = rest.includes('--anon') || rest.includes('-a');
      const bi = rest.indexOf('--browser'); // void <tool> --browser <프로필>
      const browser = bi >= 0 ? rest[bi + 1] : null;
      if (bi >= 0 && (!browser || browser.startsWith('-'))) { process.stderr.write(c.warn + '사용법: void <tool> --browser <프로필이름>\n' + c.RESET); process.exit(1); }
      const extraArgs = rest.filter((arg, i) => arg !== '--anon' && arg !== '-a' && !(bi >= 0 && (i === bi || i === bi + 1)));
      await launchTool(tool, profileSession ? { type: 'session', session: profileSession, login: pa.login } : isAnon ? 'anon' : false, extraArgs, browser ? { browser, io: require('./lib/voidBrowserLink').cliIo() } : {});
    }
  }
}

// `void notify --flag value ...` 를 { flags, positional } 로 파싱한다. `--foo` 다음 토큰이
// `--` 로 시작하지 않으면 그 값을 flags.foo 로 소비하고, 그렇지 않으면(또는 마지막 인자면)
// boolean flags.foo=true 로 취급한다(예: `--send --to x` 에서 --send 는 boolean).
function parseNotifyFlags(rest) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = rest[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

// void-notify 헤드리스 admin CLI(void notify ...) — 채널 등록/조회/삭제와 즉시 발송 큐잉만
// 다룬다. 워커 폴링 자체는 별도 드라이버(notify-worker CLI 또는 향후 상주 데몬)의 몫이라
// 여기서는 건드리지 않는다.
async function handleNotifyCli(rest) {
  const { flags } = parseNotifyFlags(rest);
  const voidNotify = require('./lib/voidNotify');

  if (flags['add-channel']) {
    const alias = flags['add-channel'];
    const kind = typeof flags.kind === 'string' ? flags.kind : 'telegram';
    const apiKey = typeof flags['api-key'] === 'string' ? flags['api-key'] : undefined;
    const sendTo = typeof flags['send-to'] === 'string'
      ? flags['send-to'].split(',').map(s => s.trim()).filter(Boolean)
      : [];
    const label = typeof flags.label === 'string' ? flags.label : undefined;
    const enabled = !flags.disabled;
    try {
      const result = voidNotify.putChannel({ alias, kind, label, api_key: apiKey, send_to: sendTo, enabled });
      console.log(`채널 등록 완료: ${JSON.stringify(result)}`);
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
    return;
  }

  if (flags['list-channels']) {
    console.log(JSON.stringify(voidNotify.listChannels(), null, 2));
    return;
  }

  if (flags['del-channel']) {
    try {
      console.log(JSON.stringify(voidNotify.delChannel(flags['del-channel'])));
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
    return;
  }

  if (flags.send) {
    const providerKey = typeof flags.to === 'string' ? flags.to : flags['provider-key'];
    const subject = flags.subject;
    const content = flags.content;
    const when = typeof flags.when === 'string' ? flags.when : 'now';
    try {
      const result = voidNotify.notify({ when, subject, content, provider_key: providerKey });
      console.log(JSON.stringify(result));
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
    return;
  }

  if (flags['list-queue']) {
    const status = typeof flags.status === 'string' ? flags.status : undefined;
    const channelKey = typeof flags.to === 'string' ? flags.to : undefined;
    console.log(JSON.stringify(voidNotify.listQueue({ channelKey, status }), null, 2));
    return;
  }

  console.log([
    'void notify 사용법:',
    '  void notify --add-channel <alias> --kind telegram --api-key <token> --send-to <chatId[,chatId2]> [--label <label>] [--disabled]',
    '  void notify --list-channels',
    '  void notify --del-channel <alias>',
    '  void notify --send --to <alias> --subject <subject> --content <content> [--when <ISO>]',
    '  void notify --list-queue [--to <alias>] [--status queued|locked|sent|failed]',
  ].join('\n'));
}

// ── voidemon(상주 데몬) 헤드리스 CLI(void daemon ...) ───────────────────────
// lib/voidDaemon.js 가 순수 로직(싱글턴 pidfile + runLoop)을 갖고, 여기서는 프로세스
// 모델(스폰/시그널/대기)만 다룬다 — launcher.js:314-380 근방 다른 헤드리스 case 들과
// 동일한 스타일(요청 파싱 → lib/* 호출 → 결과 출력).

// `void daemon start` 가 스폰하는 실제 백그라운드 프로세스. 이 함수 자체가 실행되는
// 컨텍스트(child_process.spawn 된 detached 자식)에서 싱글턴 pidfile 을 직접 획득한다 —
// "긴 생명주기를 가진 프로세스가 자기 락을 스스로 쥔다" 원칙. SIGTERM/SIGINT 는
// stopRequested 플래그만 세우고, voidDaemon.runLoop 의 기본 sleep 이 1초 단위로
// shouldStop 을 재확인하므로 늦어도 ~1초 안에 루프가 빠져나온다.
async function runDaemonForeground(voidDaemon) {
  const acquired = voidDaemon.acquireSingleton();
  if (!acquired.ok) {
    process.stderr.write(`voidemon: 이미 실행 중입니다(pid ${acquired.pid}) — 시작을 취소합니다.\n`);
    process.exit(1);
  }

  let stopRequested = false;
  const requestStop = () => { stopRequested = true; };
  process.on('SIGTERM', requestStop);
  process.on('SIGINT', requestStop);

  const dobisBridge = require('./lib/voidTelegramBridge');
  console.error(
    `[voidemon] 시작됨 pid=${process.pid} pollMs=${voidDaemon.pollMsFromEnv()} `
    + `dobisBridgePollMs=${dobisBridge.pollMsFromEnv()}`,
  );
  // 두 독립 루프를 같은 프로세스에서 동시에 돈다 — voidNotify(발신, 60초)와 voidTelegramBridge
  // (텔레그램 수신→DOBIS oneshot, 더 짧은 주기)는 서로 다른 워커라 voidDaemon.runLoop 를
  // 각자의 pollMs/workerFn 으로 재사용한다(voidDaemon.js 자체는 수정하지 않음 — runLoop 는
  // 원래부터 driver-agnostic).
  await Promise.all([
    voidDaemon.runLoop({ shouldStop: () => stopRequested }),
    voidDaemon.runLoop({
      shouldStop: () => stopRequested,
      pollMs: dobisBridge.pollMsFromEnv(),
      workerFn: () => dobisBridge.pollOnce(),
    }),
    // void 재기동 "a": 요청 파일이 있을 때만 레지스트리의 재기동 가능 claude void 들에 신호만 보낸다(명령은 저장하지 않는다). 파일이 없으면 readdir 한 번뿐.
    voidDaemon.runLoop({
      shouldStop: () => stopRequested,
      pollMs: 1000,
      workerFn: () => { const VR = require('./lib/voidReboot'); const base = require('./lib/storage').storageDir(); if (fs.existsSync(path.join(base, 'reboot-requests'))) VR.processRequests(base, require('./lib/messaging/registry').listPeers({ includeSelf: true })); },
    }),
    // void link: 켜진 링크마다 ssh 로 dial 해 연결 유지(자체 backoff, 실패는 상태 변화만 로그). fail-open.
    Promise.resolve().then(() => require('./lib/link/manager').runManager({ shouldStop: () => stopRequested, log: (...a) => console.error(...a) })).catch(() => {}),
  ]);
  voidDaemon.releaseSingleton();
  console.error('[voidemon] 정상 종료');
  process.exit(0);
}

// `void daemon start` — 이미 살아있는 인스턴스가 있으면 스폰하지 않고 그대로 반환한다
// (실제 락 획득은 detached 자식(--run)이 스스로 한다 — 여기서 미리 acquire 해버리면 부모
// 프로세스가 락을 쥔 채 바로 죽어버리는 꼴이 된다). readPidFile+isAlive 로 살아있는지만
// 미리 확인하는 "peek" 이며, 이 확인과 자식의 실제 acquire 사이에 극히 좁은 경합 창이
// 있을 수 있으나 voidDaemon.js 상단 주석의 논리(claimOne CAS 가 궁극적 안전망)가 동일하게
// 적용된다.
function startDaemon(voidDaemon) {
  const existingPid = voidDaemon.readPidFile();
  if (existingPid && voidDaemon.isAlive(existingPid)) {
    console.log(`voidemon already running (pid ${existingPid})`);
    return;
  }
  // 실제 detached spawn 은 lib/voidDaemon.js 의 spawnDetachedDaemon() 하나로 통일한다 —
  // ensureDaemonRunning()(아래 main() 의 waker 훅)도 동일 함수를 호출하므로 두 경로가
  // 절대 어긋날(diverge) 수 없다.
  const child = voidDaemon.spawnDetachedDaemon({ entryFile: __filename });
  console.log(`voidemon started (pid ${child.pid})`);
}

// `void daemon stop` — SIGTERM 후 최대 5초간(200ms 간격) 생존 여부를 폴링한다. 정상
// 종료라면 자식이 스스로 releaseSingleton() 해 pidfile 을 지우지만, 혹시 남아있으면(예:
// 강제로 죽어 release 를 못 한 경우) 살아있지 않은 걸 확인한 뒤 우리가 정리한다.
async function stopDaemon(voidDaemon, { quiet = false } = {}) {
  const pid = voidDaemon.readPidFile();
  if (!pid || !voidDaemon.isAlive(pid)) {
    if (pid) { try { fs.unlinkSync(voidDaemon.pidFilePath()); } catch {} }
    if (!quiet) console.log('voidemon is not running');
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (e) {
    if (!quiet) console.log(`voidemon: pid ${pid} 에 신호를 보내지 못했습니다: ${e.message}`);
    return;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && voidDaemon.isAlive(pid)) {
    await new Promise(r => setTimeout(r, 200));
  }
  if (voidDaemon.isAlive(pid)) {
    if (!quiet) console.log(`voidemon: pid ${pid} 가 5초 내에 종료되지 않았습니다`);
    return;
  }
  const remaining = voidDaemon.readPidFile();
  if (remaining === pid) { try { fs.unlinkSync(voidDaemon.pidFilePath()); } catch {} }
  if (!quiet) console.log(`voidemon stopped (pid ${pid})`);
}

function printDaemonStatus(voidDaemon) {
  const pid = voidDaemon.readPidFile();
  const running = pid && voidDaemon.isAlive(pid);
  if (!running) {
    console.log('voidemon: stopped');
    return;
  }
  console.log(`voidemon: running (pid ${pid}, pollMs=${voidDaemon.pollMsFromEnv()})`);
  try {
    const content = fs.readFileSync(voidDaemon.logFilePath(), 'utf8');
    const lines = content.split('\n').filter(Boolean).slice(-10);
    if (lines.length) {
      console.log('--- last log lines ---');
      lines.forEach(l => console.log(l));
    }
  } catch {}
}

// `void mcp` — 공유 MCP 정의(storageDir()/mcp-shared.json) 관리.
// omni 프로파일은 런치 시 자동 주입되므로 sync 대상이 아니다(lib/void-persistent/omniMcp.js).
// 여기서 다루는 건 사용자가 직접 `claude` 를 띄우는 일반 프로파일의 .claude.json 뿐이다.
async function handleMcpCli(rest) {
  const sync = require('./lib/sharedMcpSync');
  const sub = rest[0];

  if (sub === 'list') {
    const shared = sync.readSharedMcpServers();
    const names = Object.keys(shared);
    console.log(`공유 MCP 정의: ${sync.sharedMcpPath()}`);
    if (!names.length) { console.log('  (등록된 서버 없음)'); return; }
    for (const n of names) {
      const s = shared[n];
      console.log(`  ${n}  —  ${s.command} ${(s.args || []).join(' ')}`);
    }
    return;
  }

  if (sub === 'sync') {
    const apply = rest.includes('--apply');
    const { shared, plans } = sync.planAll();
    const names = Object.keys(shared);
    if (!names.length) { console.log('공유 MCP 정의가 비어 있다 — 할 일 없음.'); return; }
    console.log(`공유 서버 ${names.length}종: ${names.join(', ')}\n`);
    let touched = 0;
    for (const p of plans) {
      if (p.skip) { console.log(`  (건너뜀) ${p.dir} — ${p.reason}`); continue; }
      if (!p.changed) { console.log(`  (최신)   ${p.dir}`); continue; }
      touched++;
      const what = [p.added.length ? `추가 ${p.added.join(',')}` : null,
                    p.updated.length ? `갱신 ${p.updated.join(',')}` : null].filter(Boolean).join(' / ');
      console.log(`  ${apply ? '반영' : '(dry)'} ${p.dir} — ${what}`);
      if (apply) sync.applyPlan(p, shared);
    }
    console.log(`\n대상 ${touched}개.` + (apply ? ' 원본은 .claude.json.bak-<시각> 으로 백업했다.'
                                                : ' dry-run 이었다. 실제로 반영하려면 --apply 를 붙여라.'));
    return;
  }

  console.log('usage:');
  console.log('  void mcp list              공유 MCP 정의 목록');
  console.log('  void mcp sync [--apply]    일반 claude 프로파일에 병합 (기본 dry-run)');
}

async function handleDaemonCli(rest) {
  const sub = (rest[0] || '').toLowerCase();
  const voidDaemon = require('./lib/voidDaemon');

  switch (sub) {
    case 'start':
      startDaemon(voidDaemon);
      return;
    case '--run': // 내부용 — daemon start 가 스폰하는 detached 자식이 실행하는 진입점
      await runDaemonForeground(voidDaemon);
      return;
    case 'stop':
      await stopDaemon(voidDaemon);
      return;
    case 'status':
      printDaemonStatus(voidDaemon);
      return;
    case 'restart':
      await stopDaemon(voidDaemon, { quiet: true });
      startDaemon(voidDaemon);
      return;
    default:
      console.log([
        'void daemon 사용법:',
        '  void daemon start    — voidemon(상주 알림 워커)을 백그라운드로 시작',
        '  void daemon stop     — 실행 중인 voidemon 을 정상 종료',
        '  void daemon status   — 실행 여부/PID/최근 로그 확인',
        '  void daemon restart  — stop 후 start',
      ].join('\n'));
      return;
  }
}

// ── model-proxy(투명 CONNECT 프록시) 헤드리스 CLI(void proxy ...) ───────────────────────
// lib/modelProxy.js 가 순수 프록시 로직(CA 로딩 + CONNECT 서버 구성)을 갖고, 여기서는
// lib/voidDaemon.js 의 싱글턴 pidfile 프리미티브(acquireSingleton/releaseSingleton/isAlive/
// readPidFile)를 별도 pidfile 경로(modelProxy.pidFilePath())로 재사용해 프로세스 모델만
// 다룬다 — voidDaemon.js 자체는 건드리지 않는다(그 pidfile 은 void-notify 전용). 프록시는
// voidemon 의 runLoop 에 얹지 않는다: 리스닝 서버이지 폴 루프가 아니고, 프록시 포트 바인딩
// 실패가 알림 발송 데몬을 절대 끌고 내려가면 안 되기 때문(CLAUDE.md: voidemon 은
// void-notify 의 유일한 스케줄러). voidDaemon.spawnDetachedDaemon() 은 자식 argv 를
// `<entryFile> daemon --run` 으로 하드코딩하고 있어 `proxy --run` 에는 그대로 재사용할 수
// 없으므로, 동일한 detached-spawn 방식(child_process.spawn + stdio→logFile + unref)만 그대로
// 미러링한 로컬 버전을 둔다.
function spawnDetachedProxy({ logFile }) {
  const logFd = fs.openSync(logFile, 'a');
  let child;
  try {
    child = require('child_process').spawn(process.execPath, [__filename, 'proxy', '--run'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.unref();
  } finally {
    try { fs.closeSync(logFd); } catch {}
  }
  return child;
}

// `void proxy --run` 이 스폰되는 실제 백그라운드 프로세스가 실행하는 진입점. 이 함수
// 자체가 실행되는 컨텍스트(detached 자식)에서 싱글턴 pidfile 을 직접 획득한다 — "긴
// 생명주기를 가진 프로세스가 자기 락을 스스로 쥔다" 원칙(runDaemonForeground 와 동일).
// 단, 데몬과 달리 프록시는 사용자가 명시적으로 시작한 서비스이므로 포트 바인딩 실패는
// fail-open 하지 않고 크게 실패한다(요청받은 CLAUDE.md 의 예외 사항).
async function runProxyForeground(voidDaemon, modelProxy) {
  const pidFile = modelProxy.pidFilePath();
  const acquired = voidDaemon.acquireSingleton({ pidFile });
  if (!acquired.ok) {
    process.stderr.write(`model-proxy: 이미 실행 중입니다(pid ${acquired.pid}) — 시작을 취소합니다.\n`);
    process.exit(1);
    return;
  }

  const port = modelProxy.portFromEnv();
  let front;
  let ca;
  try {
    ({ front, ca } = modelProxy.createProxy({ hosts: modelProxy.DEFAULT_HOSTS }));
  } catch (e) {
    voidDaemon.releaseSingleton({ pidFile });
    console.error(`[model-proxy] FATAL: CA/서버 초기화 실패: ${e.message}`);
    process.exit(1);
    return;
  }

  if (ca.reminted) {
    console.error(`[model-proxy] CA material (재)발급됨 (reason=${ca.reason}) — 클라이언트는 새 ca.crt 를 다시 신뢰해야 하며, 실행 중인 AI 툴을 재시작해야 합니다.`);
  }
  console.error(`[model-proxy] ca.crt: ${path.join(ca.dir, 'ca.crt')}`);

  // 파일 맨 아래(main().then(() => process.exit(...)))가 main() 이 resolve 되는 즉시
  // 프로세스를 종료시킨다(다른 종료 경로가 이미 stdin raw-mode 핸들 때문에 process.exit()
  // 을 명시 호출하는 것과 맞추기 위한 belt-and-suspenders 장치). 즉, front.listen() 이
  // 성공한 시점에 바로 resolve 해버리면 막 띄운 서버가 그 즉시 죽는다 — 이 Promise 는
  // "정지 요청을 받고 실제로 종료를 마칠 때"만 resolve 해야, 서비스의 전체 수명 동안
  // 프로세스가 살아있는다(=daemon 의 runLoop 와 동등한 역할, 다만 리스닝 서버라 폴 루프가
  // 아니라 이 Promise 로 "계속 살아있기"를 구현).
  await new Promise((resolve) => {
    let stopRequested = false;
    const requestStop = () => {
      if (stopRequested) return;
      stopRequested = true;
      console.error('[model-proxy] 종료 중...');
      front.close(() => {
        voidDaemon.releaseSingleton({ pidFile });
        console.error('[model-proxy] 정상 종료');
        resolve();
      });
    };
    process.on('SIGTERM', requestStop);
    process.on('SIGINT', requestStop);

    // 사용자가 명시적으로 시작한 서비스의 포트 바인딩 실패는 fail-open 하지 않는다 —
    // launcher.js 곳곳의 fail-open 훅(void-context 자동 기록, ensureDaemonRunning 등)과
    // 달리 크게 실패해야 한다는 것이 이 스펙의 명시적 예외 사항이다.
    front.once('error', (err) => {
      voidDaemon.releaseSingleton({ pidFile });
      console.error(`[model-proxy] FATAL: 리슨 실패(포트 ${port}): ${err.message}`);
      process.exit(1);
    });
    front.listen(port, '127.0.0.1', () => {
      console.error(`[model-proxy] listening on http://127.0.0.1:${port} pid=${process.pid}`);
      console.error(`[model-proxy] intercepting: ${modelProxy.DEFAULT_HOSTS.join(', ')} — 그 외 모든 CONNECT 대상은 손대지 않는 blind TCP 터널입니다.`);
    });
  });
}

// `void proxy start` — 이미 살아있는 인스턴스가 있으면 스폰하지 않고 그대로 반환한다
// (실제 락 획득은 detached 자식(--run)이 스스로 한다 — startDaemon 과 동일한 이유).
function startProxy(voidDaemon, modelProxy) {
  const pidFile = modelProxy.pidFilePath();
  const existingPid = voidDaemon.readPidFile({ pidFile });
  if (existingPid && voidDaemon.isAlive(existingPid)) {
    console.log(`model-proxy already running (pid ${existingPid})`);
    return;
  }
  const child = spawnDetachedProxy({ logFile: modelProxy.logFilePath() });
  console.log(`model-proxy started (pid ${child.pid}, port ${modelProxy.portFromEnv()})`);
}

// `void proxy stop` — SIGTERM 후 최대 5초간(200ms 간격) 생존 여부를 폴링한다.
async function stopProxy(voidDaemon, modelProxy, { quiet = false } = {}) {
  const pidFile = modelProxy.pidFilePath();
  const pid = voidDaemon.readPidFile({ pidFile });
  if (!pid || !voidDaemon.isAlive(pid)) {
    if (pid) { try { fs.unlinkSync(pidFile); } catch {} }
    if (!quiet) console.log('model-proxy is not running');
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (e) {
    if (!quiet) console.log(`model-proxy: pid ${pid} 에 신호를 보내지 못했습니다: ${e.message}`);
    return;
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && voidDaemon.isAlive(pid)) {
    await new Promise(r => setTimeout(r, 200));
  }
  if (voidDaemon.isAlive(pid)) {
    if (!quiet) console.log(`model-proxy: pid ${pid} 가 5초 내에 종료되지 않았습니다`);
    return;
  }
  const remaining = voidDaemon.readPidFile({ pidFile });
  if (remaining === pid) { try { fs.unlinkSync(pidFile); } catch {} }
  if (!quiet) console.log(`model-proxy stopped (pid ${pid})`);
}

function printProxyStatus(voidDaemon, modelProxy) {
  const pidFile = modelProxy.pidFilePath();
  const pid = voidDaemon.readPidFile({ pidFile });
  const running = pid && voidDaemon.isAlive(pid);
  if (!running) {
    console.log('model-proxy: stopped');
    return;
  }
  console.log(`model-proxy: running (pid ${pid}, port=${modelProxy.portFromEnv()})`);
  try {
    const content = fs.readFileSync(modelProxy.logFilePath(), 'utf8');
    const lines = content.split('\n').filter(Boolean).slice(-10);
    if (lines.length) {
      console.log('--- last log lines ---');
      lines.forEach(l => console.log(l));
    }
  } catch {}
}

async function handleProxyCli(rest) {
  const sub = (rest[0] || '').toLowerCase();
  const voidDaemon = require('./lib/voidDaemon');
  const modelProxy = require('./lib/modelProxy');

  switch (sub) {
    case 'start':
      startProxy(voidDaemon, modelProxy);
      return;
    case '--run': // 내부용 — proxy start 가 스폰하는 detached 자식이 실행하는 진입점
      await runProxyForeground(voidDaemon, modelProxy);
      return;
    case 'stop':
      await stopProxy(voidDaemon, modelProxy);
      return;
    case 'status':
      printProxyStatus(voidDaemon, modelProxy);
      return;
    case 'restart':
      await stopProxy(voidDaemon, modelProxy, { quiet: true });
      startProxy(voidDaemon, modelProxy);
      return;
    default:
      console.log([
        'void proxy 사용법:',
        '  void proxy start    — model-proxy(투명 CONNECT 프록시)를 백그라운드로 시작',
        '  void proxy stop     — 실행 중인 model-proxy 를 정상 종료',
        '  void proxy status   — 실행 여부/PID/최근 로그 확인',
        '  void proxy restart  — stop 후 start',
        '',
        `기본 포트: ${require('./lib/modelProxy').DEFAULT_PORT} (VOID_MODEL_PROXY_PORT 로 오버라이드)`,
        '사용 예:',
        '  void proxy start',
        '  HTTPS_PROXY=http://127.0.0.1:8788 HTTP_PROXY=http://127.0.0.1:8788 \\',
        '  NODE_EXTRA_CA_CERTS=<storageDir>/model-proxy/ca.crt claude',
      ].join('\n'));
      return;
  }
}

// ── 메뉴 트리 ─────────────────────────────────────────────

async function showHistoryMenu(returnToMain = true) {
  const history = getHistory().slice(0, 9);
  if (history.length === 0) {
    await ui.message('실행 이력이 없습니다.');
    if (returnToMain) return showMainMenu();
    return;
  }
  const items = history.map((h, i) => {
    return { key: String(i + 1), label: describeLaunch(h), desc: timeSince(h.timestamp) };
  });
  const sel = await ui.menu('History', items, { back: true });
  if (!sel) {
    if (returnToMain) return showMainMenu();
    return;
  }
  const h = history[Number(sel.key) - 1];
  const tool = findTool(h.toolName);
  // history.json 스냅샷은 tokenService/tokenAlias 등을 담지 않으므로(당시엔
  // 없던 필드일 수도 있고, 이후 연결/변경됐을 수도 있음) — 여기서 즉석
  //재구성하지 않고 storage.getSession()으로 현재 살아있는 세션 레코드를
  // 그대로 조회한다. 세션이 그 사이 삭제됐으면(getSession이 못 찾으면) 예전과
  // 동일한 최소 재구성으로 폴백한다.
  const historyToolCommand = h.sessionToolCommand || tool?.command || 'claude';
  const liveSession = h.sessionName ? getSession(h.sessionName, historyToolCommand) : null;
  const mode = h.sessionName
    ? {
      type: 'session',
      session: liveSession || {
        name: h.sessionName,
        toolCommand: historyToolCommand,
        configDir: resolveSessionConfigDir(historyToolCommand, h.sessionName),
      },
    }
    : (h.isAnon ? 'anon' : false);
  if (tool) await launchTool(tool, mode, h.extraArgs || []);
}

// ── 옵션 목록 빌드 ────────────────────────────────────────

function buildTokenOptions() {
  const { getAllTokens } = require('./lib/config');
  const all = getAllTokens();
  const opts = [];
  for (const [svc, aliases] of Object.entries(all)) {
    for (const alias of Object.keys(aliases)) {
      opts.push(`${svc}/${alias}`);
    }
  }
  return opts.length > 0 ? opts : ['(없음)'];
}

function buildSessionOptions() {
  const { getSessions } = require('./lib/storage');
  const sessions = getSessions();
  return sessions.length > 0 ? sessions.map(s => `${s.toolCommand || 'claude'}:${s.name}`) : ['(없음)'];
}

function buildQuickStartTargets(last) {
  const { getSessions } = require('./lib/storage');
  const sessionTargets = getSessions()
    .map(session => {
      const command = (session.toolCommand || 'claude').toLowerCase();
      const tool = config.tools.find(t => (t.command || '').toLowerCase() === command);
      if (!tool) return null;
      return {
        tool,
        mode: { type: 'session', session },
        label: `${tool.name} [${session.name}]`,
        matchesLast: Boolean(last && last.sessionName === session.name &&
          (last.sessionToolCommand || tool.command).toLowerCase() === command),
      };
    })
    .filter(Boolean);

  const normalTargets = config.tools.map(tool => ({
    tool,
    mode: false,
    label: tool.name,
    matchesLast: Boolean(last && !last.sessionName && !last.isAnon &&
      (last.toolName || '').toLowerCase() === tool.name.toLowerCase()),
  }));

  let assistantTargets = [];
  try {
    const assistant = require('./lib/assistant');
    assistantTargets = assistant.listAssistantProfiles().map(profile => ({
      type: 'assistant',
      profileName: profile.name,
      label: `개인비서 - ${profile.name}`,
      matchesLast: false,
    }));
  } catch {}

  const targets = [...sessionTargets, ...normalTargets, ...assistantTargets];
  const lastTargetIndex = targets.findIndex(target => target.matchesLast);
  return {
    targets,
    options: targets.map(target => target.label),
    optionIndex: lastTargetIndex >= 0 ? lastTargetIndex : 0,
  };
}

const HOME_LINKS = [
  { label: '🏠 Doil G.W', url: 'https://doil.me' },
  { label: '💻 ADMIN console', url: 'https://doil.me/admin' },
  { label: '🎫 Plane', url: 'https://plane.doil.me/' },
  { label: '📚 Doyclopedia', url: 'https://doiloppa.notion.site/' },
];

const GLOBAL_SKILLS_DIR = path.join(__dirname, '_global', 'g_skills');

function globalPluginManagerPrompt(tool, session) {
  return [
    'You are the VOID Global Plugin Manager for this named CLI profile.',
    '',
    `Selected profile: ${tool.name} [${session.name}]`,
    `Profile root: ${session.configDir || '(managed by VOID)'}`,
    `Shared skills directory: ${GLOBAL_SKILLS_DIR}`,
    '',
    'Help the user install, update, inspect, or remove reusable Skills and MCP integrations.',
    'Before changing anything, explain the target, source, affected profiles, and required authentication.',
    'Keep reusable skill files in the shared skills directory; do not duplicate them into individual profiles.',
    'Do not delete or overwrite existing skills, MCP configuration, or credentials without explicit approval.',
    'For MCP integrations, use this selected profile\'s supported configuration format and clearly state whether the change is profile-local or can be shared.',
    'Start by asking what Skill or MCP integration the user wants to manage.',
  ].join('\n');
}

async function showGlobalPluginMenu() {
  const { getSessions } = require('./lib/storage');
  const targets = getSessions()
    .map(session => ({
      session,
      tool: config.tools.find(tool =>
        (tool.command || '').toLowerCase() === (session.toolCommand || 'claude').toLowerCase()),
    }))
    .filter(target => target.tool && toolSupportsSessions(target.tool));

  if (targets.length === 0) {
    await ui.message('Global Plugin 관리는 등록된 CLI 세션이 있을 때 사용할 수 있습니다.');
    return;
  }

  const items = targets.map((target, index) => ({
    key: String(index + 1),
    label: `${target.tool.name} [${target.session.name}]`,
    desc: '이 세션의 AI로 Skills / MCP 관리',
  }));
  const selection = await ui.menu('Global Plugin 관리 — 세션 선택', items, { back: true });
  if (!selection) return;

  const target = targets[Number(selection.key) - 1];
  if (!target) return;
  fs.mkdirSync(GLOBAL_SKILLS_DIR, { recursive: true, mode: 0o700 });
  await launchTool(
    target.tool,
    { type: 'session', session: target.session },
    [globalPluginManagerPrompt(target.tool, target.session)],
  );
}

// ── Config 서브메뉴 ───────────────────────────────────────

// VOID 설정 — 네이티브 TUI 설정 화면. 테마 콤보 행을 좌우로 넘기면 화면
// 전체가 즉시 해당 테마로 다시 그려진다(설정 화면 자체가 프리뷰). ESC 는
// 취소이므로 프리뷰로 바뀐 테마를 원래 팔레트로 되돌린다.
async function showVoidSettingsScreen(topRows) {
  const theme = require('./lib/theme');
  const wrapper = require('./lib/wrapper');
  const xtermFrame = require('./lib/xtermFrame');

  const applyPalette = (pal, colors) => {
    ui.setColors(colors, pal);
    try { wrapper.applyTheme(pal); } catch {}
    try { xtermFrame.applyTheme(pal); } catch {}
  };

  // 취소 시 되돌릴 원본 — 프리뷰가 일어나기 전에 캡처
  const originalName    = config.theme?.name || 'void-signature';
  const originalPalette = loadTheme(config);
  const originalColors  = makeColors(originalPalette);

  const themeNames = Object.keys(theme.BUILT_IN);
  const hpadOpts   = ['0', '1', '2', '3', '4'];
  const vpadOpts   = ['0', '1', '2'];
  const emojiOpts  = ['켜짐', '꺼짐'];

  const updateCheckOpts = ['켜짐', '꺼짐'];

  const s = config.settings || {};
  const curHpad  = typeof s.wrapper_hpad === 'number' ? s.wrapper_hpad : 2;
  const curVpad  = typeof s.wrapper_vpad === 'number' ? s.wrapper_vpad : 1;
  const curEmoji = typeof s.double_width_emoji === 'boolean' ? s.double_width_emoji : true;
  // 기본값 true — 명시적으로 false 로 꺼둔 경우에만 꺼짐으로 표시
  const curUpdateCheck = s.update_check_on_start !== false;

  const items = [
    { key: '1', label: '테마', options: themeNames,
      optionIndex: Math.max(0, themeNames.indexOf(originalName)) },
    { key: '2', label: '프레임 가로 여백', options: hpadOpts,
      optionIndex: Math.max(0, hpadOpts.indexOf(String(curHpad))) },
    { key: '3', label: '프레임 세로 여백', options: vpadOpts,
      optionIndex: Math.max(0, vpadOpts.indexOf(String(curVpad))) },
    { key: '4', label: '이모지 2칸 폭', options: emojiOpts, optionIndex: curEmoji ? 0 : 1 },
    { key: '5', label: '시작 시 업데이트 확인', options: updateCheckOpts, optionIndex: curUpdateCheck ? 0 : 1 },
    { key: 's', label: '저장', desc: '변경 사항 저장 및 즉시 적용' },
  ];

  const onOptionChange = (idx, item, optIdx) => {
    // 다음 루프 반복의 ui.menu() 가 이번 위치에서 이어가도록 items 에 고정
    items[idx].optionIndex = optIdx;
    if (item.key === '1') {
      const pal = loadTheme({ theme: { name: themeNames[optIdx] } });
      applyPalette(pal, makeColors(pal));
    }
  };

  while (true) {
    const sel = await ui.menu('VOID 설정', items, { back: true, topRows, onOptionChange });

    if (!sel) {
      // 취소 — 프리뷰로 테마가 바뀌었으면 원상 복구
      if (themeNames[items[0].optionIndex] !== originalName) {
        applyPalette(originalPalette, originalColors);
      }
      return;
    }

    if (sel.key === 's') {
      const name  = themeNames[items[0].optionIndex];
      const hpad  = parseInt(hpadOpts[items[1].optionIndex], 10);
      const vpad  = parseInt(vpadOpts[items[2].optionIndex], 10);
      const emoji = items[3].optionIndex === 0;
      const updateCheckOnStart = items[4].optionIndex === 0;

      // 기존 테마 문서를 스프레드 후 name만 덮어씀 — 그렇지 않으면 사용자가
      // 이전에 설정해둔 theme.colors 개별 오버라이드(loadTheme()이 지원하는
      // 문서화된 기능, config.yml.migrated에 예시로 남아있음)가 매 저장마다
      // 조용히 삭제됨(독립 리뷰가 발견한 should-fix).
      configDb.setTheme({ ...configDb.getTheme(), name });
      // 관리하는 키들만 덮어써 anonymous_home_prefix 등 나머지 필드 보존
      configDb.setSettings({
        ...configDb.getSettings(),
        wrapper_hpad: hpad, wrapper_vpad: vpad, double_width_emoji: emoji,
        update_check_on_start: updateCheckOnStart,
      });
      config.theme    = configDb.getTheme();
      config.settings = configDb.getSettings();

      // 저장된 config 기준으로 최종 팔레트 확정 적용 (colors 오버라이드 제거
      // 등으로 프리뷰 팔레트와 다를 수 있음) + frame 패딩은 재시작 없이 반영
      const pal = loadTheme(config);
      applyPalette(pal, makeColors(pal));
      ui.setFrameConfig({ hpad, vpad, double_width_emoji: emoji });

      await ui.flashMessage(c.ok + '✓ 설정이 저장되어 즉시 적용되었습니다.' + c.RESET);
      return;
    }

    // 콤보 행에서 Enter — 선택 위치만 반영하고 계속
    const i = items.findIndex(it => it.key === sel.key);
    if (i >= 0 && typeof sel.optionIndex === 'number') items[i].optionIndex = sel.optionIndex;
  }
}

async function showSettingsMenu(topRows) {
  const { cliSessionsMenu } = require('./lib/sessions');
  const { extTokensMenu } = require('./lib/extTokens');
  const { agentCliMenu } = require('./lib/cliPreflight');
  const { getSessions } = require('./lib/storage');

  while (true) {
    const items = [
      { key: '1', label: 'History', desc: '실행 이력 조회 및 재실행' },
      { key: '2', label: 'VOID 설정', desc: '테마 및 프레임 설정 (즉시 적용)' },
      { key: '3', label: 'LLM CLI 세션관리', desc: 'Claude / Codex / AGY 세션 생성 및 삭제' },
      { key: '4', label: '토큰 및 인증 관리', desc: 'API 토큰 등록, CLI 로그인 인증 및 Export' },
      {
        key: '5',
        label: 'Global Plugin 관리',
        desc: 'Skills, MCP 설치를 세션 AI에게 요청',
        disabled: getSessions().length === 0,
      },
      { key: '6', label: 'Agent CLI 관리', desc: '설치 상태 확인 및 설치' },
      { key: '7', label: '사용량 조회', desc: 'Claude/Codex/agy 사용량 확인' },
      { key: '8', label: '세션 동기화', desc: '다른 기기와 네임드 세션을 WebSocket으로 동기화' },
      { key: '9', label: '업데이트 확인/적용', desc: 'git 기반 자동 업데이트 확인 및 적용' },
      { key: 'b', label: '브라우저 프로필', desc: '로그인이 유지되는 이름 붙은 브라우저 실행/종료' },
      { key: 'l', label: '원격 링크', desc: '다른 기기의 void 와 ssh 로 상시 연결 (presence/메시지)' },
      { key: 'x', label: 'experiments', desc: '실험적 부가 도구 (omniroute 등)' },
      { key: 'r', label: '재시작 (reboot)', desc: 'git 업데이트 없이 현재 로컬 코드로 프로세스 재기동' },
    ];

    const sel = await ui.menu('설정 및 이력', items, { back: true, topRows });
    if (!sel) return;

    if (sel.key === '1') {
      await showHistoryMenu(false);
    } else if (sel.key === '2') {
      await showVoidSettingsScreen(topRows);
    } else if (sel.key === '3') {
      await cliSessionsMenu(config, c);
    } else if (sel.key === '4') {
      await extTokensMenu(config, c);
    } else if (sel.key === '5') {
      await showGlobalPluginMenu();
    } else if (sel.key === '6') {
      await agentCliMenu(config, c);
    } else if (sel.key === '7') {
      await showUsageMenu();
    } else if (sel.key === '8') {
      await require('./lib/sync').syncMenu(config, c);
    } else if (sel.key === '9') {
      await showUpdateMenu();
    } else if (sel.key === 'b') {
      await require('./lib/voidBrowser').browserMenu(ui, c);
    } else if (sel.key === 'l') {
      await require('./lib/link/cli').linkMenu(ui, c);
    } else if (sel.key === 'x') {
      await require('./lib/experiments').experimentsMenu(config, c);
    } else if (sel.key === 'r') {
      await showReboot();
    }
  }
}

// 설정 및 이력 → 업데이트 확인/적용. checkUpdate() 로 원격 대비 상태를 확인하고,
// 뒤처져 있으면 사용자 확인(예/아니오, sessions.js 의 삭제 확인 메뉴와 동일한
// back:true 두 옵션 패턴) 후 applyUpdate() 를 실행한다. 적용 성공 시 현재
// 실행 중인 launcher.js 프로세스를 그대로 재기동한다 — --sudo 재실행(상단,
// spawnSync(process.execPath 대신 sudo 사용))과 동일한 발상이지만, 여기서는
// 쉘 wrapper 를 다시 거치지 않고 이 프로세스 자체를 process.execPath + __filename
// 으로 곧장 재실행해 모든 플랫폼(Windows 포함)에서 동일하게 동작한다.
async function showUpdateMenu() {
  const selfUpdate = require('./lib/selfUpdate');
  const check = selfUpdate.checkUpdate();

  if (!check.available) {
    await ui.message('이 설치본은 git 저장소가 아니어서 자동 업데이트를 사용할 수 없습니다.');
    return;
  }
  if (!check.clean) {
    await ui.message(c.warn + '로컬에 커밋되지 않은 변경 사항이 있어 업데이트를 건너뜁니다.' + c.RESET + '\n\n' +
      c.muted2 + '  git status 로 확인 후 커밋/스태시 하고 다시 시도해 주세요.' + c.RESET);
    return;
  }
  if (!check.behind) {
    await ui.message(c.ok + '✓ 이미 최신 버전입니다.' + c.RESET);
    return;
  }

  const peers = selfUpdate.peersAlive();
  if (peers > 0) {
    await ui.message(
      c.warn + `다른 void 프로세스가 ${peers}개 실행 중입니다.` + c.RESET + '\n\n' +
      c.muted2 + '  계속 진행할 수 있지만, 업데이트 후 재시작하면 이 프로세스만 재기동되고' + c.RESET + '\n' +
      c.muted2 + '  나머지 실행 중인 프로세스는 이전 버전으로 계속 동작합니다.' + c.RESET
    );
  }

  const confirmSel = await ui.menu(`업데이트 적용 — ${check.behind}개 커밋 뒤처짐`, [
    { key: '1', label: '예', desc: '지금 업데이트하고 재시작' },
    { key: '2', label: '아니오' },
  ], { back: true });
  if (!confirmSel || confirmSel.key !== '1') return;

  const result = selfUpdate.applyUpdate();
  if (!result.ok) {
    await ui.message(c.warn + `업데이트 실패: ${result.reason || '알 수 없는 오류'}` + c.RESET);
    return;
  }

  await ui.message(
    c.ok + '✓ 업데이트 완료 — 재시작합니다.' + c.RESET +
    (result.npmFailed
      ? '\n\n' + c.warn + 'npm install 이 실패했습니다. 수동으로 다시 실행해 주세요.' + c.RESET
      : '')
  );

  // --sudo 재실행(상단 49-59행)과 동일한 발상의 clean teardown + 재기동.
  ui.exitAltScreen();
  ui.showCursor();
  const { spawnSync: _sx } = require('child_process');
  // cwd 를 이름으로 다시 resolve해서 refresh(`cd ./` 와 동일한 발상) — WSL 등에서
  // cwd의 디렉터리 inode 가 교체/삭제되면 그대로 물려받은 cwd 가 stale 해져
  // 재기동이 알 수 없는 이유로 실패하는 걸 방지.
  let dir;
  try { dir = process.cwd(); } catch { dir = process.env.PWD || require('os').homedir(); }
  try { process.chdir(dir); } catch { dir = require('os').homedir(); try { process.chdir(dir); } catch {} }
  const res = _sx(process.execPath, [__filename], { stdio: 'inherit', cwd: dir });
  process.exit(res.status ?? 0);
}

// 설정 → 재시작(reboot). git 업데이트 없이 현재 launcher.js 프로세스만 그대로
// 재실행한다 — 로컬 개발 환경처럼 코드가 항상 최신이라 업데이트 체크가 무의미할
// 때, 메모리에 로드된 구 코드를 디스크의 새 로컬 코드로 리로드하는 용도.
// showUpdateMenu 의 재기동 로직과 동일하되 git(check/apply) 단계를 뺀다.
async function showReboot() {
  const confirmSel = await ui.menu('재시작 (reboot) — 현재 로컬 코드로 즉시 재기동', [
    { key: '1', label: '예', desc: '지금 재시작' },
    { key: '2', label: '아니오' },
  ], { back: true });
  if (!confirmSel || confirmSel.key !== '1') return;

  ui.exitAltScreen();
  ui.showCursor();
  const { spawnSync: _sx } = require('child_process');
  // cwd 를 이름으로 다시 resolve해서 refresh(`cd ./` 와 동일한 발상) — WSL 등에서
  // cwd의 디렉터리 inode 가 교체/삭제되면 그대로 물려받은 cwd 가 stale 해져
  // 재기동이 알 수 없는 이유로 실패하는 걸 방지.
  let dir;
  try { dir = process.cwd(); } catch { dir = process.env.PWD || require('os').homedir(); }
  try { process.chdir(dir); } catch { dir = require('os').homedir(); try { process.chdir(dir); } catch {} }
  const res = _sx(process.execPath, [__filename], { stdio: 'inherit', cwd: dir });
  process.exit(res.status ?? 0);
}

// 사용량 조회 — Claude/Codex/agy 세션·주간 rate-limit 사용률을 읽기 전용으로 표시.
// 즉시 조회(열 때) + 수동 새로고침만 제공하며 백그라운드 폴링은 두지 않는다.
async function showUsageMenu() {
  const { getClaudeUsage, getCodexUsage, getAgyUsage } = require('./lib/usageMeter');
  const { getWarmupTargets } = require('./lib/usageWarmup');
  const { getUsageCacheEntry } = require('./lib/usageDb');

  const bar = (pct) => {
    const width = 24;
    const filled = Math.round((pct / 100) * width);
    return '█'.repeat(filled) + c.muted + '░'.repeat(width - filled) + c.RESET;
  };

  const windowLine = (label, win) => {
    if (!win) return '    ' + c.muted2 + label + ': ' + c.muted + '데이터 없음' + c.RESET;
    const pct = Math.round(win.usedPercent);
    const col = bandColor(pct);
    const pctStr = String(pct).padStart(3, ' ') + '%';
    return '    ' + c.text + label.padEnd(6) + c.RESET + ' ' +
      col + bar(pct) + '  ' + col + pctStr + c.RESET + fmtReset(win.resetsAt);
  };

  const fmtCachedAt = (ts) => {
    if (!ts) return null;
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return null;
    const now = new Date();
    const opts = d.toDateString() === now.toDateString()
      ? { hour: 'numeric', minute: '2-digit' }
      : { weekday: 'short', hour: 'numeric', minute: '2-digit' };
    return d.toLocaleString(undefined, opts);
  };

  // 어느 tier(API/RPC/PTY 스크래핑)가 이 데이터를 만들었는지 짧게 표기.
  const sourceLabel = (source) => {
    if (source === 'oauth' || source === 'backend') return 'API';
    if (source === 'rpc') return 'RPC';
    if (source === 'pty') return 'PTY 스크래핑';
    return null;
  };

  const providerBlock = (title, res) => {
    const lines = [c.signal + title + c.RESET];
    const hasCachedWindows = res.stale && (res.session || res.weekly);
    if (res.status === 'ok' || hasCachedWindows) {
      lines.push(windowLine('세션', res.session));
      lines.push(windowLine('주간', res.weekly));
      // 캐시 폴백인데 이번 조회 자체는 실패했을 때 — 실제 조회 결과도 함께 보여준다.
      if (res.status !== 'ok' && res.error) {
        lines.push('    ' + c.warn + res.error + c.RESET);
      }
    } else if (res.status === 'unavailable') {
      lines.push('    ' + c.muted2 + (res.error || '사용할 수 없습니다.') + c.RESET);
    } else {
      lines.push('    ' + c.warn + (res.error || '조회에 실패했습니다.') + c.RESET);
    }
    if (res.cachedAt) {
      const t = fmtCachedAt(res.cachedAt);
      const label = sourceLabel(res.source);
      if (t) {
        lines.push('    ' + c.muted2 + '(마지막 조회: ' + t +
          (label ? ', ' + label : '') + (res.stale ? ', 캐시됨' : '') + ')' + c.RESET);
      }
    }
    return lines;
  };

  const toolLabelFor = (toolCommand) => toolCommand === 'codex' ? 'Codex' : toolCommand === 'agy' ? 'agy' : 'Claude';
  const titleFor = (target) => target.sessionKey === 'default'
    ? toolLabelFor(target.toolCommand)
    : `${toolLabelFor(target.toolCommand)} · ${target.sessionKey}`;
  const buildLines = (targets, results) => {
    const lines = [];
    targets.forEach((target, i) => {
      lines.push(...providerBlock(titleFor(target), results[i]));
      if (i < targets.length - 1) lines.push('');
    });
    return lines.join('\n');
  };

  // 이전 while 반복(새로고침)에서 남은 백그라운드 루프가 새 view 를 건드리지
  // 못하도록 하는 세대 가드.
  let refreshGen = 0;
  while (true) {
    // 캐시된 사용량을 즉시 표시하고, 라이브 조회는 백그라운드에서 순차 실행한다.
    // usageWarmup.js 의 겹침 가드와 같은 이유로 병렬 대신 순차 실행 — 세션이
    // 여럿이면 hidden PTY 폴백이 동시에 여러 개 뜨는 상황을 피한다.
    const targets = getWarmupTargets();
    const results = targets.map((t) => {
      const cached = getUsageCacheEntry(t.toolCommand, t.sessionKey);
      return cached
        ? { ...cached, stale: true, cachedAt: cached.timestamp }
        : { status: 'unavailable', session: null, weekly: null, error: '아직 조회된 적이 없습니다.', source: null, stale: false, cachedAt: null };
    });

    const view = ui.liveScrollableMessage('사용량 조회', buildLines(targets, results));
    const myGen = ++refreshGen;

    (async () => {
      for (let i = 0; i < targets.length; i++) {
        if (myGen !== refreshGen) return;
        view.setStatus(`새로고침 중 (${i + 1}/${targets.length})...`);
        const target = targets[i];
        const getUsage = target.toolCommand === 'codex' ? getCodexUsage
          : target.toolCommand === 'agy' ? getAgyUsage
          : getClaudeUsage;
        const overrides = { configDir: target.configDir || undefined, sessionKey: target.sessionKey };
        results[i] = await getUsage(config, overrides)
          .catch(err => ({ status: 'error', error: String(err && err.message || err) }));
        if (myGen !== refreshGen) return;
        view.setLines(buildLines(targets, results));
      }
      if (myGen === refreshGen) view.setStatus(null);
    })();

    await view.done;

    const sel = await ui.menu('사용량 조회', [
      { key: '1', label: '새로고침', desc: '사용량을 다시 조회합니다.' },
    ], { back: true });

    if (!sel) return;
    // '1' (새로고침) 이면 루프를 돌아 다시 조회.
  }
}

async function showSessionLaunchMenu() {
  const { getSessions } = require('./lib/storage');
  const sessions = getSessions();
  const supportedTools = config.tools.filter(toolSupportsSessions);

  if (supportedTools.length === 0) {
    await ui.message('세션 실행을 지원하는 도구가 없습니다.');
    return;
  }

  const toolItems = supportedTools.map((tool, i) => ({
    key: String(i + 1),
    label: tool.name,
    desc: tool.command,
  }));
  const toolSel = await ui.menu('세션 실행 — 도구 선택', toolItems, { back: true });
  if (!toolSel) return;

  const tool = supportedTools[Number(toolSel.key) - 1];
  const toolSessions = sessions.filter(s => (s.toolCommand || 'claude') === tool.command);
  if (toolSessions.length === 0) {
    await ui.message(`${tool.name} 세션이 없습니다.`);
    return;
  }

  const sessionItems = toolSessions.map((s, i) => ({
    key: String(i + 1),
    label: s.name,
    desc: s.created_at || s.configDir,
  }));
  const sessionSel = await ui.menu(`세션 실행 — ${tool.name}`, sessionItems, { back: true });
  if (!sessionSel) return;

  const session = toolSessions[Number(sessionSel.key) - 1];
  if (!session) return;
  const browser = await require('./lib/voidBrowserLink').pickLaunchBrowser(ui, session);
  await launchTool(tool, { type: 'session', session }, [], browser ? { browser } : {});
}

// ── 개인비서 ──────────────────────────────────────────────

// 마지막으로 상주 세션을 시작한 프로필명 — getActiveAssistantSession() 핸들에는
// 소유 프로필 정보가 없어서, 같은 프로필 재진입 시 재사용 판단에 이걸 쓴다.
let lastAssistantSessionName = null;

// 온보딩 미완료 상태로 채팅을 열었을 때 자동으로 보내는 첫 턴의 문구 — claude
// --print 상주 세션은 입력이 들어와야만 응답하므로, 사람이 먼저 말을 걸지 않으면
// ONBOARDING.md에 적힌 "먼저 인사하고 질문하라"는 지시가 영영 실행되지 않는다.
// 이 한 줄을 시스템이 대신 보내 온보딩 대화를 강제로 개시시킨다.
const ONBOARD_KICKOFF_MESSAGE = '온보딩을 시작해줘. 먼저 인사하고 첫 질문을 해줘.';

// "이전 대화" 목록(lib/assistantConversationsDb.js)에 저장할 제목 — 첫 유저
// 메시지의 앞 40자(공백 정리 후). 빈/미확보 시 폴백.
function deriveConversationTitle(text) {
  if (typeof text !== 'string') return '새 대화';
  const collapsed = text.trim().replace(/\s+/g, ' ');
  if (!collapsed) return '새 대화';
  return collapsed.length > 40 ? collapsed.slice(0, 40) + '…' : collapsed;
}

// 대화 피커(아래 onLoadConversation)의 각 항목에 보여줄 짧은 시각 표기 —
// lib/assistant.js의 fmtNow()와 같은 이유로(로케일 의존 toLocaleString 대신)
// 수동 포맷.
function fmtConversationTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function showAssistantChat(assistant, profile) {
  let session = null;
  // 세션 spawn 직후 1회 수신되는 meta(model/sessionId/slashCommands)와
  // 마지막 턴의 usage(토큰/비용) — view.setSessionMeta/setTurnUsage로 Agent 패널에
  // 반영되며, 여기서는 재진입/재사용 판단 등에 쓸 수 있도록 값을 보관해 둔다.
  let lastSessionMeta = null;
  let lastTurnUsage = null;
  // "이전 대화" 저장(lib/assistantConversationsDb.js) 배선 — capturedSessionId는
  // 이 화면 인스턴스가 지금까지 확인한 sessionId(meta 이벤트로만 알 수 있음).
  // pendingFirstUserMsg는 sendTurn이 브랜드뉴 세션을 스폰하기로 결정한 순간(그
  // 시점엔 아직 sessionId를 모름) 잠깐 보관해 두는 첫 유저 메시지 텍스트 —
  // 뒤이어 meta가 도착하면 제목으로 소비되고 비워진다.
  let capturedSessionId = null;
  let pendingFirstUserMsg = null;

  assistant.refreshOnboardStatus(profile);

  // 펫 vitals — 레거시 프로필(profile.pet 없음)은 defaultVitals 로 백필하고,
  // 있으면 updated_at 기준 lazy decay 를 반영한 뒤 저장한다(서버 오브 트루스는
  // 이 lazy decay 뿐 — 백그라운드 타이머로 깎지 않는다). 손상된 pet 블록이
  // 채팅 진입 자체를 막으면 안 되므로 통째로 fail-open.
  const petLib = require('./lib/pet');
  const { saveAssistant, getAssistant } = require('./lib/storage');
  try {
    if (!profile.pet) profile.pet = { skinId: 'space-invader', vitals: petLib.defaultVitals() };
    if (!profile.pet.skinId) profile.pet.skinId = 'space-invader';
    profile.pet.vitals = petLib.applyDecay(profile.pet.vitals);
    saveAssistant(profile);
  } catch {}

  const attach = (s) => {
    s.on('delta', chunk => view.appendDelta(chunk));
    s.on('tool', evt => view.appendToolEvent(evt));
    s.on('thinking', text => view.setLiveThinking(text));
    s.on('meta', meta => {
      lastSessionMeta = meta;
      view.setSessionMeta(meta);
      // 이 화면 인스턴스가 처음 보는 sessionId일 때만 "새 대화"로 기록한다 —
      // 재사용된 살아있는 세션의 재-attach(meta 재발신 없음)나 이미 기록된
      // sessionId의 반복 수신(예: --resume이 같은 id를 다시 알려주는 경우)에는
      // 건드리지 않는다(그 경우 lastAt 갱신은 아래 'done'에서만 일어난다).
      try {
        if (meta && meta.sessionId && meta.sessionId !== capturedSessionId) {
          capturedSessionId = meta.sessionId;
          const now = Date.now();
          require('./lib/assistantConversationsDb').upsertConversation(profile.name, {
            sessionId: meta.sessionId,
            title: deriveConversationTitle(pendingFirstUserMsg),
            startedAt: now,
            lastAt: now,
          });
          pendingFirstUserMsg = null;
        }
      } catch {}
    });
    s.on('done', (finalText, usage) => {
      lastTurnUsage = usage;
      view.setTurnUsage(usage);
      view.finalizeTurn(finalText);
      view.setState('idle');
      // 턴이 끝날 때마다 이 대화의 lastAt만 갱신 — title/startedAt은 건드리지
      // 않는다(applyUpsert가 title 미지정 시 기존 값을 보존).
      try {
        if (capturedSessionId) {
          require('./lib/assistantConversationsDb').upsertConversation(profile.name, {
            sessionId: capturedSessionId,
            lastAt: Date.now(),
          });
        }
      } catch {}
      const wasOnboard = profile.isOnboard === true;
      assistant.refreshOnboardStatus(profile);
      if (!wasOnboard && profile.isOnboard === true) {
        view.appendSystem('✓ 온보딩이 완료되었습니다. 이제부터 방금 정한 페르소나로 대화합니다.');
        // resolveSystemPrompt는 세션 "시작" 시점에만 재판단된다(핫스왑 없음, 의도적
        // 단순화) — 방금 온보딩이 끝난 이 살아있는 세션은 여전히 spawn 당시의
        // ONBOARDING.md 시스템 프롬프트로 도는 중이라, persona.md가 저장돼도 그
        // 프로세스는 계속 온보딩 중인 것처럼 행동한다. 세션을 여기서 끊어 다음 턴에
        // startAssistantSession이 다시 resolveSystemPrompt를 돌리도록 강제한다.
        try { session.stop(); } catch {}
        session = null;
        lastAssistantSessionName = null;
      }
      // 펫 vitals/agentEmotion — embodiment MCP(lib/assistantEmbodimentMcp.js)는 이
      // 화면과 별도 자식 프로세스에서 assistants.json을 직접 갱신하므로, 이 in-memory
      // profile.pet은 그 갱신을 자동으로 보지 못한다. 매 턴 종료 시 디스크에서 다시
      // 읽어 화면에 반영한다(백그라운드 타이머 없는 lazy 재조회 — 코드베이스의 다른
      // decay 처리와 동일한 원칙). 손상/누락은 fail-open으로 무시한다.
      try {
        const fresh = getAssistant(profile.name);
        if (fresh && fresh.pet) {
          profile.pet = fresh.pet;
          view.setPetVitals(fresh.pet.vitals);
          view.setAgentEmotion(fresh.pet.agentEmotion || null);
        }
      } catch {}
    });
    s.on('error', err => {
      view.appendSystem('오류: ' + (err && err.message || err));
      view.setState('idle');
      view.setMood('error');
    });
  };

  // onSubmit과 온보딩 자동 킥오프(아래) 양쪽이 공유하는 전송 경로 — 세션이 없거나
  // 죽어 있으면 재사용/재시작 판단 후 시작하고, attach로 스트리밍 핸들러를 붙인
  // 다음 메시지를 보낸다. 두 호출부 모두 동일한 view.appendDelta 등 렌더 경로를
  // 타므로 자동 킥오프로 나온 인사도 사람이 친 메시지와 똑같이 스트리밍된다.
  const sendTurn = (text) => {
    try {
      if (!session || session.alive === false) {
        const active = assistant.getActiveAssistantSession();
        const reusingLive = !!(active && active.alive && lastAssistantSessionName === profile.name);
        session = reusingLive ? active : assistant.startAssistantSession(profile.name);
        // 브랜드뉴 스폰일 때만 첫 메시지를 잠깐 보관한다 — 이 시점엔 sessionId를
        // 아직 몰라(meta 이벤트로만 옴) 제목을 바로 지을 수 없다.
        if (!reusingLive) pendingFirstUserMsg = text;
        lastAssistantSessionName = profile.name;
        attach(session);
      }
      view.setState('thinking');
      session.sendMessage(text);
    } catch (err) {
      view.appendSystem('전송 실패: ' + (err && err.message || err));
      view.setState('idle');
      view.setMood('error');
    }
  };

  const view = ui.assistantChatView({
    name: profile.name,
    toolCommand: profile.toolCommand || 'claude',
    tokenService: profile.tokenService,
    tokenAlias: profile.tokenAlias,
    model: profile.model,
    effort: profile.effort,
    reasoning: profile.reasoning,
    skinId: profile.pet && profile.pet.skinId,
    petVitals: profile.pet && profile.pet.vitals,
    agentEmotion: profile.pet && profile.pet.agentEmotion,
    onPetInteract(kind) {
      try {
        profile.pet.vitals = petLib.interact(profile.pet.vitals, kind);
        saveAssistant(profile);
        return profile.pet.vitals;
      } catch {
        return null;
      }
    },
    async onTokenChange(picked) {
      profile.tokenService = picked.service;
      profile.tokenAlias = picked.alias;
      require('./lib/storage').saveAssistant(profile);
      if (session) {
        try { session.stop(); } catch {}
        session = null;
        lastAssistantSessionName = null;
      }
    },
    // Ctrl+\ 패널의 "이전 대화" 핫키(lib/ui.js assistantChatView 참고) — 별도
    // 목록 오버레이로 이 프로필의 저장된 대화(lib/assistantConversationsDb.js)를
    // 고르게 한 뒤, CONTINUE 모드로 재개한다(--resume만, --fork-session 없음 —
    // 사용자 확정 결정). view.loadHistory로 과거 트랜스크립트를 화면에 통째로
    // 시드한다. 트랜스크립트를 못 찾거나 파싱 실패해도 세션 재개 자체는
    // fail-open으로 계속 진행한다.
    async onLoadConversation() {
      const convDb = require('./lib/assistantConversationsDb');
      const assistantTranscript = require('./lib/assistantTranscript');

      // 목록 피커 — enableDelete: true 로 'd' 삭제를 켠다(개인비서 프로필
      // 목록의 삭제 흐름과 같은 관례). 삭제 후에는 목록이 바뀌었으니 다시
      // 조회해 같은 피커를 새로 띄운다(루프) — 지운 항목이 화면에서 사라진
      // 걸 바로 보여주기 위함.
      let chosen = null;
      while (true) {
        const list = convDb.getConversations(profile.name);
        if (list.length === 0) {
          view.appendSystem('저장된 이전 대화가 없습니다.');
          return;
        }

        const items = list.map((conv, i) => ({
          key: String(i + 1),
          label: conv.title || '새 대화',
          desc: fmtConversationTime(conv.lastAt || conv.startedAt),
        }));
        const sel = await ui.menu('이전 대화', items, { back: true, enableDelete: true, enableRename: true, enableExport: true });
        if (!sel) return;

        if (sel.action === 'rename') {
          const target = list[Number(sel.key) - 1];
          if (target) {
            const newTitle = await ui.input(`새 제목 (현재: ${target.title || '새 대화'}): `);
            if (newTitle && newTitle.trim()) {
              convDb.renameConversation(profile.name, target.sessionId, newTitle.trim());
            }
          }
          continue;
        }

        if (sel.action === 'export') {
          const target = list[Number(sel.key) - 1];
          if (target) {
            try {
              const workspaceDir = assistant.ensureAssistantWorkspace(profile.configDir);
              const transcriptPath = assistantTranscript.resolveTranscriptPath(profile.configDir, workspaceDir, target.sessionId);
              if (!transcriptPath) {
                view.appendSystem('내보낼 트랜스크립트를 찾지 못했습니다.');
                continue;
              }
              const { entries } = assistantTranscript.readTranscript(transcriptPath);
              if (!entries || entries.length === 0) {
                view.appendSystem('내보낼 대화 내용이 없습니다.');
                continue;
              }
              const md = assistantTranscript.entriesToMarkdown(entries, { title: target.title });

              // 제목을 파일명으로 안전하게 변환(경로 구분자/제어문자 제거,
              // 공백 축약, 길이 제한) — 비어 있으면 sessionId로 대체한다.
              const safeName = (target.title || target.sessionId || 'conversation')
                .replace(/[\\/:*?"<>|]/g, '_')
                .replace(/\s+/g, ' ')
                .trim()
                .slice(0, 60) || target.sessionId || 'conversation';
              const defaultPath = path.join(process.cwd(), `${safeName}.md`);

              const rawOut = await ui.input(`내보낼 경로 (기본: ${defaultPath}): `);
              let outPath = (rawOut && rawOut.trim()) ? rawOut.trim() : defaultPath;
              if (outPath.startsWith('~')) {
                outPath = path.join(require('os').homedir(), outPath.slice(1));
              }

              fs.writeFileSync(outPath, md, 'utf8');
              view.appendSystem('내보냄: ' + outPath);
            } catch (err) {
              view.appendSystem('내보내기 실패: ' + (err && err.message || err));
            }
          }
          continue;
        }

        if (sel.action === 'delete') {
          const target = list[Number(sel.key) - 1];
          if (target) {
            const confirmSel = await ui.menu(`대화 삭제: ${target.title || '새 대화'}`, [
              { key: '1', label: '삭제', desc: '목록과 저장된 트랜스크립트를 함께 제거' },
            ], { back: true });
            if (confirmSel) {
              // fail-open: 목록 삭제(dJinn)와 트랜스크립트 파일 삭제 둘 다
              // 실패해도 채팅 화면 자체는 계속 쓸 수 있어야 한다 — deleteConversation
              // 은 이미 내부적으로 fail-open, 여기 try/catch는 fs.unlinkSync/
              // resolveTranscriptPath 실패(파일 없음 등)를 흡수한다.
              try {
                convDb.deleteConversation(profile.name, target.sessionId);
                const workspaceDir = assistant.ensureAssistantWorkspace(profile.configDir);
                const transcriptPath = assistantTranscript.resolveTranscriptPath(profile.configDir, workspaceDir, target.sessionId);
                if (transcriptPath) fs.unlinkSync(transcriptPath);
              } catch {}
            }
          }
          continue;
        }

        chosen = list[Number(sel.key) - 1];
        break;
      }
      if (!chosen) return;

      if (session) {
        try { session.stop(); } catch {}
        session = null;
        lastAssistantSessionName = null;
      }

      let seeded = [];
      try {
        const workspaceDir = assistant.ensureAssistantWorkspace(profile.configDir);
        const transcriptPath = assistantTranscript.resolveTranscriptPath(profile.configDir, workspaceDir, chosen.sessionId);
        if (transcriptPath) seeded = assistantTranscript.readTranscript(transcriptPath).entries;
      } catch {}

      view.loadHistory(seeded);
      if (seeded.length === 0) {
        view.appendSystem('이전 메시지를 불러오지 못했습니다 (세션은 이어집니다)');
      }

      // 재개 대상 sessionId는 이미 알고 있으므로 미리 기록해 둔다 — 재개 후
      // 도착하는 meta가 같은 sessionId를 다시 알려줘도(재-upsert 트리거 조건은
      // "처음 보는 sessionId"이므로) title을 폴백값으로 덮어쓰지 않는다.
      capturedSessionId = chosen.sessionId;
      pendingFirstUserMsg = null;

      try {
        session = assistant.startAssistantSession(profile.name, { resumeSessionId: chosen.sessionId });
        lastAssistantSessionName = profile.name;
        attach(session);
      } catch (err) {
        view.appendSystem('세션 재개 실패: ' + (err && err.message || err));
      }
    },
    // 설정 패널(Ctrl+\)의 Model/Effort/Reasoning 3행이 바뀔 때마다 호출된다.
    // model/effort 는 spawn 시점에 고정되는 claude CLI 플래그(lib/assistant.js
    // startAssistantSession의 spawnArgs)라 핫스왑 경로가 없다 — 값을 저장만
    // 해두고, 살아있는 세션을 끊어(onTokenChange와 동일한 재시작 패턴) 다음
    // onSubmit이 새 값으로 다시 spawn하게 한다. reasoning은 화면 전용 토글
    // (ui.js가 이미 즉시 다시 그렸음)이라 이것만 바뀐 경우엔 세션을 건드리지
    // 않는다 — 진행 중인 응답을 끊지 않기 위한 핵심 요구사항.
    onSettingsChange(next) {
      const prev = { model: profile.model, effort: profile.effort };
      const restart = require('./lib/assistantSettingsPanel').shouldRestartOnSettingsChange(prev, next);

      if (next.model === 'default') delete profile.model; else profile.model = next.model;
      if (next.effort === 'default') delete profile.effort; else profile.effort = next.effort;
      profile.reasoning = next.reasoning !== false;
      require('./lib/storage').saveAssistant(profile);

      if (restart && session) {
        try { session.stop(); } catch {}
        session = null;
        lastAssistantSessionName = null;
      }
      // 변경 안내는 대화창에 append 하지 않는다(지저분함) — restart 여부만
      // 돌려주면 뷰가 컨트롤 패널 안에서만 "다음 메시지부터 적용"을 표시한다.
      return restart;
    },
    onSubmit(text) {
      // '/'-슬래시 명령 인터셉터 — lib/assistantCommands.js 의 레지스트리에서
      // kind==='local' 인 명령(현재 /skills 하나)만 void 가 직접 처리하고
      // child 로는 보내지 않는다. 그 외(kind==='passthrough': /mcp, /usage,
      // /model, /effort)와 일반 메시지는 오늘과 동일하게 그대로 sendTurn.
      const token = text.trim().split(/\s+/)[0];
      const entry = assistantCommands.COMMANDS.find(c => c.name === token);
      if (entry && entry.kind === 'local') {
        if (token === '/skills') {
          const skills = lastSessionMeta && lastSessionMeta.skills;
          if (Array.isArray(skills) && skills.length > 0) {
            const lines = skills.map(s => {
              if (typeof s === 'string') return '  · ' + s;
              const name = (s && (s.name || s.id)) || '(이름 없음)';
              const desc = s && s.description ? ' — ' + s.description : '';
              return '  · ' + name + desc;
            });
            view.appendSystem('사용 가능한 스킬:\n' + lines.join('\n'));
          } else {
            view.appendSystem('세션이 시작되면 사용할 수 있습니다 — 먼저 한 번 말을 걸어보세요.');
          }
        }
        return;
      }
      sendTurn(text);
      // confused 무드는 빈/파싱불가 응답을 뜻하나, 현재 done 이벤트에서
      // 이를 error 와 구분할 깔끔한 신호가 없어 이번 회차 트리거 배선은 보류.
    },
  });

  if (profile.isOnboard !== true) {
    view.appendSystem('아직 온보딩이 완료되지 않았습니다 — 대화를 통해 성격/스타일을 정하면 persona.md가 저장되고 온보딩이 완료됩니다.');
    // 이 프로필의 상주 세션이 이미 살아서(=온보딩 대화가 진행 중) 재사용되는
    // 경우엔 다시 인사시키지 않는다 — 진행 중인 질문에 끼어들어 혼란을 주는 걸
    // 막기 위함. 완전히 새로 시작하는 세션일 때만(이번이 이 세션의 첫 오픈) 시스템이
    // 대신 첫 턴을 보내 에이전트가 먼저 인사하고 질문을 시작하게 만든다.
    const active = assistant.getActiveAssistantSession();
    const resumingLiveSession = !!(active && active.alive && lastAssistantSessionName === profile.name);
    if (!resumingLiveSession) {
      sendTurn(ONBOARD_KICKOFF_MESSAGE);
    }
  }

  await view.done;
  if (session) {
    try { session.stop(); } catch {}
    lastAssistantSessionName = null;
  }
}

// 채팅 진입 전 이 프로필에 명시적으로 연결된(profile.tokenService/tokenAlias) 토큰이
// 일반 토큰 저장소(lib/config.js → configDb.js 의 token:<service>:<alias>, 설정 및
// 이력 → 토큰 및 인증 관리 화면에서 등록)에 실제로 존재하는지 확인한다 — 없으면
// 격리된 configDir 에 .credentials.json 이 없어 claude 가 바로 로그인 실패하는 문제를
// 미리 막는다 (기존에는 채팅 진입 후 "claude exited..." 같은 알기 어려운 오류로만
// 드러났다). 링크만 있고 실제 토큰이 나중에 삭제된 경우도 여기서 걸러진다(단순
// 링크-존재 여부가 아니라 실제 조회 결과로 판단). 반환값: 채팅 화면으로 진입해도
// 되면 true.
async function ensureAssistantAuthToken(profile) {
  const command = (profile.toolCommand || 'claude').toLowerCase();
  if (command !== 'claude') return true; // 이 토큰 확인은 현재 claude 전용

  if (profile.tokenService && profile.tokenAlias &&
      require('./lib/config').getToken(profile.tokenService, profile.tokenAlias)) {
    return true;
  }

  await ui.message(
    c.warn + `'${profile.name}' 어시스턴트에 연결된 claude 인증 토큰이 없습니다.` + c.RESET + '\n\n' +
    '  ' + c.muted2 + '이 어시스턴트 메뉴에서 \'토큰 연결\'을 선택해 등록된 토큰을 연결한 뒤 다시 시도해 주세요.' + c.RESET + '\n' +
    '  ' + c.muted2 + '등록된 토큰이 없다면 먼저 설정 및 이력 → 토큰 및 인증 관리 → 토큰 추가 에서 등록하세요.' + c.RESET
  );
  return false;
}

// lib/sessions.js의 sessionDetailMenu와 동일한 구조 — 프로필 하나를 골랐을 때
// 바로 채팅으로 들어가지 않고, 채팅 시작 / 토큰 연결(관리) 중 고르게 한다.
// 토큰 연결은 개인비서에서는 '선택'이 아니라 채팅 진입의 필수 게이트이지만
// (ensureAssistantAuthToken), 연결 자체는 언제든 다시 하거나 바꿀 수 있어야 하므로
// 이 메뉴에서 상시 제공한다.
async function assistantDetailMenu(assistant, profile) {
  const { saveAssistant } = require('./lib/storage');

  while (true) {
    const items = [
      { key: '1', label: '채팅 시작' },
      {
        key: '2', label: '토큰 연결',
        desc: profile.tokenService ? `현재: ${profile.tokenService}/${profile.tokenAlias}` : '연결 안 됨 (채팅 진입 필수)',
      },
    ];
    if (profile.tokenService) {
      items.push({ key: '3', label: '토큰 연결 해제' });
    }
    items.push({
      key: '4', label: '모델/추론 설정',
      desc: `${profile.model || 'default'} / ${profile.effort || 'default'}`,
    });
    items.push({
      key: '5', label: '펫 스킨 선택',
      desc: (profile.pet && profile.pet.skinId) || 'space-invader',
    });

    const sel = await ui.menu(`어시스턴트: ${profile.name}`, items, { back: true });
    if (!sel) return;

    if (sel.key === '1') {
      const proceed = await ensureAssistantAuthToken(profile);
      if (proceed) await showAssistantChat(assistant, profile);
      continue;
    }

    if (sel.key === '2') {
      const { pickRegisteredToken } = require('./lib/tokens');
      const picked = await pickRegisteredToken(c);
      if (picked) {
        profile.tokenService = picked.service;
        profile.tokenAlias = picked.alias;
        saveAssistant(profile);
        await ui.message(c.ok + `✓ 토큰 연결됨  ${picked.service}/${picked.alias}` + c.RESET);
      }
      continue;
    }

    if (sel.key === '3') {
      delete profile.tokenService;
      delete profile.tokenAlias;
      saveAssistant(profile);
      await ui.message('토큰 연결이 해제되었습니다.');
      continue;
    }

    if (sel.key === '4') {
      await assistantModelSettingsMenu(profile);
      continue;
    }

    if (sel.key === '5') {
      // skinId 는 페르소나 프로필의 명시적 필드다 — persona.md 텍스트에서 자동
      // 유추하지 않는다(LOCKED DECISION). pickRegisteredToken 과 동일한 목록형
      // 선택 패턴.
      const petLib = require('./lib/pet');
      const skinItems = petLib.listSkins().map((s, i) => ({ key: String(i + 1), label: s.label, desc: s.id }));
      const skinSel = await ui.menu('펫 스킨 선택', skinItems, { back: true });
      if (skinSel) {
        const chosen = petLib.listSkins()[Number(skinSel.key) - 1];
        if (chosen) {
          if (!profile.pet) profile.pet = { vitals: petLib.defaultVitals() };
          profile.pet.skinId = chosen.id;
          saveAssistant(profile);
          await ui.message(c.ok + `✓ 스킨 변경됨  ${chosen.label}` + c.RESET);
        }
      }
      continue;
    }
  }
}

// 이 두 목록은 lib/assistant.js가 소유한다(그쪽 module.exports 주석 참고) —
// lib/ui.js(설정 패널)도 같은 목록을 import해야 해서, launcher.js가 아니라
// 순환 의존이 없는 lib/assistant.js에 둔다.
const { ASSISTANT_MODEL_OPTIONS, ASSISTANT_EFFORT_OPTIONS } = require('./lib/assistant');

// VOID 설정 화면(테마/여백 콤보 편집)과 동일한 콤보 행 편집 패턴 — 화살표로
// 값을 바꾸고 '저장'을 골라야 실제로 반영된다.
async function assistantModelSettingsMenu(profile) {
  const { saveAssistant } = require('./lib/storage');

  const items = [
    {
      key: '1', label: '모델', options: ASSISTANT_MODEL_OPTIONS,
      optionIndex: Math.max(0, ASSISTANT_MODEL_OPTIONS.indexOf(profile.model || 'default')),
    },
    {
      key: '2', label: '추론 강도', options: ASSISTANT_EFFORT_OPTIONS,
      optionIndex: Math.max(0, ASSISTANT_EFFORT_OPTIONS.indexOf(profile.effort || 'default')),
    },
    { key: 's', label: '저장', desc: '변경 사항 저장' },
  ];

  while (true) {
    const sel = await ui.menu(`모델/추론 설정 — ${profile.name}`, items, { back: true });
    if (!sel) return;

    if (sel.key === 's') {
      const model = ASSISTANT_MODEL_OPTIONS[items[0].optionIndex];
      const effort = ASSISTANT_EFFORT_OPTIONS[items[1].optionIndex];
      if (model === 'default') delete profile.model; else profile.model = model;
      if (effort === 'default') delete profile.effort; else profile.effort = effort;
      saveAssistant(profile);
      await ui.message(c.ok + '✓ 저장되었습니다.' + c.RESET);
      return;
    }

    const i = items.findIndex(it => it.key === sel.key);
    if (i >= 0 && typeof sel.optionIndex === 'number') items[i].optionIndex = sel.optionIndex;
  }
}

async function createAssistantFlow(assistant) {
  const supportedTools = config.tools.filter(toolSupportsSessions);
  if (supportedTools.length === 0) {
    await ui.message('어시스턴트를 만들 수 있는 도구가 없습니다.');
    return;
  }

  const toolItems = supportedTools.map((tool, i) => ({
    key: String(i + 1),
    label: tool.name,
    desc: tool.command,
  }));
  const toolSel = await ui.menu('개인비서 생성 — 도구 선택', toolItems, { back: true });
  if (!toolSel) return;
  const tool = supportedTools[Number(toolSel.key) - 1];
  if (!tool) return;

  const rawName = await ui.input('어시스턴트 이름 (영문/숫자/-): ');
  if (rawName === null) return;
  const name = rawName.trim();
  if (!name) return;

  const dup = assistant.listAssistantProfiles().find(p => p.name === name);
  if (dup) {
    await ui.message(`'${name}' 어시스턴트가 이미 존재합니다.`);
    return;
  }

  const modelItems = [
    { key: '1', label: '모델', options: ASSISTANT_MODEL_OPTIONS, optionIndex: 0 },
    { key: '2', label: '추론 강도', options: ASSISTANT_EFFORT_OPTIONS, optionIndex: 0 },
    { key: 's', label: '계속', desc: '이 설정으로 생성 (나중에 바꿀 수 있음)' },
  ];
  let chosenModel = 'default';
  let chosenEffort = 'default';
  while (true) {
    const modelSel = await ui.menu('개인비서 생성 — 모델/추론 설정', modelItems, { back: true });
    if (!modelSel) return;
    if (modelSel.key === 's') {
      chosenModel = ASSISTANT_MODEL_OPTIONS[modelItems[0].optionIndex];
      chosenEffort = ASSISTANT_EFFORT_OPTIONS[modelItems[1].optionIndex];
      break;
    }
    const i = modelItems.findIndex(it => it.key === modelSel.key);
    if (i >= 0 && typeof modelSel.optionIndex === 'number') modelItems[i].optionIndex = modelSel.optionIndex;
  }

  try {
    const record = await assistant.createAssistantProfile(name, {
      toolCommand: tool.command,
      c,
      model: chosenModel === 'default' ? undefined : chosenModel,
      effort: chosenEffort === 'default' ? undefined : chosenEffort,
    });
    const tokenLine = record.tokenService
      ? '  토큰:  ' + c.text + `${record.tokenService}/${record.tokenAlias}` + c.RESET + '\n\n'
      : '  ' + c.warn + '토큰 연결 안 됨 — 채팅 진입 전 이 어시스턴트에서 \'토큰 연결\'을 먼저 하세요.' + c.RESET + '\n\n';
    await ui.message(
      c.signal + '어시스턴트 생성됨' + c.RESET + '\n\n' +
      '  도구:  ' + c.text + tool.name + c.RESET + '\n' +
      '  이름:  ' + c.text + record.name + c.RESET + '\n' +
      '  경로:  ' + c.muted2 + record.configDir + c.RESET + '\n' +
      tokenLine +
      '  ' + c.muted2 + '첫 대화는 온보딩 — 대화로 페르소나를 설정하게 됩니다.' + c.RESET
    );
  } catch (err) {
    await ui.message(c.warn + String(err && err.message || err) + c.RESET);
  }
}

async function showAssistantMenu() {
  let assistant;
  try {
    assistant = require('./lib/assistant');
  } catch (err) {
    await ui.message(
      c.warn + '개인비서 모듈을 불러올 수 없습니다.' + c.RESET + '\n\n' +
      '  ' + c.muted2 + String(err && err.message || err) + c.RESET
    );
    return;
  }

  while (true) {
    let profiles = [];
    try { profiles = assistant.listAssistantProfiles(); } catch {}
    const items = [
      // 기존 어시스턴트를 먼저(기본 선택), '새로 만들기'는 맨 아래로 —
      // 엔터 연타 시 신규 생성으로 잘못 빠지지 않게 한다.
      ...profiles.map((p, i) => ({
        key: String(i + 1),
        label: p.name,
        desc: `${p.toolCommand || 'claude'}  ${p.created_at || ''}${p.persona ? '  · ' + p.persona : ''}`,
      })),
      { key: 's', label: '스킬 설치 (디렉토리에서)', desc: '_global/g_skills 에 스킬을 심링크로 주입' },
      { key: 'n', label: '새 어시스턴트 만들기' },
    ];

    const sel = await ui.menu('개인비서', items, { back: true, enableDelete: true });
    if (!sel) return;

    if (sel.action === 'delete') {
      const p = profiles[Number(sel.key) - 1];
      if (p) {
        const confirmSel = await ui.menu(`어시스턴트 삭제: ${p.name}`, [
          { key: '1', label: '등록 해제', desc: 'storage에서 제거 (디렉토리 유지)' },
        ], { back: true });
        if (confirmSel) {
          try {
            assistant.removeAssistantProfile(p.name);
            await ui.message(c.signal + '삭제 완료' + c.RESET);
          } catch (err) {
            await ui.message(c.warn + String(err && err.message || err) + c.RESET);
          }
        }
      }
      continue;
    }

    if (sel.key === 's') {
      const DEFAULT_SKILLS_SRC = '/DEVELOP/DOIL/skills';
      const rawSrc = await ui.input(`스킬 소스 디렉토리 경로 (기본: ${DEFAULT_SKILLS_SRC}): `);
      if (rawSrc === null) continue;
      const src = rawSrc.trim() || DEFAULT_SKILLS_SRC;

      const result = assistant.installSkillsFromDir(src);
      const lines = [
        `설치 ${result.installed.length}개, 기존 ${result.already.length}개, 건너뜀 ${result.skipped.length}개`,
      ];
      if (result.installed.length) lines.push('  설치됨: ' + result.installed.join(', '));
      if (result.conflicts.length) lines.push(c.warn + '  충돌(건너뜀): ' + result.conflicts.join(', ') + c.RESET);
      if (result.errors.length) {
        lines.push(c.warn + '  오류:' + c.RESET);
        for (const e of result.errors) lines.push(`    ${e.name}: ${e.error}`);
      }
      await ui.message(lines.join('\n'));
      continue;
    }

    if (sel.key === 'n') {
      await createAssistantFlow(assistant);
    } else {
      const p = profiles[Number(sel.key) - 1];
      if (p) await assistantDetailMenu(assistant, p);
    }
  }
}

// void-persistent — phase 1(수동 계정 전환)만 구현됨. lib/void-persistent/switchProfile.js
// 가 없거나(node-pty/@xterm/headless 미가용) require 가 실패하면 메뉴 아이템
// 자체를 숨긴다 — 나머지 고급 메뉴 동작은 전혀 건드리지 않는다.
function voidPersistentAvailable() {
  try {
    return require('./lib/void-persistent/switchProfile').isAvailable();
  } catch {
    return false;
  }
}

// void-omni-persistent: switchProfile 과 동일한 defensive-require 게이트.
// omniProfile.isAvailable() 자체는 항상 true(runTool 의 기존 graceful-degrade
// 에 의존하므로 node-pty 사전 점검이 불필요)지만, require 실패(파일 손상 등)
// 극단적 상황까지 여기서 함께 흡수한다.
function omniPersistentAvailable() {
  try {
    return require('./lib/void-persistent/omniProfile').isAvailable();
  } catch {
    return false;
  }
}

async function voidPersistentCreateProfileFlow(switchProfile) {
  const rawName = await ui.input('Persist 프로필 이름 (영문/숫자/-): ');
  if (rawName === null) return;
  const name = rawName.trim();
  if (!name || !/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(name)) {
    await ui.message('유효하지 않은 이름입니다.\n\n' + c.muted2 + '  영문/숫자/-만 사용, 영문 또는 숫자로 시작' + c.RESET);
    return;
  }
  try {
    const configDir = switchProfile.createVoidPersistentProfile(name);
    await ui.message(
      c.signal + 'Persist 프로필 생성됨' + c.RESET + '\n\n' +
      '  이름:  ' + c.text + name + c.RESET + '\n' +
      '  경로:  ' + c.muted2 + configDir + c.RESET + '\n\n' +
      c.muted + '  다음: Pool 관리에서 전환할 계정(CLI 세션)을 추가하세요.' + c.RESET
    );
  } catch (err) {
    await ui.message(c.warn + String(err && err.message || err) + c.RESET);
  }
}

// lib/sessions.js의 세션 목록 패턴을 재사용하되, 다중 선택을 위해 pool 포함
// 여부를 desc에 표시하고 매 선택마다 토글한다(체크박스 없는 이 메뉴 프레임워크
// 안에서 가장 단순한 다중 선택 흉내).
async function voidPersistentPoolMenu(switchProfile) {
  while (true) {
    const state = configDb.getVoidPersistentSwitcher();
    const eligible = switchProfile.eligibleSessions();
    if (eligible.length === 0) {
      await ui.message(
        '전환에 사용할 claude 세션이 없습니다.\n\n' +
        c.muted2 + '  먼저 \'LLM CLI 세션관리\'에서 claude 세션을 만드세요.' + c.RESET
      );
      return;
    }
    const items = eligible.map((s, i) => {
      const inPool = state.pool.some(m => m.name === s.name && (m.toolCommand || 'claude') === (s.toolCommand || 'claude'));
      return { key: String(i + 1), label: s.name, desc: inPool ? c.ok + '✓ pool 포함됨' + c.RESET : '포함 안 됨' };
    });
    const sel = await ui.menu('Pool 관리 — 선택하여 토글', items, { back: true });
    if (!sel) return;
    const s = eligible[Number(sel.key) - 1];
    if (!s) continue;
    const toolCommand = s.toolCommand || 'claude';
    const fresh = configDb.getVoidPersistentSwitcher();
    const idx = fresh.pool.findIndex(m => m.name === s.name && (m.toolCommand || 'claude') === toolCommand);
    if (idx >= 0) {
      switchProfile.removePoolMember(idx);
    } else {
      const r = switchProfile.addPoolMember(s.name, toolCommand);
      if (!r.ok) await ui.message(c.warn + r.error + c.RESET);
    }
  }
}

async function voidPersistentLaunch(switchProfile) {
  const tool = config.tools.find(t => (t.command || '').toLowerCase() === 'claude');
  if (!tool) {
    await ui.message('claude 도구가 설정되어 있지 않습니다.');
    return;
  }
  const result = await switchProfile.runVoidPersistentSession(tool, c, config);
  if (!result || !result.ok) {
    await ui.message(c.warn + String((result && result.error) || '알 수 없는 오류') + c.RESET);
  }
}

async function voidPersistentMenu() {
  let switchProfile;
  try {
    switchProfile = require('./lib/void-persistent/switchProfile');
  } catch (err) {
    await ui.message(
      c.warn + 'void-persistent 모듈을 불러올 수 없습니다.' + c.RESET + '\n\n' +
      '  ' + c.muted2 + String(err && err.message || err) + c.RESET
    );
    return;
  }
  if (!switchProfile.isAvailable()) {
    await ui.message(
      c.warn + '이 환경에서는 계정 전환(void-persistent) 기능을 사용할 수 없습니다.' + c.RESET + '\n\n' +
      c.muted2 + '  node-pty / @xterm/headless 가 필요합니다.' + c.RESET
    );
    return;
  }

  while (true) {
    const state = configDb.getVoidPersistentSwitcher();
    const activeName = state.activePoolIndex >= 0 && state.pool[state.activePoolIndex]
      ? state.pool[state.activePoolIndex].name : '없음';
    const items = [
      {
        key: '1', label: state.persistDir ? 'Persist 프로필 재설정' : 'Persist 프로필 생성',
        desc: state.persistDir || '아직 생성되지 않음',
      },
      {
        key: '2', label: 'Pool 관리', desc: `${state.pool.length}개 계정 등록됨`,
        disabled: !state.persistDir,
      },
      {
        key: '3', label: '실행 (계정 전환 세션 시작)',
        desc: state.pool.length > 0 ? `활성: ${activeName}` : '먼저 Pool에 계정을 추가하세요',
        disabled: !state.persistDir || state.pool.length === 0,
      },
    ];

    const sel = await ui.menu('void-persistent — 계정 자동 전환 (수동 전환만 지원)', items, { back: true });
    if (!sel) return;

    switch (sel.key) {
      case '1': await voidPersistentCreateProfileFlow(switchProfile); break;
      case '2': await voidPersistentPoolMenu(switchProfile); break;
      case '3': await voidPersistentLaunch(switchProfile); break;
    }
  }
}

// void-omni-persistent — experiments 서브메뉴의 형제 기능. void-persistent
// (계정 풀 자동전환)와 달리 프로필마다 완전히 독립된 toolCommand+omniroute
// 설정을 갖는다. 로직은 lib/void-persistent/omniProfile.js 에 전부 있다 —
// 아래는 그 위에 얹은 UI뿐(voidPersistentMenu 계열과 동일 구조로 미러링).
async function voidOmniPersistentCreateProfileFlow(omniProfile) {
  const toolItems = omniProfile.SUPPORTED_TOOL_COMMANDS.map((cmd, i) => ({
    key: String(i + 1), label: cmd, desc: cmd,
  }));
  const toolSel = await ui.menu('void-omni-persistent 프로필 생성 — CLI 선택', toolItems, { back: true });
  if (!toolSel) return;
  const toolCommand = omniProfile.SUPPORTED_TOOL_COMMANDS[Number(toolSel.key) - 1];
  if (!toolCommand) return;

  const rawName = await ui.input('프로필 이름 (영문/숫자/-): ');
  if (rawName === null) return;
  const name = rawName.trim();
  if (!name) return;

  let url;
  while (true) {
    const rawUrl = await ui.input(`omniroute_url (기본값: ${omniProfile.DEFAULT_OMNIROUTE_URL}): `);
    if (rawUrl === null) return;
    url = rawUrl.trim() || omniProfile.DEFAULT_OMNIROUTE_URL;

    ui.flashMessage('omniroute 헬스체크 확인 중...', 400);
    const health = await omniProfile.checkOmnirouteHealth(url);
    if (!health.ok) {
      await ui.message(c.warn + `omniroute 연결 확인 실패: ${health.error}` + c.RESET);
      continue;
    }
    break;
  }

  const rawKey = await ui.input('omniroute_api_key: ', true);
  if (rawKey === null) return;
  const omniroute_api_key = rawKey.trim();
  if (!omniroute_api_key) {
    await ui.message('omniroute_api_key 는 필수입니다.');
    return;
  }

  const combosResult = omniProfile.listCombos();
  const flatModels = [];
  for (const combo of (combosResult.ok ? combosResult.combos : [])) {
    for (const m of combo.models) {
      flatModels.push({ model: m, comboName: combo.name });
    }
  }
  if (flatModels.length === 0) {
    await ui.message(
      c.warn + '사용 가능한 콤보가 없습니다. omni(omniroute)에서 먼저 콤보를 설정한 뒤 다시 시도하세요.' + c.RESET
    );
    return;
  }
  const comboItems = flatModels.map((entry, i) => ({
    key: String(i + 1), label: entry.model, desc: `combo: ${entry.comboName}`,
  }));

  let result;
  if (toolCommand === 'codex') {
    const comboSel = await ui.menu('void-omni-persistent 프로필 생성 — 모델 선택', comboItems, { back: true });
    if (!comboSel) return;
    const picked = flatModels[Number(comboSel.key) - 1];
    if (!picked) return;
    const model = picked.model;

    result = omniProfile.createProfile({ name, toolCommand, omniroute_url: url, omniroute_api_key, model });
  } else {
    // claude: Opus/Sonnet/Haiku/Fable 네 슬롯 각각에 모델을 배정한다 — 같은
    // flatModels/comboItems 목록을 재사용, 재조회 없이 네 번 순차 선택.
    const slots = [
      { field: 'opusModel', title: 'void-omni-persistent 프로필 생성 — Opus 슬롯에 배정할 모델' },
      { field: 'sonnetModel', title: 'void-omni-persistent 프로필 생성 — Sonnet 슬롯에 배정할 모델' },
      { field: 'haikuModel', title: 'void-omni-persistent 프로필 생성 — Haiku 슬롯에 배정할 모델' },
      { field: 'fableModel', title: 'void-omni-persistent 프로필 생성 — Fable 슬롯에 배정할 모델' },
    ];
    const picks = {};
    for (const slot of slots) {
      const comboSel = await ui.menu(slot.title, comboItems, { back: true });
      if (!comboSel) return;
      const picked = flatModels[Number(comboSel.key) - 1];
      if (!picked) return;
      picks[slot.field] = picked.model;
    }

    result = omniProfile.createProfile({
      name, toolCommand, omniroute_url: url, omniroute_api_key,
      opusModel: picks.opusModel, sonnetModel: picks.sonnetModel,
      haikuModel: picks.haikuModel, fableModel: picks.fableModel,
    });
  }

  if (!result.ok) {
    await ui.message(c.warn + result.error + c.RESET);
    return;
  }
  const modelLines = toolCommand === 'codex'
    ? '  모델:  ' + c.text + result.profile.model + c.RESET + '\n'
    : '  Opus:   ' + c.text + result.profile.opusModel + c.RESET + '\n' +
      '  Sonnet: ' + c.text + result.profile.sonnetModel + c.RESET + '\n' +
      '  Haiku:  ' + c.text + result.profile.haikuModel + c.RESET + '\n' +
      '  Fable:  ' + c.text + result.profile.fableModel + c.RESET + '\n';
  await ui.message(
    c.signal + 'void-omni-persistent 프로필 생성됨' + c.RESET + '\n\n' +
    '  이름:  ' + c.text + result.profile.name + c.RESET + '\n' +
    '  CLI:   ' + c.text + result.profile.toolCommand + c.RESET + '\n' +
    modelLines +
    '  경로:  ' + c.muted2 + result.configDir + c.RESET
  );
}

async function voidOmniPersistentListMenu(omniProfile) {
  while (true) {
    const profiles = omniProfile.listProfiles();
    if (profiles.length === 0) {
      await ui.message('등록된 void-omni-persistent 프로필이 없습니다.');
      return;
    }
    const items = profiles.map((p, i) => ({
      key: String(i + 1), label: p.name, desc: `${p.toolCommand}  ${p.omniroute_url}`,
    }));
    const sel = await ui.menu('void-omni-persistent — 프로필 목록 (d: 삭제)', items, { back: true, enableDelete: true });
    if (!sel) return;

    if (sel.action === 'delete') {
      const p = profiles[Number(sel.key) - 1];
      if (p) {
        const confirmSel = await ui.menu(`프로필 삭제: ${p.name}`, [
          { key: '1', label: '삭제', desc: `${p.toolCommand}  ${p.omniroute_url}` },
        ], { back: true });
        if (confirmSel) {
          const r = omniProfile.deleteProfile(p.name);
          if (r.ok) await ui.message(c.signal + '삭제 완료' + c.RESET);
          else await ui.message(c.warn + r.error + c.RESET);
        }
      }
      continue;
    }
  }
}

async function voidOmniPersistentLaunch(omniProfile) {
  const profiles = omniProfile.listProfiles();
  if (profiles.length === 0) {
    await ui.message('먼저 프로필을 생성하세요.');
    return;
  }
  const items = profiles.map((p, i) => ({
    key: String(i + 1), label: p.name, desc: `${p.toolCommand}  ${p.omniroute_url}`,
  }));
  const sel = await ui.menu('void-omni-persistent — 실행할 프로필 선택', items, { back: true });
  if (!sel) return;
  const profile = profiles[Number(sel.key) - 1];
  if (!profile) return;

  const tool = config.tools.find(t => (t.command || '').toLowerCase() === profile.toolCommand);
  if (!tool) {
    await ui.message(`${profile.toolCommand} 도구가 설정되어 있지 않습니다.`);
    return;
  }
  const result = await omniProfile.runOmniPersistentSession(tool, profile, c, config);
  if (!result || !result.ok) {
    await ui.message(c.warn + String((result && result.error) || '알 수 없는 오류') + c.RESET);
  }
}

async function voidOmniPersistentMenu() {
  let omniProfile;
  try {
    omniProfile = require('./lib/void-persistent/omniProfile');
  } catch (err) {
    await ui.message(
      c.warn + 'void-omni-persistent 모듈을 불러올 수 없습니다.' + c.RESET + '\n\n' +
      '  ' + c.muted2 + String(err && err.message || err) + c.RESET
    );
    return;
  }

  while (true) {
    const profiles = omniProfile.listProfiles();
    const items = [
      { key: '1', label: '실행', desc: profiles.length > 0 ? '프로필 선택 후 실행' : '먼저 프로필을 생성하세요', disabled: profiles.length === 0 },
      { key: '2', label: '프로필 목록/삭제', desc: `${profiles.length}개 등록됨`, disabled: profiles.length === 0 },
      { key: '3', label: '프로필 생성', desc: 'CLI 선택 + omniroute_url + omniroute_api_key' },
    ];

    const sel = await ui.menu('void-omni-persistent — omniroute 프로필 관리', items, { back: true });
    if (!sel) return;

    switch (sel.key) {
      case '1': await voidOmniPersistentLaunch(omniProfile); break;
      case '2': await voidOmniPersistentListMenu(omniProfile); break;
      case '3': await voidOmniPersistentCreateProfileFlow(omniProfile); break;
    }
  }
}

// 고급 메뉴의 'E' 항목은 더 이상 void-persistent 를 직접 열지 않고, 이 서브메뉴를
// 거쳐 void-omni-persistent/void-persistent 중 선택하게 한다. voidPersistentMenu()
// 는 그대로 두고 호출 경로만 바뀐다.
async function showExperimentsMenu() {
  const items = [
    { key: '1', label: 'void-omni-persistent', desc: 'omniroute 프로필(CLI별 BASE_URL/API_KEY) 관리' },
    { key: '2', label: 'void-persistent', desc: '계정 자동 전환' },
  ];

  while (true) {
    const sel = await ui.menu('Experiments', items, { back: true });
    if (!sel) return;

    switch (sel.key) {
      case '1': await voidOmniPersistentMenu(); break;
      case '2': await voidPersistentMenu(); break;
    }
  }
}

async function showAdvancedMenu(toolNames, tokenOpts, sessionOpts, hasTokens, hasSessions, topRows) {
  const items = [
    { key: 'A', label: 'Personal Assistant', desc: '상주 AI 어시스턴트 프로필 관리 및 채팅' },
    { key: '1', label: '익명 모드', options: toolNames },
    { key: '2', label: '세션 실행', desc: '도구 선택 후 세션 선택', disabled: !hasSessions },
  ];
  // experiments: void-persistent 또는 void-omni-persistent 중 하나라도 쓸 수
  // 있으면 노출한다 — void-omni-persistent(omniProfile.isAvailable())는
  // runTool 의 기존 graceful-degrade 위에서 동작하므로 항상 true 이지만,
  // 모듈 require 자체가 실패하는 극단적 상황까지 대비해 defensive try/catch 로
  // 감싼다(voidPersistentAvailable() 과 동일한 패턴).
  if (voidPersistentAvailable() || omniPersistentAvailable()) {
    items.push({ key: 'E', label: 'experiments', desc: '실험적 부가 기능' });
  }

  while (true) {
    const sel = await ui.menu('고급 모드', items, { back: true, topRows });
    if (!sel) return;

    switch (sel.key) {
      case 'A': {
        await showAssistantMenu();
        break;
      }
      case '1': {
        const tool = config.tools.find(t => t.name === sel.selectedOption);
        if (tool) await launchTool(tool, 'anon');
        break;
      }
      case '2': {
        await showSessionLaunchMenu();
        break;
      }
      case 'E': {
        await showExperimentsMenu();
        break;
      }
    }
  }
}



async function showCommandMode() {
  ui.clear();
  ui.out('');
  ui.out('  ' + c.muted2 + 'svc 스타일 커맨드 모드. 빈 입력이면 홈으로 돌아갑니다.' + c.RESET);
  ui.out('  ' + c.muted2 + '예: ls, git status, claude, codex --help' + c.RESET);
  ui.out('');
  // input()은 ESC(취소) 시 null을 반환 — || '' 로 감싸 null.trim() 크래시 방지.
  const command = (await ui.input(': ') || '').trim();
  if (!command) return;
  await runCommandLine(command, c, config, 'svc');
}

// ── 메인 메뉴 ─────────────────────────────────────────────

async function showMainMenu() {
  // 홈 화면 진입/복귀마다 타이틀을 void 로 재설정한다 — 시작 시 셸이 남긴
  // 타이틀(예: `cd ./ && void` 이후의 "cd")이나 방금 종료한 툴 세션의
  // void-<cli>[session] 타이틀이 홈 화면까지 남아있는 문제를 덮어써 해결한다.
  let cwdName = '';
  try { cwdName = path.basename(process.cwd()); } catch {}
  setTermTitle(cwdName ? `void — ${cwdName}` : 'void');
  const last = getLast();
  const lastDesc = last ? `${describeLaunch(last)} · ${timeSince(last.timestamp)}` : null;
  const toolNames = config.tools.map(t => t.name);
  const tokenOpts = buildTokenOptions();
  const sessionOpts = buildSessionOptions();
  const quickStart = buildQuickStartTargets(last);
  const hasTokens = tokenOpts[0] !== '(없음)';
  const hasSessions = sessionOpts[0] !== '(없음)';

  const items = [
    {
      key: 'q',
      label: '빠른 시작',
      options: quickStart.options,
      optionIndex: quickStart.optionIndex,
      desc: lastDesc || '등록된 세션 또는 일반 실행 대상 선택',
      disabled: quickStart.targets.length === 0,
    },
    { key: '1', label: '일반 실행', options: toolNames },
    { key: '2', label: '고급 모드', desc: 'Personal Assistant / 익명 실행 / 세션 실행' },
    { key: '3', label: '설정 및 이력', desc: 'History 조회, VOID 설정 편집, CLI 세션/인증 관리' },
    { key: 'h', label: '도움말', desc: 'VOID 단축키 및 각 메뉴별 상세 도움말 확인' },
    { key: 'x', label: '종료', desc: 'VOID 종료' },
  ];

  const sel = await ui.homeMenu({
    title: '🏠 HOME',
    items,
    links: HOME_LINKS,
    dashboard: buildHomeDashboardLines,
    lastDesc,
  });
  if (!sel) return showMainMenu();

  switch (sel.key) {
    case 'q': {
      const target = quickStart.targets[sel.optionIndex];
      if (target && target.type === 'assistant') {
        let assistant;
        try { assistant = require('./lib/assistant'); } catch {}
        const profile = assistant && assistant.listAssistantProfiles().find(p => p.name === target.profileName);
        if (assistant && profile) await assistantDetailMenu(assistant, profile);
      } else if (target) {
        // 기존 빠른 시작처럼 마지막 실행 대상을 다시 고르면 인수도 함께 복원한다.
        const extraArgs = target.matchesLast ? (last?.extraArgs || []) : [];
        await launchTool(target.tool, target.mode, extraArgs);
      }
      return showMainMenu(); // tool 종료 후에도 메뉴 복귀
    }
    case '1': {
      const tool = config.tools.find(t => t.name === sel.selectedOption);
      if (tool) await launchTool(tool, false);
      return showMainMenu();
    }
    case '2': {
      await showAdvancedMenu(toolNames, tokenOpts, sessionOpts, hasTokens, hasSessions, sel.panelRows);
      return showMainMenu();
    }
    case '3': {
      await showSettingsMenu(sel.panelRows);
      return showMainMenu();
    }
    case 'h': {
      await ui.scrollableMessage('도움말', getHelpText());
      return showMainMenu();
    }
    case 'U': {
      await showUsageMenu();
      return showMainMenu();
    }
    case 'R': {
      await showReboot();
      return showMainMenu();
    }
    case 'x':
      return;
  }
}

// ── 진입점 ────────────────────────────────────────────────

// ── voidemon "waker" ─────────────────────────────────────
// 모든 void 실행(대화형 메뉴 포함)이 지나가는 가장 이른 공통 지점(main() 진입부, --sudo
// 재실행 처리 이후, handleArgs/대화형 메뉴 등 무거운 작업 이전)에서 호출한다. --sudo 재실행
// 분기(상단 50-60행)는 성공 시 자식이 이 지점에 도달하기 전에 process.exit 하므로 여기서는
// "재실행된 이후의 실제 실행 경로" 단 한 곳만 지나가고, 이중 스폰은 발생하지 않는다.
//
// shouldEnsureDaemon(cmd) 가 'daemon'/'notify-worker' 서브커맨드만 걸러낸다(주석은
// lib/voidDaemon.js 참조) — 그 외 모든 실행(툴 실행, prompt/tokens/sessions/host/notify,
// 그리고 인자 없는 대화형 메뉴 진입 모두)은 조용히(silent) voidemon 이 떠 있는지 확인하고,
// 없으면 detached 로 하나 띄운다. ensureDaemonRunning() 자체가 이미 fail-open 이지만
// try/catch 로 한 번 더 감싸 belt-and-suspenders — void 실행을 절대 지연/실패시키지 않는다.
//
// 동작상 주의: 이 모델 하에서 `void daemon stop` 은 "일시적(transient)" 이 된다 — 다음
// `void` 실행이 곧바로 되살린다. 이것이 사용자가 요청한 "매 실행마다 깨우는(waker)" 의도된
// 의미론이며, 이를 끄는 옵트아웃 플래그는 의도적으로 두지 않는다(범위 밖 / 과설계 방지).
if (!embedded && !linkServe) try {
  const voidDaemon = require('./lib/voidDaemon');
  if (voidDaemon.shouldEnsureDaemon(argv[0])) {
    voidDaemon.ensureDaemonRunning();
  }
} catch {}

async function main() {
  if (argv.length > 0) {
    await handleArgs(argv);
  } else {
    boot.end(); // 부팅 중 눌린 키 폐기 + 부팅 화면 정리 (메뉴로 새지 않게)
    ui.enterAltScreen();
    process.on('exit', ui.exitAltScreen);
    await showMainMenu();
    ui.exitAltScreen();
  }
}

// 백그라운드 사용량 캐시 warmup — fire-and-forget, 시작 지연/실패에 영향 없음.
// 실행 흔적(시각/성공 여부/데운 세션 수)은 storage 의 init-status.json 에 남긴다.
async function void_init() {
  const startedAt = Date.now();
  let ok = true, sessionsWarmed = 0;
  try {
    const result = await require('./lib/usageWarmup').warmUsageCache(config);
    sessionsWarmed = (result && result.count) || 0;
  } catch {
    ok = false;
  }
  try {
    require('./lib/storage').saveInitStatus({ ranAt: startedAt, durationMs: Date.now() - startedAt, ok, sessionsWarmed });
  } catch {}
}

// main() 이 정상적으로 끝나도 Node 가 자연스럽게 종료된다는 보장이 없다 — 홈 메뉴/래퍼가
// 여러 차례 raw mode 를 켰다 끄는 동안 process.stdin 은 flowing 상태로 남고(리스너 제거는
// stream 을 다시 pause 시키지 않음), 어떤 경로도 그걸 명시적으로 pause 하지 않는다. 그 결과
// stdin 의 ref'd TTY 핸들이 이벤트 루프를 계속 붙잡아, "종료(x)"를 선택해도 프로세스가 끝나지
// 않고 호스트 셸로 복귀하지 못하는 채로 매달린다(macOS 에서 재현/확인됨). 다른 모든 종료
// 경로(Ctrl+C 등)가 이미 process.exit() 을 명시적으로 호출하는 것과 동일하게, 여기서도
// main() 이 성공적으로 끝난 뒤 명시적으로 종료한다 — 개별 cleanup 코드마다 stdin pause 를
// 추가하는 것보다 이 한 지점에서 보장하는 편이 안전하다.
main()
  .then(() => process.exit(process.exitCode || 0))
  .catch(err => {
    try {
      const { storageDir } = require('./lib/storage');
      const logPath = path.join(storageDir(), 'error.log');
      fs.appendFileSync(logPath, `[${new Date().toISOString()}] fatal: ${err.stack || err}\n`, { mode: 0o600 });
      process.stderr.write(c.warn + err.message + c.RESET + '\n');
      process.stderr.write(c.muted2 + '  에러 로그: ' + logPath + c.RESET + '\n');
    } catch {
      process.stderr.write(c.warn + err.message + c.RESET + '\n');
    }
    process.exit(1);
  });

// void_init() is fire-and-forget and must not delay the home screen's first
// paint. ui.homeMenu()'s first real render is NOT synchronous inside main() —
// it happens via a `setInterval(draw, 50)` tick in lib/ui.js, ~50ms after
// homeMenu() is entered (clear() only blanks the terminal; it doesn't draw
// content). setImmediate's callback runs in the event loop's "check" phase,
// which is reached well under 50ms after the current script finishes — i.e.
// BEFORE that first draw() tick fires. So a setImmediate-deferred void_init()
// would still run its synchronous prefix (module load + warmUsageCache's sync
// work) ahead of the first paint and block it, reproducing the original bug.
// A short setTimeout comfortably past the 50ms tick avoids that race.
if (!embedded && !linkServe) setTimeout(() => {
  void_init().catch(() => {});
}, 120);

// 30초 주기 백그라운드 사용량 재조회 폴러 — void_init()과는 별개의 독립 메커니즘
// (init-status.json 1회성 부팅 마커는 건드리지 않는다). 인터벌 등록 자체는 가벼운
// 동기 작업(첫 tick은 intervalMs 이후에나 실행)이라 첫 렌더 타이밍에 영향 없음 —
// void_init()처럼 setTimeout 으로 지연시킬 필요가 없다. 겹침 가드와 .unref()는
// lib/usageWarmup.js 의 startUsagePolling() 내부에서 처리된다.
if (!embedded && !linkServe) require('./lib/usageWarmup').startUsagePolling(config);
