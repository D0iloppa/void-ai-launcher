'use strict';

// Orca 알림 훅 동기화 — 세션 프로파일(CLAUDE_CONFIG_DIR / CODEX_HOME)에는 Orca 가
// 기본 프로파일(~/.claude/settings.json, ~/.codex/hooks.json)에만 심어 둔 훅이 없다.
// 소스에서 Orca 훅 그룹만 골라 세션 파일에 멱등 병합한다(세션 자신의 훅/설정은 그대로).
// 훅 스크립트가 ORCA_AGENT_HOOK_* 없이는 조용히 exit 0 하므로 env 보존은 runner.stripOrcaEnv 담당.

const fs = require('fs');
const os = require('os');
const path = require('path');

// 도구별로 자기 훅 스크립트만 — codex 세션에 claude-hook 이 섞여 신원이 뒤바뀌면 안 된다.
// POSIX: ".../agent-hooks/<tool>-hook.sh". Windows: ".../agent-hooks/<tool>-hook.cmd" (codex, 슬래시 또는 역슬래시) 또는
// claude 처럼 command=cmd.exe + args=[..., ".../agent-hooks/orca-agent-hook.exe", "<tool>", ...] — command+args 를 합쳐 검사한다.
const isOrcaGroup = (g, tool) => {
  const re = new RegExp(`agent-hooks[\\\\/](?:${tool}-hook\\.(?:sh|cmd)\\b|orca-agent-hook(?:\\.exe)?"?\\s+${tool}\\b)`, 'i');
  return (g.hooks || []).some((h) => re.test([h.command || '', ...(Array.isArray(h.args) ? h.args : [])].join(' ')));
};
const snake = (ev) => ev.replace(/(?<!^)([A-Z])/g, '_$1').toLowerCase();

function mergeOrcaHooks(srcFile, destFile, tool = 'claude') {
  let src;
  try { src = JSON.parse(fs.readFileSync(srcFile, 'utf8')); } catch { return false; }
  let dest = {};
  try { dest = JSON.parse(fs.readFileSync(destFile, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') return false; }
  if (!dest || typeof dest !== 'object') return false;
  let changed = false;
  for (const [ev, groups] of Object.entries((src && src.hooks) || {})) {
    for (const g of groups.filter((g) => isOrcaGroup(g, tool))) {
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

// codex 는 hooks.json 을 "<절대경로>:<event>:<그룹>:<핸들러>" 키의 hooks.state trust 해시로 검증한다.
// 세션 hooks.json 은 경로가 달라 미신뢰 → "hooks need review" 경고 + 훅 미실행. 기본 config.toml 이
// 이미 신뢰한 Orca 그룹(내용이 JSON 동일)의 해시만 세션 키로 복사한다. Orca 외 훅은 절대 신뢰하지 않는다.
function trustOrcaCodexHooks(srcHooks, srcToml, destHooks, destToml) {
  let src, dest, toml, out = '';
  try {
    src = JSON.parse(fs.readFileSync(srcHooks, 'utf8')).hooks || {};
    dest = JSON.parse(fs.readFileSync(destHooks, 'utf8')).hooks || {};
    toml = fs.readFileSync(srcToml, 'utf8');
  } catch { return false; }
  let have = '';
  try { have = fs.readFileSync(destToml, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return false; }
  // Windows 경로는 codex 가 TOML 리터럴 문자열('C:\\..\\hooks.json:…')로 쓰고, 슬래시 형태 키도 공존한다 → 두 형태 모두 읽고 쓴다.
  const forms = (p) => (p.includes('\\') ? [p, p.replace(/\\/g, '/')] : [p]);
  const quote = (k) => (k.includes('\\') ? `'${k}'` : `"${k}"`);
  const esc = (k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hash = (key) => (toml.match(new RegExp('^\\[hooks\\.state\\.(?:"' + esc(key) + '"|\'' + esc(key) + '\')\\]\\s*\\n(?:enabled = \\w+\\s*\\n)?trusted_hash = "(sha256:[0-9a-f]{64})"', 'm')) || [])[1];
  for (const [ev, groups] of Object.entries(dest)) {
    groups.forEach((g, i) => {
      if (!isOrcaGroup(g, 'codex')) return;
      const si = ((src[ev]) || []).findIndex((x) => JSON.stringify(x) === JSON.stringify(g));
      if (si < 0) return;
      g.hooks.forEach((_, j) => {
        const h = forms(srcHooks).map((p) => hash(`${p}:${snake(ev)}:${si}:${j}`)).find(Boolean);
        if (!h) return;
        for (const p of forms(destHooks)) {
          const head = `[hooks.state.${quote(`${p}:${snake(ev)}:${i}:${j}`)}]`;
          if (have.includes(head)) continue;
          out += `\n${head}\nenabled = true\ntrusted_hash = "${h}"\n`;
        }
      });
    });
  }
  if (out) fs.appendFileSync(destToml, (have && !have.endsWith('\n') ? '\n' : '') + out, { mode: 0o600 });
  return !!out;
}

// fail-open: 알림 훅 동기화 실패가 런치를 막으면 안 된다.
function syncOrcaHooks(command, configDir, home = os.homedir()) {
  try {
    if (command === 'claude') return mergeOrcaHooks(path.join(home, '.claude', 'settings.json'), path.join(configDir, 'settings.json'), 'claude');
    if (command === 'codex') {
      const [sd, dd] = [path.join(home, '.codex'), configDir];
      const m = mergeOrcaHooks(path.join(sd, 'hooks.json'), path.join(dd, 'hooks.json'), 'codex');
      return trustOrcaCodexHooks(path.join(sd, 'hooks.json'), path.join(sd, 'config.toml'), path.join(dd, 'hooks.json'), path.join(dd, 'config.toml')) || m;
    }
    // agy: 바이너리가 AGY_HOME/AGY_CONFIG_DIR 를 읽지 않고 공유 ~/.gemini/config/hooks.json(Orca antigravity 훅 포함)을 쓰므로 동기화할 것이 없다.
  } catch {}
  return false;
}

module.exports = { mergeOrcaHooks, trustOrcaCodexHooks, syncOrcaHooks };
