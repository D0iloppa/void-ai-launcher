#!/usr/bin/env node
// 테스트용 가짜 claude/codex. 자격증명 토큰 = "tok-<email>#<n>" (가짜). STUB_MODE: ok|fail|nocred|hang
const fs = require('fs'), path = require('path'), cp = require('child_process');
const kind = process.env.STUB_KIND || (path.basename(process.argv[1]).startsWith('codex') ? 'codex' : 'claude');
const dir = process.env[kind === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'];
const file = path.join(dir, kind === 'codex' ? 'auth.json' : '.credentials.json');
const a = process.argv.slice(2);
const tokenOf = () => { try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return kind === 'codex' ? (j.tokens || {}).access_token : (j.claudeAiOauth || {}).accessToken; } catch { return null; } };
const emailOf = (t) => t.slice(4).split('#')[0];
if (a.includes('status')) {
  const t = tokenOf();
  if (kind === 'claude') console.log(JSON.stringify(t ? { loggedIn: true, email: emailOf(t) } : { loggedIn: false }));
  else { if (t) console.log('Logged in using ChatGPT'); else console.log('Not logged in'); process.exit(t ? 0 : 1); }
} else {
  if (process.env.STUB_LOG) fs.appendFileSync(process.env.STUB_LOG, `login ${Date.now()}\n`);
  cp.spawnSync(process.env.BROWSER, ['https://auth.example/oauth?state=SECRET'], { shell: process.platform === 'win32' }); // Windows: BROWSER 는 .cmd
  let m = process.env.STUB_MODE || 'ok';
  if (m === 'late') { // 로그인 CLI 가 끝난 뒤에 BROWSER shim 을 다시 부르는 자식(같은 프로세스 그룹)을 남긴다
    cp.spawn('sh', ['-c', 'sleep 1.5; "$BROWSER" https://late.example/x'], { stdio: 'ignore' }).unref();
    m = 'ok';
  }
  if (m === 'hang') setTimeout(() => {}, 60000);
  else if (m === 'fail') process.exit(1);
  else {
    if (m === 'ok') {
      const tok = `tok-${process.env.STUB_NEW_EMAIL || 'a@x.com'}#2`;
      fs.writeFileSync(file, JSON.stringify(kind === 'codex' ? { tokens: { access_token: tok, account_id: emailOf(tok) } } : { claudeAiOauth: { accessToken: tok } }), { mode: 0o600 });
    }
    process.exit(0);
  }
}
