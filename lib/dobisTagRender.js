'use strict';

/*
 * dobisTagRender — DOBIS 응답의 커스텀 태그([n]/[s:]/[choices]/[status]/[charchat-header]/[img]
 * 등)를 텔레그램 HTML(parse_mode='HTML') 텍스트 + 이미지 목록으로 변환한다.
 *
 * 태그 스펙의 원본은 doil-sb/views/admin.ejs 의 renderBotText/stripEmo(브라우저 UI 렌더러) —
 * 여기 정규식/분기는 그 함수를 텔레그램용으로 옮겨온 것이다. 두 저장소(void-ai-launcher ↔
 * docker)를 직접 require 로 엮지 않고 재구현한 이유: admin.ejs 쪽은 브라우저 전용 코드(DOM
 * 조작)라 그대로 가져다 쓸 수 없고, void-ai-launcher 는 특정 프로젝트 경로에 결합되지 않는
 * 범용 글로벌 CLI 이기 때문. admin.ejs 의 태그 스펙이 바뀌면 이 파일도 手동으로 맞춰야 한다.
 */

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// admin.ejs stripEmo 와 동일 — [hud] 블록·[emo:] 태그·스트리밍 말미 미완성 조각 제거
function stripEmo(t) {
  if (!t) return t || '';
  return t.replace(/\[hud\][\s\S]*?\[\/hud\]/gi, '')
    .replace(/\[hud\][\s\S]*$/i, '')
    .replace(/\s*\[emo:\w+\]\s*/g, '')
    .replace(/\s*\[(?:h(?:u(?:d)?)?|e(?:m(?:o(?::\w*)?)?)?)?$/, '')
    .replace(/\s+$/, '');
}

// admin.ejs appendInlineMd 와 동일 범위(**굵게**, *기울임*, `코드`)를 HTML 태그로.
function inlineMdHtml(s) {
  const esc = escapeHtml(s);
  return esc
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?]|$)/g, '$1<i>$2</i>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>');
}

function codeBlockHtml(p) {
  const cm = p.match(/^```(\w*)\r?\n?([\s\S]*?)```$/);
  const body = (cm ? cm[2] : p.slice(3, -3)).replace(/\n$/, '');
  return `<pre>${escapeHtml(body)}</pre>`;
}

// admin.ejs _makeChoices 와 동일 파싱(줄바꿈 구분, "N. "/"N) "/글머리 접두 허용) — 텔레그램은
// 이 항목들을 inline keyboard 버튼으로 렌더링한다(voidTelegramBridge.js 가 buildInlineKeyboard
// 로 변환). 번호는 버림 — 순서(index)로만 나중에 콜백을 매칭한다.
function parseChoices(body) {
  const items = [];
  body.trim().split('\n').forEach((line) => {
    const t = line.trim();
    if (!t) return;
    const m = t.match(/^(?:(\d+)[.)]\s*|[-·*.]+\s*)(.+)$/);
    items.push(m ? m[2] : t);
  });
  return items;
}

// admin.ejs _ccStatus 단순화판 — **굵게**만 살리고, 텔레그램에서 의미 없는 게이지 블록문자는 제거.
function statusHtml(raw) {
  return raw.trim().split('\n')
    .map((line) => inlineMdHtml(line.replace(/[█░▓▒]+/g, '').trimEnd()))
    .join('\n');
}

const TOKEN_RE = /(```[\s\S]*?```|\[charchat-header:[^\]]+\]|\[status\][\s\S]*?\[\/status\]|\[choices\][\s\S]*?\[\/choices\]|\[n\][\s\S]*?\[\/n\]|\[s:[^\]]*?\][\s\S]*?\[\/s\]|\[spread:[^\]]+\]|\[tarot:[^\]]+\]|\[dice:[^\]]+\]|\[link:[^\]]+\]|\[img:[^\]]+\])/g;

function absoluteUrl(gw, url) {
  return /^https?:\/\//i.test(url) ? url : `${gw}${url.startsWith('/') ? '' : '/'}${url}`;
}

// 반환: { html: 텔레그램 parse_mode='HTML' 로 보낼 본문, images: [{url, caption}],
// choices: string[]|null } — 이미지는 본문과 분리해 caller 가 sendPhoto 로 따로 보낸다(텔레그램은
// 텍스트+이미지 혼합 메시지를 하나로 못 보내므로), choices 는 caller 가 inline keyboard 로 붙인다.
function renderForTelegram(text, gw) {
  const out = [];
  const images = [];
  let choices = null;
  stripEmo(text).split(TOKEN_RE).forEach((p) => {
    if (!p) return;
    if (p.startsWith('```')) {
      out.push(codeBlockHtml(p));
    } else if (p.startsWith('[charchat-header:')) {
      const raw = p.slice(17, -1);
      const [src, name = '', world = ''] = raw.split('|').map((s) => s.trim());
      if (src) images.push({ url: absoluteUrl(gw, src), caption: [name, world].filter(Boolean).join(' · ') });
    } else if (p.startsWith('[status]')) {
      out.push(statusHtml(p.slice(8, -9)));
    } else if (p.startsWith('[choices]')) {
      choices = parseChoices(p.slice(9, -10)); // 여러 개면 마지막(가장 최근) 블록이 이긴다
    } else if (p.startsWith('[n]')) {
      out.push(`<i>${inlineMdHtml(p.slice(3, -4))}</i>`);
    } else if (p.startsWith('[s:')) {
      const ci = p.indexOf(']');
      const name = escapeHtml(p.slice(3, ci));
      out.push(`<b>${name}</b>: ${inlineMdHtml(p.slice(ci + 1, -4))}`);
    } else if (p.startsWith('[link:')) {
      const body = p.slice(6, -1);
      const bar = body.indexOf('|');
      const url = (bar < 0 ? body : body.slice(0, bar)).trim();
      const label = (bar < 0 ? '' : body.slice(bar + 1)).trim();
      out.push(`🔗 ${label ? escapeHtml(label) + ': ' : ''}${escapeHtml(url)}`);
    } else if (/^\[img:[^\]]+\]$/.test(p)) {
      images.push({ url: absoluteUrl(gw, p.slice(5, -1)), caption: '' });
    } else if (p.startsWith('[dice:')) {
      out.push(`🎲 ${escapeHtml(p.slice(6, -1))}`);
    } else if (p.startsWith('[tarot:') || p.startsWith('[spread:')) {
      out.push(`🔮 ${escapeHtml(p.slice(p.indexOf(':') + 1, -1))}`);
    } else {
      out.push(inlineMdHtml(p));
    }
  });
  return { html: out.join('').trim(), images, choices };
}

module.exports = { renderForTelegram, stripEmo };
