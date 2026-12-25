/**
 * Keep password values out of MCP tool results (accessibility snapshots include
 * the value of password inputs).
 */
const PLACEHOLDER = '<secret>password</secret>';
const MIN_LENGTH = 4;
const EVALUATE_TIMEOUT_MS = 1000;

// value -> time it stops being hidden (Infinity for passwords).
const knownPasswords = new Map();
const liveSources = new Set();

/** Hide this value in every later tool result; short-lived values (2FA codes) can expire. */
export function rememberPassword(value, { ttlMs = Infinity } = {}) {
  if (typeof value === 'string' && value.length >= MIN_LENGTH) {
    const until = Date.now() + ttlMs;
    knownPasswords.set(value, Math.max(knownPasswords.get(value) ?? 0, until));
  }
}

/** Forget every remembered password. Tests call this so one test's values do not hide another's output. */
export function forgetRememberedPasswords() {
  knownPasswords.clear();
}

/**
 * Redact whatever getValue() currently returns (a password being captured during
 * a handoff). Call the returned function when the session ends to keep the final
 * value redacted and stop watching.
 */
export function watchPassword(getValue) {
  liveSources.add(getValue);
  return () => {
    if (liveSources.delete(getValue)) rememberPassword(getValue());
  };
}

function currentPasswords() {
  const now = Date.now();
  for (const [value, until] of knownPasswords) {
    if (until <= now) knownPasswords.delete(value);
  }
  const values = new Set(knownPasswords.keys());
  for (const getValue of liveSources) {
    const value = getValue();
    if (typeof value === 'string' && value.length >= MIN_LENGTH) values.add(value);
  }
  return values;
}

/** Whether a password is known to this process (filled, captured or generated). */
export function isKnownPassword(value) {
  return typeof value === 'string' && currentPasswords().has(value);
}

/** Whether the text contains a known password. */
export function containsKnownPassword(text) {
  const value = String(text || '');
  return [...currentPasswords()].some((secret) => value.includes(secret));
}

export function hasKnownPasswords() {
  return currentPasswords().size > 0;
}

function variantsOf(value) {
  return [
    value,
    JSON.stringify(value).slice(1, -1),
    encodeURIComponent(value),
    new URLSearchParams({ v: value }).toString().slice(2),
  ];
}

export function redactText(text, values = currentPasswords()) {
  const variants = [...new Set([...values].flatMap(variantsOf))].sort((a, b) => b.length - a.length);
  return variants.reduce((out, variant) => out.split(variant).join(PLACEHOLDER), String(text));
}

function withTimeout(promise, fallback) {
  let timer;
  return Promise.race([
    promise.catch(() => fallback),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), EVALUATE_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function readPasswordFieldValues(context) {
  const contexts = context.browser?.()?.contexts() ?? [context];
  const frames = contexts.flatMap((c) => c.pages()).flatMap((p) => p.frames());
  const values = await Promise.all(
    frames.map((frame) =>
      // A frame blocked by a dialog never answers, so do not wait for it.
      withTimeout(
        frame.evaluate(() => {
          const found = [];
          const walk = (root) => {
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) walk(el.shadowRoot);
              if (el.tagName === 'INPUT' && (el.type === 'password' || el.__mcpWasPassword)) found.push(el.value);
            }
          };
          walk(document);
          return found;
        }),
        [],
      ),
    ),
  );
  return values.flat().filter((v) => v.length >= MIN_LENGTH);
}

export async function redactToolResult(result, context) {
  if (!Array.isArray(result?.content)) return result;
  const values = currentPasswords();
  if (context) {
    for (const value of await readPasswordFieldValues(context)) values.add(value);
  }
  if (values.size === 0) return result;
  return {
    ...result,
    content: result.content.map((part) =>
      part.type === 'text' ? { ...part, text: redactText(part.text, values) } : part,
    ),
  };
}
