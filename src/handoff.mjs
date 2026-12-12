import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isAllowedLoginUrl } from './auto-login.mjs';
import { getMessages } from './i18n.mjs';

const require = createRequire(import.meta.url);

const INTERACTIVE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_WAIT_TIMEOUT_SECONDS = 20;
const MIN_WAIT_TIMEOUT_SECONDS = 5;
const MAX_WAIT_TIMEOUT_SECONDS = 45;

const DEFAULT_HANDOFF_VIEWPORT = { width: 960, height: 620 };

let activeSession = null;

function loadChromium() {
  const mcpPkg = require.resolve('@playwright/mcp/package.json');
  const pwCore = createRequire(mcpPkg)('playwright-core');
  return pwCore.chromium;
}

export function clampWaitTimeoutSeconds(rawSeconds) {
  const num = Number(rawSeconds);
  if (!Number.isFinite(num)) return DEFAULT_WAIT_TIMEOUT_SECONDS;
  return Math.min(MAX_WAIT_TIMEOUT_SECONDS, Math.max(MIN_WAIT_TIMEOUT_SECONDS, Math.round(num)));
}

export function parseIoConsoleLocked(plistXml) {
  return /<key>IOConsoleLocked<\/key>\s*<true\/>/i.test(String(plistXml || ''));
}

/**
 * Check whether the host GUI is locked or unavailable for interactive handoff.
 */
export function checkGuiAvailability({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'darwin') {
    return new Promise((resolve) => {
      execFile('ioreg', ['-n', 'Root', '-d1', '-a'], { timeout: 3000 }, (err, stdout) => {
        if (err) {
          resolve({ available: true });
          return;
        }
        if (parseIoConsoleLocked(stdout)) {
          resolve({ available: false, reason: 'Mac screen is currently locked' });
          return;
        }
        resolve({ available: true });
      });
    });
  }

  if (platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
    return Promise.resolve({
      available: false,
      reason: 'No GUI display (DISPLAY or WAYLAND_DISPLAY) is available',
    });
  }

  return Promise.resolve({ available: true });
}

/**
 * Merge newly captured storageState into an existing storageState without
 * losing cookies or origins belonging to other sites.
 */
export function mergeStorageStates(existingState, newState) {
  const existingCookies = Array.isArray(existingState?.cookies) ? existingState.cookies : [];
  const newCookies = Array.isArray(newState?.cookies) ? newState.cookies : [];
  const cookieMap = new Map();
  const cookieKey = (c) => `${c.name}\u0000${c.domain}\u0000${c.path || '/'}`;

  for (const c of existingCookies) {
    if (c?.name && c?.domain) cookieMap.set(cookieKey(c), c);
  }
  for (const c of newCookies) {
    if (c?.name && c?.domain) cookieMap.set(cookieKey(c), c);
  }

  const existingOrigins = Array.isArray(existingState?.origins) ? existingState.origins : [];
  const newOrigins = Array.isArray(newState?.origins) ? newState.origins : [];
  const originMap = new Map();

  for (const o of existingOrigins) {
    if (o?.origin) originMap.set(o.origin, o);
  }
  for (const o of newOrigins) {
    if (o?.origin) originMap.set(o.origin, o);
  }

  return {
    cookies: [...cookieMap.values()],
    origins: [...originMap.values()],
  };
}

function readExistingStorageState(filePath) {
  if (!filePath) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // ignore invalid/missing file
  }
  return null;
}

function writeStorageStateAtomic(filePath, state) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

export async function persistContextStorageState(context, storagePath) {
  if (!context || !storagePath) return null;
  const currentExisting = readExistingStorageState(storagePath);
  const liveState = await context.storageState();
  const merged = mergeStorageStates(currentExisting, liveState);
  writeStorageStateAtomic(storagePath, merged);
  return merged;
}

/**
 * Send an OS desktop notification safely (currently macOS via osascript argv).
 */
export function sendDesktopNotification(title, message, { enabled = true, platform = process.platform } = {}) {
  if (!enabled || platform !== 'darwin') return Promise.resolve();
  return new Promise((resolve) => {
    execFile(
      'osascript',
      [
        '-e',
        'on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run',
        String(title),
        String(message),
      ],
      { timeout: 3000 },
      () => resolve(),
    );
  });
}

export function isLikelyLoginPath(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return /login|signin|sign-in|auth|oauth|sso|session|verify|challenge|checkpoint/i.test(
      `${u.hostname}${u.pathname}`,
    );
  } catch {
    return false;
  }
}

function buildOverlayInitScript() {
  return ({ initialMsg, buttonLabel, buttonSaving }) => {
    const HOST_ID = '__mcp_dualhead_banner__';
    let currentStatus = 'pending';
    let currentMessage = initialMsg;
    let activityReported = false;

    const reportActivity = (e) => {
      if (activityReported || !e || !e.isTrusted) return;
      activityReported = true;
      if (typeof window.__mcpReportUserActivity === 'function') {
        void window.__mcpReportUserActivity().catch(() => {});
      }
    };

    for (const evt of ['pointerdown', 'keydown', 'input', 'change']) {
      window.addEventListener(evt, reportActivity, { capture: true, passive: true });
    }

    function render() {
      if (!document.documentElement) return;
      let host = document.getElementById(HOST_ID);
      if (!host) {
        host = document.createElement('div');
        host.id = HOST_ID;
        host.style.cssText =
          'position:fixed;top:12px;right:12px;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,sans-serif;';
        const shadow = host.attachShadow({ mode: 'open' });
        shadow.innerHTML = `
          <style>
            .bar {
              display:flex;align-items:center;gap:10px;
              padding:8px 12px;border-radius:10px;
              background:#18181b;color:#fafafa;
              border:1px solid rgba(255,255,255,0.18);
              box-shadow:0 8px 24px rgba(0,0,0,0.35);
              font-size:12px;line-height:1.4;
              max-width:460px;
            }
            .bar.done {
              background:#064e3b;border-color:#10b981;
            }
            .msg { flex:1; }
            button {
              border:none;border-radius:6px;padding:5px 10px;
              background:#3b82f6;color:#fff;font-size:12px;font-weight:600;
              cursor:pointer;white-space:nowrap;
            }
            .bar.done button { background:#10b981;color:#052e16; }
            button:hover { filter:brightness(1.1); }
          </style>
          <div class="bar">
            <span class="msg"></span>
            <button type="button"></button>
          </div>
        `;
        const btn = shadow.querySelector('button');
        btn.textContent = buttonLabel;
        btn.addEventListener('click', async () => {
          btn.disabled = true;
          btn.textContent = buttonSaving;
          try {
            if (typeof window.__mcpFinishHandoff === 'function') {
              await window.__mcpFinishHandoff();
            }
          } catch {
            btn.disabled = false;
            btn.textContent = buttonLabel;
          }
        });
        document.documentElement.appendChild(host);
      }
      const bar = host.shadowRoot.querySelector('.bar');
      const msgEl = host.shadowRoot.querySelector('.msg');
      bar.className = currentStatus === 'done' ? 'bar done' : 'bar';
      msgEl.textContent = currentMessage;
    }

    window.__mcpSetDualheadBanner = (status, message) => {
      currentStatus = status;
      currentMessage = message;
      render();
    };

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', render, { once: true });
    } else {
      render();
    }
    setInterval(render, 1500);
  };
}

/**
 * Open a visible GUI browser window for human handoff, carrying over live
 * headless storageState and waiting up to waitTimeoutSeconds for activity.
 */
export async function openHandoffWindow({
  url,
  reason,
  userAgent,
  headlessContext,
  storagePath,
  lang = 'en',
  notify = true,
  waitForActivity = true,
  waitTimeoutSeconds = DEFAULT_WAIT_TIMEOUT_SECONDS,
  viewport = DEFAULT_HANDOFF_VIEWPORT,
  onUserActivity,
  registerCancel,
}) {
  if (!isAllowedLoginUrl(url)) {
    throw new Error(`Only https:// or localhost URLs are allowed (got: ${url}).`);
  }

  const msg = getMessages(lang);
  const cleanReason = typeof reason === 'string' && reason.trim() ? reason.trim() : msg.defaultHandoffReason;
  const bannerMessage = msg.bannerPending(cleanReason);

  if (activeSession) {
    try {
      await activeSession.page.bringToFront();
      await activeSession.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
      await activeSession.page
        .evaluate((text) => window.__mcpSetDualheadBanner?.('pending', text), bannerMessage)
        .catch(() => {});
      return waitForActivity
        ? await activeSession.waitForActivityOrClose(clampWaitTimeoutSeconds(waitTimeoutSeconds))
        : { status: 'opened', alreadyOpen: true, url };
    } catch {
      activeSession = null;
    }
  }

  const chromium = loadChromium();
  const diskState = readExistingStorageState(storagePath);
  const liveState = headlessContext ? await headlessContext.storageState().catch(() => null) : null;
  const existingState = liveState ? mergeStorageStates(diskState, liveState) : diskState;

  const browser = await chromium.launch({ headless: false });
  const context = await browser.newContext({
    ...(userAgent ? { userAgent } : {}),
    ...(existingState ? { storageState: existingState } : {}),
    viewport,
  });

  await context.addInitScript(buildOverlayInitScript(), {
    initialMsg: bannerMessage,
    buttonLabel: msg.buttonLabel,
    buttonSaving: msg.buttonSaving,
  });

  let latestState = existingState || { cookies: [], origins: [] };
  let completionNotified = false;
  let finishing = false;
  let sawInitialLoad = false;
  let initialUrl = url;
  let baselineCookieCount = (existingState?.cookies || []).length;
  let userInteracted = false;
  const activityListeners = new Set();

  const notifyWaiters = (outcome) => {
    for (const fn of [...activityListeners]) {
      activityListeners.delete(fn);
      fn(outcome);
    }
  };

  const captureState = async () => {
    try {
      latestState = await context.storageState();
    } catch {
      // context already closing/closed
    }
  };

  const persistAndSync = async () => {
    try {
      const currentExisting = readExistingStorageState(storagePath);
      const merged = mergeStorageStates(currentExisting, latestState);
      if (storagePath) {
        writeStorageStateAtomic(storagePath, merged);
      }
      if (headlessContext && merged.cookies.length > 0) {
        await headlessContext.addCookies(merged.cookies).catch(() => {});
      }
    } catch (err) {
      console.error(`[playwright-mcp-dualhead] Failed to persist handoff state: ${err.message}`);
    }
  };

  const finishSession = async ({ save = true, statusOverride } = {}) => {
    if (finishing) return;
    finishing = true;
    clearInterval(pollTimer);
    clearTimeout(timeoutTimer);
    if (save) {
      await captureState();
      await persistAndSync();
    }
    activeSession = null;
    notifyWaiters({ status: statusOverride || (save ? 'completed' : 'timeout'), url });
    await browser.close().catch(() => {});
  };

  if (typeof registerCancel === 'function') {
    registerCancel(() => finishSession({ save: false, statusOverride: 'cancelled_by_remote' }));
  }

  await context.exposeBinding('__mcpFinishHandoff', async () => {
    const first = !userInteracted;
    userInteracted = true;
    if (first && typeof onUserActivity === 'function') {
      await Promise.resolve(onUserActivity()).catch(() => {});
    }
    await finishSession({ save: true });
  });

  await context.exposeBinding('__mcpReportUserActivity', async () => {
    if (!userInteracted) {
      userInteracted = true;
      if (typeof onUserActivity === 'function') {
        await Promise.resolve(onUserActivity()).catch(() => {});
      }
      notifyWaiters({ status: 'active', url });
    }
  });

  const page = await context.newPage();

  const waitForActivityOrClose = (seconds) => {
    if (finishing) return Promise.resolve({ status: 'completed', url });
    if (userInteracted) return Promise.resolve({ status: 'active', url });

    return new Promise((resolve) => {
      const timer = setTimeout(async () => {
        activityListeners.delete(onEvent);
        await finishSession({ save: false });
        resolve({ status: 'timeout', url, waitTimeoutSeconds: seconds });
      }, seconds * 1000);

      const onEvent = (outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      activityListeners.add(onEvent);
    });
  };

  activeSession = { browser, context, page, waitForActivityOrClose };

  const checkCompletion = async () => {
    if (finishing) return;
    await captureState();
    if (completionNotified) return;

    const currentUrl = page.url();
    if (!currentUrl || currentUrl === 'about:blank') return;

    if (!sawInitialLoad) {
      sawInitialLoad = true;
      initialUrl = currentUrl;
      baselineCookieCount = (latestState.cookies || []).length;
      return;
    }

    const hasPasswordField = await page
      .evaluate(() =>
        Array.from(document.querySelectorAll('input[type="password"]')).some((el) => {
          const style = window.getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0;
        }),
      )
      .catch(() => true);

    const movedOffLogin = currentUrl !== initialUrl && !isLikelyLoginPath(currentUrl);
    const gainedCookies = (latestState.cookies || []).length > baselineCookieCount;

    if (!hasPasswordField && movedOffLogin && (gainedCookies || isLikelyLoginPath(initialUrl))) {
      completionNotified = true;
      await page
        .evaluate((doneText) => window.__mcpSetDualheadBanner?.('done', doneText), msg.bannerDone)
        .catch(() => {});
      void sendDesktopNotification('Playwright MCP Dualhead', msg.notifyDone, { enabled: notify });
    }
  };

  page.on('load', () => {
    void checkCompletion();
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      void captureState();
    }
  });

  browser.on('disconnected', () => {
    if (!finishing) {
      finishing = true;
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      activeSession = null;
      void persistAndSync().finally(() => {
        notifyWaiters({ status: 'completed', url });
      });
    }
  });

  const pollTimer = setInterval(() => {
    void captureState();
  }, 2000);

  const timeoutTimer = setTimeout(() => {
    void finishSession({ save: true });
  }, INTERACTIVE_TIMEOUT_MS);

  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 }).catch(() => {});
  await page.bringToFront().catch(() => {});
  void sendDesktopNotification('Playwright MCP Dualhead', msg.notifyNeedAction(cleanReason), {
    enabled: notify,
  });

  if (!waitForActivity) {
    return { status: 'opened', alreadyOpen: false, url };
  }
  return waitForActivityOrClose(clampWaitTimeoutSeconds(waitTimeoutSeconds));
}
