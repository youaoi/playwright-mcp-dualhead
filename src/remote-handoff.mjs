import { PREVIEW_CSS, PREVIEW_ROWS_SCRIPT, prepareSave } from './save-preview.mjs';
import crypto from 'node:crypto';
import http from 'node:http';
import { CapturedCredentialStore, readLoginInputsFromPage } from './credential-capture.mjs';
import { isLikelyLoginPath, isLoginComplete } from './handoff.mjs';
import { watchPassword } from './redact.mjs';
import { clearSecretInputs, isSameAsPrefilled, markSecretInputs } from './auto-login.mjs';
import { LANGS, getMessages, normalizeLang } from './i18n.mjs';
import { openPublicTunnel, sendWebhookNotification } from './remote-tunnel.mjs';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_REMOTE_TTL_SECONDS = 300;
const MIN_REMOTE_TTL_SECONDS = 60;
const MAX_REMOTE_TTL_SECONDS = 900;
const DENY_REASONS = ['no_account', 'not_now', 'skip_login', 'suspicious', 'rejected'];
const DENY_NOTE_MAX = 200;
const DEFAULT_REASON_KEYS = ['defaultHandoffReason', 'defaultLoginReason', 'defaultChallengeReason', 'defaultBwManualReason'];

const KEY_CODES = {
  Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
  Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
  Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 },
};

let activeRemoteSession = null;
let recentCompletedRemote = null;
let pendingDenial = null;

/** A refusal by the user that the caller has not been told about yet. Returned once. */
export function takeRemoteDenial() {
  const denial = pendingDenial;
  pendingDenial = null;
  return denial;
}

export function clampRemoteTtlSeconds(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_REMOTE_TTL_SECONDS;
  return Math.min(MAX_REMOTE_TTL_SECONDS, Math.max(MIN_REMOTE_TTL_SECONDS, Math.round(n)));
}

export function scaleNormalizedPoint(normX, normY, viewportWidth, viewportHeight) {
  const clamp01 = (v) => Math.min(1, Math.max(0, Number.isFinite(v) ? v : 0));
  return {
    x: Math.round(clamp01(normX) * Math.max(1, viewportWidth)),
    y: Math.round(clamp01(normY) * Math.max(1, viewportHeight)),
  };
}

export function encodeWsFrame(opcode, payloadBuffer) {
  const payload = Buffer.isBuffer(payloadBuffer) ? payloadBuffer : Buffer.from(String(payloadBuffer), 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Stateful RFC 6455 WebSocket frame decoder for small control messages.
 */
export function createWsFrameDecoder(onFrame) {
  let buf = Buffer.alloc(0);

  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const b0 = buf[0];
      const b1 = buf[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        const bigLen = buf.readBigUInt64BE(2);
        if (bigLen > 1024n * 1024n) {
          buf = Buffer.alloc(0);
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      const maskBytes = masked ? 4 : 0;
      const frameLen = offset + maskBytes + payloadLen;
      if (buf.length < frameLen) return;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (masked) {
        const mask = buf.subarray(offset, offset + 4);
        const data = buf.subarray(offset + 4, frameLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = data[i] ^ mask[i & 3];
        }
      } else {
        buf.copy(payload, 0, offset, frameLen);
      }

      buf = buf.subarray(frameLen);
      onFrame({ fin: (b0 & 0x80) !== 0, opcode, payload });
    }
  };
}

function escapeHtml(s) {
  return String(s || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Everything the page shows in one language. `reason` is already in that language. */
function uiStrings(lang, reason) {
  const msg = getMessages(lang);
  const fixed = Object.fromEntries(Object.entries(msg).filter(([, value]) => typeof value !== 'function'));
  return { ...fixed, lang, reason, banner: msg.remoteBannerPending(reason) };
}

/** JSON safe to embed in an inline script; the reason is text the AI chose. */
const scriptJson = (value) => JSON.stringify(value).replaceAll('<', '\\u003c');

function buildRemoteUiHtml({ token, reason, lang, viewport }) {
  const msg = getMessages(lang);
  const strings = uiStrings(lang, reason);

  return `<!doctype html>
<html lang="${lang}" class="notranslate" translate="no">
<head>
<meta charset="utf-8" />
<meta name="google" content="notranslate" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<title>${escapeHtml(msg.remoteTitle)}</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; height: 100%; background: #090d16; color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    overscroll-behavior: none;
  }
  .app { display: flex; flex-direction: column; height: 100%; }
  .bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 10px; background: #111827; border-bottom: 1px solid #1f2937;
    font-size: 13px;
  }
  .bar.done { background: #064e3b; border-bottom-color: #10b981; }
  .bar-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .btn {
    border: 0; border-radius: 8px; padding: 7px 11px; font-size: 12.5px; font-weight: 700;
    cursor: pointer; white-space: nowrap; background: #2563eb; color: #fff;
  }
  .btn.done-btn { background: #10b981; color: #052e16; }
  .btn.save-bw { background: #0284c7; color: #fff; }
  .btn.warn { background: #d97706; color: #fff; border: 1px solid #fbbf24; }
  .btn.deny { background: #b91c1c; color: #fff; }
  .deny-card { width: 100%; max-width: 380px; max-height: 90vh; overflow: auto; text-align: left; font-size: 14px; }
  .deny-card label { display: flex; align-items: center; gap: 10px; padding: 9px 0; cursor: pointer; }
  .deny-card .text-input { width: 100%; margin: 8px 0 14px; }
  .deny-actions { display: flex; justify-content: flex-end; gap: 8px; }
  .btn.sec { background: #1f2937; color: #e2e8f0; border: 1px solid #374151; }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .save-bar {
    display: none; align-items: center; justify-content: space-between; gap: 8px;
    padding: 6px 10px; background: #0c2340; border-bottom: 1px solid #0284c7;
    font-size: 12px; color: #e0f2fe;
  }
  .save-bar.show { display: flex; }
  .save-bar.warn { background: #451a03; border-bottom-color: #f59e0b; color: #fef3c7; }
  .save-bar-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .url-strip {
    display: flex; align-items: center; gap: 8px;
    padding: 4px 10px; background: #0f172a; border-bottom: 1px solid #1e293b;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #94a3b8;
  }
  .url-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .focus-badge {
    display: none; flex-shrink: 0; max-width: 50%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    padding: 2px 7px; border-radius: 999px; background: #064e3b; color: #6ee7b7; border: 1px solid #10b981;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 10.5px; font-weight: 700;
  }
  .focus-badge.show { display: inline-block; }
  .lang-select {
    flex-shrink: 0; background: #0b1020; color: #cbd5e1; border: 1px solid #334155; border-radius: 6px;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; font-size: 11px; padding: 1px 4px;
  }
  .stage {
    position: relative;
    flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center;
    padding: 4px; background: #05080f; overflow: hidden;
  }
  canvas {
    max-width: 100%; max-height: 100%; width: auto; height: auto;
    border-radius: 8px; border: 1px solid #1f2937; background: #fff;
    touch-action: none; cursor: pointer; display: block;
  }
  .tap-dot {
    position: absolute; width: 28px; height: 28px; margin: -14px 0 0 -14px;
    border-radius: 50%; border: 2px solid #38bdf8; background: rgba(56, 189, 248, 0.25);
    pointer-events: none; opacity: 0; transform: scale(0.5);
    transition: transform 0.28s ease-out, opacity 0.28s ease-out;
  }
  .tap-dot.pop { opacity: 1; transform: scale(1.25); }
  .controls {
    display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 10px;
    background: #111827; border-top: 1px solid #1f2937;
    padding-bottom: max(8px, env(safe-area-inset-bottom));
  }
  .text-form { display: flex; flex: 1 1 200px; min-width: 0; gap: 6px; }
  .text-input {
    flex: 1; min-width: 0; padding: 8px 10px; border-radius: 8px;
    border: 1px solid #334155; background: #0b1020; color: #f8fafc; font-size: 16px;
  }
  .text-input.focused-target { border-color: #10b981; }
  .status-overlay {
    position: fixed; inset: 0; display: none; align-items: center; justify-content: center;
    background: rgba(5, 8, 15, 0.85); text-align: center; padding: 24px; z-index: 20;
  }
  .status-overlay.show { display: flex; }
  .preview-card { width: 100%; max-width: 440px; max-height: 90vh; overflow: auto; font-size: 14px; }
  ${PREVIEW_CSS}
  .status-card {
    background: #111827; border: 1px solid #1f2937; border-radius: 14px; padding: 22px; max-width: 380px;
  }
</style>
</head>
<body>
  <div class="app">
    <div id="topbar" class="bar">
      <span id="status-msg" class="bar-text" data-i18n="banner">${escapeHtml(msg.remoteBannerPending(reason))}</span>
      <button id="deny-btn" class="btn deny" type="button" data-i18n="buttonDeny">${escapeHtml(msg.buttonDeny)}</button>
      <button id="done-btn" class="btn" data-i18n="buttonLabel">${escapeHtml(msg.buttonLabel)}</button>
    </div>
    <div class="url-strip">
      <span id="url-bar" class="url-text" data-i18n="remoteLoading">${escapeHtml(msg.remoteLoading)}</span>
      <span id="focus-badge" class="focus-badge"></span>
      <select id="lang-select" class="lang-select" aria-label="${escapeHtml(msg.remoteLanguageLabel)}" data-i18n-aria="remoteLanguageLabel">
        ${LANGS.map((code) => `<option value="${code}" lang="${code}"${code === lang ? ' selected' : ''}>${escapeHtml(getMessages(code).languageName)}</option>`).join('')}
      </select>
    </div>
    <div id="save-bar" class="save-bar">
      <span id="save-bar-text" class="save-bar-text"></span>
      <button id="save-bw-btn" class="btn save-bw" type="button">${escapeHtml(msg.saveBwCreateBtn)}</button>
    </div>
    <div id="preview" class="status-overlay">
      <div class="status-card preview-card">
        <h3 data-i18n="previewTitle">${escapeHtml(msg.previewTitle)}</h3>
        <div id="preview-rows"></div>
        <p id="preview-note" class="pv-note"></p>
        <div class="pv-actions">
          <button id="preview-back" class="pv-back" type="button" data-i18n="previewBack">${escapeHtml(msg.previewBack)}</button>
          <button id="preview-ok" class="pv-ok" type="button" data-i18n="previewConfirm">${escapeHtml(msg.previewConfirm)}</button>
        </div>
      </div>
    </div>
    <div id="deny-sheet" class="status-overlay">
      <div class="status-card deny-card">
        <h3 style="margin:0 0 8px;" data-i18n="denyTitle">${escapeHtml(msg.denyTitle)}</h3>
        <p style="margin:0 0 8px;color:#94a3b8;overflow-wrap:anywhere;" data-i18n="reason">${escapeHtml(reason)}</p>
        ${['', ...DENY_REASONS]
          .map(
            (reason) =>
              `<label><input type="radio" name="deny-reason" value="${reason}"${reason ? '' : ' checked'} /><span data-deny-reason="${reason}">${escapeHtml(msg.denyReasons[reason])}</span></label>`,
          )
          .join('')}
        <input id="deny-note" class="text-input" type="text" maxlength="${DENY_NOTE_MAX}" autocomplete="off" placeholder="${escapeHtml(msg.denyNotePlaceholder)}" data-i18n-placeholder="denyNotePlaceholder" />
        <div class="deny-actions">
          <button id="deny-back" class="btn sec" type="button" data-i18n="denyBack">${escapeHtml(msg.denyBack)}</button>
          <button id="deny-send" class="btn deny" type="button" data-i18n="denySend">${escapeHtml(msg.denySend)}</button>
        </div>
      </div>
    </div>
    <div id="stage" class="stage">
      <canvas id="screen" width="${viewport.width}" height="${viewport.height}"></canvas>
      <div id="tap-dot" class="tap-dot"></div>
    </div>
    <div class="controls">
      <form id="text-form" class="text-form">
        <input id="text-input" class="text-input" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" placeholder="${escapeHtml(msg.remoteInputPlaceholder)}" />
        <button id="mask-btn" class="btn sec" type="button" style="display:none;padding:7px 9px;" aria-label="${escapeHtml(msg.remoteToggleVisibility)}" data-i18n-aria="remoteToggleVisibility">👁</button>
        <button class="btn" type="submit" data-i18n="remoteSendText">${escapeHtml(msg.remoteSendText)}</button>
      </form>
      <button id="tab-btn" class="btn sec" type="button">Tab</button>
      <button id="enter-btn" class="btn sec" type="button">Enter</button>
      <button id="bksp-btn" class="btn sec" type="button">⌫</button>
      <button id="reload-btn" class="btn sec" type="button">↻</button>
      <button id="view-btn" class="btn sec" type="button">${escapeHtml(msg.remoteViewDesktop)}</button>
    </div>
  </div>
  <div id="overlay" class="status-overlay">
    <div class="status-card">
      <h3 id="overlay-title" style="margin:0 0 8px;" data-i18n="remoteCompletedTitle">${escapeHtml(msg.remoteCompletedTitle)}</h3>
      <p id="overlay-sub" style="margin:0;color:#94a3b8;font-size:13px;" data-i18n="remoteCompletedBody">${escapeHtml(msg.remoteCompletedBody)}</p>
    </div>
  </div>
  <script>
    (() => {
      const token = ${JSON.stringify(token)};
      const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(wsProto + '//' + location.host + '/ws/' + encodeURIComponent(token));
      const stage = document.getElementById('stage');
      const canvas = document.getElementById('screen');
      const ctx = canvas.getContext('2d');
      const topbar = document.getElementById('topbar');
      const statusMsg = document.getElementById('status-msg');
      const urlBar = document.getElementById('url-bar');
      const focusBadge = document.getElementById('focus-badge');
      const tapDot = document.getElementById('tap-dot');
      const doneBtn = document.getElementById('done-btn');
      const saveBar = document.getElementById('save-bar');
      const saveBarText = document.getElementById('save-bar-text');
      const saveBwBtn = document.getElementById('save-bw-btn');
      const textForm = document.getElementById('text-form');
      const textInput = document.getElementById('text-input');
      const maskBtn = document.getElementById('mask-btn');
      const viewBtn = document.getElementById('view-btn');
      const overlay = document.getElementById('overlay');
      const preview = document.getElementById('preview');
      const denyBtn = document.getElementById('deny-btn');
      const denySheet = document.getElementById('deny-sheet');
      let saveMode = 'create';
      let previewPending = false;
      const overlayTitle = document.getElementById('overlay-title');
      const overlaySub = document.getElementById('overlay-sub');

      const langSelect = document.getElementById('lang-select');
      let strings = ${scriptJson(strings)};
      let lastFocus = null;
      let showingDesktop = false;

      let touchStartX = null;
      let touchStartY = null;
      let lastTouchY = null;
      let moved = false;
      let viewMode = 'auto';
      let lastViewportWidth = 0;
      let resizeTimer = null;
      let tapTimer = null;
      let isPasswordFocus = false;
      let maskRevealed = false;

      const send = (obj) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(obj));
        }
      };

      const showTapDot = (clientX, clientY) => {
        const sr = stage.getBoundingClientRect();
        tapDot.style.left = (clientX - sr.left) + 'px';
        tapDot.style.top = (clientY - sr.top) + 'px';
        tapDot.classList.remove('pop');
        void tapDot.offsetWidth;
        tapDot.classList.add('pop');
        clearTimeout(tapTimer);
        tapTimer = setTimeout(() => tapDot.classList.remove('pop'), 320);
      };

      const updateFocusUi = (focusInfo) => {
        lastFocus = focusInfo;
        if (focusInfo && focusInfo.isInput) {
          const label = focusInfo.label || strings.remoteInputFieldFallback;
          focusBadge.textContent = strings.remoteFocusPrefix + ' ' + label;
          focusBadge.classList.add('show');
          textInput.classList.add('focused-target');
          textInput.placeholder = label + '...';
          isPasswordFocus = focusInfo.inputType === 'password';
          if (isPasswordFocus) {
            maskBtn.style.display = '';
            textInput.type = maskRevealed ? 'text' : 'password';
          } else {
            maskRevealed = false;
            maskBtn.style.display = 'none';
            textInput.type = focusInfo.inputType === 'email' ? 'email' : 'text';
          }
        } else {
          focusBadge.textContent = '';
          focusBadge.classList.remove('show');
          textInput.classList.remove('focused-target');
          textInput.placeholder = strings.remoteInputPlaceholder;
          isPasswordFocus = false;
          maskRevealed = false;
          maskBtn.style.display = 'none';
          textInput.type = 'text';
        }
      };

      const sendViewport = (force = false) => {
        if (!force && document.activeElement === textInput) return;
        const r = stage.getBoundingClientRect();
        const w = Math.max(320, Math.round(r.width - 8));
        const h = Math.max(420, Math.round(r.height - 8));
        if (!force && lastViewportWidth > 0 && Math.abs(w - lastViewportWidth) < 24) {
          return;
        }
        lastViewportWidth = w;
        const useDesktop = viewMode === 'desktop' || (viewMode === 'auto' && w >= 720);
        showingDesktop = useDesktop;
        viewBtn.textContent = useDesktop ? strings.remoteViewMobile : strings.remoteViewDesktop;
        if (useDesktop) {
          send({ type: 'viewport', mode: 'desktop' });
        } else {
          send({ type: 'viewport', mode: 'mobile', width: w, height: h });
        }
      };

      const saveButtonLabel = () => (saveMode === 'overwrite' ? strings.saveBwOverwriteBtn : strings.saveBwCreateBtn);

      const applyStrings = () => {
        document.documentElement.lang = strings.lang;
        document.title = strings.remoteTitle;
        for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = strings[el.dataset.i18n];
        for (const el of document.querySelectorAll('[data-i18n-placeholder]')) el.placeholder = strings[el.dataset.i18nPlaceholder];
        for (const el of document.querySelectorAll('[data-i18n-aria]')) el.setAttribute('aria-label', strings[el.dataset.i18nAria]);
        for (const el of document.querySelectorAll('[data-deny-reason]')) el.textContent = strings.denyReasons[el.dataset.denyReason];
        // These depend on what is happening now; the server sends the save offer again.
        saveBwBtn.textContent = previewPending ? strings.saveBwSavingBtn : saveButtonLabel();
        // Its rows are in the previous language; opening it again shows the new one.
        preview.classList.remove('show');
        if (doneBtn.disabled) doneBtn.textContent = strings.buttonSaving;
        viewBtn.textContent = showingDesktop ? strings.remoteViewMobile : strings.remoteViewDesktop;
        updateFocusUi(lastFocus);
      };
      viewBtn.textContent = strings.remoteViewDesktop;

      ws.onopen = () => {
        if (langSelect.value !== strings.lang) send({ type: 'lang', lang: langSelect.value });
        sendViewport(true);
      };
      langSelect.addEventListener('change', () => send({ type: 'lang', lang: langSelect.value }));

      window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (viewMode !== 'desktop') sendViewport(false);
        }, 250);
      });

      const normPoint = (clientX, clientY) => {
        const r = canvas.getBoundingClientRect();
        return {
          x: Math.min(1, Math.max(0, (clientX - r.left) / Math.max(1, r.width))),
          y: Math.min(1, Math.max(0, (clientY - r.top) / Math.max(1, r.height))),
        };
      };

      ws.onmessage = (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'frame' && msg.data) {
          const img = new Image();
          img.onload = () => {
            if (canvas.width !== img.width || canvas.height !== img.height) {
              canvas.width = img.width;
              canvas.height = img.height;
            }
            ctx.drawImage(img, 0, 0);
          };
          img.src = 'data:image/jpeg;base64,' + msg.data;
        } else if (msg.type === 'i18n') {
          strings = msg.strings;
          applyStrings();
        } else if (msg.type === 'meta') {
          if (msg.url) {
            urlBar.textContent = msg.url;
            delete urlBar.dataset.i18n;
          }
          if (msg.done) {
            topbar.className = 'bar done';
            doneBtn.className = 'btn done-btn';
            if (msg.message) statusMsg.textContent = msg.message;
          }
        } else if (msg.type === 'focus') {
          updateFocusUi(msg);
        } else if (msg.type === 'saveOffer') {
          if (msg.visible) {
            const isWarn = msg.mode === 'overwrite';
            saveMode = msg.mode;
            saveBar.className = isWarn ? 'save-bar show warn' : 'save-bar show';
            saveBarText.textContent = msg.hint || '';
            if (!saveBwBtn.disabled) {
              saveBwBtn.className = isWarn ? 'btn warn' : 'btn save-bw';
              saveBwBtn.textContent = saveButtonLabel();
            }
          } else {
            saveBar.className = 'save-bar';
            saveBarText.textContent = '';
          }
        } else if (msg.type === 'savePreview') {
          saveBwBtn.disabled = false;
          previewPending = false;
          saveBwBtn.textContent = saveButtonLabel();
          renderPreviewRows(document.getElementById('preview-rows'), msg.rows || [], strings.previewShow);
          document.getElementById('preview-note').textContent = msg.error || msg.note || '';
          document.getElementById('preview-ok').style.display = msg.error ? 'none' : '';
          preview.classList.add('show');
        } else if (msg.type === 'closed') {
          preview.classList.remove('show');
          denySheet.classList.remove('show');
          overlayTitle.textContent = msg.title || overlayTitle.textContent;
          overlaySub.textContent = msg.message || overlaySub.textContent;
          overlay.classList.add('show');
        }
      };

      ws.onclose = (ev) => {
        if (ev.code === 4001) {
          overlayTitle.textContent = strings.remoteBusyTitle;
          overlaySub.textContent = strings.remoteBusyBody;
          overlay.classList.add('show');
        }
      };

      canvas.addEventListener('pointerdown', (e) => {
        if (document.activeElement === textInput) {
          textInput.blur();
        }
        if (e.pointerType === 'touch') {
          touchStartX = e.clientX;
          touchStartY = e.clientY;
          lastTouchY = e.clientY;
          moved = false;
        } else {
          showTapDot(e.clientX, e.clientY);
          const pt = normPoint(e.clientX, e.clientY);
          send({ type: 'click', x: pt.x, y: pt.y });
        }
      });

      canvas.addEventListener('pointermove', (e) => {
        if (e.pointerType === 'touch' && lastTouchY !== null) {
          const totalDist = Math.hypot(e.clientX - touchStartX, e.clientY - touchStartY);
          if (totalDist > 14) {
            moved = true;
          }
          if (moved) {
            const dy = lastTouchY - e.clientY;
            if (Math.abs(dy) > 4) {
              lastTouchY = e.clientY;
              const pt = normPoint(e.clientX, e.clientY);
              send({ type: 'wheel', x: pt.x, y: pt.y, deltaY: dy * 2 });
            }
          }
        }
      });

      canvas.addEventListener('pointerup', (e) => {
        if (e.pointerType === 'touch') {
          if (!moved) {
            showTapDot(e.clientX, e.clientY);
            const pt = normPoint(e.clientX, e.clientY);
            send({ type: 'click', x: pt.x, y: pt.y });
          }
          touchStartX = null;
          touchStartY = null;
          lastTouchY = null;
        }
      });

      canvas.addEventListener('pointercancel', () => {
        touchStartX = null;
        touchStartY = null;
        lastTouchY = null;
        moved = false;
      });

      canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        const pt = normPoint(e.clientX, e.clientY);
        send({ type: 'wheel', x: pt.x, y: pt.y, deltaX: e.deltaX, deltaY: e.deltaY });
      }, { passive: false });

      textForm.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!textInput.value) return;
        send({ type: 'insertText', text: textInput.value });
        textInput.value = '';
      });

      maskBtn.addEventListener('click', () => {
        if (!isPasswordFocus) return;
        maskRevealed = !maskRevealed;
        textInput.type = maskRevealed ? 'text' : 'password';
      });
      document.getElementById('tab-btn').addEventListener('click', () => send({ type: 'key', key: 'Tab' }));
      document.getElementById('enter-btn').addEventListener('click', () => send({ type: 'key', key: 'Enter' }));
      document.getElementById('bksp-btn').addEventListener('click', () => send({ type: 'key', key: 'Backspace' }));
      document.getElementById('reload-btn').addEventListener('click', () => send({ type: 'reload' }));
      viewBtn.addEventListener('click', () => {
        viewMode = showingDesktop ? 'mobile' : 'desktop';
        sendViewport(true);
      });
      doneBtn.addEventListener('click', () => {
        doneBtn.disabled = true;
        saveBwBtn.disabled = true;
        doneBtn.textContent = strings.buttonSaving;
        send({ type: 'finish', saveToBitwarden: false });
      });
      denyBtn.addEventListener('click', () => denySheet.classList.add('show'));
      document.getElementById('deny-back').addEventListener('click', () => denySheet.classList.remove('show'));
      document.getElementById('deny-send').addEventListener('click', () => {
        doneBtn.disabled = true;
        saveBwBtn.disabled = true;
        denyBtn.disabled = true;
        denySheet.classList.remove('show');
        send({
          type: 'deny',
          reason: document.querySelector('input[name="deny-reason"]:checked').value,
          note: document.getElementById('deny-note').value,
        });
      });
      saveBwBtn.addEventListener('click', () => {
        previewPending = true;
        saveBwBtn.disabled = true;
        saveBwBtn.textContent = strings.saveBwSavingBtn;
        send({ type: 'previewSave' });
      });
      document.getElementById('preview-back').addEventListener('click', () => preview.classList.remove('show'));
      document.getElementById('preview-ok').addEventListener('click', () => {
        doneBtn.disabled = true;
        saveBwBtn.disabled = true;
        preview.classList.remove('show');
        send({ type: 'finish', saveToBitwarden: true });
      });
      ${PREVIEW_ROWS_SCRIPT}
    })();
  </script>
</body>
</html>`;
}

/** Unlike getRemoteHandoffState, leaves a finished result for the next handoff call. */
export function isRemoteHandoffActive() {
  return Boolean(activeRemoteSession);
}

export function getRemoteHandoffState() {
  if (activeRemoteSession) {
    return {
      active: true,
      session: activeRemoteSession,
    };
  }
  if (recentCompletedRemote && Date.now() - recentCompletedRemote.completedAt < 60000) {
    const info = recentCompletedRemote;
    recentCompletedRemote = null;
    return { active: false, recentCompleted: info };
  }
  recentCompletedRemote = null;
  return { active: false };
}

/**
 * Start a short-lived one-time remote CDP Screencast handoff session directly on the live headless page.
 */
export async function startRemoteHandoff({
  page,
  reason,
  lang = 'en',
  remoteUrl,
  remoteTunnel = 'none',
  remotePort = 0,
  remoteBind = '127.0.0.1',
  ttlSeconds = DEFAULT_REMOTE_TTL_SECONDS,
  notifyWebhook,
  storagePath,
  persistStateFn,
  credentialSave = null,
  onClientConnect,
  onDeny,
  onLangChange,
  prefilled = null,
}) {
  if (!page) {
    throw new Error('No active Playwright page is available for remote handoff.');
  }

  if (activeRemoteSession) {
    return activeRemoteSession.handle;
  }

  let uiLang = normalizeLang(lang) ?? 'en';
  let msg = getMessages(uiLang);
  const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : msg.defaultHandoffReason;
  // Our own default reasons follow the page's language; text from the AI stays as written.
  const reasonKey = DEFAULT_REASON_KEYS.find((key) => LANGS.some((code) => getMessages(code)[key] === cleanReason));
  const shownReason = () => (reasonKey ? msg[reasonKey] : cleanReason);
  const effectiveTtl = clampRemoteTtlSeconds(ttlSeconds);
  const token = crypto.randomBytes(24).toString('base64url');
  const originalViewport = typeof page.viewportSize === 'function' ? page.viewportSize() : null;
  const measuredViewport =
    originalViewport ||
    (await page
      .evaluate(() => ({
        width: Math.max(1, Math.round(window.innerWidth || 0)),
        height: Math.max(1, Math.round(window.innerHeight || 0)),
      }))
      .catch(() => null)) ||
    { width: 1280, height: 720 };
  const viewport = {
    width: measuredViewport.width > 0 ? measuredViewport.width : 1280,
    height: measuredViewport.height > 0 ? measuredViewport.height : 720,
  };

  let activeSocket = null;
  let clientConnected = false;
  let finished = false;
  let cdp = null;
  let tunnel = null;
  let initialUrl = page.url();
  let completionSent = false;
  let lastFrameData = null;
  let viewportChanged = false;
  let emulationApplied = false;
  let activeViewport = { width: viewport.width, height: viewport.height };
  let lastFrameViewport = null;
  const waiters = new Set();
  const capturedStore = new CapturedCredentialStore();
  const releasePassword = watchPassword(() => capturedStore.peekRaw()?.password);
  const canSaveToBitwarden = Boolean(credentialSave?.enabled && typeof credentialSave?.saveFn === 'function');
  let confirmedSave = null;
  let denial = null;
  let markClosed;
  const closed = new Promise((resolve) => {
    markClosed = resolve;
  });

  const waitBrief = (ms = 40) => new Promise((r) => setTimeout(r, ms));

  const buildOfferForUi = () => {
    if (!canSaveToBitwarden) return { visible: false };
    const entries = typeof credentialSave?.loadEntriesFn === 'function' ? credentialSave.loadEntriesFn() : [];
    const summary = capturedStore.getOfferSummary(entries);
    if (!summary.visible || isSameAsPrefilled(capturedStore.peekRaw(), prefilled)) return { visible: false };
    const hint =
      summary.mode === 'overwrite'
        ? msg.saveBwOverwriteHint(summary.existingName || summary.host)
        : msg.saveBwCreateHint(summary.host);
    return { ...summary, hint: [hint, summary.labels.join('・')].filter(Boolean).join(' / ') };
  };

  const captureCredentialsIfEnabled = async () => {
    if (!canSaveToBitwarden || finished) return;
    const inputs = await readLoginInputsFromPage(page);
    if (inputs && capturedStore.record(inputs)) {
      await pushSaveOffer();
    }
  };

  const pushSaveOffer = async () => {
    if (finished || !capturedStore.hasCredential()) return;
    const offer = (await isLoginComplete(page)) ? buildOfferForUi() : { visible: false };
    sendToClient({ type: 'saveOffer', ...offer });
  };

  const inspectFocusedElement = async () =>
    page
      .evaluate(() => {
        const el = document.activeElement;
        if (!el || el === document.body || el === document.documentElement) {
          return { isInput: false };
        }
        const tag = el.tagName;
        const rawType = (el.getAttribute('type') || 'text').toLowerCase();
        const nonTextTypes = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color']);
        const isInput =
          (tag === 'INPUT' && !nonTextTypes.has(rawType)) ||
          tag === 'TEXTAREA' ||
          Boolean(el.isContentEditable);
        if (!isInput) {
          return { isInput: false };
        }
        const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 40);
        let label = '';
        if (el.labels && el.labels.length > 0) {
          label = clean(el.labels[0].innerText || el.labels[0].textContent);
        }
        if (!label) label = clean(el.getAttribute('aria-label'));
        if (!label) label = clean(el.getAttribute('placeholder'));
        if (!label) {
          const id = el.getAttribute('id');
          if (id) {
            const explicit = document.querySelector(`label[for="${CSS.escape(id)}"]`);
            if (explicit) label = clean(explicit.innerText || explicit.textContent);
          }
        }
        if (!label) {
          const parent = el.parentElement;
          const prevLabel = parent?.previousElementSibling?.tagName === 'LABEL'
            ? parent.previousElementSibling
            : el.previousElementSibling?.tagName === 'LABEL'
              ? el.previousElementSibling
              : parent?.querySelector('label');
          if (prevLabel) label = clean(prevLabel.innerText || prevLabel.textContent);
        }
        if (!label) label = clean(el.getAttribute('name'));
        return {
          isInput: true,
          inputType: tag === 'TEXTAREA' ? 'textarea' : rawType,
          label,
        };
      })
      .catch(() => ({ isInput: false }));

  const ensureFocusAtPoint = async (x, y) => {
    let focus = await inspectFocusedElement();
    if (focus.isInput) return focus;
    const focusedFallback = await page
      .evaluate(({ px, py }) => {
        const hit = document.elementFromPoint(px, py);
        if (!hit) return false;
        const nonTextTypes = new Set(['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'hidden', 'range', 'color']);
        const isEditable = (node) => {
          if (!node || !(node instanceof HTMLElement)) return false;
          if (node.tagName === 'TEXTAREA' || node.isContentEditable) return true;
          if (node.tagName === 'INPUT') {
            return !nonTextTypes.has((node.getAttribute('type') || 'text').toLowerCase());
          }
          return false;
        };
        let target = null;
        if (isEditable(hit)) {
          target = hit;
        } else {
          const lbl = hit.closest('label');
          if (lbl && isEditable(lbl.control)) {
            target = lbl.control;
          } else {
            const container = hit.closest('div, span, p, li, section');
            if (container) {
              const inputs = Array.from(container.querySelectorAll('input, textarea, [contenteditable="true"]')).filter(isEditable);
              if (inputs.length === 1) {
                const r = inputs[0].getBoundingClientRect();
                if (px >= r.left - 12 && px <= r.right + 12 && py >= r.top - 12 && py <= r.bottom + 12) {
                  target = inputs[0];
                }
              }
            }
          }
        }
        if (!target) return false;
        target.focus();
        return document.activeElement === target;
      }, { px: x, py: y })
      .catch(() => false);
    if (focusedFallback) {
      focus = await inspectFocusedElement();
    }
    return focus;
  };

  const notifyWaiters = (outcome) => {
    for (const w of [...waiters]) {
      waiters.delete(w);
      w(outcome);
    }
  };

  const sendToClient = (obj) => {
    if (!activeSocket || activeSocket.destroyed) return;
    try {
      activeSocket.write(encodeWsFrame(0x1, JSON.stringify(obj)));
    } catch {
      // ignore socket write failure
    }
  };

  const checkCompletion = async () => {
    if (finished || completionSent) return;
    const currentUrl = page.url();
    sendToClient({ type: 'meta', url: currentUrl });
    if (!currentUrl || currentUrl === 'about:blank' || currentUrl === initialUrl) return;
    if (isLikelyLoginPath(currentUrl)) return;

    const hasPw = await page
      .evaluate(() =>
        Array.from(document.querySelectorAll('input[type="password"]')).some((el) => {
          const st = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return st.display !== 'none' && st.visibility !== 'hidden' && rect.width > 0;
        }),
      )
      .catch(() => true);

    if (!hasPw) {
      completionSent = true;
      sendToClient({ type: 'meta', url: currentUrl, done: true, message: msg.bannerDone });
    }
  };

  const pushFreshFrame = async () => {
    if (!cdp || finished) return;
    const shot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 82 }).catch(() => null);
    if (shot?.data && !finished) {
      lastFrameData = shot.data;
      sendToClient({ type: 'frame', data: shot.data });
    }
  };

  const onPageLoad = () => {
    void checkCompletion();
    void pushSaveOffer();
    void pushFreshFrame();
  };

  const onFrameNav = () => {
    void pushSaveOffer();
    sendToClient({ type: 'meta', url: page.url() });
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === `/s/${token}`) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
      });
      res.end(buildRemoteUiHtml({ token, reason: shownReason(), lang: uiLang, viewport }));
      return;
    }
    res.writeHead(404, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, no-cache, must-revalidate',
    });
    res.end(`<!doctype html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${escapeHtml(msg.remoteExpiredTitle)}</title></head><body style="font-family:-apple-system,sans-serif;background:#0b1020;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;text-align:center;"><div><h2 style="margin:0 0 8px;">${escapeHtml(msg.remoteExpiredTitle)}</h2><p style="margin:0;color:#94a3b8;font-size:14px;">${escapeHtml(msg.remoteExpiredBody)}</p></div></body></html>`);
  });

  const cleanup = async ({ status, message, saveToBitwarden = false, refusal = null }) => {
    if (finished) return;
    finished = true;
    // Before the first await, so no caller sees a finished session without its refusal.
    if (status === 'denied') {
      denial = { ...refusal, url: page.url() };
      pendingDenial = denial;
      onDeny?.(denial);
    }
    clearTimeout(ttlTimer);
    clearInterval(offerTimer);
    page.off('load', onPageLoad);
    page.off('framenavigated', onFrameNav);
    // Before the AI gets the page back.
    await clearSecretInputs(page);
    if (activeRemoteSession?.token === token) {
      activeRemoteSession = null;
    }

    let bitwardenSave = null;
    if (status === 'completed') {
      if (persistStateFn && storagePath) {
        await persistStateFn(page.context(), storagePath).catch(() => {});
      }
      if (saveToBitwarden && canSaveToBitwarden && confirmedSave) {
        try {
          const saved = await credentialSave.saveFn(confirmedSave);
          bitwardenSave = { ok: true, ...saved };
        } catch (err) {
          bitwardenSave = { ok: false, error: err.message };
          console.error(`[playwright-mcp-dualhead] Failed to save credential to Bitwarden: ${err.message}`);
        }
      }
      recentCompletedRemote = {
        completedAt: Date.now(),
        url: page.url(),
        reason: cleanReason,
        bitwardenSave,
      };
      let closedMessage = msg.remoteCompletedBody;
      if (bitwardenSave?.ok) {
        closedMessage =
          bitwardenSave.action === 'updated'
            ? msg.saveBwSavedUpdated(bitwardenSave.host)
            : msg.saveBwSavedCreated(bitwardenSave.host);
      } else if (bitwardenSave && !bitwardenSave.ok) {
        closedMessage = msg.saveBwSaveFailed(bitwardenSave.error);
      }
      sendToClient({
        type: 'closed',
        title: msg.remoteCompletedTitle,
        message: closedMessage,
      });
    } else if (status === 'denied') {
      sendToClient({
        type: 'closed',
        title: msg.remoteDeniedTitle,
        message: msg.remoteDeniedBody,
      });
    } else if (status === 'timeout') {
      sendToClient({
        type: 'closed',
        title: msg.remoteExpiredTitle,
        message: msg.remoteExpiredBody,
      });
    }
    releasePassword();
    capturedStore.clear();

    if (cdp) {
      await cdp.send('Page.stopScreencast').catch(() => {});
      if (emulationApplied) {
        await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
        emulationApplied = false;
      }
      await cdp.detach().catch(() => {});
    }
    if (viewportChanged && originalViewport && typeof page.setViewportSize === 'function') {
      await page.setViewportSize(originalViewport).catch(() => {});
    }
    if (activeSocket && !activeSocket.destroyed) {
      try {
        activeSocket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
        activeSocket.end();
      } catch {
        activeSocket.destroy();
      }
    }
    await new Promise((r) => {
      const done = () => {
        clearTimeout(forceTimer);
        r();
      };
      const forceTimer = setTimeout(() => {
        server.closeAllConnections?.();
        done();
      }, 300);
      server.close(done);
      server.closeIdleConnections?.();
    });
    if (tunnel) {
      await tunnel.close().catch(() => {});
    }
    markClosed({ status, bitwardenSave });
    notifyWaiters({ status, url: page.url(), shareUrl, reason: cleanReason, message, bitwardenSave });
  };

  server.on('upgrade', (req, socket) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const key = req.headers['sec-websocket-key'];
    if (finished || reqUrl.pathname !== `/ws/${token}` || !key) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = crypto
      .createHash('sha1')
      .update(`${key}${WS_MAGIC_GUID}`)
      .digest('base64');

    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'),
    );

    if (activeSocket && !activeSocket.destroyed) {
      socket.write(encodeWsFrame(0x8, Buffer.from([0x0f, 0xa1]))); // custom close 4001: session already claimed
      socket.destroy();
      return;
    }

    activeSocket = socket;
    const firstConnection = !clientConnected;
    clientConnected = true;

    if (firstConnection) {
      notifyWaiters({ status: 'remote_active', url: page.url(), shareUrl, reason: cleanReason });
      if (onClientConnect) {
        Promise.resolve(onClientConnect()).catch(() => {});
      }
    }

    sendToClient({ type: 'meta', url: page.url(), done: completionSent, message: completionSent ? msg.bannerDone : undefined });
    void pushSaveOffer();
    if (lastFrameData) {
      sendToClient({ type: 'frame', data: lastFrameData });
    } else if (cdp) {
      void pushFreshFrame();
    }

    let eventQueue = Promise.resolve();
    const handleWsFrame = async ({ opcode, payload }) => {
      if (finished) return;
      if (opcode === 0x8) {
        if (activeSocket === socket) activeSocket = null;
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        socket.write(encodeWsFrame(0x0a, payload));
        return;
      }
      if (opcode !== 0x1) return;

      let ev;
      try {
        ev = JSON.parse(payload.toString('utf8'));
      } catch {
        return;
      }

      // Before the event can reveal a password field as plain text.
      if (ev.type === 'click' || ev.type === 'key') await markSecretInputs(page);

      const vp = emulationApplied
        ? activeViewport
        : lastFrameViewport || page.viewportSize() || activeViewport;
      if (ev.type === 'click') {
        await captureCredentialsIfEnabled();
        const pt = scaleNormalizedPoint(ev.x, ev.y, vp.width, vp.height);
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: pt.x,
          y: pt.y,
        }).catch(() => {});
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: pt.x,
          y: pt.y,
          button: 'left',
          clickCount: 1,
        }).catch(() => {});
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: pt.x,
          y: pt.y,
          button: 'left',
          clickCount: 1,
        }).catch(() => {});
        await waitBrief(40);
        const focus = await ensureFocusAtPoint(pt.x, pt.y);
        sendToClient({ type: 'focus', ...focus });
        await pushFreshFrame();
      } else if (ev.type === 'wheel') {
        const pt = scaleNormalizedPoint(ev.x, ev.y, vp.width, vp.height);
        await cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: pt.x,
          y: pt.y,
          deltaX: Number(ev.deltaX) || 0,
          deltaY: Number(ev.deltaY) || 0,
        }).catch(() => {});
      } else if (ev.type === 'insertText' && typeof ev.text === 'string' && ev.text) {
        await cdp.send('Input.insertText', { text: ev.text }).catch(() => {});
        await waitBrief(40);
        await captureCredentialsIfEnabled();
        await pushFreshFrame();
      } else if (ev.type === 'key' && KEY_CODES[ev.key]) {
        if (ev.key === 'Enter') {
          await captureCredentialsIfEnabled();
        }
        const def = KEY_CODES[ev.key];
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...def }).catch(() => {});
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...def }).catch(() => {});
        await waitBrief(40);
        const focus = await inspectFocusedElement();
        sendToClient({ type: 'focus', ...focus });
        await captureCredentialsIfEnabled();
        await pushFreshFrame();
      } else if (ev.type === 'viewport') {
        if (ev.mode === 'desktop') {
          if (emulationApplied && cdp) {
            await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
            emulationApplied = false;
          }
          if (viewportChanged && originalViewport && typeof page.setViewportSize === 'function') {
            await page.setViewportSize(originalViewport).catch(() => {});
            viewportChanged = false;
          }
          activeViewport = originalViewport || viewport;
          lastFrameViewport = null;
          if (cdp) {
            await cdp.send('Page.stopScreencast').catch(() => {});
            await cdp
              .send('Page.startScreencast', {
                format: 'jpeg',
                quality: 82,
                maxWidth: Math.min(1600, Math.max(activeViewport.width, 1280)),
                maxHeight: Math.min(1600, Math.max(activeViewport.height, 900)),
              })
              .catch(() => {});
            await waitBrief(50);
            await pushFreshFrame();
          }
        } else {
          const w = Math.min(640, Math.max(320, Math.round(Number(ev.width) || 390)));
          const h = Math.min(900, Math.max(420, Math.round(Number(ev.height) || 600)));
          const nextVp = { width: w, height: h };
          const alreadySame =
            emulationApplied && activeViewport.width === nextVp.width && activeViewport.height === nextVp.height;
          if (!alreadySame && cdp) {
            let appliedViaEmulation = false;
            try {
              await cdp.send('Emulation.setDeviceMetricsOverride', {
                width: nextVp.width,
                height: nextVp.height,
                deviceScaleFactor: 1,
                mobile: true,
              });
              appliedViaEmulation = true;
            } catch {
              appliedViaEmulation = false;
            }
            if (appliedViaEmulation) {
              emulationApplied = true;
              activeViewport = nextVp;
              lastFrameViewport = nextVp;
            } else if (typeof page.setViewportSize === 'function') {
              await page.setViewportSize(nextVp).catch(() => {});
              viewportChanged =
                !originalViewport ||
                nextVp.width !== originalViewport.width ||
                nextVp.height !== originalViewport.height;
              activeViewport = page.viewportSize() || nextVp;
              lastFrameViewport = null;
            }
            await cdp.send('Page.stopScreencast').catch(() => {});
            await cdp
              .send('Page.startScreencast', {
                format: 'jpeg',
                quality: 82,
                maxWidth: Math.min(1600, Math.max(nextVp.width, 800)),
                maxHeight: Math.min(1600, Math.max(nextVp.height, 900)),
              })
              .catch(() => {});
            await waitBrief(60);
            await pushFreshFrame();
          }
        }
      } else if (ev.type === 'lang') {
        if (!LANGS.includes(ev.lang) || ev.lang === uiLang) return;
        uiLang = ev.lang;
        msg = getMessages(uiLang);
        onLangChange?.(uiLang);
        sendToClient({ type: 'i18n', strings: uiStrings(uiLang, shownReason()) });
        if (completionSent) sendToClient({ type: 'meta', url: page.url(), done: true, message: msg.bannerDone });
        await pushSaveOffer();
      } else if (ev.type === 'reload') {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
        sendToClient({ type: 'meta', url: page.url() });
        await pushFreshFrame();
      } else if (ev.type === 'previewSave') {
        if (!canSaveToBitwarden || !capturedStore.hasCredential()) return;
        try {
          const prepared = await prepareSave({
            saveFn: credentialSave.saveFn,
            raw: capturedStore.peekRaw(),
            offer: buildOfferForUi(),
            msg,
          });
          confirmedSave = prepared.payload;
          sendToClient({ type: 'savePreview', ...prepared.preview });
        } catch (err) {
          confirmedSave = null;
          sendToClient({ type: 'savePreview', rows: [], error: msg.previewFailed(err.message) });
        }
      } else if (ev.type === 'finish') {
        // Nothing is saved that was not shown first.
        if (ev.saveToBitwarden && !confirmedSave) return;
        await cleanup({ status: 'completed', saveToBitwarden: Boolean(ev.saveToBitwarden) });
      } else if (ev.type === 'deny') {
        const reason = DENY_REASONS.includes(ev.reason) ? ev.reason : '';
        const note = typeof ev.note === 'string' ? ev.note.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim().slice(0, DENY_NOTE_MAX) : '';
        await cleanup({ status: 'denied', refusal: { reason, note } });
      }
    };

    const decode = createWsFrameDecoder((frame) => {
      eventQueue = eventQueue.then(() => handleWsFrame(frame)).catch(() => {});
    });

    socket.on('data', decode);
    socket.on('close', () => {
      if (activeSocket === socket) activeSocket = null;
    });
    socket.on('error', () => {
      if (activeSocket === socket) activeSocket = null;
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(remotePort, remoteBind, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : remotePort;

  let baseUrl;
  try {
    if (remoteUrl) {
      baseUrl = String(remoteUrl).replace(/\/+$/, '');
    } else if (remoteTunnel === 'cloudflare') {
      tunnel = await openPublicTunnel(actualPort);
      baseUrl = tunnel.url;
    } else {
      const displayHost = remoteBind === '0.0.0.0' ? '127.0.0.1' : remoteBind;
      baseUrl = `http://${displayHost}:${actualPort}`;
    }

    cdp = await page.context().newCDPSession(page);
    cdp.on('Page.screencastFrame', ({ data, sessionId, metadata }) => {
      if (metadata && metadata.deviceWidth > 0 && metadata.deviceHeight > 0) {
        lastFrameViewport = {
          width: Math.round(metadata.deviceWidth),
          height: Math.round(metadata.deviceHeight),
        };
      }
      lastFrameData = data;
      sendToClient({ type: 'frame', data });
      void cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    });
    await cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: 80,
      maxWidth: viewport.width,
      maxHeight: viewport.height,
    });
    const initialShot = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }).catch(() => null);
    if (initialShot?.data) {
      lastFrameData = initialShot.data;
    }
  } catch (err) {
    await new Promise((r) => server.close(r));
    if (tunnel) await tunnel.close().catch(() => {});
    if (cdp) await cdp.detach().catch(() => {});
    throw err;
  }

  await markSecretInputs(page);
  page.on('load', onPageLoad);
  page.on('framenavigated', onFrameNav);
  const offerTimer = setInterval(() => {
    void pushSaveOffer();
  }, 1500);

  const shareUrl = `${baseUrl}/s/${token}`;
  const expiresAt = Date.now() + effectiveTtl * 1000;
  const ttlTimer = setTimeout(() => {
    void cleanup({ status: 'timeout', message: 'Remote handoff session expired.' });
  }, effectiveTtl * 1000);

  if (notifyWebhook) {
    void sendWebhookNotification(notifyWebhook, {
      title: msg.remoteTitle,
      message: `${shownReason()}\n${shareUrl}`,
      url: shareUrl,
      reason: shownReason(),
    }).catch((err) => {
      console.error(`[playwright-mcp-dualhead] Webhook notification failed: ${err.message}`);
    });
  }

  const waitForProgress = (seconds) => {
    // Not before the page is cleared and anything confirmed is saved.
    if (finished) {
      return closed.then(({ status, bitwardenSave }) => ({ status: status === 'denied' ? 'denied' : 'completed', url: page.url(), shareUrl, reason: cleanReason, bitwardenSave }));
    }
    if (clientConnected) {
      return Promise.resolve({ status: 'remote_active', url: page.url(), shareUrl, reason: cleanReason });
    }
    return new Promise((resolve) => {
      const remainingTtlSeconds = Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
      const timer = setTimeout(() => {
        waiters.delete(onEvent);
        resolve({
          status: clientConnected ? 'remote_active' : 'remote_pending',
          url: page.url(),
          shareUrl,
          reason: cleanReason,
          remainingTtlSeconds: Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000)),
        });
      }, Math.min(seconds, remainingTtlSeconds) * 1000);

      const onEvent = (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      waiters.add(onEvent);
    });
  };

  const handle = {
    shareUrl,
    token,
    get isConnected() {
      return clientConnected;
    },
    get isFinished() {
      return finished;
    },
    get denial() {
      return denial;
    },
    get remainingTtlSeconds() {
      return Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
    },
    waitForProgress,
    cancel: () => cleanup({ status: 'cancelled', message: 'Cancelled in favor of local handoff.' }),
  };

  activeRemoteSession = { token, handle };
  return handle;
}
