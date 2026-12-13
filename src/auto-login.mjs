import { rememberPassword } from './redact.mjs';
import fs from 'node:fs';

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  'co.jp',
  'ne.jp',
  'or.jp',
  'ac.jp',
  'go.jp',
  'ed.jp',
  'co.uk',
  'org.uk',
  'com.au',
  'net.au',
]);

const cachedStore = {
  path: null,
  mtimeMs: -1,
  entries: [],
};

export function loadCredentialEntries(filePath) {
  if (!filePath) return [];
  try {
    const stat = fs.statSync(filePath);
    if (cachedStore.path === filePath && cachedStore.mtimeMs === stat.mtimeMs) {
      return cachedStore.entries;
    }
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    cachedStore.path = filePath;
    cachedStore.mtimeMs = stat.mtimeMs;
    cachedStore.entries = entries;
    return entries;
  } catch {
    return [];
  }
}

export const loadBitwardenEntries = loadCredentialEntries;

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

export function isAllowedLoginUrl(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'https:') return true;
    if (
      url.protocol === 'http:' &&
      (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function isSpecificHostPattern(host) {
  const clean = String(host || '').toLowerCase().replace(/^www\./, '');
  if (!clean || !clean.includes('.')) return false;
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(clean)) return false;
  return true;
}

export function findMatchingEntries(entries, rawUrl) {
  if (!isAllowedLoginUrl(rawUrl)) return [];
  let hostname;
  try {
    hostname = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  const bareHost = hostname.replace(/^www\./, '');

  const exactMatches = [];
  for (const entry of entries) {
    const isExact = (entry.hosts ?? []).some((h) => {
      const target = String(h).toLowerCase();
      return target === hostname || target.replace(/^www\./, '') === bareHost;
    });
    if (isExact) exactMatches.push(entry);
  }
  if (exactMatches.length > 0) return exactMatches;

  let bestLen = 0;
  let subMatches = [];
  for (const entry of entries) {
    for (const h of entry.hosts ?? []) {
      const target = String(h).toLowerCase().replace(/^www\./, '');
      if (!isSpecificHostPattern(target)) continue;
      if (bareHost.endsWith(`.${target}`)) {
        if (target.length > bestLen) {
          bestLen = target.length;
          subMatches = [entry];
        } else if (target.length === bestLen && !subMatches.includes(entry)) {
          subMatches.push(entry);
        }
      }
    }
  }
  return subMatches;
}

function parseEntryTimestamp(entry) {
  const raw = entry?.revisionDate || entry?.creationDate;
  if (!raw) return 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

function sortEntriesByStrategy(entries, pick = 'newest') {
  const direction = pick === 'oldest' ? 1 : -1;
  return entries
    .map((entry, index) => ({ entry, index, ts: parseEntryTimestamp(entry) }))
    .sort((a, b) => {
      if (a.ts !== b.ts) return (a.ts - b.ts) * direction;
      return (a.index - b.index) * direction;
    })
    .map((x) => x.entry);
}

function formatSafeChoices(entries) {
  return entries.map((e) => {
    const label = e.idAlias || e.name;
    return e.username ? `${label} (${e.username})` : label;
  });
}

/**
 * Select a credential entry for rawUrl and optional requestedId.
 * When multiple accounts exist and id is omitted, selects newest (default) or oldest.
 */
export function selectCredentialEntry(entries, rawUrl, requestedId, pick = 'newest') {
  if (!isAllowedLoginUrl(rawUrl)) {
    return {
      ok: false,
      reason: 'invalid_url',
      error: `Auto-login is only supported on https:// or localhost URLs (current: ${rawUrl}).`,
    };
  }

  const strategy = pick === 'oldest' ? 'oldest' : 'newest';
  const host = new URL(rawUrl).hostname.toLowerCase();
  const hostMatches = findMatchingEntries(entries, rawUrl);
  if (hostMatches.length === 0) {
    return {
      ok: false,
      reason: 'no_credentials',
      error: `No matching credentials found for "${host}".`,
    };
  }

  const trimmedId = typeof requestedId === 'string' ? requestedId.trim() : '';
  if (!trimmedId) {
    const sorted = sortEntriesByStrategy(hostMatches, strategy);
    return { ok: true, entry: sorted[0], candidateCount: hostMatches.length, strategy };
  }

  const needle = trimmedId.toLowerCase();
  const directMatches = hostMatches.filter((e) =>
    [e.idAlias, e.name, e.username]
      .filter(Boolean)
      .some((candidate) => String(candidate).toLowerCase() === needle),
  );
  if (directMatches.length >= 1) {
    const sorted = sortEntriesByStrategy(directMatches, strategy);
    return { ok: true, entry: sorted[0], candidateCount: directMatches.length, strategy };
  }

  const localPartMatches = hostMatches.filter((e) => {
    const user = String(e.username || '');
    const at = user.indexOf('@');
    return at > 0 && user.slice(0, at).toLowerCase() === needle;
  });
  if (localPartMatches.length >= 1) {
    const sorted = sortEntriesByStrategy(localPartMatches, strategy);
    return { ok: true, entry: sorted[0], candidateCount: localPartMatches.length, strategy };
  }

  return {
    ok: false,
    reason: 'bad_id',
    error: `No account matching id "${trimmedId}" for "${host}". Available options: ${formatSafeChoices(hostMatches).join(', ')}`,
  };
}

export const selectBitwardenEntry = selectCredentialEntry;

async function detectChallenge(page) {
  return page.evaluate(() => {
    const selectors = [
      'iframe[src*="recaptcha"]',
      'iframe[src*="hcaptcha"]',
      'iframe[src*="turnstile"]',
      '.cf-turnstile',
      '.g-recaptcha',
      '.h-captcha',
    ];
    return selectors.some((sel) => document.querySelector(sel) !== null);
  });
}

async function inspectLoginForm(page) {
  return page.evaluate(() => {
    const isVisible = (el) => {
      if (!el) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const pwInputs = Array.from(document.querySelectorAll('input[type="password"]')).filter(
      (el) => isVisible(el) && !el.disabled && !el.readOnly,
    );
    if (pwInputs.length > 1) return null;

    const pw = pwInputs[0] || null;
    if (pw && (pw.getAttribute('autocomplete') || '').toLowerCase() === 'new-password') {
      return null;
    }

    const scope = pw?.form || document;
    const textCandidates = Array.from(
      scope.querySelectorAll(
        'input[type="email"], input[type="text"], input:not([type]), input[type="tel"]',
      ),
    ).filter((el) => isVisible(el) && !el.disabled && !el.readOnly);

    const scoreCandidate = (el) => {
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const hint = `${el.name || ''} ${el.id || ''} ${el.placeholder || ''}`.toLowerCase();
      if (ac === 'username' || ac === 'email') return 100;
      if (type === 'email') return 90;
      if (/user|email|login|account|mail|id/.test(hint)) return 80;
      if (/search|query|q\b/.test(hint)) return -100;
      return pw ? 10 : 0;
    };

    let bestUser = null;
    let bestScore = 0;
    for (const el of textCandidates) {
      const score = scoreCandidate(el);
      if (score > bestScore) {
        bestScore = score;
        bestUser = el;
      }
    }

    if (!pw && (!bestUser || bestScore < 80)) {
      return null;
    }

    const btnScope = bestUser?.form || scope;
    const buttons = Array.from(
      btnScope.querySelectorAll('button[type="submit"], input[type="submit"], button:not([type])'),
    ).filter((el) => isVisible(el) && !el.disabled);

    let submitBtn = null;
    if (buttons.length === 1) {
      submitBtn = buttons[0];
    } else if (buttons.length > 1) {
      submitBtn =
        buttons.find((b) =>
          /log\s*in|sign\s*in|submit|continue|next|ログイン|サインイン|次へ|進む|送信/i.test(
            `${b.innerText || ''} ${b.value || ''}`,
          ),
        ) || buttons[0];
    }

    const token = `mcp-${Math.random().toString(36).slice(2, 10)}`;
    if (pw) pw.setAttribute('data-mcp-autologin-pw', token);
    if (bestUser) bestUser.setAttribute('data-mcp-autologin-user', token);
    if (submitBtn) submitBtn.setAttribute('data-mcp-autologin-submit', token);

    return {
      mode: pw ? 'password_step' : 'username_step',
      token,
      hasUserField: Boolean(bestUser),
      hasSubmitButton: Boolean(submitBtn),
    };
  });
}

async function submitAndWait(page, triggerLocator, hasSubmitButton, submitLocator) {
  const target = hasSubmitButton ? submitLocator : triggerLocator;
  const action = hasSubmitButton ? () => target.click() : () => triggerLocator.press('Enter');
  await Promise.all([
    page.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {}),
    action(),
  ]);
  await page.waitForLoadState('load', { timeout: 3000 }).catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 1500 }).catch(() => {});
}

/** Click the submit button belonging to the input, or press Enter. */
async function submitFrom(page, inputLocator) {
  const token = `mcp-${Math.random().toString(36).slice(2, 10)}`;
  const found = await inputLocator.evaluate((input, mark) => {
    const scope = input.form || document;
    const buttons = Array.from(
      scope.querySelectorAll('button[type="submit"], input[type="submit"], button:not([type])'),
    ).filter((el) => {
      const rect = el.getBoundingClientRect();
      return !el.disabled && rect.width > 0 && rect.height > 0;
    });
    const button =
      buttons.length > 1
        ? buttons.find((b) =>
            /log\s*in|sign\s*in|submit|continue|next|ログイン|サインイン|次へ|進む|送信/i.test(
              `${b.innerText || ''} ${b.value || ''}`,
            ),
          ) || buttons[0]
        : buttons[0];
    button?.setAttribute('data-mcp-autologin-submit', mark);
    return Boolean(button);
  }, token);
  await submitAndWait(page, inputLocator, found, page.locator(`[data-mcp-autologin-submit="${token}"]`));
}

async function visibleRecordedFields(page, fields) {
  const present = [];
  for (const field of fields) {
    const locator = page.locator(field.selector);
    const one = (await locator.count().catch(() => 0)) === 1;
    if (one && (await locator.isVisible().catch(() => false))) present.push({ field, locator });
  }
  return present;
}

const SETTLE_MS = 8000;
const GONE_FOR_MS = 1000;

function hasLeftLoginPage(url, submittedUrl) {
  try {
    return new URL(url).pathname !== new URL(submittedUrl).pathname && !isLikelyLoginPath(url);
  } catch {
    return false;
  }
}

/**
 * Whether the site refused the password: the field it was typed into (matched by
 * name, so a later PIN or new-password screen does not count) is still on screen.
 * A form hidden in place may come back, so only leaving the page ends the watch
 * early.
 */
async function passwordWasRejected(page, submitted) {
  const byName = submitted.name ? `[name=${JSON.stringify(submitted.name)}]` : '';
  const inputs = page.locator(`input[type="password"]:not([autocomplete="new-password"])${byName}:visible`);
  const deadline = Date.now() + SETTLE_MS;
  let goneSince = null;
  while (Date.now() < deadline) {
    const count = await inputs.count().catch(() => null);
    if (count === 0) {
      goneSince ??= Date.now();
      if (Date.now() - goneSince >= GONE_FOR_MS && hasLeftLoginPage(page.url(), submitted.url)) return false;
    } else {
      goneSince = null;
    }
    await page.waitForTimeout(250);
  }
  return goneSince === null;
}

/** So that clicking the button again cannot resend the refused password. */
async function clearPasswordInputs(page) {
  for (const input of await page.locator('input[type="password"]:visible').all()) {
    await input.fill('', { timeout: 1000 }).catch(() => {});
  }
}

/** Judge a submitted password, record the verdict, and build the outcome. */
async function settleSubmission(page, entry, guard, submitted, message) {
  // A closed or navigating page must not leave the attempt without a verdict.
  const rejected = await passwordWasRejected(page, submitted).catch(() => false);
  guard?.finish(entry, { rejected });
  if (rejected) await clearPasswordInputs(page).catch(() => {});
  if (await detectChallenge(page).catch(() => false)) {
    return {
      ok: false,
      reason: 'challenge',
      message: `Credentials submitted for "${entry.name}", but a verification/CAPTCHA challenge appeared on ${page.url()}.`,
    };
  }
  if (rejected) {
    return {
      ok: false,
      reason: 'rejected',
      message: `The login for "${entry.name}" appears to have been rejected: a password field is still shown on ${page.url()}. Do NOT retry and do not submit this form again, as repeated failures can lock the account. Call \`handoff_to_human\` so the user can log in and save the correct password.`,
    };
  }
  return { ok: true, reason: 'submitted', message: `${message} Current URL: ${page.url()}` };
}

function guardError(reason) {
  return Object.assign(new Error(reason), { code: 'LOGIN_GUARD' });
}

/**
 * Fill the fields recorded in `entry.form`, over up to three screens.
 * Returns true once the password was submitted; false leaves the rest to the
 * heuristic flow. Passwords only ever go into type=password inputs.
 */
async function loginWithRecordedForm(page, form, getValue, beforePasswordSubmit) {
  const done = new Set();
  for (let step = 0; step < 3; step += 1) {
    const present = (await visibleRecordedFields(page, form.fields)).filter(
      ({ field }) => !done.has(field.selector),
    );
    if (present.length === 0) return false;

    // A first screen with the password but not the recorded ID means the page
    // changed; let the heuristic flow handle it.
    const roles = new Set(present.map(({ field }) => field.role));
    if (step === 0 && roles.has('password') && !roles.has('username')) {
      if (form.fields.some((f) => f.role === 'username')) return false;
    }

    let last = null;
    let passwordLocator = null;
    for (const { field, locator } of present) {
      const secret = field.role === 'password' || field.secret;
      if (secret && (await locator.getAttribute('type').catch(() => null)) !== 'password') return false;
      const value = await getValue(field);
      if (!value) return false;
      if ((await locator.inputValue().catch(() => '')) !== value) {
        const filled = await locator
          .fill(value, { timeout: 5000 })
          .then(() => true)
          .catch(() => false);
        if (!filled) return false;
      }
      done.add(field.selector);
      last = locator;
      if (field.role === 'password') passwordLocator = locator;
    }

    if (passwordLocator) await beforePasswordSubmit(passwordLocator);
    await submitFrom(page, last);
    if (passwordLocator) return true;

    const next = form.fields.find((f) => f.role === 'password');
    if (next) {
      await page
        .locator(next.selector)
        .first()
        .waitFor({ state: 'visible', timeout: 4000 })
        .catch(() => {});
    }
  }
  return false;
}

/**
 * Execute 1-step or 2-step login on page using entry, fetching password lazily via resolvePassword if needed.
 */
export async function performAutoLogin(page, entry, options = {}) {
  const { resolvePassword, resolveUsername, resolveFields, guard } = options;
  let submission = null;
  const beforePasswordSubmit = async (locator) => {
    submission = { name: await locator.getAttribute('name').catch(() => null), url: page.url() };
    const reason = guard?.begin(entry);
    if (reason) throw guardError(reason);
  };
  const resolvedUsername = entry.username || (resolveUsername ? await resolveUsername(entry) : '');
  if (await detectChallenge(page)) {
    return {
      ok: false,
      reason: 'challenge',
      message: `Human verification / CAPTCHA challenge detected on ${page.url()}.`,
    };
  }

  const fetchPassword = async () => entry.password || (resolvePassword ? resolvePassword(entry) : '');

  if (entry.form?.fields?.length && (await visibleRecordedFields(page, entry.form.fields)).length > 0) {
    let extras = null;
    let password = null;
    let submitted = false;
    try {
      submitted = await loginWithRecordedForm(page, entry.form, async (field) => {
        if (field.role === 'username') return resolvedUsername;
        if (field.role === 'password') {
          password ??= await fetchPassword();
          rememberPassword(password);
          return password;
        }
        extras ??= resolveFields ? await resolveFields(entry) : {};
        const value = Object.hasOwn(extras, field.name) ? String(extras[field.name]) : '';
        rememberPassword(value);
        return value;
      }, beforePasswordSubmit);
    } catch (err) {
      // Nothing may stay typed in a form that was not submitted through the guard.
      await clearPasswordInputs(page).catch(() => {});
      const reasons = { MANUAL_HANDOFF: 'manual_handoff', LOGIN_GUARD: 'guard' };
      return {
        ok: false,
        reason: reasons[err?.code] || 'credential_fetch_failed',
        message: err.message,
      };
    }
    if (!submitted) await clearPasswordInputs(page).catch(() => {});
    if (submitted) {
      return settleSubmission(
        page,
        entry,
        guard,
        submission,
        `Login submitted for "${entry.name}" (${resolvedUsername || 'no username'}) using the recorded form.`,
      );
    }
  }

  let plan = await inspectLoginForm(page);
  if (!plan) {
    return {
      ok: false,
      reason: 'no_form',
      message: `No login form detected on ${page.url()}. If a "Sign in with email/password" button is shown, click it first.`,
    };
  }

  if (plan.mode === 'username_step') {
    if (!resolvedUsername) {
      return {
        ok: false,
        reason: 'missing_username',
        message: `Username-first login form detected on ${page.url()}, but credential item "${entry.name}" has no username.`,
      };
    }
    const userLocator = page.locator(`[data-mcp-autologin-user="${plan.token}"]`);
    const submitLocator = page.locator(`[data-mcp-autologin-submit="${plan.token}"]`);
    await userLocator.fill(resolvedUsername);
    await submitAndWait(page, userLocator, plan.hasSubmitButton, submitLocator);

    await page
      .locator('input[type="password"]')
      .first()
      .waitFor({ state: 'visible', timeout: 4000 })
      .catch(() => {});

    if (await detectChallenge(page)) {
      return {
        ok: false,
        reason: 'challenge',
        message: `Human verification / CAPTCHA challenge appeared after username step on ${page.url()}.`,
      };
    }

    plan = await inspectLoginForm(page);
    if (!plan || plan.mode !== 'password_step') {
      return {
        ok: false,
        reason: 'no_password_step',
        message: `Submitted username step for "${entry.name}", but password input did not appear on ${page.url()}.`,
      };
    }
  }

  const userLocator = page.locator(`[data-mcp-autologin-user="${plan.token}"]`);
  const pwLocator = page.locator(`[data-mcp-autologin-pw="${plan.token}"]`);
  const submitLocator = page.locator(`[data-mcp-autologin-submit="${plan.token}"]`);

  if (plan.hasUserField && resolvedUsername) {
    const existing = await userLocator.inputValue().catch(() => '');
    if (!existing) {
      await userLocator.fill(resolvedUsername);
    }
  }

  const existingPw = await pwLocator.inputValue().catch(() => '');
  if (!existingPw) {
    let password = entry.password || '';
    if (!password && resolvePassword) {
      try {
        password = await resolvePassword(entry);
      } catch (err) {
        return {
          ok: false,
          reason: err?.code === 'MANUAL_HANDOFF' ? 'manual_handoff' : 'credential_fetch_failed',
          message: err.message,
        };
      }
    }
    if (!password) {
      return {
        ok: false,
        reason: 'missing_password',
        message: `No password available for "${entry.name}" on ${page.url()}.`,
      };
    }
    rememberPassword(password);
    await pwLocator.fill(password);
  }

  try {
    await beforePasswordSubmit(pwLocator);
  } catch (err) {
    await clearPasswordInputs(page).catch(() => {});
    return { ok: false, reason: 'guard', message: err.message };
  }
  await submitAndWait(page, pwLocator, plan.hasSubmitButton, submitLocator);

  return settleSubmission(
    page,
    entry,
    guard,
    submission,
    `Login submitted for "${entry.name}" (${resolvedUsername || 'no username'}).`,
  );
}
