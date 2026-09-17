# model-proxy Phase 2 — 라우팅과 Provider Adapter 인터페이스 설계

이 문서는 `lib/modelProxy.js`(Phase 1, 투명 프록시) 위에 **라우팅**과 **provider adapter 계약**을
올리는 Phase 2의 구현 규격이다. 여기 적힌 것은 선택지가 아니라 결정이며, 구현자는 이 문서만
보고 작업할 수 있어야 한다. Phase 3(첫 실제 어댑터 = OpenAI Codex / Responses API)은 이
문서에 정의된 계약만 채운다.

참고 구현(`_ref/claude-code-model-proxy`, Go, GPL-3.0, gitignored)은 **설계 참고용으로만**
읽었다. 코드는 복사하지 않았고, 이 문서의 결정은 그 구현과 의도적으로 다른 지점이 여러 곳
있다(특히 §2).

---

## 0. 전제 (재론 금지)

- CONNECT 리스너 단일 경로. `/etc/hosts` 리다이렉트, 443 바인드, sudo 경로는 없다.
  사용자는 `HTTPS_PROXY` + `NODE_EXTRA_CA_CERTS` 만 설정한다.
- 자체 DNS 리졸버는 만들지 않는다. 참고 구현이 리졸버를 가진 이유는 호스트명을 자기에게
  돌려놓기 때문이고, 우리는 돌려놓지 않으므로 순수 부채다.
- `configDb` 설정 그룹은 Phase 2에서 추가하지 않는다(§6에서 이 제약을 지킬 수 있음을 논증).
- 프록시는 voidemon 안이 아니라 자체 pidfile을 가진 별도 프로세스다(Phase 1에서 이미 그렇다).

---

## 1. 결정 요약

| # | 질문 | 결정 |
|---|------|------|
| 1 | 응답 변환 구조 | **IR(중간표현) + 프록시가 소유하는 단일 시리얼라이저.** 어댑터는 provider→IR 절반만 쓴다. raw frame 탈출구는 두지 않는다 |
| 2 | 모델 이름 spelling | canonical id + alias 정확일치, 선택적 `:effort` colon form, `[<n>m]` 접미사 제거, `<adapterId>/` 접두사 관용. bare `-high` 접미사는 거부 |
| 3 | 카탈로그 소유 | **어댑터가 코드로 선언**, 레지스트리가 로드 시 병합·검증. configDb 없음 |
| 4 | 실패 시 | **fail-closed.** Anthropic으로의 fail-open은 어떤 경우에도 없다. Anthropic 형식 error 봉투 + `[void model-proxy]` 접두사 |
| 5 | 응답 객체 소유 | **프록시 100%.** 어댑터는 `res`를 보지 않는다 |
| 6 | 스트리밍/비스트리밍 | 어댑터는 항상 IR 스트림 하나만 yield. 프록시가 SSE로 직렬화하거나 단일 메시지로 접는다 |
| 7 | 파일 배치 | `lib/` 직하 flat 파일(`modelProxy*.js`). 서브디렉토리 금지(`npm run check` 손관리 목록) |
| 8 | Phase 2 범위 | 레지스트리 + 라우팅 분기 + IR/시리얼라이저 + fake 어댑터 + 테스트. 실제 provider 코드 0줄 |

---

## 2. 중앙 결정 — IR과 공용 시리얼라이저

### 결정

응답 방향은 **IR을 둔다.** 어댑터는 provider의 스트림을 정규화된 IR 이벤트
(`text` / `thinking` / `thinking_state` / `tool_call` / `tool_args` / `tool_call_end` / `usage` /
`stop`)로 변환해 `yield` 하고, Anthropic SSE 프레임 생성은 `lib/modelProxyIr.js`의 시리얼라이저
하나가 전담한다. 비스트리밍 응답도 **같은 IR 스트림**을 같은 파일의 assembler가 접어서 만든다.

요청 방향은 **IR을 두지 않는다.** Anthropic Messages 요청 객체가 그대로 IR 역할을 한다(§2.3).

### 근거 — 참고 구현의 비용 구조

참고 구현은 어댑터별 변환기가 Anthropic SSE 프레임을 직접 만든다. 그 결과 provider별 변환기
하나가 다음을 전부 소유한다:

- 단조 증가 `blockIndex` 부기, text/thinking/tool_use 블록의 open/close 멱등 처리, 블록 겹침 금지
- 병렬 tool call 직렬화 — Anthropic 콘텐츠 블록은 인터리브가 불가능하므로 FIFO 큐 + "활성 호출
  하나"에 파킹하고, 아직 활성이 아닌 호출의 argument 조각을 버퍼링해 활성화 시점에 재생
- thinking 블록의 signature를 블록이 닫히는 순간까지 붙들고 있다가 마지막 delta로 방출
- `stop_reason` 매핑(tool_use가 하나라도 있으면 무조건 tool_use 우선 같은 규칙)
- `usage`의 Anthropic 형태(캐시 토큰이 input에 포함되어 오는 provider의 값을 분리·클램프)
- 업스트림이 종단 이벤트 없이 끊겼을 때의 안전망(열린 블록 모두 닫고 `end_turn` 합성)

이 목록은 **전부 provider와 무관한 Anthropic 프로토콜 지식**이다. 그런데 참고 구현에서는
provider별 파일 안에 있다. 두 번째 provider를 붙이는 사람은 이 부기를 처음부터 다시 쓴다.

정량적으로: 참고 구현의 응답 방향은 `codex_to_claude.go`(765줄) + `assemble.go`(212줄) ≈ 980줄이다.
이 중 provider 고유 지식은 (a) 업스트림 이벤트 이름 switch, (b) 호출 식별자가 이벤트 종류마다
달라지는 문제의 별칭 인덱싱, (c) argument 최종값이 델타 누적본의 prefix-확장일 때만 교체하는
규칙, (d) `encrypted_content` 취급 — 대략 300~400줄이다. 나머지 600줄 가까이가 위의 Anthropic
부기이며, 그것이 **정확히 버그가 사는 절반**이다.

`assemble.go`가 212줄인 이유 자체가 증거다. IR이 없으므로 비스트리밍 응답을 만들려면 자기가
방금 만든 SSE 텍스트를 **다시 파싱**해야 한다. IR이 있으면 이 파일의 존재 이유가 사라지고,
같은 기능이 IR을 접는 40~60줄로 줄어든다.

### 무엇을 포기하는가

1. **첫 어댑터(Phase 3)는 IR 직접방출보다 조금 더 비싸다.** provider 이벤트를 IR로 옮기고,
   IR이 표현 못 하는 게 나오면 IR을 늘려야 한다. 대략 한 단계의 간접비.
2. **IR이 모델하지 못하는 Anthropic 기능은 어떤 어댑터도 쓸 수 없다.** `server_tool_use`,
   `web_search_tool_result`, citations, container 이벤트, `redacted_thinking` 등은 Phase 2 IR에
   없다. 어떤 provider가 이걸 필요로 하면 **IR을 확장해야 하고 그 확장은 리뷰 대상**이다.
   이건 버그가 아니라 의도한 세금이다 — 한 번 내면 모든 어댑터가 혜택을 본다.
3. **IR이 새면 전부가 샌다.** 그래서 IR 이벤트 목록은 §5에서 동결하고, 추가는 "provider 하나의
   편의"가 아니라 "Anthropic 프로토콜에 실제로 존재하는 구성요소"일 때만 허용한다.

### 왜 raw frame 탈출구를 두지 않는가

"공용 시리얼라이저 + 필요하면 raw 프레임 직접 방출" 중간안은 기각한다. 탈출구를 정당화하는
유일한 실제 사례는 **provider 고유의 불투명 reasoning 상태를 다음 턴까지 왕복시켜야 한다**는
것이고, 그건 IR의 `thinking_state` 이벤트 하나로 이미 덮인다(§5, §8). 그 외에 탈출구를 쓰는
어댑터가 나오면 그 어댑터가 사실상의 프로토콜 규격이 되어버리고, 시리얼라이저는 "일부 어댑터만
지키는 규칙"으로 전락한다. 프레임이 부족하면 답은 우회가 아니라 IR 확장이다.

### 2.3 왜 요청 방향에는 IR을 두지 않는가

요청 변환에는 공유할 중간층이 없다. provider들의 요청 스키마는 정도가 아니라 종류가 다르다
(Responses API는 system을 `developer` role 메시지로 접고, 이미지/파일을 data URI part로 바꾸고,
tool schema에서 `$schema`를 제거해야 하고, `max_tokens`/`temperature`에 대응물이 아예 없다).
여기에 IR을 끼우면 "Anthropic 요청 → 요청IR → provider 요청"의 두 번째 화살표만 provider별로
남으면서 첫 화살표는 정보만 잃는 순손실이 된다. **Anthropic Messages 요청 객체가 곧 요청 IR이다.**
어댑터는 그 객체를 받아 자기 형식으로 바꾼다. 공유되는 것은 순수 헬퍼(이름 축약, id 정규화,
§8)뿐이다.

---

## 3. 모델 이름 해석 (`lib/modelProxyRegistry.js`)

### 받아들이는 spelling

1. **canonical id 정확일치** — 예: `gpt-5.5-codex`
2. **alias 정확일치** — 엔트리가 선언한 추가 spelling. id와 동일한 전역 유일성 규칙을 받는다
3. **colon effort form** — `<id-or-alias>:<effort>`, 예: `gpt-5.5-codex:high`
4. **Claude Code의 context-window 접미사 제거** — `[1m]`, `[2m]`, 일반화해 `[<정수>m]`.
   선택이 아니라 필수다. 실제 트래픽에 그대로 온다(§9의 `behavesAs` 항목 참조 — 이 접미사가
   존재하는 이유가 거기 있다). 참고 구현은 `[1m]`/`[2m]`만 인식하지만 우리는 `[\d+m]`으로
   일반화한다 — 인식 못 한 접미사는 조용한 Anthropic 패스스루가 되므로 넓은 쪽이 안전하다
5. **`<adapterId>/` 접두사 관용** — `codex/gpt-5.5-codex`처럼 등록된 어댑터 id + `/`로 시작하면
   그 접두사를 떼고 조회한다. **광고하지는 않는다**(§9의 `advertisedRows()`는 접두사 없는 id만
   낸다). 받아주는 이유는 하나다: 사용자가 그렇게 타이핑했을 때 거부가 아니라 **조용한 Anthropic
   패스스루**가 되기 때문이다 — 프록시를 켜둔 채 엉뚱한 모델의 답을 받는 최악의 실패 모드다.
   광고와 조회가 비대칭인 것은 문제가 아니다: §9의 불변식은 row → resolve 방향만 요구한다

대소문자는 룩업 시 무시한다(소문자 정규화). 앞뒤 공백은 trim.

### 거부하는 spelling (의도적)

- **bare effort 접미사(`gpt-5.5-high`)** — 모델 id 자체에 하이픈이 들어가므로 구문적으로
  모호하다. `gpt-5.5-codex`가 "codex effort"인지 모델 이름인지 파서가 알 수 없다. 참고 구현은
  effort 토큰 목록을 긴 것부터 순회하며(`xhigh`를 `high`보다 먼저 시도) 이 모호성을 우회하는데,
  그건 effort 어휘가 모델 이름에 절대 안 나타난다는 가정에 의존하는 규칙이고 카탈로그가 커지면
  깨진다. colon은 모호하지 않으므로 colon만 지원한다.
- **effort별 별도 카탈로그 엔트리** — Phase 2에서는 만들지 않는다. Phase 4에서 picker에
  effort별 행이 필요해지면, 레지스트리가 `efforts`로부터 **파생 행**을 `id = "<id>:<effort>"`
  형태로 광고하고 resolve의 colon form이 그걸 그대로 받는다. 새 파싱 규칙이 아니라 기존 규칙의
  재사용이다. (참고 구현은 이 파생 행을 `-<effort>` 하이픈 형태로 만드는데, 우리는 하이픈 형태를
  거부했으므로 colon으로 통일한다.)

### 파싱 알고리즘 (결정적, 이 순서)

```
resolve(requested, body) :
  1. s := lowercase(trim(requested));   s 가 비면 → null
  2. s := s 에서 /\[\d+m\]$/ 제거        (원본은 Resolution.requested 에 보존)
  3. s 가 "<등록된 adapterId>/" 로 시작하면 그 접두사 제거
  4. s 에 ':' 가 있으면 마지막 ':' 기준으로 (name, effortRaw) 분리하고 index[name] 조회.
     실패하면 s 전체로 한 번 더 조회(미래에 id 자체에 ':' 가 들어갈 경우의 안전장치).
     ':' 가 없으면 (name, effortRaw) = (s, '') 로 조회.
  5. entry 가 없으면 → null            ← "우리 모델이 아니다" = Anthropic 패스스루
  6. effort := effortRaw
        || effortFromBody(body)         (output_config.effort → thinking 버킷 → 아래 참조)
        || entry.defaultEffort
     effort := clampEffort(effort, entry.efforts)
     entry.efforts 가 빈 배열이면 effort := ''
  7. return { entry, requested, effort }
```

`resolve()`의 결과는 **정확히 두 가지**다 — 엔트리를 찾았거나(라우팅), 못 찾았거나(패스스루).
"알 수 없는 모델" 오류 경로는 존재하지 않는다. 이 이진성을 깨지 말 것.

`effortFromBody`는 프록시가 소유하는 공용 함수다(모든 provider가 같은 Anthropic 필드에서
읽으므로). 우선순위:

1. `body.output_config.effort` (문자열) — Claude Code의 `/effort`, `--effort`가 쓰는 곳
2. `body.thinking` 객체 — `type: "enabled"`면 `budget_tokens`를 버킷으로 매핑
   (`<=4096` → low, `<=16384` → medium, `<=32768` → high, 그 이상 → xhigh),
   `type`이 `auto`/`adaptive`면 최고 단계, `disabled`면 최저 단계
3. 없으면 `entry.defaultEffort`

effort 어휘는 다음 **정렬된 전역 스케일** 하나로 고정한다(파싱은 이 7개를 모두 받고, 각 모델이
지원하는 부분집합은 `entry.efforts`가 선언한다):

```
none < minimal < low < medium < high < xhigh < max
```

`clampEffort(requested, efforts)`는 **범위 안으로 자른다**: `efforts` 중 요청 랭크보다 크지 않은
가장 높은 값. 그런 값이 없으면 — 즉 요청이 모델의 최저 지원값보다도 낮으면(예: 모델이 `low`
이상만 지원하는데 `minimal`이 요청됐을 때) — **`efforts` 중 가장 낮은 값**으로 클램프한다.
`entry.defaultEffort`가 아니다: `defaultEffort`는 값이 아예 없거나 전역 스케일에도 없는 값일
때만 쓰는 폴백이고, 여기서는 요청이 이미 유효한 effort 값이므로 그 폴백 조건에 해당하지 않는다.
effort는 토큰/비용/지연에 매핑되므로 "적게" 요청한 것이 조용히 "많이"로 바뀌면 안 된다 —
`defaultEffort`가 모델의 최저 지원값보다 높을 수 있고(그건 "의견 없음" 기본값이지 하한이 아니다),
그 경우 최저값 대신 `defaultEffort`로 떨어뜨리면 명시적으로 더 낮게 요청한 값을 오히려 올리는
꼴이 된다. 이 방향인 이유는 Claude Code가 제시하는 effort 선택지가 실제 모델이 아니라
`behavesAs` 모델을 기준으로 만들어지기 때문이다 — 실제 모델에 없는 단계가 요청으로 들어오는 것은
정상 상황이며, 올려 잡으면 과금/지연이 사용자 의도를 넘고 내려 잡으면 안전하게 degrade한다.

effort는 **한 곳에서만** 계산한다(`resolve()` 안). 로그에 찍히는 값과 실제 업스트림에 보내는
값이 갈라질 수 없게 하기 위한 것이며, 어댑터는 `resolution.effort`를 그대로 신뢰한다.

### `resolve()`의 반환값

```js
/**
 * @typedef {Object} Resolution
 * @property {ModelEntry} entry    // 카탈로그 엔트리 (§6)
 * @property {string} requested    // 클라이언트가 보낸 원본 문자열. [1m] 접미사까지 그대로.
 *                                 // 응답의 message.model 로 이 값을 되돌려준다.
 * @property {string} effort       // entry.efforts 내로 clamp 된 최종값. efforts 가 비면 ''
 */

/**
 * @param {string} requestedModel  요청 본문의 model 필드 값 그대로
 * @param {object} body            파싱된 Anthropic 요청 (effortFromBody 용). 생략 가능.
 * @returns {Resolution|null}
 */
registry.resolve(requestedModel, body)
```

`entry.providerModel`이 업스트림에 보낼 slug이고 `requested`가 클라이언트에 되돌려줄 이름이다.
**이 둘을 혼동하지 말 것** — 클라이언트는 자기가 보낸 이름이 응답의 `model`로 돌아오기를 기대한다.

`null` 반환은 단 하나를 의미한다: **우리 모델이 아니므로 Phase 1과 완전히 동일하게 Anthropic으로
패스스루한다.** 이것이 Phase 2의 fail-safe 속성이다(§10).

---

## 4. Adapter 계약

```js
/**
 * 프록시가 어댑터에 넘기는 전부. 여기 없는 것은 어댑터가 볼 수 없다.
 *
 * @typedef {Object} AdapterContext
 * @property {object} body            Anthropic Messages 요청(파싱된 JSON). 읽기 전용으로 취급한다.
 *                                    프록시가 아래 한 가지를 주입해 넘긴다:
 *                                      - assistant content 의 모든 thinking 블록에 `proxy_state`
 *                                        필드(string|null) 추가. 이 어댑터가 이전 턴에 발행한
 *                                        thinking_state 의 원본 문자열이면 그 값, 아니면 null.
 *                                        어댑터는 block.signature 를 절대 보지 않는다(§8).
 * @property {Resolution} resolution  §3. 업스트림 모델 slug 는 resolution.entry.providerModel 을
 *                                    쓴다. body.model 을 쓰면 안 된다.
 * @property {boolean} stream         body.stream === true. 어댑터는 참고만 한다 —
 *                                    업스트림을 스트리밍으로 받을지 여부는 어댑터 자유다.
 * @property {(msg: string) => void} log
 * @property {AbortSignal} signal     클라이언트 연결이 끊기면 abort 된다. 어댑터는 자신의
 *                                    업스트림 요청에 이 signal 을 전달할 의무가 있다.
 * @property {Function} httpsRequestFn  테스트 주입 seam. Phase 1 의 관례와 동일 —
 *                                      어댑터는 https.request 를 직접 부르지 않고 이걸 쓴다.
 *
 * body 전체가 넘어가므로 어댑터는 body.metadata 같은 비표준 필드도 볼 수 있다. 예: Claude Code 는
 * 세션당 하나의 metadata.user_id 를 보내므로, 업스트림에 세션 개념이 있는 provider 는 그것을
 * 세션 키로 재사용해 대화가 한 업스트림 세션에 머물게 할 수 있다. 프록시는 이 필드에
 * 의미를 부여하지 않는다 — 어댑터 재량이다.
 *
 * 의도적으로 없는 것: 클라이언트 요청 헤더. Claude Code 의 Anthropic API 키/OAuth 토큰이
 * 제3자 provider 로 새어나갈 경로를 구조적으로 만들지 않는다. 어댑터 인증은 어댑터가 자기
 * 자격증명 저장소에서 가져온다. 나중에 특정 헤더가 진짜 필요해지면 그때 ctx 에 명시적으로
 * 추가한다(전체 헤더 맵을 통째로 주는 일은 없다).
 */

/**
 * @typedef {Object} Adapter
 * @property {string} id
 *
 * @property {() => ModelEntry[]} models
 *   카탈로그 선언(§6). 동기·순수·I/O 금지. 프로세스 기동 시 한 번 호출된다.
 *
 * @property {(ctx: AdapterContext) => AsyncIterable<IrEvent>} run
 *   요청 하나를 처리한다. async generator 로 구현한다.
 *   규칙:
 *     R1. res 를 보지 않는다. HTTP 응답은 전적으로 프록시 소유다.
 *     R2. 첫 yield 전에 인증과 업스트림 연결을 끝낸다. 프록시는 첫 IR 이벤트를 받은
 *         시점에만 200 헤더를 내보내므로, 이 규칙이 "스트림 시작 전 실패 → HTTP 상태코드,
 *         시작 후 실패 → SSE error 프레임"을 가능하게 하는 유일한 근거다.
 *     R3. 실패는 throw 한다. 상태코드를 제어하려면 err.anthropic = { status, type, message }
 *         를 붙인다(§7). 에러 클래스 계층은 만들지 않는다.
 *     R4. tool 이름과 tool id 는 IR 로 내보낼 때 반드시 Anthropic 이름공간(클라이언트가 보낸
 *         원본 이름)으로 복원해서 넣는다. 축약/역매핑은 §8 헬퍼로 어댑터 안에서 끝낸다.
 *     R5. stop 이벤트 없이 정상 종료해도 된다. 프록시가 end_turn 을 합성한다.
 *
 * @property {(body: object, resolution: Resolution) => number} [countTokens]
 *   선택. 없으면 프록시의 공용 추정기를 쓴다(§8).
 */
```

**클래스도, 등록 프레임워크도, 라이프사이클 훅도 없다.** 어댑터는 `{ id, models, run }` 세 키를
가진 평범한 객체 리터럴이고, 레지스트리는 그것을 배열로 받는다. Karpathy Simplicity First —
함수 시그니처로 되는 일에 플러그인 프레임워크를 만들지 않는다.

### 스트리밍과 비스트리밍

어댑터에는 분기가 **없다**. 프록시가 분기한다.

```js
const ir = adapter.run(ctx);                 // AsyncIterable<IrEvent>
if (ctx.stream) await serializeToAnthropicSse(ir, res, meta);  // text/event-stream
else            await writeAssembledMessage(ir, res, meta);    // application/json 단일 메시지
```

참고 구현이 스트림을 다시 접어 비스트리밍 응답을 만든 이유는 업스트림이 스트림 전용이었기
때문인데, 그건 **어댑터 내부 사정**이며 계약에 올라올 이유가 없다. 업스트림이 스트림 전용인
어댑터는 그냥 스트림을 IR로 옮기면 되고, 업스트림이 단발 JSON을 주는 어댑터는 IR 이벤트 몇 개를
한 번에 yield하면 된다. 양쪽 다 프록시의 같은 두 소비자를 만난다.

---

## 5. IR 이벤트 정의 (Phase 2 동결)

```js
/**
 * @typedef {
 *   | { type: 'text',           text: string }
 *   | { type: 'thinking',       text: string }
 *   | { type: 'thinking_state', state: string }
 *   | { type: 'tool_call',      id: string, name: string }
 *   | { type: 'tool_args',      id: string, json: string }
 *   | { type: 'tool_call_end',  id: string }
 *   | { type: 'usage',          input?: number, output?: number,
 *                               cacheRead?: number, cacheWrite?: number }
 *   | { type: 'stop',           reason: StopReason, stopSequence?: string }
 * } IrEvent
 *
 * @typedef {'end_turn'|'tool_use'|'max_tokens'|'stop_sequence'|'refusal'|'pause_turn'} StopReason
 */
```

의미와 시리얼라이저 불변식:

- **`text` / `thinking`** — 증분 조각. 같은 종류가 연속되면 같은 블록에 누적된다. 종류가 바뀌면
  시리얼라이저가 열린 블록을 닫고 `blockIndex`를 올린다. **어댑터는 블록 경계를 신경 쓰지 않는다.**
- **`thinking_state`** — provider 고유의 불투명 reasoning 상태(예: 암호화된 reasoning blob)의
  **원본 문자열**. 시리얼라이저가 현재 열린 thinking 블록의 signature로 예약해두고 블록이 닫힐 때
  `signature_delta`로 방출한다. 열린 thinking 블록이 없는데 이 이벤트가 오면 **빈 thinking 블록을
  열어 signature만 실어 보낸다** — 그러지 않으면 다음 턴 왕복이 끊긴다. 서명 포맷(마커/인코딩)은
  프록시가 정하며 어댑터는 알지 못한다(§8).
- **`tool_call` / `tool_args` / `tool_call_end`** — `id`는 Anthropic 이름공간의 tool_use id,
  `name`은 클라이언트가 선언한 원본 도구 이름. `tool_args.json`은 **부분 JSON 문자열 조각**이며
  시리얼라이저가 그대로 `input_json_delta`로 흘린다. 어댑터는 병렬 호출을 **자유롭게 인터리브해
  방출해도 된다** — FIFO 직렬화, 아직 활성이 아닌 호출의 조각 버퍼링, 블록 인덱스 배정은 전부
  시리얼라이저 몫이다. 바로 이 부기를 공유하려고 IR을 둔 것이다.
- **`usage`** — 필드별 last-writer-wins로 누적. 모르는 값은 넣지 않는다(프록시가 0으로 채운다).
  캐시 토큰을 input에 포함해 주는 provider는 어댑터가 뺀 뒤 넣는다 — Anthropic이 분리해서
  보고하기 때문. 첫 콘텐츠 이벤트보다 먼저 도착한 usage는 `message_start`에도 반영된다.
- **`stop`** — 마지막 이벤트여야 한다. 단, **tool_use 블록이 하나라도 방출됐으면 시리얼라이저가
  reason을 `tool_use`로 강제한다**(Anthropic 자체 동작). 따라서 어댑터는 그걸 추적할 필요가 없다.

### 시리얼라이저가 보장하는 것 (`lib/modelProxyIr.js`)

1. `message_start` 정확히 1회, 첫 IR 이벤트 수신 시점. `message.model`은 `resolution.requested`
   (클라이언트가 보낸 그 문자열), `content: []`, `stop_reason: null`.
2. `content_block_start` / `..._delta` / `..._stop`의 인덱스는 0부터 단조 증가하며 블록은 절대
   겹치지 않는다. 닫힌 블록은 재개방되지 않는다(후속 text는 새 인덱스를 받는다).
3. thinking 블록의 `signature_delta`는 그 블록의 `content_block_stop` 직전에만 나온다.
4. `message_delta`(stop_reason + usage) → `message_stop` 순서로 종료. 정확히 1회.
5. 어댑터 제너레이터가 `stop` 없이 끝나면 열린 블록 전부 닫고 `end_turn`을 합성한다.
6. 스트림 시작 후 어댑터가 throw하면 `event: error` 프레임을 쓰고 `message_stop` 없이 끊는다
   (Anthropic의 중도 실패 동작과 동일). 상태코드는 이미 200이라 바꿀 수 없다.

### assembler가 보장하는 것

같은 IR을 접어 단일 Messages JSON을 만든다. **자기가 만든 SSE를 재파싱하지 않는다**(참고 구현의
`assemble.go`가 그렇게 한 이유는 IR이 없었기 때문). 빈 text 블록은 버리고, thinking 블록은
본문과 signature가 모두 비었을 때만 버리며, tool_use의 누적 argument가 유효한 JSON 객체가
아니면 `input: {}`으로 degrade한다(호출 자체는 보고한다).

### 예시 (IR → SSE)

```
IR:  {thinking,"계산"} {thinking_state,"blob"} {text,"답: "} {text,"42"}
     {tool_call,id:"toolu_1",name:"Read"} {tool_args,id:"toolu_1",json:'{"p'}
     {tool_args,id:"toolu_1",json:'ath":"a"}'} {tool_call_end,id:"toolu_1"}
     {usage,input:10,output:20} {stop,reason:"end_turn"}

SSE: message_start
     content_block_start(0,thinking) / delta(0,thinking_delta "계산")
       / delta(0,signature_delta "vmp1:...") / content_block_stop(0)
     content_block_start(1,text) / delta(1,text_delta "답: ") / delta(1,text_delta "42")
       / content_block_stop(1)
     content_block_start(2,tool_use id=toolu_1 name=Read input={})
       / delta(2,input_json_delta '{"p') / delta(2,input_json_delta 'ath":"a"}')
       / content_block_stop(2)
     message_delta(stop_reason=tool_use, usage) / message_stop
```

마지막 줄이 `stop_reason=tool_use`인 것에 주의 — 어댑터는 `end_turn`을 보냈지만 tool_use 블록이
있었으므로 시리얼라이저가 덮었다.

---

## 6. 카탈로그 소유권

### 결정

**각 어댑터가 `models()`로 코드에서 선언한다.** 레지스트리는 프로세스 기동 시 모든 어댑터의
`models()`를 모아 검증·병합하고 단일 룩업 인덱스를 만든다. `configDb` 설정 그룹은 만들지 않는다.

```js
/**
 * @typedef {Object} ModelEntry
 * @property {string}   id              와이어 이름. Claude Code 가 body.model 로 보내는 값. 전역 유일.
 * @property {string}   adapterId
 * @property {string}   providerModel   업스트림에 실제로 보낼 slug
 * @property {string}   displayName     picker 행의 label/name (Phase 4)
 * @property {string}   description     picker 행의 description (Phase 4). 비어 있으면 안 된다 —
 *                                      bootstrap 스키마가 필수 필드로 요구한다
 * @property {string}   behavesAs       설치된 클라이언트가 이미 아는 Anthropic 모델 id (Phase 4 필수)
 * @property {number}   contextWindow   실제 모델의 컨텍스트 창. 주의: 클라이언트가 가정하는 값은
 *                                      이게 아니라 behavesAs 모델의 값이다(§9)
 * @property {number}   maxOutputTokens
 * @property {boolean}  supportsImages  이미지 입력 지원 여부. 어댑터가 요청 변환 시 참조한다
 * @property {string[]} efforts         낮은→높은 순. 빈 배열이면 effort 개념 없음
 * @property {string}   defaultEffort
 * @property {string[]} aliases
 */
```

레지스트리는 등록 시 다음을 **throw로 강제**한다: 필수 필드 존재, `id`/`aliases`의 전역 유일성
(소문자 기준), `efforts`의 모든 원소가 §3의 전역 스케일에 속함, `defaultEffort ∈ efforts`
(efforts가 비면 `''`), `behavesAs`와 `description`이 비어있지 않음.
`behavesAs`는 Phase 4에서 없으면 picker가 아예 동작하지 않고 `description`은 스키마 검증을
깨뜨리므로, 가장 싼 강제 지점인 등록 시점에 막는다. 레지스트리는 구성 후 불변(frozen)이며
카탈로그 선언 순서가 광고 순서다.

### 근거

- 카탈로그는 어댑터의 변환 코드와 분리 불가능하다. effort 지원 여부, provider slug 표기, 컨텍스트
  창, 어떤 요청 필드를 버리는지가 모두 같은 파일의 지식이다. 설정 파일로 빼면 **어댑터가 서빙할 수
  없는 모델을 사용자가 선언할 수 있게** 되고, 그때의 실패는 라우팅 시점(런타임)으로 밀린다.
- 코드 선언이면 카탈로그 변경이 diff로 리뷰된다. Phase 4의 picker row는 이 선언에서 기계적으로
  파생되므로 "picker에 보이는데 못 쓰는 모델"이 구조적으로 불가능하다(§9의 왕복 불변식).
- 참고 구현도 실질적으로 같은 결론이다 — 카탈로그는 코드에 있고, 설정은 그것을 **좁히거나
  변형**할 뿐이다(노출 모델 allowlist, effort 변형 토글, 접두사).
- 따라서 "§0의 configDb 금지를 깰 필요가 없다"가 결론이다. 사용자 수준의 필요(예: 노출 모델
  줄이기)는 Phase 2에서 존재하지 않고, 생겨도 그건 카탈로그 소유권이 아니라 **필터**이므로 그때
  추가하면 된다. provider 자격증명 저장은 별개 문제이며 Phase 3에서 해당 어댑터가 결정한다.

---

## 7. 실패 의미론 — fail-closed

### 결정

**Anthropic으로의 fail-open은 어떤 경로에도 존재하지 않는다.** 사용자가 비-Anthropic 모델을
지정했고 그 처리가 실패했다면, 실패를 보고한다. 절대 조용히 Anthropic에 보내지 않는다.

### CLAUDE.md의 fail-open 철학과의 관계

CLAUDE.md의 fail-open(try/catch로 삼키고 절대 실행을 방해하지 않기)은 `voidContext` 훅과
`voidDaemon` 폴 루프에 적용되는 규칙이다. 그 둘의 공통점은 **부가적 관측·배달**이라는 것이다 —
실패해도 사용자가 요청한 일 자체는 정상 수행된다. 여기는 반대다. 이 코드가 **요청 경로 자체**이고,
fail-open은 "사용자가 고른 것과 다른 모델이 조용히 대답한다"를 뜻한다. 결과는 세 가지 구체적 피해다:

1. 사용자가 고르지 않은 provider에 과금·전송된다(프롬프트 내용 포함).
2. 응답 품질/동작이 말없이 달라진다 — 디버깅이 거의 불가능한 종류의 혼란.
3. 대화 이력이 오염된다. 이전 턴의 reasoning 상태가 다른 provider의 것과 섞이면 이후 턴이
   400으로 죽거나, 더 나쁘게는 의미 없는 상태를 계속 왕복한다.

따라서 이 모듈에 대해서는 fail-open 철학을 **명시적으로 적용하지 않는다.** 단, 관측 훅
(`onRequest`/`onResponse`)은 여전히 fail-open이며 오히려 try/catch를 추가해야 한다(§12).

### "unknown model → 패스스루"는 fail-open이 아니다

`resolve()`가 `null`이면 그 이름은 우리 카탈로그에 없다 — 즉 **애초에 우리에게 온 요청이 아니다.**
Phase 1과 완전히 동일하게 바이트 충실 패스스루한다. 이건 대체(substitution)가 아니라 무개입이다.
부작용으로 유용한 성질이 하나 생긴다: 어댑터 모듈 로드가 실패하면 그 어댑터의 모델이 인덱스에
등록되지 않으므로 그 이름들은 unknown이 되고 → Anthropic이 자기 형식의 "모델 없음" 오류를
돌려준다. 우리가 조용히 다른 모델로 대답하는 게 아니라, **Anthropic의 정직한 오류**가 나온다.

### 경로별 표

| 상황 | 클라이언트가 보는 것 |
|------|----------------------|
| `resolve()` → null | Anthropic 패스스루(무개입). 바이트 충실 |
| 라우팅 대상 경로가 아님(`/v1/messages*` 외) | Anthropic 패스스루 |
| 본문 디코딩 불가(brotli/zstd/깨진 gzip) | Anthropic 패스스루 + WARN 로그 (라우팅 판단 불가 ⇒ 무개입). 원본 바이트는 그대로 있으므로 패스스루가 가능하다 |
| 본문 크기 초과(64 MiB) | 413 `invalid_request_error`. 패스스루하지 않는다 — 버퍼링을 거부했으므로 전달할 바이트가 없다 |
| `resolve()` OK인데 어댑터 객체가 없음(프로그래밍 오류) | 500 `api_error` |
| 어댑터가 첫 이벤트 전에 throw | `err.anthropic.status` 또는 502 `api_error` |
| 어댑터 인증 실패 | 어댑터가 401 `authentication_error`로 매핑해 throw |
| 업스트림 5xx | 어댑터가 502 `api_error`로 매핑해 throw |
| 업스트림 429 | 어댑터가 429 `rate_limit_error`로 매핑해 throw (Claude Code의 재시도 로직이 이해하는 코드) |
| 첫 이벤트 타임아웃(기본 60s) | 504 `api_error` |
| 이벤트 간 유휴 타임아웃(기본 120s) | 헤더 전송 전이면 504, 후면 SSE `error` 프레임 후 끊음 |
| 스트리밍 요청에서 첫 이벤트 **후** throw | SSE `error` 프레임, `message_stop` 없음 (상태코드는 이미 200이라 바꿀 수 없다) |
| **비스트리밍** 요청에서 언제든 throw | HTTP 오류(502 등). 비스트리밍은 IR을 다 접은 뒤에야 쓰기 때문에 이벤트 몇 개가 지나간 뒤 실패해도 **아직 아무것도 전송되지 않았다** — 따라서 SSE 프레임이 아니라 정상적인 상태코드로 답한다 |
| 클라이언트 연결 끊김 | `ctx.signal` abort. 응답 없음 |

**응답 객체의 소유자는 첫 바이트를 쓰기 전에 확정된다.** 패스스루면 `forwardToAnthropic`,
라우팅이면 시리얼라이저 또는 assembler, 실패면 error 봉투 — 셋 중 하나만 `res`에 쓴다. 한 번
200이 나간 뒤에는 오류를 상태코드로 표현할 방법이 없으므로, 이 결정을 미루지 않는 것이 위 표
전체의 전제다.

타임아웃은 `VOID_MODEL_PROXY_FIRST_EVENT_TIMEOUT_MS` / `VOID_MODEL_PROXY_IDLE_TIMEOUT_MS`로
오버라이드한다(Phase 1의 `VOID_MODEL_PROXY_PORT` 관례와 동일 — env, configDb 아님).

### error 봉투

```json
{"type":"error","error":{"type":"api_error","message":"[void model-proxy] <설명>"}}
```

- Anthropic의 error 형식을 그대로 쓴다. 클라이언트가 파싱할 수 있어야 한다.
- `message`의 `[void model-proxy] ` 접두사는 **필수**다. 사용자가 우리 실패와 Anthropic 실패를
  구분할 수 있어야 한다. 이게 없으면 프록시를 켜둔 사용자는 자기 계정 문제를 의심하며 시간을 버린다.
- 프록시는 `status`를 `{400,401,403,404,408,413,429,500,502,503,504}`로 클램프하고, 그 외 값이면
  502로 떨어뜨린다. provider의 원 상태코드를 무검증 전달하지 않는다.

---

## 8. 교차 관심사 소유권

| 관심사 | 소유 | 근거 |
|--------|------|------|
| tool 이름 길이 제한·역매핑 | **프록시 헬퍼(`modelProxyNames.js`), 어댑터가 호출** | 메커니즘(요청의 `tools[]` 이름을 **정렬**해 요청 순서와 무관하게 결정적으로 배정 → truncate → 충돌 시 `_1`·`_2` 접미사(합계가 한계 이내가 되도록 base를 깎는다) → 역맵 생성)은 provider 무관. 한계값만 인자로 받는다. MCP 도구(`mcp__…`)에서 마지막 `__` 뒤의 leaf를 살려 `mcp__<leaf>`로 재구성하는 규칙 역시 provider 무관. `tools[]`에 선언되지 않은 이름(더 이상 선언되지 않은 도구를 참조하는 과거 `tool_use`)은 맵에 없으므로 단순 truncate로 폴백한다. 역매핑 적용은 어댑터가 IR로 내보내기 **전에** 끝내므로(계약 R4) IR과 시리얼라이저는 축약된 이름을 본 적이 없다 |
| tool_call ID 정규화·축약 | **동일 헬퍼(순수 함수)** | 해시 접미사 기반이므로 lookup table이 필요 없고, 요청 방향(`tool_use.id`, `tool_result.tool_use_id`)과 응답 방향에서 **같은 함수**를 쓰는 것이 correlation의 전부다. 서로 다른 어댑터가 각자 구현하면 그 순간 깨진다 |
| 요청 본문 디코딩 | **프록시** | 한 번만 한다. 라우팅 판단과 어댑터가 같은 파싱 결과를 쓴다(§12-4) |
| reasoning/thinking 상태 왕복 | **전송은 프록시, 내용은 어댑터** | 어댑터는 원본 문자열만 `thinking_state`로 준다. 서명 포맷 `vmp1:<adapterId>:<base64url(state)>`, 마커 스캔, 역방향 디코딩·주입(`proxy_state`), Anthropic행 요청에서의 제거는 전부 프록시. 이유: (a) 마커 규칙을 어댑터가 틀릴 수 없다, (b) `adapterId`를 서명에 넣으므로 codex→gemini로 세션을 바꿔도 **다른 provider의 상태가 어댑터에 도달하지 않는다**(프록시가 `proxy_state: null`로 걸러낸다), (c) strip 로직이 마커 하나만 알면 된다 |
| usage 집계 | **형태는 프록시, 숫자는 어댑터** | `cache_read_input_tokens` 분리, 0 클램프, `message_delta`에만 실어보내기는 Anthropic 프로토콜 지식 |
| `POST /v1/messages/count_tokens` | **프록시(공용 추정기) + 어댑터 optional override** | 추정 알고리즘이 의존하는 것은 Anthropic **요청** 형태뿐이다. `system`(문자열 또는 블록 배열), `messages[].content`의 각 블록(`text`→본문, `thinking`→본문, `tool_use`→이름+input의 원 JSON, `tool_result`→문자열이거나 각 엔트리의 text), 그리고 **`tools[]`의 이름+description+input_schema**를 훑어 문자(코드포인트) 수를 세고, 보수적 비율(문자 3.5개당 1토큰)로 나누고, 블록당 고정 오버헤드(4)를 더하고, 최소 1을 보장한다. 이미지는 문자로 세지 않고 블록당 고정 상수(1000자 상당)로 대체한다(타일 기반 계산의 자리표시자). `tools[]`를 빼먹으면 안 된다 — Claude Code 요청에서 가장 큰 고정 비용이 도구 선언인 경우가 흔하다. **과대 추정 쪽으로 편향**시킨다 — Claude Code는 이 값으로 compaction 시점을 정하므로 과소 추정이 컨텍스트 초과를 유발하는 반면 과대 추정은 조기 compaction으로 우아하게 degrade한다. Anthropic 모델의 count_tokens는 손대지 않고 패스스루 |
| 프록시 발행 서명 제거 | **프록시. 그리고 패스스루 경로에서도 반드시** | Claude Code는 이전 assistant 턴을 그대로 재전송한다. codex 모델로 몇 턴 돌다 Claude 모델로 되돌아간 세션은 우리가 발행한 서명을 Anthropic에 보내게 되고 Anthropic은 이를 거부한다. 따라서 **패스스루 요청도 마커가 실제로 발견될 때만** 다시 쓴다: 먼저 raw 바이트 스캔(`vmp1:`)을 하고, 없으면 원본 바이트 그대로 전달(Phase 1의 바이트 충실성 유지). 있으면 `messages[].content`에서 **우리 마커를 가진 thinking 블록 전체를 제거**하고(서명만 지우면 Anthropic이 서명 없는 thinking 블록을 거부한다), 진짜 Anthropic 서명을 가진 블록은 그대로 둔다. 다시 쓸 때는 `content-encoding`을 삭제하고 `content-length`를 새 길이로 설정한다(재압축하지 않는다 — Anthropic은 identity를 받는다) |

`vmp1:`은 void model-proxy version 1의 마커다. 포맷을 바꾸면 접두사를 올려야 하고, 구 접두사는
**제거 대상으로 계속 인식**해야 한다(오래된 세션 이력이 남아 있으므로).

---

## 9. Phase 2 / Phase 3 경계

### Phase 2가 만드는 것

1. `lib/modelProxyRegistry.js` — `ModelEntry` 검증, 어댑터 등록, `resolve()`, `effortFromBody`,
   `clampEffort`, `advertisedRows()`(Phase 4용 파생 행 생성기)
2. `lib/modelProxyIr.js` — IR 타입 문서화, `serializeToAnthropicSse()`, `assembleAnthropicMessage()`
3. `lib/modelProxyRoute.js` — 라우팅 분기, error 봉투, 타임아웃, count_tokens 추정기, 서명
   주입/제거 오케스트레이션
4. `lib/modelProxyNames.js` — tool 이름/ID 순수 헬퍼
5. `lib/modelProxyAdapterFake.js` — 테스트 전용 fake 어댑터. 기본 등록되지 않는다
6. `lib/modelProxy.js` 수정 — 라우팅 seam 삽입(§12)
7. `test/modelProxyRoute.test.js`, `test/modelProxyIr.test.js`, `test/modelProxyRegistry.test.js`

### Phase 2가 만들지 않는 것

실제 provider 코드 0줄. 네트워크 호출 0개. 인증/자격증명 저장 없음. configDb 없음.
picker 주입(`/api/claude_cli/bootstrap` 수정) 없음 — 그 경로는 지금은 패스스루다.

### Phase 3의 수용 기준 (이 설계의 합격 판정)

Phase 3(Codex 어댑터)이 건드리는 것은 다음뿐이어야 한다:

- 새 파일 `lib/modelProxyAdapterCodex.js` 하나
- 새 테스트 파일 하나
- 어댑터 등록 한 줄
- (허용) `modelProxyIr.js`에 IR 이벤트 **추가** — 단 기존 이벤트 의미 변경이나 시리얼라이저
  분기 추가는 불허

Phase 2의 다른 파일을 수정해야 한다면 이 설계가 틀린 것이고, 그 사실을 문서화하고 인터페이스를
고쳐야 한다(우회하지 않는다).

### Phase 4를 막지 않기 위한 레지스트리 요구사항

picker는 `GET /v1/models`로 구동되지 **않는다.** 채널은 두 개이고 **서로 보완적이라 둘 다**
필요하다:

- **`GET /api/claude_cli/bootstrap` 응답의 `additional_model_options`** — 클라이언트 설정 없이
  행이 생기는 채널. 행 모양 `{ model, name, description, disabled_reason }`이고
  `disabled_reason`은 `null`이라도 **항상 존재해야** 한다(스키마 필수). 하지만 이 채널만으로는
  Claude Code가 그 모델을 *아는* 상태가 되지 않는다.
- **`settings.json`의 `modelPicker.options`** — 행 모양
  `{ model, label, description, behavesAs }`. `behavesAs`가 여기에만 존재하며, 이게 있어야
  클라이언트가 그 모델을 자기 카탈로그로 취급한다.

`behavesAs`는 장식이 아니다. 설치된 Claude Code가 이미 아는 모델 id를 지목하면 클라이언트는 그
모델의 **클라이언트측 처리 일체**(프롬프트 프로필, 능력 가정, effort 기본값, 그리고 **가정하는
컨텍스트 창**)를 적용한다. 없으면 그 행은 아예 제공되지 않거나 "이 버전의 모델 카탈로그에 없다"는
경고가 뜬다. 업스트림에 보내는 모델 id는 영향받지 않는다.

여기서 §3의 `[<n>m]` 접미사가 왜 필수인지가 설명된다: 가정 컨텍스트 창이 `behavesAs` 모델에서
오므로 실제 창이 더 큰 모델은 **너무 일찍 compaction**된다. 사용자의 회피 수단이 모델 이름에
`[1m]`을 붙이는 것(또는 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`)이고, 그 접미사는 라우팅 전에
제거되어야 한다. 따라서 `ModelEntry.contextWindow`는 **우리 쪽 정보**일 뿐이고 클라이언트가
믿는 값이 아니다 — 이 둘을 혼동하지 말 것.

레지스트리는 `advertisedRows()`에서 두 모양을 **모두** 파생할 수 있어야 한다. 즉 필요한 필드는
`{ id, displayName, description, behavesAs }` + 참고용 `{ contextWindow, maxOutputTokens }`이며,
전부 §6의 `ModelEntry`에 들어 있다(그래서 `description`과 `behavesAs`를 등록 시 필수로 강제한다).

그리고 다음 왕복 불변식을 만족해야 한다 — **Phase 2에서 테스트로 고정한다**:

```
∀ row ∈ advertisedRows() :  resolve(row.id) !== null
```

방향은 한쪽뿐이다. resolve가 광고되지 않은 spelling(alias, `<adapterId>/` 접두사)을 추가로
받아주는 것은 위반이 아니다.

effort별 행이 필요해지면 `advertisedRows()`가 `efforts`로부터 `id = "<id>:<effort>"`,
`displayName = "<name> · <effort>"` 파생 행을 만든다(기본 effort는 중복이므로 제외). resolve의
colon form이 그걸 그대로 받으므로 새 파싱 규칙은 생기지 않는다. Phase 2는 이 파생을 옵션
플래그로 구현하고 **기본 off**로 둔다 — Claude Code는 `/effort`·`--effort`를 요청 본문
(`output_config.effort`)으로 보내므로 모델당 행 하나면 충분하고, 켜면 행만 곱절로 늘어난다.

Phase 4 구현 시의 주의 하나만 미리 적어둔다(범위 밖이지만 인터페이스가 막지 않아야 하므로):
bootstrap 응답 패치는 **조금이라도 예상과 다르면 무조건 원본 그대로 통과**시켜야 한다 —
업스트림 실패, 2xx 아님, 압축이 남아 있음, JSON 아님, 필드 타입이 다름, 추가할 게 없음 중
하나라도 해당되면 손대지 않는다. 깨진 bootstrap 응답은 picker보다 훨씬 많은 것을 부순다.

---

## 10. Phase 2 검증 — provider 없이 무엇을 증명하는가

`modelProxyAdapterFake.js`는 가짜 모델(`fake-model-1`, alias `fake-1`, efforts `[low, high]`)을
선언하고 스크립트된 IR 시퀀스를 yield한다. 테스트가 명시적으로 등록한다. 증명 항목:

**A. fail-safe (가장 중요)**
1. 알 수 없는 모델을 지정한 `POST /v1/messages`는 **바이트 동일하게** Anthropic에 도달한다 —
   본문 바이트, `content-length`, `content-encoding`이 Phase 1 테스트와 같다.
2. 라우팅 대상이 아닌 경로(`GET /v1/models`, `/api/claude_cli/bootstrap`, 기타)는 손대지 않는다.
3. 디코딩 불가 본문(예: `content-encoding: br`)은 라우팅 판단을 포기하고 바이트 동일 패스스루
   하며 WARN을 남긴다. 64 MiB 초과 본문은 413이다(패스스루 아님).
4. fake 어댑터가 등록되지 **않은** 상태에서 `fake-model-1`을 지정하면 패스스루된다
   (어댑터 로드 실패 시 동작의 대리 검증).

**B. 라우팅이 실제로 갈라진다**
5. fake 모델 요청은 업스트림을 **한 번도 건드리지 않는다** — 호출되면 테스트를 실패시키는
   `httpsRequestFn`을 주입해 확인한다(Phase 1의 주입 seam 재사용).
6. `[1m]` 접미사, alias, colon effort form, `<adapterId>/` 접두사, 그리고 이들의 조합
   (`codex/fake-1:high[1m]`)이 모두 같은 엔트리로 resolve되고 `requested`에는 원본 문자열이
   대소문자·접미사까지 그대로 보존된다.
7. `effortFromBody` 우선순위와 `clampEffort`의 단위 테스트. 특히 **범위 안으로의 clamp**:
   지원 목록에 없는 상위 effort는 가장 높은 지원 값으로 내려가고, 지원 목록 최저값보다 낮은
   effort는 (`defaultEffort`가 아니라) **지원 목록 중 가장 낮은 값**으로 떨어진다.
7b. `fake-model-1-high`(하이픈 형태)는 resolve되지 **않는다** — 거부한 spelling의 회귀 방지.

**C. 시리얼라이저 골든 테스트 (IR 결정의 핵심 검증)**
8. 스크립트된 IR → SSE 프레임 시퀀스가 불변식을 만족한다: `message_start` 1회,
   `message_stop` 1회, 블록 인덱스 0부터 단조 증가·겹침 없음, 모든 `content_block_start`에
   대응하는 `content_block_stop` 존재.
9. `input_json_delta` 조각을 이어붙이면 원래 argument JSON이 복원된다.
10. **병렬 tool call 직렬화**: 두 호출의 `tool_args`를 인터리브해 방출해도 출력은 두 개의
    겹치지 않는 tool_use 블록이고, 각 블록의 argument는 섞이지 않는다.
11. `thinking_state`만 오고 thinking 텍스트가 없으면 빈 thinking 블록이 생성되어 signature를
    실어 나른다.
12. 어댑터가 `end_turn`을 보냈지만 tool_use 블록이 있으면 `stop_reason`은 `tool_use`다.
13. `stop` 없이 제너레이터가 끝나면 `end_turn`이 합성되고 열린 블록이 모두 닫힌다.
14. **스트리밍과 비스트리밍의 동등성**: 같은 IR을 SSE로 직렬화한 뒤 (테스트 헬퍼로) 접은 결과와
    assembler가 직접 만든 단일 메시지가 일치한다.

**D. 실패 의미론**
15. 첫 이벤트 전 throw → 502 + Anthropic error 봉투 + `[void model-proxy]` 접두사, 업스트림 미접촉.
16. `err.anthropic.status = 401` → 401 `authentication_error`로 전달.
17. 클램프 밖의 상태코드(예: 418) → 502로 떨어진다.
18. 스트리밍 요청의 스트림 중간 throw → `event: error` 프레임이 나오고 `message_stop`은 없다.
18b. **비스트리밍** 요청에서 이벤트 몇 개가 지나간 뒤 throw → SSE가 아니라 502 + error 봉투
    (아직 아무 바이트도 쓰지 않았으므로).
19. 첫 이벤트 타임아웃 → 504.
20. **어떤 실패 케이스에서도 업스트림 Anthropic 요청이 발생하지 않는다**(fail-open 부재의 직접 증명).

**E. 서명 왕복과 제거**
21. `thinking_state`로 나간 상태가 다음 요청의 `proxy_state`로 복원되고, 다른 `adapterId`의
    서명은 `null`로 걸러진다.
22. 마커가 없는 요청은 제거 로직을 타지 않고 바이트 동일하게 패스스루한다.
23. 마커가 있는 요청은 해당 thinking 블록만 사라지고, 가짜 Anthropic 서명 블록은 남고,
    `content-encoding`이 삭제되며 `content-length`가 새로 계산된다.

**F. 레지스트리 계약**
24. 필수 필드 누락, id/alias 중복, `behavesAs`/`description` 누락, 스케일 밖의 effort,
    `defaultEffort ∉ efforts`는 등록 시 throw.
25. `advertisedRows()`의 모든 행이 resolve된다(§9 왕복 불변식). effort 파생 플래그 on/off
    양쪽에서 성립한다.

**G. count_tokens**
26. Anthropic 모델의 count_tokens는 패스스루.
27. fake 모델의 count_tokens는 추정기를 타고 `{"input_tokens":N}` 형태로 응답하며, N은 1 이상.
    업스트림에 나가지 않는다(provider에 카운팅 엔드포인트가 있다고 가정하지 않는다).
28. `tools[]`만 있고 `messages`가 비어 있는 요청도 0이 아닌 추정치를 낸다(도구 선언 누락 방지).

---

## 11. 파일 레이아웃

```
lib/modelProxy.js               (수정) CONNECT 프론트 + 인터셉트 + 라우팅 seam
lib/modelProxyCa.js             (변경 없음)
lib/modelProxyRegistry.js       (신규) ModelEntry/Resolution, 등록·검증, resolve, advertisedRows
lib/modelProxyIr.js             (신규) IR 정의, SSE 시리얼라이저, 단일 메시지 assembler
lib/modelProxyRoute.js          (신규) 라우팅 분기, error 봉투, 타임아웃, count_tokens 추정기
lib/modelProxyNames.js          (신규) tool 이름/ID 순수 헬퍼
lib/modelProxyAdapterFake.js    (신규) 테스트 전용 fake 어댑터 겸 Phase 3 작성자용 참고 구현
```

### 서브디렉토리를 만들지 않는 이유

`npm run check`는 손으로 관리하는 목록이다:

```
node --check lib/*.js && node --check lib/void-persistent/*.js && ...
```

`lib/*.js`는 커버되지만 **새 서브디렉토리는 스크립트를 고치지 않으면 조용히 빠진다.** 조용히
빠지는 게 문제다 — 구문 오류가 있는 어댑터가 체크를 통과한 채 머지되고, 런타임에야 터진다.
따라서 어댑터는 `lib/modelProxyAdapter<Name>.js` 평면 명명을 쓴다. `ls` 정렬에서 `modelProxy*`가
붙어 나오므로 그룹핑 효과는 서브디렉토리와 같고, 체크에서 빠질 수 없다.

트레이드오프: `lib/`가 더 평평해진다(이미 40개 가까운 파일이 있어 이 저장소의 기존 관례와
일치한다). 어댑터가 5개를 넘어가면 서브디렉토리로 옮기는 것이 맞고, **그때는 같은 커밋에서
`package.json`의 check 스크립트를 반드시 함께 고친다.**

fake 어댑터를 `test/`가 아니라 `lib/`에 두는 이유: (a) `node --check`에 걸린다, (b) Phase 3
작성자에게 계약의 실행 가능한 예시가 된다 — 80줄 이내로 유지하고 기본 등록하지 않는다.

---

## 12. Phase 1 코드에서 이 설계를 막는 것들

구현 전에 고쳐야 한다. Phase 3에서 발견하면 비싸다.

1. **라우팅 seam이 없다.** `makeEmbeddedServer`의 요청 핸들러는 `req.on('end')` 안에서 업스트림
   전달까지 한 클로저로 처리한다. 갈라질 지점이 없다.
   → 업스트림 전달을 `forwardToAnthropic({ req, res, body, log, ... })`로 **추출**하고, 그 앞에
   주입 가능한 `route` 훅을 넣는다. `route`가 처리했다고 응답하면(`true`) 반환하고, 아니면
   `forwardToAnthropic`을 부른다. 기본 `route`는 "항상 false"이므로 Phase 1 동작이 그대로 보존된다.

2. **`onRequest`에 라우팅을 얹으면 안 된다.** 현재 `onRequest(info, log)`는 반환값이 무시되고
   `res`도 본문 원본도 받지 않는다. 관측 훅으로 남겨야 한다(usageMeter가 나중에 쓸 자리).
   라우팅은 별도의 `route` 주입점이다.

3. **`onRequest`/`onResponse`가 try/catch로 감싸여 있지 않다.** 훅이 throw하면 `'end'` 핸들러에서
   uncaught로 올라가 **프록시 프로세스가 죽는다.** 관측 훅은 CLAUDE.md의 fail-open이 실제로
   맞는 자리다 — try/catch로 감싸고 WARN 로그만 남긴다. (§7의 fail-closed는 라우팅 경로 얘기이며
   여기와 충돌하지 않는다.)

4. **본문을 문자열로 디코딩한 뒤 `extractModel`이 다시 파싱한다.** 라우팅은 파싱된 객체 전체가
   필요하다(model, stream, thinking, output_config, messages, tools).
   → 한 번만 파싱해 `{ raw, text, json, encoding, readable }` 본문 컨텍스트를 만들어 라우팅과
   어댑터가 공유한다. 이름도 바꾼다: `decodeForInspection`은 이제 "inspection 전용"이 아니다
   (라우팅 결정이 여기 의존한다) → `decodeRequestBody`. `extractModel`은 남겨도 되지만
   라우팅 경로에서는 파싱된 객체를 쓴다.
   같이 처리할 작은 강화 두 가지: `x-gzip`을 `gzip`의 별칭으로 받고, `deflate`는
   `inflateSync`(zlib 포맷)가 실패하면 `inflateRawSync`로 한 번 더 시도한다 — 현장에서 raw
   deflate로 보내는 구현이 있다. brotli/zstd는 **추측하지 않고** 디코딩 불가로 처리한다
   (요청 본문에 쓰이는 코딩이 아니다).

5. **본문 크기 상한이 없다.** 현재 `chunks`에 무한히 버퍼링한다. 라우팅을 위해 본문을
   전량 버퍼링하는 설계이므로 상한이 필요하다 → `maxRequestBody` 64 MiB(원본·디코딩본 양쪽에
   적용). 초과 시 413 `invalid_request_error`. 패스스루로 구제하지 않는다 — 버퍼링을 거부한
   요청은 전달할 바이트가 없다. 상한이 없는 지금이 더 나쁜 상태이므로 이건 순수 개선이다.

6. **URL 경로를 보지 않는다.** 라우팅은 `POST /v1/messages`와 `POST /v1/messages/count_tokens`
   **두 경로만** 대상으로 한다. 인터셉트 호스트의 다른 모든 경로(Phase 4가 손댈
   `/api/claude_cli/bootstrap` 포함)는 지금은 패스스루다. 쿼리스트링이 붙을 수 있으므로
   `req.url`에서 `?` 앞부분만 비교한다.

7. **패스스루의 "바이트 충실" 불변식에 예외가 생긴다.** §8의 서명 제거가 그것이다. Phase 1의
   주석과 테스트가 이 불변식을 무조건으로 서술하고 있으므로, "마커가 발견되지 않는 한 바이트
   충실"로 조건을 명시하고 테스트를 그렇게 갈라 써야 한다.

8. **`upstreamHeaders`는 클라이언트 헤더를 통째로 복사한다.** 어댑터 경로에서는 이걸 **전혀
   재사용하지 않는다.** 프록시가 응답 헤더를 직접 만든다(`content-type`만, `accept-encoding`
   에코 없음 — 우리는 압축하지 않으므로). 어댑터 컨텍스트에 클라이언트 헤더가 없는 것도
   같은 이유(§4).

9. **응답 헤더 전송 시점.** 패스스루는 업스트림 첫 바이트에서 `res.writeHead`를 한다. 어댑터
   경로는 **첫 IR 이벤트**까지 `writeHead`를 미뤄야 한다(§4 R2). 형태는 같지만 트리거가 다르므로
   코드에 명시적으로 남긴다.

10. **`createProxy` 시그니처 확장.** 현재 `{ front, embeddedServer, ca, hosts }`를 반환하고
    `launcher.js`의 `runProxyForeground`가 `createProxy({ hosts })`로 부른다. Phase 2는
    `adapters`(또는 구성된 레지스트리)를 옵션으로 받고 `route`를 내부에서 조립한다. launcher 쪽
    변경은 한 줄이어야 한다.

---

## 13. 기각한 대안들

**직접방출(참고 구현 방식) — 어댑터가 Anthropic SSE를 직접 만든다.**
첫 provider에는 최단 경로이고 IR 설계 비용이 0이다. 기각 이유는 §2의 비용 구조 — Anthropic
프로토콜 부기 600줄을 provider마다 다시 쓰게 되고, 그것이 정확히 버그가 사는 절반이다. 이
프로젝트를 Go 바이너리를 셸아웃하는 대신 직접 만드는 이유 자체가 이 확장점을 소유하는 것이므로,
확장점을 provider마다 복제하는 구조는 목적과 모순된다. provider가 하나로 끝날 거라면 옳은 답이
었겠지만 Phase 3 이후가 명시적으로 계획되어 있다.

**IR + raw frame 탈출구.** §2에서 기각. 유일한 실제 동기가 `thinking_state`로 덮이고, 탈출구를
쓴 첫 어댑터가 사실상의 규격이 되어 시리얼라이저를 무력화한다.

**어댑터가 `res`를 소유한다.** 어댑터마다 SSE 프레이밍, 타임아웃, 연결 끊김 처리, 비스트리밍
접기를 재구현하게 된다. 스트리밍/비스트리밍 분기가 어댑터 개수만큼 늘어난다. 기각.

**요청 방향에도 IR.** §2.3에서 기각. Anthropic 요청 객체가 이미 IR이며, 중간층은 정보만 잃는다.

**카탈로그를 `configDb`에.** §6에서 기각. 어댑터가 서빙 못 하는 모델을 선언할 수 있게 되고,
실패가 런타임으로 밀리며, Phase 4의 "picker에 보이면 반드시 쓸 수 있다" 불변식이 깨진다.

**namespace prefix / bare effort 접미사 spelling.** §3에서 기각. 하나는 불필요(전역 유일성으로
해결), 하나는 구문적으로 모호.

**실패 시 Anthropic으로 fail-open.** §7에서 기각. CLAUDE.md의 fail-open은 부가 관측·배달에
적용되는 규칙이고, 여기는 요청 경로 자체다. 조용한 provider 대체는 과금·동작·이력 오염의
세 가지 구체적 피해를 낳는다.

**클래스 기반 어댑터 + `register()` 프레임워크 + 라이프사이클 훅.** 기각. `{ id, models, run }`
객체 리터럴과 배열 하나로 끝나는 일이다. Simplicity First.

**어댑터에 클라이언트 요청 헤더 전달.** 기각. 편의상 통째로 넘기면 Claude Code의 Anthropic
자격증명이 제3자 provider로 가는 경로가 구조적으로 생긴다. 필요한 헤더가 생기면 그때 명시적으로
추가한다.

---

## 14. Phase 2 체크리스트

- [ ] `lib/modelProxy.js`: `forwardToAnthropic` 추출, 주입 가능한 `route` 훅 삽입(기본 no-op),
      관측 훅 try/catch, 단일 본문 파싱(`decodeRequestBody` + 본문 컨텍스트 + `x-gzip`/raw
      deflate 보강), `maxRequestBody` 64 MiB → 초과 시 413, 경로 매칭(`?` 앞부분),
      `createProxy`에 어댑터/레지스트리 옵션
- [ ] `lib/modelProxyRegistry.js`: `ModelEntry` 검증(필수 필드·전역 유일성·`behavesAs`·
      `description`·effort 스케일), `resolve()` 7단계 파싱(`[<n>m]` 제거 → `<adapterId>/`
      접두사 관용 → colon form → 정확일치), `effortFromBody`, 아래쪽 `clampEffort`,
      `advertisedRows()`(두 picker 행 모양 파생 가능, effort 파생 플래그 기본 off)
- [ ] `lib/modelProxyIr.js`: IR 타입 문서화, `serializeToAnthropicSse()`(블록 부기·병렬 호출
      FIFO 직렬화·signature 지연 방출·stop_reason 강제·end_turn 합성·중도 error 프레임),
      `assembleAnthropicMessage()`
- [ ] `lib/modelProxyNames.js`: `buildToolNameMap`(정렬·결정적 truncate·MCP leaf 보존·충돌 접미사·
      역맵), `shortenCallId`(해시 접미사), `sanitizeToolId`
- [ ] `lib/modelProxyRoute.js`: 두 경로 라우팅 분기, `proxy_state` 주입, 서명 마커 제거(패스스루
      경로 포함, 마커 스캔 선행), error 봉투 + 상태코드 클램프 + `[void model-proxy]` 접두사,
      첫 이벤트·유휴 타임아웃, count_tokens 공용 추정기
- [ ] `lib/modelProxyAdapterFake.js`: 80줄 이내, 기본 미등록
- [ ] 테스트: §10의 A~G 전 항목. 특히 A(패스스루 불변)와 D-20(실패 시 업스트림 미접촉)
- [ ] `npm run check`, `npm test` 통과. 기존 357개 테스트 회귀 없음
- [ ] 실제 provider 코드 0줄, 네트워크 호출 0개, configDb 변경 0건임을 확인

---

## 15. 열린 질문 (Phase 3에서 확정)

- 어댑터 자격증명 저장 위치·형식. void-notify가 `storageDir()` 아래에 키를 두는 선례가 있으므로
  (`voidNotifyCrypto.js`) 같은 관례를 따를 가능성이 높지만, Codex CLI가 이미 쓰는 인증 파일
  (`CODEX_HOME`/`~/.codex`의 `auth.json`)을 재사용할지는 Phase 3의 결정이다. 참고 구현이 그
  경로에서 배운 것들 — 자체 파일과 CLI 파일의 레이아웃을 내용으로 판별, CLI 파일에는 만료 시각이
  없으므로 access token의 JWT 클레임에서 유도, 만료 5분 전 선제 갱신, 갱신은 클라이언트 취소와
  무관한 컨텍스트에서 수행, 갱신 실패 시 아직 안 만료된 토큰은 경고만 남기고 계속 사용,
  파일 size+mtime 스탬프로 외부 변경(CLI가 자기 토큰을 갱신) 감지 — 은 Phase 3에서 다시
  결정하지 말고 그대로 채택할 것을 권한다. 이 어댑터가 `void`의 세션 격리
  (`CODEX_HOME`)와 상호작용하는 지점이므로 특히 주의.
- `void proxy status`가 어댑터 인증 상태를 보여줄지. 참고 구현은 `/status` 엔드포인트에
  `logged_in`을 노출한다. Phase 2에는 인증 개념이 없으므로 범위 밖.
- `GET /v1/models` 병합. picker를 구동하지는 않지만 curl/SDK 등 다른 클라이언트에는 의미가
  있다. 레지스트리에 필요한 정보는 이미 있으므로 언제든 추가 가능 — Phase 2는 패스스루로 둔다.
- `max_tokens` / `temperature` / `stop_sequences`처럼 대응물이 없는 요청 필드를 버릴지, 근사할지.
  버리는 것이 기본값이고, 어댑터별 결정으로 남긴다(IR·계약에는 영향 없음).
- Phase 4의 `advertisedRows()` effort 파생 기본값(off)을 켤 조건.
