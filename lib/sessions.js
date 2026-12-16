'use strict';
const { spawnSync } = require('child_process');
const fs   = require('fs');
const { resolveSessionConfigDir } = require('./storage');

// ── tmux helpers ──────────────────────────────────────────

function hasTmux() {
  return spawnSync('which', ['tmux'], { encoding: 'utf8' }).status === 0;
}

function listTmuxSessions() {
  const r = spawnSync('tmux', ['list-sessions', '-F', '#{session_name}|#{session_created}|#{session_windows}'], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout.trim()) return [];
  return r.stdout.trim().split('\n').filter(Boolean).map(line => {
    const [name, created, windows] = line.split('|');
    const elapsed = Math.floor((Date.now() - parseInt(created, 10) * 1000) / 60000);
    return { name, elapsed: elapsed < 60 ? `${elapsed}m` : `${Math.floor(elapsed/60)}h`, windows: parseInt(windows, 10) };
  });
}

function attachTmux(name) {
  const { exitAltScreen, enterAltScreen } = require('./ui');
  exitAltScreen();
  spawnSync('tmux', ['attach-session', '-t', name], { stdio: 'inherit' });
  enterAltScreen();
}

async function createSession(tool, c) {
  const sessionName = `void-${tool.command}-${Date.now().toString(36)}`;
  spawnSync('tmux', ['new-session', '-d', '-s', sessionName, tool.command, ...(tool.args || [])]);
  attachTmux(sessionName);
}

// ── 터미널 세션 (tmux) ────────────────────────────────────

async function terminalSessionsMenu(config, c) {
  const { menu, message } = require('./ui');

  if (!hasTmux()) {
    await tryNodePtyFallback(c);
    return;
  }

  while (true) {
    const sessions = listTmuxSessions();
    const items = [
      { key: '1', label: '새 세션 시작' },
      ...sessions.map((s, i) => ({
        key: String(i + 2),
        label: s.name,
        desc: `${s.windows}창  ${s.elapsed} 전`,
      })),
    ];

    const sel = await menu('터미널 세션 (tmux)', items, { back: true });
    if (!sel) return;

    if (sel.key === '1') {
      const tools = config.tools;
      const shellCmd = process.env.SHELL || '/bin/bash';
      const shellName = shellCmd.endsWith('zsh') ? 'zsh' : shellCmd.endsWith('bash') ? 'bash' : 'sh';
      const toolItems = [
        { key: '1', label: `Host Shell (${shellName})`, desc: shellCmd },
        ...tools.map((t, i) => ({ key: String(i + 2), label: t.name, desc: t.command })),
      ];
      const toolSel = await menu('새 세션 — 도구 선택', toolItems, { back: true });
      if (!toolSel) continue;
      if (toolSel.key === '1') {
        await createSession({ name: `Shell (${shellName})`, command: shellCmd, args: [] }, c);
      } else {
        await createSession(tools[Number(toolSel.key) - 2], c);
      }
    } else {
      const s = sessions[Number(sel.key) - 2];
      if (s) attachTmux(s.name);
    }
  }
}

async function tryNodePtyFallback(c) {
  const { message } = require('./ui');
  let nodeptyAvailable = false;
  try { require('node-pty'); nodeptyAvailable = true; } catch {}

  await message([
    c.warn + 'tmux 를 찾을 수 없습니다.' + c.RESET,
    '',
    '  설치 방법:',
    '  ' + c.muted2 + 'brew install tmux' + c.RESET + '       (macOS)',
    '  ' + c.muted2 + 'sudo apt install tmux' + c.RESET + '   (Ubuntu/Debian)',
    '',
    nodeptyAvailable
      ? '  ' + c.muted + 'node-pty 감지됨 — 향후 버전에서 지원 예정' + c.RESET
      : '  ' + c.muted + 'node-pty 대안: npm install node-pty' + c.RESET,
  ].join('\n'));
}

// ── Claude 네임드 세션 관리 ───────────────────────────────

function fmtNow() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth()+1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function sessionDirForTool(toolCommand, name) {
  return resolveSessionConfigDir(toolCommand, name);
}

function sessionCapableTools(config) {
  return (config.tools || []).filter(tool => ['claude', 'codex', 'agy'].includes((tool.command || '').toLowerCase()));
}

// 목록/상세에 보이는 브라우저 매핑 표시. 매핑이 없으면 빈 문자열이라 브라우저 코드를 로드하지 않는다.
function browserTag(s) {
  if (!s.browser) return '';
  return `  🌐 ${require('./voidBrowserLink').mappingLabel(require('./voidBrowserLink').mapping(s))}`;
}

// 브라우저 프로필 선택(매핑). 해제는 name=null.
async function browserMappingMenu(session, c) {
  const { menu, message } = require('./ui');
  const link = require('./voidBrowserLink');
  const names = require('./voidBrowserStore').listNames();
  const items = [...names.map((n, i) => ({ key: String(i + 1), label: n })), { key: '0', label: '해제', desc: '매핑 제거' }];
  const sel = await menu(`브라우저 매핑: ${session.name}`, items, { back: true });
  if (!sel) return;
  link.setMapping(session, sel.key === '0' ? null : sel.label, require('./storage').saveSession);
  await message(sel.key === '0' ? '브라우저 매핑이 해제되었습니다.' : `${c.ok}✓ 매핑됨  ${sel.label}${c.RESET}`);
}

async function renewAuthAction(session, c) {
  const { message, menu } = require('./ui');
  const link = require('./voidBrowserLink');
  const where = await menu('로그인 창을 어디에 띄울까요?', [
    { key: '1', label: '이 PC 화면', desc: 'WSLg — 서버 PC 화면에 창이 뜸 (기존 방식)' },
    { key: '2', label: '원격 보기', desc: '다른 PC 의 웹브라우저에서 SSH 터널로 조작 (Linux/WSL)' },
  ], { back: true });
  if (!where) return;
  const r = await link.renewAuth(session, { io: link.menuIo(require('./ui')), where: where.key === '2' ? 'remote' : 'local' });
  await message((r.ok ? c.ok : c.warn) + r.line + c.RESET);
}

// "완전 삭제"의 폴더 삭제 부분. Orca 와 공유 중인 프로필의 폴더는 Orca 소유라 지우지 않는다(등록 해제만). 지웠으면 true.
function purgeConfigDir(s) {
  if (s.orca && s.orca.shared) return false;
  if (!s.configDir || !fs.existsSync(s.configDir)) return false;
  try { fs.rmSync(s.configDir, { recursive: true, force: true }); } catch {}
  return true;
}

async function cliSessionsMenu(config, c) {
  const { menu, message, input } = require('./ui');
  const { getSessions, saveSession, deleteSession } = require('./storage');

  while (true) {
    const sessions = getSessions().map(s => ({ ...s, toolCommand: s.toolCommand || 'claude' }));
    const items = [
      { key: 'n', label: '새 세션 만들기' },
      ...sessions.map((s, i) => ({
        key: String(i + 1),
        label: `${s.name}`,
        desc: `${s.toolCommand}  ${s.created_at}${browserTag(s)}`,
      })),
    ];

    const sel = await menu('CLI 세션 관리', items, { back: true, enableDelete: true });
    if (!sel) return;

    if (sel.action === 'delete') {
      const s = sessions[Number(sel.key) - 1];
      if (s) {
        const confirmSel = await menu(`세션 삭제: ${s.name}`, [
          { key: '1', label: '세션 등록 해제', desc: 'storage에서 제거 (디렉토리 유지)' },
          { key: '2', label: '완전 삭제', desc: '등록 해제 + 디렉토리 삭제' }
        ], { back: true });
        if (confirmSel) {
          deleteSession(s.name, s.toolCommand || 'claude');
          if (confirmSel.key === '2') purgeConfigDir(s);
          await message(c.signal + (confirmSel.key === '2' && s.orca && s.orca.shared ? '등록 해제됨 (Orca 폴더는 그대로 둠)' : '삭제 완료') + c.RESET);
        }
      }
      continue;
    }

    if (sel.key === 'n') {
      await createCliSession(config, c);
    } else {
      const s = sessions[Number(sel.key) - 1];
      if (s) await sessionDetailMenu(s, c);
    }
  }
}

async function createCliSession(config, c) {
  const { input, message } = require('./ui');
  const { getSessions, saveSession } = require('./storage');
  const tools = sessionCapableTools(config);

  if (tools.length === 0) {
    await message('세션 생성 가능한 도구가 없습니다.');
    return;
  }

  const toolItems = tools.map((tool, i) => ({
    key: String(i + 1),
    label: tool.name,
    desc: tool.command,
  }));
  const toolSel = await require('./ui').menu('세션 생성 — 도구 선택', toolItems, { back: true });
  if (!toolSel) return;

  const tool = tools[Number(toolSel.key) - 1];
  const toolCommand = (tool.command || '').toLowerCase();

  // input()은 ESC(취소) 시 null을 반환 — || '' 로 감싸 null.trim() 크래시 방지
  // (취소하면 아래 `if (!raw) return;`로 자연스럽게 빠져나감, 동작은 그대로).
  const raw = (await input('세션명 (영문/숫자/-): ') || '').trim();
  if (!raw) return;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(raw)) {
    await message('유효하지 않은 세션명입니다.\n\n' + c.muted2 + '  영문/숫자/-만 사용, 영문 또는 숫자로 시작' + c.RESET);
    return;
  }

  const existing = getSessions().find(s => s.name === raw && (s.toolCommand || 'claude') === toolCommand);
  if (existing) {
    await message(`'${raw}' 세션이 이미 존재합니다. (${tool.name})`);
    return;
  }

  const configDir = sessionDirForTool(toolCommand, raw);
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });

  saveSession({ name: raw, toolCommand, configDir, created_at: fmtNow() });

  await message(
    c.signal + '세션 생성됨' + c.RESET + '\n\n' +
    '  도구:  ' + c.text + tool.name + c.RESET + '\n' +
    '  이름:  ' + c.text + raw + c.RESET + '\n' +
    '  경로:  ' + c.muted2 + configDir + c.RESET + '\n\n' +
    c.muted + '  첫 실행 시 로그인이 필요합니다.' + c.RESET
  );
}

// 토큰 연결은 완전히 선택 사항인 부가 기능이다 — 연결하지 않은 세션은 기존과
// 동일하게 실제 대화형 로그인으로 발급된 .credentials.json 에만 의존해 동작한다
// (lib/runner.js의 applySessionEnv 참고). 여기서는 링크의 등록/해제만 다룬다.
async function sessionDetailMenu(session, c) {
  const { menu, message } = require('./ui');
  const { deleteSession, saveSession } = require('./storage');
  const { pickRegisteredToken } = require('./tokens');

  while (true) {
    const dirExists = fs.existsSync(session.configDir);
    const items = [
      { key: '1', label: '세션 등록 해제',  desc: 'sessions.json에서 제거 (디렉토리 유지)' },
      { key: '2', label: '완전 삭제',       desc: '등록 해제 + 디렉토리 삭제' },
      {
        key: '3', label: '토큰 연결',
        desc: session.tokenService ? `현재: ${session.tokenService}/${session.tokenAlias}` : '연결 안 됨 (선택사항)',
      },
    ];
    if (session.tokenService) {
      items.push({ key: '4', label: '토큰 연결 해제', desc: '이 세션에서 연결된 토큰 제거' });
    }
    items.push({ key: '5', label: '브라우저 매핑', desc: session.browser ? `현재: ${browserTag(session).trim()}` : '연결 안 됨 (선택사항)' });
    const mappedBrowser = session.browser && require('./voidBrowserLink').mapping(session).name;
    if (mappedBrowser) {
      const noAuth = require('./voidBrowserLink').NO_AUTH[(session.toolCommand || 'claude').toLowerCase()];
      items.push({ key: '6', label: '인증 갱신', desc: noAuth || `${mappedBrowser} 브라우저로 CLI 로그인 갱신`, disabled: !!noAuth });
    }

    const sel = await menu(`세션: ${session.name}`, items, { back: true });
    if (!sel) return;

    if (sel.key === '1' || sel.key === '2') {
      deleteSession(session.name, session.toolCommand || 'claude');
      const kept = sel.key === '2' && session.orca && session.orca.shared;
      if (sel.key === '2' && dirExists) purgeConfigDir(session);
      await message(
        `'${session.toolCommand || 'claude'}:${session.name}' 세션 ${sel.key === '2' && !kept ? '완전 삭제됨' : '등록 해제됨' + (kept ? ' (Orca 폴더는 그대로 둠)' : '')}`
      );
      return;
    }

    if (sel.key === '3') {
      const picked = await pickRegisteredToken(c);
      if (picked) {
        session.tokenService = picked.service;
        session.tokenAlias = picked.alias;
        saveSession(session);
        await message(c.ok + `✓ 토큰 연결됨  ${picked.service}/${picked.alias}` + c.RESET);
      }
      continue;
    }

    if (sel.key === '5') { await browserMappingMenu(session, c); continue; }
    if (sel.key === '6') { await renewAuthAction(session, c); continue; }

    if (sel.key === '4') {
      delete session.tokenService;
      delete session.tokenAlias;
      saveSession(session);
      await message('토큰 연결이 해제되었습니다.');
      continue;
    }
  }
}

module.exports = { hasTmux, terminalSessionsMenu, cliSessionsMenu, createSession, purgeConfigDir };
