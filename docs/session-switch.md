# 실행 중 Claude 계정 전환 (void switch)

`void claude` 가 프로필 A 로 돌아가는 중에 컨트롤 패널(Ctrl+\)에서 프로필 B 를 골라, **같은 대화**를 B 의 로그인으로 이어갑니다.
한도(5시간 세션)에 닿으면 우선순위 다음 프로필로 자동 전환할 수도 있습니다. claude 전용이며 codex/agy 는 이후 작업입니다.

## 설계: 프로필 = 신원, 대화 = 공유 저장소

Orca 의 프로필 폴더 구성과 같은 방식입니다. 대화 파일을 복사하지 않고, 프로필마다 로그인만 다르게 하고 대화 폴더는 하나를 같이 봅니다.

| 위치 | 담는 것 |
|---|---|
| 프로필 폴더 `~/.claude-<이름>` (경로는 옮기지 않음 — Orca·hooks·settings 가 참조) | **신원/설정**: `.credentials.json`, `.claude.json`(oauthAccount·프로젝트 trust·MCP 설정 포함), `settings.json` 등 |
| 공유 저장소 `~/.config/void-launcher/shared-claude/` (`$XDG_CONFIG_HOME`, 테스트는 `VOID_SHARED_CLAUDE_DIR`) | **대화/이력**: `projects`, `file-history`, `plans`, `todos`, `paste-cache` (있는 것만) |

이 경계는 코드 한 곳, `lib/sessionStore.js` 의 `SHARED_ENTRIES` / `PROFILE_KEEPS` 상수입니다. 프로필의 해당 항목은 공유 저장소를 가리키는
심볼릭 링크(Windows 는 junction)가 됩니다. `history.jsonl` 등 그 밖의 항목은 프로필에 그대로 둡니다.

## 마이그레이션 (명시적 명령, 자동 아님)

```
void switch status      # 프로필별 연결 상태 확인
void switch migrate     # 계획 표시 → y/N → 병합 + 링크
void switch undo        # 되돌리기
```

- **claude 를 모두 종료한 뒤** 실행하세요(Linux 에서는 void 로 띄운 실행 중 세션이 있으면 거부합니다).
- 병합: 모든 프로필의 해당 폴더를 공유 저장소로 합칩니다. 같은 경로에 **내용이 다른** 파일이 있으면 덮어쓰지 않고 `<이름>.conflict-<프로필>` 로 둘 다 남기고
  `shared-claude/migration.log` 에 경로를 기록합니다(내용은 기록하지 않음). 새 파일은 하드링크(안 되면 복사 + mtime 복원)라 디스크를 거의 쓰지 않습니다.
- 백업: 원본 폴더는 지우지 않고 프로필 안에서 `projects.void-premigrate-<시각>` 처럼 이름만 바뀝니다. 확인한 뒤 직접 지우세요.
- 멱등: 이미 연결된 항목은 건너뜁니다. 다른 곳을 가리키는 링크(Orca 공유 프로필 등)는 건드리지 않습니다.
- 런치 때 자동으로 마이그레이션하지 않습니다.

**되돌리기 (undo)**: `void switch undo` — 링크를 지우고 백업을 제자리로 돌린 뒤, 마이그레이션 이후 공유 저장소에 생긴 대화를 각 프로필에 채워 넣습니다(백업에 없던 파일만).
공유 저장소와 백업 폴더는 지우지 않습니다. 수동으로 되돌리려면: 프로필의 `projects` 링크를 지우고 `projects.void-premigrate-*` 를 `projects` 로 이름을 바꾸면 됩니다.

## 전환 방식 (컨트롤 패널 S)

S 를 누르면 패널 줄이 한 줄 선택기가 됩니다(별도 대상 선택 단계 없음):

```
1: soft  2: hard  ◀ CLAUDE CODE [프로필] ▶   ←/→: 대상
```

- **←/→**: 대상 변경. 목록은 같은 도구(claude)의 프로필을 이름 오름차순으로 정렬한 뒤 **현재 프로필만 맨 끝**으로 옮긴 것이고, 처음 선택은 첫 항목(현재가 아닌 프로필)입니다. 끝에서 →는 처음으로, 처음에서 ←는 끝으로 순환합니다. 현재 프로필은 흐리게 보이며 그 위에서 2 를 누르면 전환하지 않고 "현재 세션" 알림만 뜹니다. 다른 프로필이 없으면 "전환할 프로필 없음"입니다.
- 선택기가 열려 있는 동안 상단 바의 S/W 사용량 자리는 **선택된 대상**의 사용량(기존 usageMeter 캐시)을 보여 주고, 모르면 "S/W 확인 불가"입니다. 패널을 닫거나 전환이 끝나면 현재 프로필 표시로 돌아갑니다.
- **1: soft — 이 세션의 로그인만 교체 (프로세스 유지)**: 아래 "로그인 바인딩과 soft 전환". 다른 로그인이면 한 번 확인(Enter)하고, 현재 프로필 줄(override 중일 때 "기본 로그인으로")은 확인 없이 복귀합니다.
- **2: hard — 프로세스 교체**: 확인 없이 선택된 대상으로 바로 전환합니다(claude 가 응답 중일 때만 한 번 확인하고 ESC 로 중단 후 전환). 지금 프로필의 claude 를 끝내고 대상 프로필의 `CLAUDE_CONFIG_DIR` 로 같은 cwd, 원래 인자(옛 `--resume/--continue/--session-id` 제외)에 `--resume <세션id>` 를 붙여 같은 PTY 에서 다시 띄웁니다. 상단 바의 프로필 이름과 사용량이 바뀝니다. **자동 전환도 hard 를 씁니다.**

저장소를 공유하지 않거나 로그인이 없는 프로필은 사유와 함께 선택할 수 없습니다. 대상 프로필 `.claude.json` 에 이 cwd 의 폴더 신뢰가 없으면 현재 프로필의 신뢰 표시(`hasTrustDialogAccepted`) 한 필드만 옮겨 심습니다.

## 로그인 바인딩과 soft 전환

**경계**: 실행 프로필(`CLAUDE_CONFIG_DIR` — 설정·hooks·MCP·`.claude.json`·대화 링크)과 로그인(`.credentials.json` 이 있는 폴더)을 따로 봅니다.
실행 프로필은 기본 로그인에 바인딩되며, 기본 바인딩은 **자기 폴더**입니다(저장 필드 없음 → 기존 프로필은 마이그레이션 없이 그대로).

**장치 — 로그인 뷰**: Claude Code 는 `CLAUDE_SECURESTORAGE_CONFIG_DIR` 가 있으면 로그인을 그 폴더에서 읽고 씁니다(문서화되지 않은 변수, 2.1.352 에서 실측).
void 는 공유 저장소를 쓰는 claude 네임드 세션(Linux)마다 `storageDir()/login-views/<pid>-<랜덤>` 디렉터리 심링크를 만들어 이 변수로 넘깁니다. 처음엔 자기 프로필 폴더를 가리키므로 동작은 이전과 같습니다.
로그인 파일은 **복사하지 않습니다**. 갱신(temp 파일 → rename)과 `.oauth_refresh.lock` 이 심링크를 따라 진짜 로그인 폴더 안에서 일어나므로, 그 로그인을 쓰는 다른 프로세스와 갱신 토큰이 어긋나지 않습니다
(단일 파일 심링크는 rename 에 깨지지만 디렉터리 링크는 유지됩니다 — `test/sessionSwitch.test.js` 의 로그인 뷰 시험).
void 가 끝나면 뷰를 지우고, 신호로 죽어 남은 뷰는 다음 실행 때 pid 가 죽은 것만 정리합니다(링크만, 대상은 안 건드림).

**soft = 무중단**: S → 대상 → 1 → Enter 면 뷰를 대상 프로필의 로그인 폴더로 원자 교체(새 링크 → rename)합니다. claude 프로세스·프로필·대화는 그대로이고 **다음 요청부터** 대상 로그인을 씁니다. 실측 근거(가짜 키·임시 폴더·로컬 가짜 API 서버):

| 확인한 것 | 결과 |
|---|---|
| 실행 중 claude 가 `.credentials.json` 을 언제 다시 읽나 | 요청마다 파일 mtime 을 보고 바뀌었으면 다시 읽음. mtime 이 같으면 캐시 사용, 그 토큰이 401 이면 디스크에서 다시 읽어 재시도 |
| `CLAUDE_SECURESTORAGE_CONFIG_DIR` | 로그인만 그 폴더에서 읽음(설정·대화는 `CLAUDE_CONFIG_DIR`). 실행 중 바꿀 수 없는 env 지만, 가리키는 디렉터리 링크를 바꾸면 다음 요청에 반영 |
| 뷰를 통한 쓰기 | 갱신 실패 시 claude 가 쓴 파일이 링크 대상 폴더 안에 생기고 링크는 유지됨 |
| `CLAUDE_CONFIG_DIR` | 실행 중 못 바꿈 — soft 는 이것을 바꾸지 않으므로 무관 |
| `.claude.json` 의 `oauthAccount` | soft 는 건드리지 않음 — claude 화면(/status 등)의 계정 표시는 실행 프로필의 것으로 남고, 실제 요청 토큰만 대상 로그인. 같은 실행 프로필로 resume 하므로 "다른 계정 세션" 동의창은 뜨지 않음 |

- **override 는 그 세션에만**: 어디에도 저장하지 않습니다. 예: profile_a 에서 b 로그인으로 soft → 이 void 를 끝내고 profile_a 를 새로 실행하면 a 로그인.
- **상단 바**: `[profile_a · 로그인 b]`. S/W 사용량과 자동 전환의 한도 판정은 실제로 쓰는 로그인(b) 기준입니다.
- **hard 와의 차이**: hard 는 claude 를 내리고 대상 프로필(설정·hooks·MCP·`.claude.json`)로 바꿔 `--resume` — 다른 계정이면 Claude 동의창이 뜹니다. soft 는 프로세스·프로필을 그대로 두고 로그인만 바꿉니다. hard 를 하면 soft override 는 풀립니다(뷰가 새 프로필 자기 로그인으로). 자동 전환은 계속 hard 입니다.
- **동의**: soft 는 claude 의 resume 동의창을 거치지 않으므로 void 가 같은 내용("이후 요청(대화 기록 포함)은 [b] 계정으로 갑니다")을 한 번 묻고 사람이 Enter 로 답합니다. void 가 대신 누르지 않습니다.
- **R 재기동**: override 를 유지합니다(`void claude --profile a --login b --resume <id>`). R 은 같은 작업을 새 코드로 이어가는 것이라 사용자가 고른 로그인을 조용히 되돌리면 놀랍고, 저장은 여전히 하지 않으므로(재기동 파일은 한 번 읽고 지움) "새로 실행하면 기본 로그인" 규칙과 충돌하지 않습니다.
- `--login <프로필>` 은 `--profile` 과 함께일 때만 받으며, 로그인이 없는 프로필이면 무시하고 기본 로그인으로 시작합니다.
- **soft 불가**: Linux 이외(macOS 는 로그인이 키체인, Windows 는 디렉터리 링크 원자 교체 미검증), 토큰 연결 세션(`CLAUDE_CODE_OAUTH_TOKEN` 이 파일보다 우선), 로그인 없는 대상, 지금 쓰는 로그인.
- **한계**: (1) 문서화되지 않은 변수라 Claude Code 업데이트로 바뀔 수 있습니다 — 그러면 soft 후에도 요청이 원래 로그인으로 갑니다(사용량 표시로 확인). (2) 두 로그인 파일의 mtime 이 나노초까지 같으면 claude 가 바뀐 것을 모르고 원래 토큰을 계속 씁니다(사실상 없음). (3) override 중 claude 안에서 `/login`·`/logout` 하면 대상(b) 프로필의 로그인이 바뀝니다. (4) claude 가 자체 판단으로 프로필 정보를 다시 받아 `oauthAccount` 를 쓰는 경우는 확인하지 못했습니다(실계정 필요).

### 세션 id 규칙 (`lib/sessionSwitch.js` `resolveSession`)

새 세션은 void 가 `--session-id <uuid>` 로 시작해 id 를 직접 압니다. `--resume <id>` 면 그 id. 전환 시점에 공유 저장소의
`projects/<인코딩된 cwd>/*.jsonl` 중 (1) 아는 id 의 파일이 가장 최근이면 그 id, (2) 더 오래됐으면(`/clear` 로 새 id 가 생긴 경우) 가장 최근 파일의 id,
(3) 아는 id 의 파일이 아직 없으면(첫 메시지 전) 이어갈 내용이 없으니 같은 id 로 새로 시작합니다.

이 규칙보다 먼저: Claude Code 가 `$CLAUDE_CONFIG_DIR/sessions/<claude pid>.json` 에 적는 현재 `sessionId` 를 씁니다(그 jsonl 이 있을 때).
`/clear`·`/resume`·다른 계정 resume 의 복사본(새 id)을 따라가고, 같은 폴더에 모인 다른 void 의 대화와 헷갈리지 않습니다.
Claude 는 종료 때 이 파일을 지우므로 xtermFrame 이 child 를 내리기 직전에 읽어 둡니다(`pidTracker`). 못 읽으면(Windows 의 cmd.exe 래핑 등) 위 규칙으로 폴백 —
그때만 같은 cwd 의 다른 claude 가 더 최근이면 (2) 가 그쪽을 고를 수 있습니다.

## 자동 전환 (기본 off)

```
void switch auto on|off
void switch priority <프로필...>     # 앞이 먼저
void switch prompt <문장>|off        # 전환 후 보낼 문장 (기본 "계속 진행해")
void switch max <N>                  # 시간당 최대 전환 횟수 (기본 3)
void switch notify on|off|<채널>     # 동의창 대기 알림 (기본 on)
```

트리거: 세션 기록(jsonl)에 시작 이후의 계정 한도 이벤트가 생기거나, 현재 프로필의 캐시된 S/W 사용량이 100% 일 때. 우선순위에서 현재를 뺀 첫 번째로
로그인돼 있고 저장소를 공유하며 한도가 아닌 프로필로 전환합니다. 시간당 횟수를 넘으면 멈춥니다(루프 방지). 전환 뒤 출력이 잠잠해지고 확인창이 없으면 설정한 문장을 보내며,
하단 바에 한 줄 알림("한도 도달 → 자동 전환: A → B")이 뜹니다. 설정은 configDb settings 의 `session_switch_*` 키입니다.

## ⚠ 알려진 제약: 다른 계정으로 대화형 resume 시 Claude 의 확인창

실계정 두 개(같은 WELLCONN 조직)로 확인한 결과, `claude -p --resume`(헤드리스)는 다른 계정에서도 조용히 이어지지만 **대화형 claude 는 세션 소유 계정이
다르면 확인창을 띄웁니다**(기록의 `session-owner`):

```
This session belongs to another account
Started as    another account
Logged in as  <B 계정> (<조직>)
❯ Exit Claude Code / Change login / Copy to <B 계정> and continue
```

"Copy … and continue" 를 고르면 한 번 더 `Copy this session to <B 계정>? Continuing this conversation in a new account shares its history, including the files that Claude read,
with that account. Its organization's admins may be able to read it.` 동의를 묻습니다. 이는 Claude 의 **동의 장치**이므로 void 는 자동으로 누르지 않습니다.
수동 전환에서는 사람이 래퍼 화면에서 직접 고르면 되고, 자동 전환은 사람이 답할 때까지 기다립니다(그동안 "계속 진행해" 도 보내지 않음). 같은 계정을 쓰는 프로필 사이는 확인창이 없습니다.

**동의 대기 알림**: 자동 전환이 이 확인창 앞에서 멈추면 void-notify 로 한 번만 알립니다(예: "자동 전환 A → B: Claude 동의 대기 중 (작업 폴더, 호스트)"). 같은 대기에는 반복 발송하지 않고, 알림 채널이 없거나 실패하면 조용히 건너뛰며 하단 바 알림만 남습니다. 큐에 넣을 뿐이라 실제 발송은 `void daemon start` 가 돌고 있어야 합니다. 설정: `session_switch_notify`(기본 true), `session_switch_notify_channel`(비우면 켜진 첫 채널).

## 테스트

`node --test test/sessionStore.test.js test/sessionSwitch.test.js` — 세션 id 규칙, 인자 처리, 우선순위/한도/상한, 마이그레이션 병합(충돌·멱등·되돌리기), 로그인 뷰·soft(바인딩 불변·복귀·hard 후 해제). 임시 폴더와 가짜 키만 사용합니다.

## 재기동 (컨트롤 패널 R) — void 자체를 새 코드로 다시 띄우기

업데이트 뒤에 void 프로세스마다 손으로 다시 띄우고 프로필·resume 대상을 고르던 일을 없앱니다. `void <tool> --profile <세션> [--resume <id>] [인자...]` 로 메뉴 없이 그 프로필에 직행하고(`--profile` 만 void 가 소비, 나머지는 claude 로 통과; 없는 프로필은 메뉴 대신 오류), 패널 **R** 은 이 명령으로 void 를 다시 띄웁니다.

```
R: 재기동 — Enter: 이 프로세스 · a: 모든 void · Esc: 취소
```

- **구조**: `bootstrap.js` 가 launcher 를 자식으로 띄우는 감독 루프(`lib/voidReboot.js` `supervise`)를 돕니다. 자식은 프로세스마다 고유한 재기동 파일 경로(`storageDir()/restart/restart-<pid>-<랜덤>.json`, env `VOID_RESTART_FILE`+`VOID_RESTART_PARENT`)를 받고, R 에서 `{tool, profile, sessionId, args, cwd}` 를 쓰고 종료코드 **75** 로 끝납니다. 부모는 파일을 읽고 지운 뒤 같은 터미널에서 새 launcher(새 코드)를 띄웁니다. 그 밖의 종료코드는 그대로 종료. 프로세스 트리마다 파일이 따로라 동시 재기동이 섞이지 않습니다. `bootstrap.js`/`lib/voidReboot.js` 자체는 재기동되지 않으므로 이 둘을 고친 업데이트는 한 번 수동 재시작이 필요합니다. bootstrap 없이 `node launcher.js` 로 직접 띄운 경우 R 은 나타나지 않습니다.
- **저장되는 명령**: 현재 프로필(hard 전환 뒤면 바뀐 쪽)·soft override 로그인(있으면 `--login`)·세션 id(위 "세션 id 규칙", `/clear` 반영)·처음 받은 추가 인자(옛 `--resume/--session-id/--continue` 제외)·cwd. 첫 메시지 전이라 대화 파일이 없으면 같은 프로필의 새 세션으로 시작합니다. `--browser` 로 붙인 임시 브라우저는 다시 붙이지 않습니다.
- **Enter**: 이 프로세스만. claude 가 응답 중이면 끊지 않고 끝날 때까지 기다리며 하단 바에 "재기동 대기 중" 이 뜹니다(R 을 다시 누르면 취소).
- **a**: 요청 파일을 쓰면 `void daemon` 이 레지스트리의 재기동 가능 claude void 들에 SIGUSR2 만 보냅니다(명령은 데몬이 저장하지 않음). 각 void 가 자기 힘으로 위 흐름(자기 idle 을 기다렸다 재기동)을 탑니다. codex/agy·프로필 없는 claude 는 건너뛰고 결과 줄에 "건너뜀: …" 으로 나옵니다. 데몬이 6초 안에 답하지 않으면(꺼져 있거나 이 기능 이전의 옛 데몬) `void daemon restart` 안내가 뜹니다.
- 테스트: `node --test test/voidReboot.test.js`.
