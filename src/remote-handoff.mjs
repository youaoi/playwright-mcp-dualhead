import crypto from 'node:crypto';
import http from 'node:http';
import { isLikelyLoginPath } from './handoff.mjs';
import { getMessages } from './i18n.mjs';
import { openPublicTunnel, sendWebhookNotification } from './remote-tunnel.mjs';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_REMOTE_TTL_SECONDS = 300;
const MIN_REMOTE_TTL_SECONDS = 60;
const MAX_REMOTE_TTL_SECONDS = 900;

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

function buildRemoteUiHtml({ token, reason, lang, viewport }) {
  const msg = getMessages(lang);

  return `<!doctype html>
<html lang="${lang === 'ja' ? 'ja' : 'en'}" class="notranslate" translate="no">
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
  .btn.sec { background: #1f2937; color: #e2e8f0; border: 1px solid #374151; }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .url-strip {
    padding: 4px 10px; background: #0f172a; border-bottom: 1px solid #1e293b;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: #94a3b8;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .stage {
    flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center;
    padding: 4px; background: #05080f; overflow: auto;
  }
  canvas {
    max-width: 100%; max-height: 100%; width: auto; height: auto;
    border-radius: 8px; border: 1px solid #1f2937; background: #fff;
    touch-action: none; cursor: pointer;
  }
  .controls {
    display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 10px;
    background: #111827; border-top: 1px solid #1f2937;
    padding-bottom: max(8px, env(safe-area-inset-bottom));
  }
  .text-form { display: flex; flex: 1 1 180px; min-width: 0; gap: 6px; }
  .text-input {
    flex: 1; min-width: 0; padding: 8px 10px; border-radius: 8px;
    border: 1px solid #334155; background: #0b1020; color: #f8fafc; font-size: 16px;
  }
  .status-overlay {
    position: fixed; inset: 0; display: none; align-items: center; justify-content: center;
    background: rgba(5, 8, 15, 0.85); text-align: center; padding: 24px; z-index: 20;
  }
  .status-overlay.show { display: flex; }
  .status-card {
    background: #111827; border: 1px solid #1f2937; border-radius: 14px; padding: 22px; max-width: 380px;
  }
</style>
</head>
<body>
  <div class="app">
    <div id="topbar" class="bar">
      <span id="status-msg" class="bar-text">${escapeHtml(msg.remoteBannerPending(reason))}</span>
      <button id="done-btn" class="btn">${escapeHtml(msg.buttonLabel)}</button>
    </div>
    <div id="url-bar" class="url-strip">Loading...</div>
    <div id="stage" class="stage">
      <canvas id="screen" width="${viewport.width}" height="${viewport.height}"></canvas>
    </div>
    <div class="controls">
      <form id="text-form" class="text-form">
        <input id="text-input" class="text-input" type="text" autocomplete="off" placeholder="${escapeHtml(msg.remoteInputPlaceholder)}" />
        <button class="btn" type="submit">${escapeHtml(msg.remoteSendText)}</button>
      </form>
      <button id="enter-btn" class="btn sec" type="button">Enter</button>
      <button id="bksp-btn" class="btn sec" type="button">⌫</button>
      <button id="reload-btn" class="btn sec" type="button">↻</button>
      <button id="view-btn" class="btn sec" type="button">${escapeHtml(msg.remoteViewDesktop)}</button>
    </div>
  </div>
  <div id="overlay" class="status-overlay">
    <div class="status-card">
      <h3 id="overlay-title" style="margin:0 0 8px;">${escapeHtml(msg.remoteCompletedTitle)}</h3>
      <p id="overlay-sub" style="margin:0;color:#94a3b8;font-size:13px;">${escapeHtml(msg.remoteCompletedBody)}</p>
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
      const doneBtn = document.getElementById('done-btn');
      const textForm = document.getElementById('text-form');
      const textInput = document.getElementById('text-input');
      const viewBtn = document.getElementById('view-btn');
      const overlay = document.getElementById('overlay');
      const overlayTitle = document.getElementById('overlay-title');
      const overlaySub = document.getElementById('overlay-sub');

      let lastTouchY = null;
      let moved = false;
      let viewMode = 'auto';
      let resizeTimer = null;

      const send = (obj) => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify(obj));
        }
      };

      const sendViewport = () => {
        const r = stage.getBoundingClientRect();
        const w = Math.max(320, Math.round(r.width - 8));
        const h = Math.max(420, Math.round(r.height - 8));
        const useDesktop = viewMode === 'desktop' || (viewMode === 'auto' && w >= 720);
        viewBtn.textContent = useDesktop
          ? ${JSON.stringify(msg.remoteViewMobile)}
          : ${JSON.stringify(msg.remoteViewDesktop)};
        if (useDesktop) {
          send({ type: 'viewport', mode: 'desktop' });
        } else {
          send({ type: 'viewport', mode: 'mobile', width: w, height: h });
        }
      };

      ws.onopen = () => {
        sendViewport();
      };

      window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (viewMode !== 'desktop') sendViewport();
        }, 200);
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
        } else if (msg.type === 'meta') {
          if (msg.url) urlBar.textContent = msg.url;
          if (msg.done) {
            topbar.className = 'bar done';
            doneBtn.className = 'btn done-btn';
            if (msg.message) statusMsg.textContent = msg.message;
          }
        } else if (msg.type === 'closed') {
          overlayTitle.textContent = msg.title || overlayTitle.textContent;
          overlaySub.textContent = msg.message || overlaySub.textContent;
          overlay.classList.add('show');
        }
      };

      ws.onclose = (ev) => {
        if (ev.code === 4001) {
          overlayTitle.textContent = ${JSON.stringify(msg.remoteBusyTitle)};
          overlaySub.textContent = ${JSON.stringify(msg.remoteBusyBody)};
          overlay.classList.add('show');
        }
      };

      canvas.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch') {
          lastTouchY = e.clientY;
          moved = false;
        } else {
          const pt = normPoint(e.clientX, e.clientY);
          send({ type: 'click', x: pt.x, y: pt.y });
        }
      });

      canvas.addEventListener('pointermove', (e) => {
        if (e.pointerType === 'touch' && lastTouchY !== null) {
          const dy = lastTouchY - e.clientY;
          if (Math.abs(dy) > 8) {
            moved = true;
            lastTouchY = e.clientY;
            const pt = normPoint(e.clientX, e.clientY);
            send({ type: 'wheel', x: pt.x, y: pt.y, deltaY: dy * 2 });
          }
        }
      });

      canvas.addEventListener('pointerup', (e) => {
        if (e.pointerType === 'touch') {
          if (!moved) {
            const pt = normPoint(e.clientX, e.clientY);
            send({ type: 'click', x: pt.x, y: pt.y });
          }
          lastTouchY = null;
        }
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

      document.getElementById('enter-btn').addEventListener('click', () => send({ type: 'key', key: 'Enter' }));
      document.getElementById('bksp-btn').addEventListener('click', () => send({ type: 'key', key: 'Backspace' }));
      document.getElementById('reload-btn').addEventListener('click', () => send({ type: 'reload' }));
      viewBtn.addEventListener('click', () => {
        const currentlyDesktop = viewBtn.textContent === ${JSON.stringify(msg.remoteViewMobile)};
        viewMode = currentlyDesktop ? 'mobile' : 'desktop';
        sendViewport();
      });
      doneBtn.addEventListener('click', () => {
        doneBtn.disabled = true;
        doneBtn.textContent = ${JSON.stringify(msg.buttonSaving)};
        send({ type: 'finish' });
      });
    })();
  </script>
</body>
</html>`;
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
  onClientConnect,
}) {
  if (!page) {
    throw new Error('No active Playwright page is available for remote handoff.');
  }

  if (activeRemoteSession) {
    return activeRemoteSession.handle;
  }

  const msg = getMessages(lang);
  const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : msg.defaultHandoffReason;
  const effectiveTtl = clampRemoteTtlSeconds(ttlSeconds);
  const token = crypto.randomBytes(24).toString('base64url');
  const originalViewport = typeof page.viewportSize === 'function' ? page.viewportSize() : null;
  const viewport = originalViewport || { width: 1280, height: 720 };

  let activeSocket = null;
  let clientConnected = false;
  let finished = false;
  let cdp = null;
  let tunnel = null;
  let initialUrl = page.url();
  let completionSent = false;
  let lastFrameData = null;
  let viewportChanged = false;
  const waiters = new Set();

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
    void pushFreshFrame();
  };

  const onFrameNav = () => {
    sendToClient({ type: 'meta', url: page.url() });
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && reqUrl.pathname === `/s/${token}`) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store, no-cache, must-revalidate',
      });
      res.end(buildRemoteUiHtml({ token, reason: cleanReason, lang, viewport }));
      return;
    }
    res.writeHead(404, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store, no-cache, must-revalidate',
    });
    res.end(`<!doctype html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /><title>${escapeHtml(msg.remoteExpiredTitle)}</title></head><body style="font-family:-apple-system,sans-serif;background:#0b1020;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;text-align:center;"><div><h2 style="margin:0 0 8px;">${escapeHtml(msg.remoteExpiredTitle)}</h2><p style="margin:0;color:#94a3b8;font-size:14px;">${escapeHtml(msg.remoteExpiredBody)}</p></div></body></html>`);
  });

  const cleanup = async ({ status, message }) => {
    if (finished) return;
    finished = true;
    clearTimeout(ttlTimer);
    page.off('load', onPageLoad);
    page.off('framenavigated', onFrameNav);
    if (activeRemoteSession?.token === token) {
      activeRemoteSession = null;
    }

    if (status === 'completed') {
      recentCompletedRemote = { completedAt: Date.now(), url: page.url(), reason: cleanReason };
      if (persistStateFn && storagePath) {
        await persistStateFn(page.context(), storagePath).catch(() => {});
      }
      sendToClient({
        type: 'closed',
        title: msg.remoteCompletedTitle,
        message: msg.remoteCompletedBody,
      });
    } else if (status === 'timeout') {
      sendToClient({
        type: 'closed',
        title: msg.remoteExpiredTitle,
        message: msg.remoteExpiredBody,
      });
    }

    if (cdp) {
      await cdp.send('Page.stopScreencast').catch(() => {});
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
    await new Promise((r) => server.close(r));
    if (tunnel) {
      await tunnel.close().catch(() => {});
    }
    notifyWaiters({ status, url: page.url(), shareUrl, reason: cleanReason, message });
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
    if (lastFrameData) {
      sendToClient({ type: 'frame', data: lastFrameData });
    } else if (cdp) {
      void pushFreshFrame();
    }

    const decode = createWsFrameDecoder(async ({ opcode, payload }) => {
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

      const vp = page.viewportSize() || viewport;
      if (ev.type === 'click') {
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
      } else if (ev.type === 'key' && KEY_CODES[ev.key]) {
        const def = KEY_CODES[ev.key];
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...def }).catch(() => {});
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...def }).catch(() => {});
      } else if (ev.type === 'viewport') {
        if (typeof page.setViewportSize === 'function') {
          let nextVp;
          if (ev.mode === 'desktop') {
            nextVp = originalViewport || { width: 1280, height: 720 };
          } else {
            const w = Math.min(640, Math.max(320, Math.round(Number(ev.width) || 390)));
            const h = Math.min(900, Math.max(420, Math.round(Number(ev.height) || 600)));
            nextVp = { width: w, height: h };
          }
          const cur = page.viewportSize();
          if (!cur || cur.width !== nextVp.width || cur.height !== nextVp.height) {
            await page.setViewportSize(nextVp).catch(() => {});
            viewportChanged =
              !originalViewport ||
              nextVp.width !== originalViewport.width ||
              nextVp.height !== originalViewport.height;
            if (cdp) {
              await cdp.send('Page.stopScreencast').catch(() => {});
              await cdp
                .send('Page.startScreencast', {
                  format: 'jpeg',
                  quality: 82,
                  maxWidth: Math.min(1600, Math.max(nextVp.width * 2, 1280)),
                  maxHeight: Math.min(1600, Math.max(nextVp.height * 2, 900)),
                })
                .catch(() => {});
              await pushFreshFrame();
            }
          }
        }
      } else if (ev.type === 'reload') {
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
        sendToClient({ type: 'meta', url: page.url() });
        await pushFreshFrame();
      } else if (ev.type === 'finish') {
        await cleanup({ status: 'completed' });
      }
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
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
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

  page.on('load', onPageLoad);
  page.on('framenavigated', onFrameNav);

  const shareUrl = `${baseUrl}/s/${token}`;
  const expiresAt = Date.now() + effectiveTtl * 1000;
  const ttlTimer = setTimeout(() => {
    void cleanup({ status: 'timeout', message: 'Remote handoff session expired.' });
  }, effectiveTtl * 1000);

  if (notifyWebhook) {
    void sendWebhookNotification(notifyWebhook, {
      title: msg.remoteTitle,
      message: `${cleanReason}\n${shareUrl}`,
      url: shareUrl,
      reason: cleanReason,
    }).catch((err) => {
      console.error(`[playwright-mcp-dualhead] Webhook notification failed: ${err.message}`);
    });
  }

  const waitForProgress = (seconds) => {
    if (finished) return Promise.resolve({ status: 'completed', url: page.url(), shareUrl, reason: cleanReason });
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
    get remainingTtlSeconds() {
      return Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
    },
    waitForProgress,
    cancel: () => cleanup({ status: 'cancelled', message: 'Cancelled in favor of local handoff.' }),
  };

  activeRemoteSession = { token, handle };
  return handle;
}
