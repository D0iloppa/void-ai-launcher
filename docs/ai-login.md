# ai-login — 전제 확인과 설계 (2026-12-30)

사용법은 README. 여기는 왜 이렇게 만들었는지와 근거다. 외부 코드(Orca 0.1.0+dd195ffcb01c)는 압축된 빌드라 줄 번호 대신 함수·라우트 이름을 적는다.

## CDP 는 쓰지 않는다
- 떠 있는 감독 크롬에 `--user-data-dir=<runDir> <URL>` 로 넘기는 기존 shim 을 그대로 쓴다 (`lib/voidBrowserLink.js` `shimScript`, `runLogin`).
- `claude auth login` 은 서버의 localhost 콜백으로 끝나므로 코드 붙여넣기도 없다. 시작은 `lib/voidBrowserView.js` `open` (CDP off).

## Orca
- `orca account add` 는 기존 계정을 갱신하지 않는다. CLI 는 `accounts.beginClaudeSignIn` 을 accountId 없이 부르고(out/cli/index.js `AEr`), `finishClaudeSignIn` 은 같은 이메일+조직이 있으면 "This Claude account is already added." 로 거절하고 새 폴더를 지운다(orcad-server.js `finish`). 중복도 생기지 않는다.
- 같은 RPC 에 accountId 를 주면 그 계정 폴더에 다시 로그인하고 `lastAuthenticatedAt` 만 갱신한다. 이것을 쓴다(`lib/aiLogin.js` `orcaRpc`, `saveOrca`).
- 그 폴더에서 바로 로그인하면 다른 계정이 저장 전에 덮어쓴다 → 임시 폴더에서 로그인·확인한 뒤 `.credentials.json` 과 `oauthAccount` 만 옮긴다.
- 내부 규약이다. 실제 서버에는 `status.get` 만 불러 통신 형식을 확인했다.

## OmniRoute 는 다루지 않는다
소유자 결정(2026-12-30): OmniRoute 는 대시보드의 Setup Token(1년)으로 로그인하므로 이 명령은 Orca 전용이다.

## 남는 한계
- 승인 주소(state 포함)는 `claude` 가 `$BROWSER` 인자로 넘기므로 그 순간의 프로세스 인자에는 보인다. 화면·로그에는 남기지 않는다.
- 작업 중에는 실제 로그인을 하지 않았다. `--email` 미리 채우기, 이미 로그인된 claude.ai 에서 「승인」만 뜨는지, Orca finish 는 실사용에서 확인해야 한다.
