import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { isAllowedLoginUrl } from './auto-login.mjs';
import { CapturedCredentialStore } from './credential-capture.mjs';
import { watchPassword } from './redact.mjs';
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
 * Snapshot cookies and the localStorage of currently open pages without opening
 * new ones. context.storageState() opens a temporary page for every visited
 * origin that no tab is showing, which is visible as a flashing tab in headed
 * windows, so it must not be polled.
 */
export async function captureLiveState(context, previousState) {
  const cookies = await context.cookies();
  const originMap = new Map((previousState?.origins || []).map((o) => [o.origin, o]));
  for (const page of context.pages()) {
    const snapshot = await page
      .evaluate(() => ({
        origin: window.location.origin,
        localStorage: Object.entries(window.localStorage).map(([name, value]) => ({ name, value })),
      }))
      .catch(() => null);
    if (snapshot && snapshot.origin !== 'null' && snapshot.localStorage.length > 0) {
      originMap.set(snapshot.origin, snapshot);
    }
  }
  return { cookies, origins: [...originMap.values()] };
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

/**
 * True once the page has moved past the login screen. Saving is only offered
 * then, so a password that was never accepted is not stored.
 */
export async function isLoginComplete(page) {
  const url = page?.url();
  if (!url || url === 'about:blank') return false;
  // Path only: apps served from hosts such as sso.* or auth.* stay usable, and a
  // login form there is still caught by the password-field check below.
  if (isLikelyLoginPath(new URL(new URL(url).pathname, 'https://path.invalid').href)) return false;
  const result = await page
    .evaluate(
      () =>
        document.readyState !== 'loading' &&
        !Array.from(document.querySelectorAll('input')).some((el) => {
          if (el.type !== 'password' && !el.__mcpWasPassword) return false;
          const rect = el.getBoundingClientRect();
          return el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && rect.width > 0;
        }),
    )
    .catch(() => false);
  return result === true;
}

export function buildOverlayInitScript() {
  return ({ initialMsg, buttonLabel, buttonSaving, saveBwCreateBtn, saveBwOverwriteBtn, saveBwSavingBtn }) => {
    const HOST_ID = '__mcp_dualhead_banner__';
    let currentStatus = 'pending';
    let currentMessage = initialMsg;
    let currentOffer = { visible: false };
    let activityReported = false;
    let lastReportedKey = '';

    const otpRe =
      /(^|[^a-z0-9])(otp|totp|2fa|mfa|one[-_\s]?time|auth[-_\s]?code|verification[-_\s]?code|security[-_\s]?code|sms[-_\s]?code)(?=$|[^a-z0-9])/i;

    const isVisibleInput = (el) => {
      if (!el || el.disabled) return false;
      const st = window.getComputedStyle(el);
      const r = el.getBoundingClientRect();
      return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    };

    const metaOf = (el) =>
      `${el.getAttribute('name') || ''} ${el.getAttribute('id') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`;

    const isOtpInput = (el) => {
      const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
      if (ac.includes('one-time-code')) return true;
      return otpRe.test(metaOf(el));
    };

    // Remember password inputs so a "show password" toggle (type=text) is still read.
    const markPasswordInputs = () => {
      for (const el of document.querySelectorAll('input[type="password"]')) el.__mcpWasPassword = true;
    };

    const reportCapturedInputs = () => {
      if (typeof window.__mcpReportCapturedCredential !== 'function') return;
      try {
        const pwInputs = Array.from(document.querySelectorAll('input')).filter(
          (el) => (el.type === 'password' || el.__mcpWasPassword) && isVisibleInput(el) && !isOtpInput(el),
        );
        const filledPw = pwInputs.find((el) => el.value && el.value.length > 0) || null;
        const scope = filledPw?.form || pwInputs[0]?.form || document;
        const userSelectors = [
          'input[autocomplete="username"]',
          'input[autocomplete="email"]',
          'input[type="email"]',
          'input[type="text"]',
          'input:not([type])',
        ];
        const candidates = [];
        for (const sel of userSelectors) {
          for (const el of scope.querySelectorAll(sel)) {
            if (!candidates.includes(el) && !el.__mcpWasPassword && isVisibleInput(el) && !isOtpInput(el) && el.value && el.value.trim()) {
              candidates.push(el);
            }
          }
        }
        const userHintRe = /(mail|email|user|login|account|id)/i;
        const pickedUser =
          candidates.find(
            (el) => el.type === 'email' || /username|email/i.test(el.getAttribute('autocomplete') || ''),
          ) ||
          candidates.find((el) => userHintRe.test(metaOf(el))) ||
          (filledPw ? candidates[0] : null);

        const username = pickedUser ? pickedUser.value.trim() : '';
        const password = filledPw ? filledPw.value : '';
        if (!username && !password) return;
        const key = `${window.location.href}\0${username}\0${password}`;
        if (key === lastReportedKey) return;
        lastReportedKey = key;
        void window
          .__mcpReportCapturedCredential({
            url: window.location.href,
            title: document.title || '',
            username,
            password,
          })
          .catch(() => {});
      } catch {
        // ignore DOM read errors
      }
    };

    const reportActivity = (e) => {
      markPasswordInputs();
      if (e && e.isTrusted && !activityReported) {
        activityReported = true;
        if (typeof window.__mcpReportUserActivity === 'function') {
          void window.__mcpReportUserActivity().catch(() => {});
        }
      }
      if (e && (e.type === 'input' || e.type === 'change' || e.type === 'submit')) {
        reportCapturedInputs();
      }
    };

    for (const evt of ['pointerdown', 'keydown', 'input', 'change', 'submit']) {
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
              display:flex;align-items:center;flex-wrap:wrap;gap:8px;
              padding:8px 12px;border-radius:10px;
              background:#18181b;color:#fafafa;
              border:1px solid rgba(255,255,255,0.18);
              box-shadow:0 8px 24px rgba(0,0,0,0.35);
              font-size:12px;line-height:1.4;
              max-width:540px;
            }
            .bar.done {
              background:#064e3b;border-color:#10b981;
            }
            .msg { flex:1 1 200px; }
            .actions { display:flex;align-items:center;gap:6px;flex-wrap:wrap; }
            button {
              border:none;border-radius:6px;padding:5px 10px;
              background:#3b82f6;color:#fff;font-size:12px;font-weight:600;
              cursor:pointer;white-space:nowrap;
            }
            .bar.done button.done-btn { background:#10b981;color:#052e16; }
            button.save-bw { background:#0284c7;color:#fff;display:none; }
            button.save-bw.show { display:inline-block; }
            button.save-bw.warn {
              background:#d97706;color:#fff;border:1px solid #fbbf24;
            }
            button:hover { filter:brightness(1.1); }
            button:disabled { opacity:0.6;cursor:default; }
          </style>
          <div class="bar">
            <span class="msg"></span>
            <div class="actions">
              <button id="save-bw-btn" class="save-bw" type="button"></button>
              <button id="done-btn" class="done-btn" type="button"></button>
            </div>
          </div>
        `;
        const doneBtn = shadow.getElementById('done-btn');
        const saveBwBtn = shadow.getElementById('save-bw-btn');
        doneBtn.textContent = buttonLabel;
        const finishWith = async (saveToBitwarden) => {
          doneBtn.disabled = true;
          saveBwBtn.disabled = true;
          if (saveToBitwarden) {
            saveBwBtn.textContent = saveBwSavingBtn;
          } else {
            doneBtn.textContent = buttonSaving;
          }
          try {
            if (typeof window.__mcpFinishHandoff === 'function') {
              await window.__mcpFinishHandoff({ saveToBitwarden });
            }
          } catch {
            doneBtn.disabled = false;
            saveBwBtn.disabled = false;
            doneBtn.textContent = buttonLabel;
            render();
          }
        };
        doneBtn.addEventListener('click', () => void finishWith(false));
        saveBwBtn.addEventListener('click', () => void finishWith(true));
        document.documentElement.appendChild(host);
      }
      const bar = host.shadowRoot.querySelector('.bar');
      const msgEl = host.shadowRoot.querySelector('.msg');
      const saveBwBtn = host.shadowRoot.getElementById('save-bw-btn');
      bar.className = currentStatus === 'done' ? 'bar done' : 'bar';
      msgEl.textContent = currentMessage;
      if (saveBwBtn && !saveBwBtn.disabled) {
        if (currentOffer && currentOffer.visible) {
          const isWarn = currentOffer.mode === 'overwrite';
          saveBwBtn.className = isWarn ? 'save-bw show warn' : 'save-bw show';
          saveBwBtn.textContent = isWarn ? saveBwOverwriteBtn : saveBwCreateBtn;
          saveBwBtn.title = currentOffer.hint || '';
        } else {
          saveBwBtn.className = 'save-bw';
          saveBwBtn.textContent = '';
          saveBwBtn.title = '';
        }
      }
    }

    window.__mcpSetDualheadBanner = (status, message) => {
      currentStatus = status;
      currentMessage = message;
      render();
    };

    window.__mcpSetSaveOffer = (offer) => {
      currentOffer = offer || { visible: false };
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
  credentialSave = null,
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
    saveBwCreateBtn: msg.saveBwCreateBtn,
    saveBwOverwriteBtn: msg.saveBwOverwriteBtn,
    saveBwSavingBtn: msg.saveBwSavingBtn,
  });

  let latestState = existingState || { cookies: [], origins: [] };
  let completionNotified = false;
  let finishing = false;
  let sawInitialLoad = false;
  let initialUrl = url;
  let baselineCookieCount = (existingState?.cookies || []).length;
  let userInteracted = false;
  const activityListeners = new Set();
  const capturedStore = new CapturedCredentialStore();
  const releasePassword = watchPassword(() => capturedStore.peekRaw()?.password);
  const canSaveToBitwarden = Boolean(credentialSave?.enabled && typeof credentialSave?.saveFn === 'function');

  const buildOfferForUi = () => {
    if (!canSaveToBitwarden) return { visible: false };
    const entries = typeof credentialSave?.loadEntriesFn === 'function' ? credentialSave.loadEntriesFn() : [];
    const summary = capturedStore.getOfferSummary(entries);
    if (!summary.visible) return { visible: false };
    const hint =
      summary.mode === 'overwrite'
        ? msg.saveBwOverwriteHint(summary.existingName || summary.host)
        : msg.saveBwCreateHint(summary.host);
    return { ...summary, hint };
  };

  const pushOfferToPage = async (targetPage) => {
    if (!canSaveToBitwarden || !targetPage || finishing) return;
    const offer = (await isLoginComplete(targetPage)) ? buildOfferForUi() : { visible: false };
    await targetPage.evaluate((o) => window.__mcpSetSaveOffer?.(o), offer).catch(() => {});
  };

  const notifyWaiters = (outcome) => {
    for (const fn of [...activityListeners]) {
      activityListeners.delete(fn);
      fn(outcome);
    }
  };

  const captureState = async () => {
    try {
      latestState = await captureLiveState(context, latestState);
    } catch {
      // context already closing/closed
    }
  };

  // Includes origins no tab is showing (e.g. login iframes). Only call right
  // before closing the window: it may briefly open a temporary tab.
  const captureFullState = async () => {
    try {
      const full = await context.storageState();
      latestState = { cookies: full.cookies, origins: mergeStorageStates(latestState, full).origins };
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

  const finishSession = async ({ save = true, saveToBitwarden = false, statusOverride } = {}) => {
    if (finishing) return;
    finishing = true;
    clearInterval(pollTimer);
    clearTimeout(timeoutTimer);
    let bitwardenSave = null;
    if (save) {
      await captureFullState();
      await persistAndSync();
      if (saveToBitwarden && canSaveToBitwarden && capturedStore.hasCredential()) {
        const raw = capturedStore.peekRaw();
        const offer = buildOfferForUi();
        try {
          const saved = await credentialSave.saveFn({
            url: raw.url,
            title: raw.title,
            username: raw.username,
            password: raw.password,
            existingItemId: offer.mode === 'overwrite' ? offer.existingItemId : null,
          });
          bitwardenSave = { ok: true, ...saved };
        } catch (err) {
          bitwardenSave = { ok: false, error: err.message };
          console.error(`[playwright-mcp-dualhead] Failed to save credential to Bitwarden: ${err.message}`);
        }
      }
    }
    releasePassword();
    capturedStore.clear();
    activeSession = null;
    notifyWaiters({ status: statusOverride || (save ? 'completed' : 'timeout'), url, bitwardenSave });
    await browser.close().catch(() => {});
  };

  if (typeof registerCancel === 'function') {
    registerCancel(() => finishSession({ save: false, statusOverride: 'cancelled_by_remote' }));
  }

  await context.exposeBinding('__mcpFinishHandoff', async (_source, opts = {}) => {
    const first = !userInteracted;
    userInteracted = true;
    if (first && typeof onUserActivity === 'function') {
      await Promise.resolve(onUserActivity()).catch(() => {});
    }
    await finishSession({ save: true, saveToBitwarden: Boolean(opts?.saveToBitwarden) });
  });

  await context.exposeBinding('__mcpReportCapturedCredential', async (source, payload) => {
    if (!canSaveToBitwarden || finishing) return;
    if (capturedStore.record(payload)) {
      await pushOfferToPage(source?.page || page);
    }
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
    void pushOfferToPage(page);
  });
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) {
      void captureState();
      void pushOfferToPage(page);
    }
  });

  browser.on('disconnected', () => {
    if (!finishing) {
      finishing = true;
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      releasePassword();
      capturedStore.clear();
      activeSession = null;
      void persistAndSync().finally(() => {
        notifyWaiters({ status: 'completed', url });
      });
    }
  });

  const pollTimer = setInterval(() => {
    void captureState();
    // Single-page apps can finish logging in without a load event.
    void pushOfferToPage(page);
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
