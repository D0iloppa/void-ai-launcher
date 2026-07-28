'use strict';

/*
 * voidTelegramBridge — 텔레그램 수신 메시지를 DOBIS 상주 세션에 one-shot 메시지로 전달하고
 * 최종 응답을 회신하는 인바운드 브리지.
 *
 * voidNotify.js(발신 전용, 큐→텔레그램)와 별개의 방향 — 이 모듈은 텔레그램→DOBIS→텔레그램.
 * 발신자 인증은 새 등록 절차를 만들지 않고 void-notify 에 이미 등록된 텔레그램 채널의
 * send_to(chat_id 목록)를 그대로 재사용한다: 그 목록에 없는 chat_id 의 메시지는 무시한다.
 *
 * DOBIS 쪽 호출은 소켓을 직접 물지 않고, doil-sb 가 이미 노출해둔
 * `POST /api/dobis/quick-action`(doil-sb/dobisBridge.js:281-300, 헤더 `X-Quick-Secret`)를
 * 그대로 쓴다 — 애플 단축어 등 외부 트리거용으로 이미 만들어진 엔트리포인트이고, 로그인
 * 세션 없이 DOBIS 의 상주 job 파이프라인(persona·memory·MCP 스킬 포함)을 그대로 타므로
 * `query` 소켓 이벤트(순수 `claude -p`, 스킬 접근 없음)보다 이 용도에 더 맞는다.
 *
 * voidDaemon.runLoop() 은 workerFn 을 driver-agnostic 하게 받으므로, 이 모듈은 voidDaemon.js
 * 를 전혀 수정하지 않고 launcher.js 의 데몬 기동부에서 별도 pollMs 로 두 번째 runLoop 를
 * 동시에 도는 방식으로 통합된다(voidNotify 의 60초 발신 루프와 독립적인, 더 짧은 수신 폴링
 * 주기).
 */

const fs = require('fs');
const path = require('path');
const { storageDir } = require('./storage');
const voidNotify = require('./voidNotify');
const { renderForTelegram } = require('./dobisTagRender');

const DEFAULT_POLL_MS = 8000;
const DEFAULT_GW = 'https://doil.me';
const GETUPDATES_TIMEOUT_MS = 15000;
// doil-sb runQuickAction 의 워커 기상 대기(≤30s) + job 처리(기본 90s) 총합보다 여유 있게.
const QUICK_ACTION_TIMEOUT_MS = 125000;
const TELEGRAM_MAX_LEN = 4000; // 텔레그램 sendMessage 상한(4096)에 여유를 둔 절단 기준

function pollMsFromEnv() {
  const raw = process.env.VOID_DOBIS_BRIDGE_POLL_MS;
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_POLL_MS;
}

function stateFilePath() {
  return path.join(storageDir(), 'dobis-bridge-state.json');
}

// 채널별 { offset, choices: { [chatId]: string[] } }. voidNotify 의 dJinn 그래프와 별개의
// 작은 JSON 파일로 둔다 — 이 브리지 전용 상태를 위해 void-notify 의 스키마/CAS 로직을 건드리지
// 않기 위함. choices 는 그 채팅방에 마지막으로 보낸 inline keyboard 의 버튼 목록 — 콜백
// (callback_data='choice:N')이 오면 N 번째 버튼의 실제 문구를 여기서 찾아 DOBIS 에 전달한다.
function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFilePath(), 'utf8'));
    // 구버전 포맷(alias → 오프셋 숫자) 호환 — 새 포맷으로 승격
    for (const k of Object.keys(raw)) {
      if (typeof raw[k] === 'number') raw[k] = { offset: raw[k], choices: {} };
    }
    return raw;
  } catch {
    return {};
  }
}

function saveState(state) {
  try {
    fs.writeFileSync(stateFilePath(), JSON.stringify(state));
  } catch (e) {
    console.error(`[dobis-bridge] 상태 저장 실패: ${e.message}`);
  }
}

// Telegram Bot API 는 모든 메서드가 GET/POST 둘 다 지원하고 POST 는 JSON body 를 받으므로,
// voidNotify.httpsPostJson(발신용으로 이미 검증된 IPv4-forced https 래퍼)을 getUpdates 에도
// 그대로 재사용한다(별도 GET 헬퍼를 새로 만들지 않음).
async function fetchUpdates(token, offset) {
  const res = await voidNotify.httpsPostJson(
    `https://api.telegram.org/bot${token}/getUpdates`,
    { offset, timeout: 0, allowed_updates: ['message', 'callback_query'] },
    { timeoutMs: GETUPDATES_TIMEOUT_MS },
  );
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`getUpdates HTTP ${res.status}: ${String(res.body).slice(0, 200)}`);
  }
  const parsed = JSON.parse(res.body);
  if (!parsed.ok) throw new Error(`getUpdates 실패: ${parsed.description || '알 수 없는 오류'}`);
  return parsed.result || [];
}

// "입력 중..." 표시 — Telegram 은 실시간 텍스트 스트리밍이 없으므로, 메시지를 보내는 대신
// sendChatAction(action='typing')으로 네이티브 인디케이터만 띄운다. 한 번 호출하면 ~5초만
// 유지되므로(Telegram 사양) 응답 대기 중엔 주기적으로 재호출해 갱신해야 한다.
async function sendTyping(token, chatId) {
  try {
    await voidNotify.httpsPostJson(
      `https://api.telegram.org/bot${token}/sendChatAction`,
      { chat_id: chatId, action: 'typing' },
      { timeoutMs: 8000 },
    );
  } catch (e) {
    console.error(`[dobis-bridge] sendChatAction 실패(chat_id=${chatId}): ${e.message}`);
  }
}

async function sendTelegramMessage(token, chatId, text, { parseMode, replyMarkup } = {}) {
  try {
    const body = { chat_id: chatId, text };
    if (parseMode) body.parse_mode = parseMode;
    if (replyMarkup) body.reply_markup = replyMarkup;
    const res = await voidNotify.httpsPostJson(
      `https://api.telegram.org/bot${token}/sendMessage`,
      body,
      { timeoutMs: 15000 },
    );
    if (res.status < 200 || res.status >= 300) {
      console.error(`[dobis-bridge] 회신 발송 실패(chat_id=${chatId}): HTTP ${res.status} ${String(res.body).slice(0, 200)}`);
    }
  } catch (e) {
    console.error(`[dobis-bridge] 회신 발송 실패(chat_id=${chatId}): ${e.message}`);
  }
}

// [choices] 항목들을 inline keyboard 버튼 한 줄씩으로 변환. callback_data 는 실제 문구가 아니라
// 인덱스("choice:N")만 담는다 — Telegram callback_data 는 64바이트 제한이라 한글 문구가 그대로
// 들어가면 넘칠 수 있고, 실제 문구는 state 의 choices[chatId] 에 저장해두고 콜백 수신 시 거기서
// 찾는다.
function buildInlineKeyboard(choices) {
  return { inline_keyboard: choices.map((text, i) => [{ text: String(text).slice(0, 100), callback_data: `choice:${i}` }]) };
}

// 버튼 탭 시 Telegram 이 보여주는 로딩 스피너를 해제한다(응답하지 않으면 몇 초 뒤 자동 만료되지만,
// 명시적으로 answer 해줘야 즉시 사라지고 자연스럽다). text 를 주면 짧은 토스트로 표시된다.
async function answerCallbackQuery(token, callbackQueryId, text) {
  try {
    const body = { callback_query_id: callbackQueryId };
    if (text) body.text = text;
    await voidNotify.httpsPostJson(
      `https://api.telegram.org/bot${token}/answerCallbackQuery`,
      body,
      { timeoutMs: 8000 },
    );
  } catch (e) {
    console.error(`[dobis-bridge] answerCallbackQuery 실패: ${e.message}`);
  }
}

async function sendPhoto(token, chatId, url, caption) {
  try {
    const body = { chat_id: chatId, photo: url };
    if (caption) body.caption = caption;
    const res = await voidNotify.httpsPostJson(
      `https://api.telegram.org/bot${token}/sendPhoto`,
      body,
      { timeoutMs: 20000 },
    );
    if (res.status < 200 || res.status >= 300) {
      console.error(`[dobis-bridge] 이미지 발송 실패(chat_id=${chatId}, url=${url}): HTTP ${res.status}`);
    }
  } catch (e) {
    console.error(`[dobis-bridge] 이미지 발송 실패(chat_id=${chatId}, url=${url}): ${e.message}`);
  }
}

function stripHtmlTags(s) {
  return String(s).replace(/<[^>]+>/g, '');
}

// HTML(parse_mode='HTML')로 보내되, 4096자 상한을 넘으면 태그가 중간에 잘려 API 가 거부할
// 위험이 있으므로(예: 닫는 </b> 없이 잘림) 그 경우엔 태그를 벗겨낸 평문으로 분할 발송한다
// (드문 초장문 응답에서만 서식이 빠지는 정도의 절충). replyMarkup(inline keyboard)은 잘리지 않는
// 경우에만 붙인다 — 분할 발송 시엔 마지막 조각에 붙인다.
async function sendReplyHtml(token, chatId, html, { replyMarkup } = {}) {
  const body = html || '(빈 응답)';
  if (body.length <= TELEGRAM_MAX_LEN) {
    await sendTelegramMessage(token, chatId, body, { parseMode: 'HTML', replyMarkup });
    return;
  }
  const plain = stripHtmlTags(body);
  for (let i = 0; i < plain.length; i += TELEGRAM_MAX_LEN) {
    const isLast = i + TELEGRAM_MAX_LEN >= plain.length;
    await sendTelegramMessage(token, chatId, plain.slice(i, i + TELEGRAM_MAX_LEN), { replyMarkup: isLast ? replyMarkup : undefined });
  }
}

// doil-sb 의 POST /api/dobis/quick-action 을 호출해 DOBIS 상주 세션에 메시지를 전달하고
// 최종 텍스트 응답을 받는다(doil-sb/dobisBridge.js:281-300 이 이 요청을 받는 쪽).
async function queryDobis(prompt) {
  const gw = process.env.DOBIS_GW_URL || DEFAULT_GW;
  const secret = process.env.DOBIS_QUICK_ACTION_SECRET;
  if (!secret) return { ok: false, error: 'DOBIS_QUICK_ACTION_SECRET 미설정' };

  try {
    const res = await voidNotify.httpsPostJson(
      `${gw}/api/dobis/quick-action`,
      { message: prompt },
      { timeoutMs: QUICK_ACTION_TIMEOUT_MS, headers: { 'x-quick-secret': secret } },
    );
    if (res.status < 200 || res.status >= 300) {
      // 에러 응답이 JSON 이 아닐 수 있다(예: nginx 504 Gateway Time-out HTML 페이지 —
      // doil-sb 자체가 아니라 프록시가 먼저 끊은 경우). JSON 파싱 실패 시 원문(HTML 태그만
      // 제거)을 그대로 보여준다 — 상태코드만 뭉개는 것보다 실제 무슨 응답이었는지가 진단에 유용.
      let msg;
      try { msg = JSON.parse(res.body).error; } catch { /* JSON 아님 — 아래 폴백 */ }
      if (!msg) msg = `HTTP ${res.status}: ${stripHtmlTags(res.body || '').trim().slice(0, 200)}`;
      return { ok: false, error: msg };
    }
    const parsed = JSON.parse(res.body || '{}');
    return { ok: true, text: parsed.text || '' };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// 사용자 발화(직접 입력 또는 choices 버튼 선택) 1건을 DOBIS 에 보내고 응답을 회신한다.
// "입력 중..." 표시 → quick-action 호출 → 태그 렌더 → 이미지/텍스트 회신, 이번엔 새 [choices]
// 가 있으면 다음 턴을 위해 inline keyboard 로 다시 붙이고 state 에 기억해둔다.
async function handleTurn(token, chatId, text, state, alias) {
  await sendTyping(token, chatId);
  const typingTimer = setInterval(() => sendTyping(token, chatId), 4000);
  let result;
  try {
    result = await queryDobis(text);
  } finally {
    clearInterval(typingTimer);
  }
  if (!result.ok) {
    await sendTelegramMessage(token, chatId, `⚠️ 실행 실패: ${result.error}`);
    return;
  }
  const gw = process.env.DOBIS_GW_URL || DEFAULT_GW;
  const { html, images, choices } = renderForTelegram(result.text, gw);
  for (const img of images) {
    await sendPhoto(token, chatId, img.url, img.caption);
  }
  const replyMarkup = choices && choices.length ? buildInlineKeyboard(choices) : undefined;
  if (html || !images.length || replyMarkup) await sendReplyHtml(token, chatId, html, { replyMarkup });
  // 이번 턴이 새 [choices] 를 냈으면 다음 콜백 매칭용으로 기억, 없으면 이전 것을 지운다(오래된
  // 버튼을 눌러도 더 이상 유효한 선택지가 아니게).
  if (choices && choices.length) state[alias].choices[chatId] = choices;
  else delete state[alias].choices[chatId];
  saveState(state);
}

// 채널 하나(텔레그램 봇 1개)에 대해 새 수신 메시지/버튼 선택을 처리한다. 허용된 발신자 = 이
// 채널의 send_to(chat_id) 목록뿐 — 새 등록 절차 없이 기존 void-notify 채널 등록(`void notify
// --add-channel`)을 그대로 발신자 화이트리스트로 재사용한다.
async function pollChannel(channel, state) {
  const alias = channel.alias;
  const token = voidNotify.decryptChannelApiKey(alias);
  if (!token) return;
  const allowed = new Set((channel.send_to || []).map(String));
  if (!state[alias]) state[alias] = { offset: 0, choices: {} };
  const offset = state[alias].offset || 0;

  let updates;
  try {
    updates = await fetchUpdates(token, offset);
  } catch (e) {
    console.error(`[dobis-bridge] getUpdates 실패(${alias}): ${e.message}`);
    return;
  }
  if (!updates.length) return;

  let maxUpdateId = offset - 1;
  for (const upd of updates) {
    if (upd.update_id > maxUpdateId) maxUpdateId = upd.update_id;
  }
  // oneshot 실행 전에 먼저 오프셋을 커밋한다 — DOBIS 응답이 오래 걸리거나 실패해도 같은
  // 메시지를 무한 재폴링하지 않기 위함(채팅 성격상 메시지 큐잉/재시도 의미론은 없음).
  state[alias].offset = maxUpdateId + 1;
  saveState(state);

  for (const upd of updates) {
    if (upd.callback_query) {
      const cq = upd.callback_query;
      const chatId = String(cq.message && cq.message.chat && cq.message.chat.id);
      if (!allowed.has(chatId)) continue; // 미등록 발신자 — 무시(보안 경계)
      const m = /^choice:(\d+)$/.exec(cq.data || '');
      const stored = state[alias].choices[chatId];
      const chosenText = m && stored ? stored[Number(m[1])] : undefined;
      if (chosenText === undefined) {
        await answerCallbackQuery(token, cq.id, '이미 지난 선택지예요');
        continue;
      }
      await answerCallbackQuery(token, cq.id, chosenText.slice(0, 200));
      await handleTurn(token, chatId, chosenText, state, alias);
      continue;
    }
    const msg = upd.message;
    if (!msg || !msg.text || !msg.chat) continue;
    const chatId = String(msg.chat.id);
    if (!allowed.has(chatId)) continue; // 미등록 발신자 — 무시(보안 경계)
    await handleTurn(token, chatId, msg.text, state, alias);
  }
}

async function pollOnce() {
  const channels = voidNotify.listChannels().filter((c) => c.kind === 'telegram' && c.enabled);
  if (!channels.length) return;
  const state = loadState();
  for (const channel of channels) {
    await pollChannel(channel, state);
  }
}

module.exports = {
  DEFAULT_POLL_MS,
  pollMsFromEnv,
  pollOnce,
};
