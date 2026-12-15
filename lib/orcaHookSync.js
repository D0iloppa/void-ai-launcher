'use strict';

// Orca 알림 훅 동기화 — 세션 프로파일(CLAUDE_CONFIG_DIR / CODEX_HOME)에는 Orca 가
// 기본 프로파일(~/.claude/settings.json, ~/.codex/hooks.json)에만 심어 둔 훅이 없다.
// 소스에서 Orca 훅 그룹만 골라 세션 파일에 멱등 병합한다(세션 자신의 훅/설정은 그대로).
// 훅 스크립트가 ORCA_AGENT_HOOK_* 없이는 조용히 exit 0 하므로 env 보존은 runner.stripOrcaEnv 담당.

const fs = require('fs');
const os = require('os');
const path = require('path');

const isOrcaGroup = (g) => (g.hooks || []).some((h) => /agent-hooks\/(claude|codex)-hook\.sh/.test(h.command || ''));

function mergeOrcaHooks(srcFile, destFile) {
  let src;
  try { src = JSON.parse(fs.readFileSync(srcFile, 'utf8')); } catch { return false; }
  let dest = {};
  try { dest = JSON.parse(fs.readFileSync(destFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return false; }
  if (!dest || typeof dest !== 'object') return false;
  let changed = false;
  for (const [ev, groups] of Object.entries((src && src.hooks) || {})) {
    for (const g of groups.filter(isOrcaGroup)) {
      dest.hooks = dest.hooks || {};
      const list = (dest.hooks[ev] = dest.hooks[ev] || []);
      if (list.some((x) => JSON.stringify(x) === JSON.stringify(g))) continue;
      list.push(g);
      changed = true;
    }
  }
  if (changed) fs.writeFileSync(destFile, JSON.stringify(dest, null, 2) + '\n', { mode: 0o600 });
  return changed;
}

// fail-open: 알림 훅 동기화 실패가 런치를 막으면 안 된다.
function syncOrcaHooks(command, configDir, home = os.homedir()) {
  try {
    if (command === 'claude') return mergeOrcaHooks(path.join(home, '.claude', 'settings.json'), path.join(configDir, 'settings.json'));
    if (command === 'codex') return mergeOrcaHooks(path.join(home, '.codex', 'hooks.json'), path.join(configDir, 'hooks.json'));
  } catch {}
  return false;
}

module.exports = { mergeOrcaHooks, syncOrcaHooks };
