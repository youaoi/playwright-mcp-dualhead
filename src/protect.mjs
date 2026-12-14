/**
 * Keep the AI from reading secrets out of the live page: what it may run there,
 * what it may photograph, and where a password may be typed.
 */
import { settleWithin } from './auto-login.mjs';
import { hasKnownPasswords, isKnownPassword } from './redact.mjs';

const FRAME_WAIT_MS = 2000;
const NAVIGATION_TIMEOUT_MS = 15000;

/** Runs in every frame: the secret inputs, and the readable values that may be a shown password. */
function readInputs() {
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
  return found;
}

async function inputsOf(page) {
  const frames = page?.frames?.() ?? [];
  const lists = await Promise.all(frames.map((frame) => settleWithin(frame.evaluate(readInputs), FRAME_WAIT_MS)));
  return lists.flatMap((list) => list ?? []);
}

/**
 * filled: a secret input holds a value. shown: a password is readable on screen
 * (a "show password" toggle, or a known password in a plain input).
 */
export async function secretsOnPage(page) {
  const inputs = await inputsOf(page);
  return {
    filled: inputs.some((input) => input.secret),
    shown: inputs.some((input) => input.shown || (input.value.length >= 4 && isKnownPassword(input.value))),
  };
}

/** Whether this process has handled a secret, or the page holds one. */
export async function secretsInPlay(page) {
  return hasKnownPasswords() || (await secretsOnPage(page)).filled;
}

/**
 * Whether the element a tool call points at is a password input. A target that
 * cannot be resolved here is left to the upstream tool, which reports it.
 */
export async function targetIsSecret(page, target) {
  if (!page || typeof target !== 'string' || !target) return false;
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
    return Boolean(result);
  } catch {
    return false;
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

// Pages the AI ran its own code in, until they load a new document.
const tainted = new WeakSet();

export function markTainted(page) {
  if (!page || tainted.has(page)) return;
  tainted.add(page);
  const clear = () => {
    tainted.delete(page);
    page.off?.('domcontentloaded', clear);
  };
  page.on?.('domcontentloaded', clear);
}

export function isTainted(page) {
  return Boolean(page) && tainted.has(page);
}

/**
 * Load the current URL again as a new document, so that no script planted in the
 * page survives. A GET for the same URL, not a reload, so a page shown after a
 * POST is not sent again; a same-document jump (only the #hash) falls back to a
 * reload.
 */
export async function reopenPage(page) {
  if (!page || page.isClosed?.()) return false;
  const url = page.url();
  if (!/^https?:/i.test(url)) return false;
  try {
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    if (response === null) await page.reload({ waitUntil: 'domcontentloaded', timeout: NAVIGATION_TIMEOUT_MS });
    return true;
  } catch {
    return false;
  }
}
