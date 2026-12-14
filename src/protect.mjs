/**
 * Keep the AI from reading secrets out of the live browser: what it may run
 * there, what it may photograph, and where a password may be typed. Checks
 * cover every tab, since a tab can read the tab that opened it.
 */
import { settleWithin } from './auto-login.mjs';
import { containsKnownPassword, hasKnownPasswords, isKnownPassword } from './redact.mjs';

const FRAME_WAIT_MS = 2000;
const NAVIGATION_TIMEOUT_MS = 15000;
const TEXT_LIMIT = 200000;

/** Every open tab of the browser the page belongs to. */
function pagesOf(page) {
  if (!page) return [];
  const context = page.context?.();
  const contexts = context?.browser?.()?.contexts() ?? (context ? [context] : []);
  const pages = contexts.flatMap((c) => c.pages());
  return pages.length > 0 ? pages : [page];
}

/**
 * Runs in every frame: the secret inputs, the readable values that may be a
 * password (plain, hidden or shown inputs), and the visible text when asked.
 */
function readInputs(withText) {
  const found = [];
  const walk = (root) => {
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) walk(el.shadowRoot);
      if (el.tagName !== 'INPUT' || !el.value) continue;
      const masked = el.type === 'password' || (window.getComputedStyle(el).webkitTextSecurity || 'none') !== 'none';
      const marked = Boolean(el.__mcpWasPassword) || el.hasAttribute('data-mcp-secret');
      found.push({ secret: masked || marked, shown: !masked && marked, value: masked ? '' : el.value });
    }
  };
  walk(document);
  return { inputs: found, text: withText ? String(document.body?.innerText || '') : '' };
}

async function readAll(page) {
  const withText = hasKnownPasswords();
  const frames = pagesOf(page).flatMap((p) => p.frames());
  const results = await Promise.all(frames.map((frame) => settleWithin(frame.evaluate(readInputs, withText), FRAME_WAIT_MS)));
  return results.filter(Boolean);
}

/**
 * filled: a secret input holds a value, or a known password sits in any input
 * (a hidden field on a confirmation page). shown: a password is readable on
 * screen (a "show password" toggle, or a known password in an input or the text).
 */
export async function secretsOnPage(page) {
  const results = await readAll(page);
  const inputs = results.flatMap((r) => r.inputs);
  const known = (value) => value.length >= 4 && isKnownPassword(value);
  const inText = results.some((r) => r.text && containsKnownPassword(r.text.slice(0, TEXT_LIMIT)));
  return {
    filled: inputs.some((input) => input.secret || known(input.value)),
    shown: inText || inputs.some((input) => input.shown || known(input.value)),
  };
}

/** Whether this process has handled a secret, or a tab holds one. */
export async function secretsInPlay(page) {
  return hasKnownPasswords() || (await secretsOnPage(page)).filled;
}

/**
 * Whether the element a tool call points at is a password input: true, false,
 * or null when it cannot be told (the caller refuses then).
 */
export async function targetIsSecret(page, target) {
  if (!page || typeof target !== 'string' || !target) return null;
  const selector = /^(f\d+)?e\d+$/.test(target) ? `aria-ref=${target}` : target;
  try {
    const result = await settleWithin(
      // Written out in full: a page's CSP may forbid building functions from text.
      page.locator(selector).first().evaluate(
        (el) =>
          el.tagName === 'INPUT' &&
          (el.type === 'password' ||
            (window.getComputedStyle(el).webkitTextSecurity || 'none') !== 'none' ||
            Boolean(el.__mcpWasPassword) ||
            el.hasAttribute('data-mcp-secret')),
        undefined,
        { timeout: 1000 },
      ),
      FRAME_WAIT_MS,
    );
    return typeof result === 'boolean' ? result : null;
  } catch {
    return null;
  }
}

/** Whether keys pressed now would go into a password input. */
export async function focusIsSecret(page) {
  const frames = page?.frames?.() ?? [];
  const results = await Promise.all(
    frames.map((frame) =>
      settleWithin(
        frame.evaluate(() => {
          let el = document.activeElement;
          while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
          return (
            el?.tagName === 'INPUT' &&
            (el.type === 'password' ||
              (window.getComputedStyle(el).webkitTextSecurity || 'none') !== 'none' ||
              Boolean(el.__mcpWasPassword) ||
              el.hasAttribute('data-mcp-secret'))
          );
        }),
        FRAME_WAIT_MS,
      ),
    ),
  );
  return results.some(Boolean);
}

/** Keys that move around without typing anything. */
export function isNavigationKey(key) {
  return /^(Shift\+)?(Enter|Tab|Escape|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown)$/.test(
    String(key || ''),
  );
}

// Tabs the AI ran its own code in (and tabs they opened), until they load a new document.
const tainted = new WeakSet();

export function markTainted(page, { sticky = false } = {}) {
  if (!page || tainted.has(page)) return;
  tainted.add(page);
  // A tab opened by the AI's code keeps its link to the opener whatever it loads: it stays marked.
  const onPopup = (popup) => markTainted(popup, { sticky: true });
  page.on?.('popup', onPopup);
  if (sticky) return;
  const clear = () => {
    tainted.delete(page);
    page.off?.('domcontentloaded', clear);
    page.off?.('popup', onPopup);
  };
  page.on?.('domcontentloaded', clear);
}

/** Taint every open tab: code run in one tab can reach the others it opened or was opened by. */
export function markAllTainted(page) {
  for (const p of pagesOf(page)) markTainted(p);
}

export function isTainted(page) {
  return Boolean(page) && tainted.has(page);
}

/**
 * Load the current URL again as a new document, so that no script planted in the
 * page survives. A GET, never a reload, so a page shown after a POST is not sent
 * again; a #hash is put back afterwards as an in-page jump.
 */
export async function reopenPage(page) {
  if (!page || page.isClosed?.()) return false;
  const url = new URL(page.url());
  if (!/^https?:$/i.test(url.protocol)) return false;
  const { hash } = url;
  url.hash = '';
  try {
    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    if (response === null) return false;
    tainted.delete(page);
    if (hash) await page.goto(`${url.href}${hash}`, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

/**
 * Before a secret is typed into this tab or the human takes it over: close the
 * other tabs the AI's code touched, and load this one again if it was touched.
 * Returns false when that failed; nothing secret may happen then.
 */
export async function cleanForSecrets(page) {
  for (const other of pagesOf(page)) {
    if (other !== page && isTainted(other)) await other.close({ runBeforeUnload: false }).catch(() => {});
  }
  if (pagesOf(page).some((other) => other !== page && isTainted(other))) return false;
  if (!isTainted(page)) return true;
  return reopenPage(page);
}
