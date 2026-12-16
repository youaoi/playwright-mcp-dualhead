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
    if (selectors.some((sel) => document.querySelector(sel) !== null)) return true;
    return Array.from(
      document.querySelectorAll('input:not([type]), input[type="text"], input[type="tel"], input[type="number"]'),
    ).some((el) => {
      const hint = `${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') || ''}`;
      const rect = el.getBoundingClientRect();
      const shown = rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
      return /captcha|画像認証|图形验证|圖形驗證|图片验证|圖片驗證|보안 ?문자|자동 ?입력 ?방지/i.test(hint) && !el.value && shown;
    });
  });
}

// "Type it again" inputs can be filled with the same value without asking anyone.
const HINTS = {
  confirm: 'confirm|re[-_ ]?enter|re[-_ ]?type|repeat|again|(password|passwd|pwd|mail)[-_]?2(?![a-z0-9])|確認|再入力|もう一度|确认|再次输入|再次輸入|重复|重複輸入|再输入|再一次|(?<!중복 ?)확인|재입력|다시 ?입력',
  code: 'code|コード|otp|one[-_ ]?time|captcha|验证码|驗證碼|校验码|校驗碼|动态码|動態碼|인증 ?번호|인증 ?코드|코드|보안 ?문자',
};

/** Fill empty "confirm" inputs of the anchor's form with the password or the username. */
async function fillConfirmInputs(anchor, username, write = (locator, value) => locator.fill(value, { timeout: 2000 })) {
  const token = `mcp-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const found = await anchor.evaluate(
      (el, { hints, token: mark }) => {
        const confirmRe = new RegExp(hints.confirm, 'i');
        const codeRe = new RegExp(hints.code, 'i');
        // Never a honeypot: off screen, transparent or out of the tab order.
        const seen = (input) => {
          const rect = input.getBoundingClientRect();
          const style = window.getComputedStyle(input);
          return (
            rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom + window.scrollY > 0 &&
            style.visibility !== 'hidden' && style.opacity !== '0' && input.tabIndex >= 0 &&
            !input.closest('[aria-hidden="true"]')
          );
        };
        return Array.from((el.form || el.parentElement?.parentElement || document).querySelectorAll('input'))
          .filter((input) => input !== el && !input.value && !input.disabled && !input.readOnly && seen(input))
          .map((input) => {
            const hint = `${input.name} ${input.id} ${input.placeholder} ${input.getAttribute('aria-label') || ''} ${input.labels?.[0]?.innerText || ''}`;
            return { input, hint };
          })
          .filter(({ hint }) => confirmRe.test(hint) && !codeRe.test(hint))
          .map(({ input, hint }, index) => {
            input.setAttribute('data-mcp-confirm', `${mark}-${index}`);
            return {
              index,
              password: input.type === 'password' && el.type === 'password',
              identifier: input.type !== 'password' && /mail|user|login|メール|ユーザ|邮箱|郵箱|邮件|郵件|用户|用戶|账号|帳號|账户|帳戶|이메일|아이디|사용자/i.test(hint),
            };
          });
      },
      { hints: HINTS, token },
    );
    for (const field of found || []) {
      const value = field.password ? await anchor.inputValue() : field.identifier ? username : '';
      if (!value) continue;
      await write(anchor.page().locator(`[data-mcp-confirm="${token}-${field.index}"]`), value, field.password);
    }
  } catch {
    // Best effort: a form left incomplete is reported by the site.
  }
}

/** Number the visible inputs so the caller can say which value belongs where. */
export async function listLoginInputs(page) {
  const token = `mcp-${Math.random().toString(36).slice(2, 10)}`;
  const inputs = await page.evaluate((mark) => {
    const types = ['text', 'email', 'tel', 'number', 'url', 'password'];
    return Array.from(document.querySelectorAll('input'))
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        const shown = rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
        const hint = `${el.name} ${el.id} ${el.placeholder}`;
        return types.includes(el.type) && shown && !el.disabled && !el.readOnly && !/search|検索|搜索|搜尋|검색/i.test(hint);
      })
      .slice(0, 10)
      .map((el, index) => {
        el.setAttribute('data-mcp-input', `${mark}-${index + 1}`);
        return {
          input: index + 1,
          type: el.type,
          name: String(el.getAttribute('name') || '').slice(0, 40),
          autocomplete: String(el.getAttribute('autocomplete') || '').slice(0, 40),
          label: String(el.labels?.[0]?.innerText || el.getAttribute('aria-label') || el.placeholder || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40),
        };
      });
  }, token);
  return inputs.map((field) => ({ ...field, selector: `[data-mcp-input="${token}-${field.input}"]` }));
}

async function inspectLoginForm(page, { ignoreCaptcha = false } = {}) {
  return page.evaluate(({ hints, skipCaptcha }) => {
    const confirmRe = new RegExp(hints?.confirm, 'i');
    const codeRe = new RegExp(hints?.code, 'i');
    const isConfirm = (el) => {
      const hint = `${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') || ''} ${el.labels?.[0]?.innerText || ''}`;
      return confirmRe.test(hint) && !codeRe.test(hint);
    };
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
    const pw = pwInputs.find((el) => !isConfirm(el)) || pwInputs[0] || null;

    const scope = pw?.form || document;
    const textCandidates = Array.from(
      scope.querySelectorAll(
        'input[type="email"], input[type="text"], input:not([type]), input[type="tel"]',
      ),
    ).filter(
      (el) =>
        isVisible(el) && !el.disabled && !el.readOnly &&
        // Left to the human, so it does not make the rest of the form unclear.
        !(skipCaptcha && /captcha|画像認証|图形验证|圖形驗證|图片验证|圖片驗證|보안 ?문자|자동 ?입력 ?방지/i.test(`${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') || ''}`)),
    );

    const scoreCandidate = (el) => {
      const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
      const type = (el.getAttribute('type') || '').toLowerCase();
      const hint = `${el.name || ''} ${el.id || ''} ${el.placeholder || ''}`.toLowerCase();
      if (ac === 'username' || ac === 'email') return 100;
      if (type === 'email') return 90;
      if (/search|query|keyword|検索|キーワード|搜索|搜尋|关键词|關鍵字|검색|키워드|q\b/.test(hint)) return -100;
      if (/user|email|login|account|mail|id|用户|用戶|账号|帳號|账户|帳戶|邮箱|郵箱|手机号|手機號|이메일|아이디|사용자|계정/.test(hint)) return 80;
      return pw ? 10 : 0;
    };

    let bestUser = null;
    let bestScore = 0;
    const primary = textCandidates.filter((el) => !isConfirm(el));
    for (const el of primary.length > 0 ? primary : textCandidates) {
      const score = scoreCandidate(el);
      if (score > bestScore) {
        bestScore = score;
        bestUser = el;
      }
    }

    if (!pw && (!bestUser || bestScore < 80)) {
      return null;
    }

    const anchor = pw || bestUser;
    let box = anchor.form;
    if (!box) {
      box = anchor.parentElement;
      const other = pw && bestUser;
      while (box?.parentElement && (other ? !box.contains(other) : box.querySelectorAll('input').length < 2)) {
        box = box.parentElement;
      }
    }
    const isShownToPeople = (el) => {
      const rect = el.getBoundingClientRect();
      return rect.right > 0 && el.tabIndex >= 0 && !el.closest('[aria-hidden="true"]');
    };

    // A sign-up form that repeats the password is not a login to submit unasked.
    const signUp =
      pwInputs.some((el) => el !== pw && isConfirm(el)) &&
      (/register|sign[-_]?up|registration|join|entry/i.test(window.location.pathname) ||
        Array.from(box?.querySelectorAll('button, input[type="submit"]') || []).some((b) =>
          /sign\s*up|register|create\s.*account|登録|アカウント.*作成|注 *册|註 *冊|创建.*账|建立.*帳|회원 ?가입|가입하기|계정.*만들/i.test(`${b.innerText || ''} ${b.value || ''}`),
        ));
    // Decide on names alone only when every empty input is accounted for.
    const unexplained =
      signUp ||
      (pw?.getAttribute('autocomplete') || '').toLowerCase() === 'new-password' ||
      pwInputs.some((el) => el !== pw && !isConfirm(el)) ||
      textCandidates.some(
        (el) =>
          el !== bestUser && !el.value && !isConfirm(el) && box?.contains(el) && isShownToPeople(el) && scoreCandidate(el) > -100,
      );
    if (unexplained) return { mode: 'ambiguous' };

    const btnScope = bestUser?.form || scope;
    const buttons = Array.from(
      btnScope.querySelectorAll('button[type="submit"], input[type="submit"], button:not([type])'),
    ).filter((el) => isVisible(el) && !el.disabled);

    let submitBtn = null;
    if (buttons.length === 1) {
      submitBtn = buttons[0];
    } else if (buttons.length > 1) {
      // Mode tabs and social logins say "log in" too.
      const other = /短信|验证码登录|密码登录|账号登录|帐号登录|扫码|掃碼|微信|支付宝|QQ|카카오|네이버/;
      submitBtn =
        buttons.find((b) => /^\s*(登 *录|登 *入|로그인)\s*$/.test(b.innerText || b.value || '')) ||
        buttons.find((b) => {
          const text = `${b.innerText || ''} ${b.value || ''}`;
          return (
            /log\s*in|sign\s*in|submit|continue|next|ログイン|サインイン|次へ|進む|送信|登 *录|登 *入|下一步|继续|繼續|提 *交|로그인|다음|계속|제출/i.test(text) &&
            !other.test(text)
          );
        }) ||
        buttons[0];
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
  }, { hints: HINTS, skipCaptcha: ignoreCaptcha });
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
    const other = /短信|验证码登录|密码登录|账号登录|帐号登录|扫码|掃碼|微信|支付宝|QQ|카카오|네이버/;
    const button =
      buttons.length > 1
        ? buttons.find((b) => /^\s*(登 *录|登 *入|로그인)\s*$/.test(b.innerText || b.value || '')) ||
          buttons.find((b) => {
            const text = `${b.innerText || ''} ${b.value || ''}`;
            return (
              /log\s*in|sign\s*in|submit|continue|next|ログイン|サインイン|次へ|進む|送信|登 *录|登 *入|下一步|继续|繼續|提 *交|로그인|다음|계속|제출/i.test(text) &&
              !other.test(text)
            );
          }) ||
          buttons[0]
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
export async function clearPasswordInputs(page) {
  for (const input of await page.locator('input[type="password"]:visible').all()) {
    await input.fill('', { timeout: 1000 }).catch(() => {});
  }
}

const PREFILL_WAIT_MS = 5000;
const PREFILL_LIMIT_MS = 20000;
const PAGE_WAIT_MS = 2000;

/** The result of the promise, or null once it takes too long (an open dialog stalls evaluate). */
export async function settleWithin(promise, ms) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, null);
  });
  try {
    return await Promise.race([promise.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Type a value without trusted events, so it does not count as activity of the
 * human. Never overwrites, a secret only goes into a password input, and the
 * page must still be the checked one at the moment of writing.
 */
async function setQuietly(locator, value, secret, { origin, until }) {
  return locator.evaluate(
    (el, [next, isSecret, expected, deadline]) => {
      if (window.location.origin !== expected || Date.now() > deadline) return false;
      if (el.value || el.disabled || el.readOnly || (isSecret && el.type !== 'password')) return false;
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, next);
      if (isSecret) el.setAttribute('data-mcp-secret', '');
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    },
    [value, secret, origin, until],
    { timeout: 2000 },
  );
}

/**
 * Fill a page handed to the human with the saved values, without submitting.
 * Resolves to what was filled, or null when nothing was.
 */
export function createPrefill(entry, { resolveUsername, resolvePassword, resolveFields, guard, withPassword = true } = {}) {
  // Shared by both windows, so the password manager is asked once.
  let username;
  let password;
  let extras;
  const fetchUsername = async () => {
    username ??= entry.username || (await resolveUsername?.(entry).catch(() => '')) || '';
    return username;
  };
  const fetchPassword = async () => {
    password ??= entry.password || (await resolvePassword?.(entry).catch(() => '')) || '';
    rememberPassword(password);
    return password;
  };
  const fetchExtras = async () => {
    extras ??= (await resolveFields?.(entry).catch(() => ({}))) ?? {};
    return extras;
  };
  // Only the site the item belongs to.
  const ownSite = (page) => findMatchingEntries([entry], page.url()).length > 0;

  const fill = async (page, until) => {
    if (!(await settleWithin(page.evaluate(() => true), PAGE_WAIT_MS)) || !ownSite(page)) return null;
    const recorded = entry.form?.fields ?? [];
    await page
      .locator(['input[type="password"]', 'input[type="email"]', ...recorded.map((f) => f.selector)].join(', '))
      .locator('visible=true')
      .first()
      .waitFor({ timeout: PREFILL_WAIT_MS })
      .catch(() => {});
    if (!ownSite(page)) return null;
    const site = { origin: new URL(page.url()).origin, until };

    // A refused or rate-limited item gets its identifiers only.
    const secretsAllowed = withPassword && !guard?.check(entry);
    const filled = { username: '', password: '', values: [], hasForm: recorded.length > 0 };
    let count = 0;
    const write = (locator, value, secret) => setQuietly(locator, value, secret, site);
    const put = async (locator, value, secret) => {
      if (!value || !(await write(locator, value, secret).catch(() => false))) return false;
      count += 1;
      return true;
    };

    let present = await visibleRecordedFields(page, recorded);
    // The password without the recorded ID means the page changed.
    const has = (list, role) => list.some((item) => (item.field ?? item).role === role);
    if (has(present, 'password') && has(recorded, 'username') && !has(present, 'username')) present = [];

    let userLocator = null;
    let passwordLocator = null;
    if (present.length > 0) {
      for (const { field, locator } of present) {
        const secret = field.role === 'password' || Boolean(field.secret);
        if (secret && !secretsAllowed) continue;
        let value;
        if (field.role === 'username') value = await fetchUsername();
        else if (field.role === 'password') value = await fetchPassword();
        else {
          const all = await fetchExtras();
          value = Object.hasOwn(all, field.name) ? String(all[field.name]) : '';
          if (secret) rememberPassword(value);
        }
        if (!(await put(locator, value, secret))) continue;
        if (field.role === 'username') filled.username = value;
        else if (field.role === 'password') filled.password = value;
        else filled.values.push(value);
        if (field.role === 'password') passwordLocator = locator;
        else userLocator = locator;
      }
    } else {
      const plan = await inspectLoginForm(page, { ignoreCaptcha: true });
      if (!plan || plan.mode === 'ambiguous') return null;
      if (plan.hasUserField) {
        const locator = page.locator(`[data-mcp-autologin-user="${plan.token}"]`);
        const value = await fetchUsername();
        if (await put(locator, value, false)) {
          filled.username = value;
          userLocator = locator;
        }
      }
      if (plan.mode === 'password_step' && secretsAllowed) {
        const locator = page.locator(`[data-mcp-autologin-pw="${plan.token}"]`);
        const value = await fetchPassword();
        if (await put(locator, value, true)) {
          filled.password = value;
          passwordLocator = locator;
        }
      }
    }

    const anchor = passwordLocator || userLocator;
    if (anchor) await fillConfirmInputs(anchor, await fetchUsername(), write);
    return count > 0 ? filled : null;
  };

  return (page, { limitMs = PREFILL_LIMIT_MS } = {}) => settleWithin(fill(page, Date.now() + limitMs), limitMs);
}

/** True when the human sent exactly what was filled in, so there is nothing new to save. */
export function isSameAsPrefilled(captured, prefilled) {
  if (!prefilled?.hasForm || !captured) return false;
  return (
    captured.username === prefilled.username &&
    captured.password === prefilled.password &&
    (captured.fields ?? []).filter((f) => f.role === 'extra').every((f) => prefilled.values.includes(f.value))
  );
}

/** Mark every secret input, and empty it when asked. */
async function sweepSecretInputs(page, empty) {
  const sweep = (clear) => {
    const walk = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) walk(el.shadowRoot);
        if (el.tagName !== 'INPUT') continue;
        const masked = (window.getComputedStyle(el).webkitTextSecurity || 'none') !== 'none';
        // The mark survives a "show password" toggle, for clearing and redaction.
        if (el.type === 'password' || masked || el.hasAttribute('data-mcp-secret')) el.__mcpWasPassword = true;
        if (!clear || !el.__mcpWasPassword || !el.value) continue;
        Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(el, '');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    };
    walk(document);
  };
  for (const frame of page.frames?.() ?? []) {
    await settleWithin(frame.evaluate(sweep, empty), PAGE_WAIT_MS);
  }
}

export const markSecretInputs = (page) => sweepSecretInputs(page, false);
export const clearSecretInputs = (page) => sweepSecretInputs(page, true);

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

const TOTP_WAIT_MS = 5000;

/**
 * Mark the one visible, empty input that asks for an authenticator code. Codes
 * sent by SMS or mail are not ours to fill, and several boxes (one per digit)
 * are left to the human.
 */
async function findTotpInput(page) {
  const token = `mcp-${Math.random().toString(36).slice(2, 10)}`;
  const found = await settleWithin(
    page.evaluate((mark) => {
      const codeRe =
        /(^|[^a-z0-9])(otp|totp|2fa|mfa|one[-_\s]?time|auth[-_\s]?code|verification[-_\s]?code|security[-_\s]?code|authenticator|two[-_\s]?factor)(?=$|[^a-z0-9])|認証コード|確認コード|ワンタイム|セキュリティコード|2段階|二段階|身份验证器|身分驗證器|验证器|驗證器|动态口令|動態密碼|两步验证|兩步驟驗證|2 ?단계/i;
      // These alone are usually an SMS or picture code: taken only when the page names an authenticator.
      const vagueCodeRe = /验证码|驗證碼|认证码|認證碼|动态码|動態碼|인증 ?번호|인증 ?코드|보안 ?코드/;
      const appRe = /authenticator|身份验证器|身分驗證器|验证器|驗證器|动态口令|動態密碼|两步验证|兩步驟驗證|인증 ?앱|OTP ?앱/i;
      const elsewhereRe = /sms|text message|e-?mail|メール|ショートメッセージ|電話|短信|簡訊|邮件|郵件|邮箱|郵箱|手机号|手機號|电话|문자 ?메시지|문자로|이메일|메일|휴대폰 ?번호|전화|看不清|换一张|換一張|发送|發送|获取验证码|獲取驗證碼|尾号|尾號|발송|전송|图形验证|圖形驗證|图片验证|圖片驗證|보안 ?문자|자동 ?입력 ?방지/i;
      const shown = (el) => {
        const rect = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const candidates = Array.from(
        document.querySelectorAll('input:not([type]), input[type="text"], input[type="tel"], input[type="number"]'),
      ).filter((el) => shown(el) && !el.disabled && !el.readOnly && !el.value);
      const hintOf = (el) =>
        `${el.getAttribute('autocomplete') || ''} ${el.name} ${el.id} ${el.placeholder} ${el.getAttribute('aria-label') || ''} ${el.labels?.[0]?.innerText || ''}`;
      const codes = candidates.filter(
        (el) =>
          (el.getAttribute('autocomplete') || '').toLowerCase().includes('one-time-code') ||
          codeRe.test(hintOf(el)) ||
          (vagueCodeRe.test(hintOf(el)) && appRe.test(document.body.innerText.slice(0, 2000))),
      );
      if (codes.length !== 1) return null;
      const el = codes[0];
      // Another empty input in the same form means this is not a code-only step.
      if (el.form && candidates.some((other) => other !== el && el.form.contains(other))) return null;
      const maxLength = el.maxLength > 0 ? el.maxLength : 99;
      if (maxLength < 6) return null;
      const context = `${hintOf(el)} ${(el.form?.parentElement || el.parentElement?.parentElement || document.body).innerText.slice(0, 2000)}`;
      if (elsewhereRe.test(context)) return null;
      el.setAttribute('data-mcp-totp', mark);
      return mark;
    }, token),
    PAGE_WAIT_MS,
  );
  return found ? page.locator(`[data-mcp-totp="${found}"]`) : null;
}

async function waitForTotpInput(page) {
  const deadline = Date.now() + TOTP_WAIT_MS;
  while (Date.now() < deadline) {
    const input = await findTotpInput(page);
    if (input) return input;
    await page.waitForTimeout(250);
  }
  return null;
}

/** Whether a code input is still on screen after the code was sent. */
async function totpWasRejected(page) {
  const inputs = page.locator(
    'input[autocomplete="one-time-code"]:visible, input[data-mcp-totp]:visible',
  );
  const deadline = Date.now() + SETTLE_MS;
  let goneSince = null;
  while (Date.now() < deadline) {
    const count = await inputs.count().catch(() => null);
    if (count === 0) {
      goneSince ??= Date.now();
      if (Date.now() - goneSince >= GONE_FOR_MS) return false;
    } else {
      goneSince = null;
    }
    await page.waitForTimeout(250);
  }
  return goneSince === null;
}

/**
 * After an accepted password: fill the authenticator code once, if the item has
 * one and the page asks for it. Never sent twice for the same login.
 */
const TOTP_REDACT_MS = 5 * 60 * 1000;

async function completeTotpStep(page, entry, resolveTotp, outcome, guard) {
  const input = await waitForTotpInput(page);
  if (!input) return outcome;
  // Only on the item's own site: a redirect elsewhere must not receive the code.
  const ownSite = () => findMatchingEntries([entry], page.url()).length > 0;
  const blocked = guard?.totpBlocked?.(entry);
  if (!ownSite() || blocked) {
    return { ok: false, reason: 'challenge', message: `Password accepted for "${entry.name}", but the 2FA code is left to the user (${blocked || `the page is not on the item's site: ${page.url()}`}).` };
  }
  if (await detectChallenge(page).catch(() => false)) {
    return { ok: false, reason: 'challenge', message: `Password accepted for "${entry.name}", but a verification/CAPTCHA challenge appeared on ${page.url()}.` };
  }
  let code;
  try {
    code = await resolveTotp(entry);
  } catch (err) {
    return { ok: false, reason: 'challenge', message: `Password accepted for "${entry.name}", but the 2FA code could not be read (${err.message}).` };
  }
  rememberPassword(code, { ttlMs: TOTP_REDACT_MS });
  const origin = new URL(page.url()).origin;
  const typed =
    ownSite() &&
    (await input
      .evaluate((el, expected) => window.location.origin === expected, origin, { timeout: 2000 })
      .catch(() => false)) &&
    (await input.fill(code, { timeout: 3000 }).then(() => true).catch(() => false));
  if (!typed) {
    return { ok: false, reason: 'challenge', message: `Password accepted for "${entry.name}", but the 2FA code could not be typed on ${page.url()}.` };
  }
  await submitFrom(page, input);
  if (await totpWasRejected(page).catch(() => false)) {
    guard?.rejectTotp?.(entry);
    await page.locator('input[data-mcp-totp]').fill('', { timeout: 1000 }).catch(() => {});
    return {
      ok: false,
      reason: 'totp_rejected',
      message: `The 2FA code for "${entry.name}" was not accepted on ${page.url()}. It is not sent again. Call \`handoff_to_human\` so the user can finish the login.`,
    };
  }
  return { ...outcome, totp: true, message: `${outcome.message.replace(/ Current URL: \S+$/, '')} The 2FA code was filled from the password manager. Current URL: ${page.url()}` };
}

/** Judge the password, then fill the 2FA code when allowed. */
async function finishLogin(page, entry, guard, submitted, message, resolveTotp) {
  const outcome = await settleSubmission(page, entry, guard, submitted, message);
  if (!outcome.ok || !resolveTotp || !entry.hasTotp) return outcome;
  return completeTotpStep(page, entry, resolveTotp, outcome, guard);
}

function guardError(reason) {
  return Object.assign(new Error(reason), { code: 'LOGIN_GUARD' });
}

/**
 * Fill the fields recorded in `entry.form`, over up to three screens.
 * Returns true once the password was submitted; false leaves the rest to the
 * heuristic flow. Passwords only ever go into type=password inputs.
 */
async function loginWithRecordedForm(page, form, getValue, { beforePasswordSubmit, username, progress }) {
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
      const inPasswordInput = (await locator.getAttribute('type').catch(() => null)) === 'password';
      if (secret && !inPasswordInput) return false;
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
      if (field.role === 'password' || inPasswordInput) passwordLocator = locator;
    }

    await fillConfirmInputs(passwordLocator || last, username);
    if (passwordLocator) await beforePasswordSubmit(passwordLocator);
    await submitFrom(page, last);
    progress.submitted = true;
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
  const { resolvePassword, resolveUsername, resolveFields, resolveTotp, guard, mapping } = options;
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

  // A mapping given by the caller replaces the recorded form for this attempt.
  const form = mapping
    ? {
        fields: mapping.map(({ selector, value, secret = true }) =>
          value === 'username' || value === 'password'
            ? { role: value, selector }
            : { role: 'extra', selector, name: value, secret },
        ),
      }
    : entry.form;
  const progress = { submitted: false };

  if (form?.fields?.length && (await visibleRecordedFields(page, form.fields)).length > 0) {
    let extras = null;
    let password = null;
    let submitted = false;
    try {
      submitted = await loginWithRecordedForm(page, form, async (field) => {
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
      }, { beforePasswordSubmit, username: resolvedUsername, progress });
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
      return finishLogin(
        page,
        entry,
        guard,
        submission,
        `Login submitted for "${entry.name}" (${resolvedUsername || 'no username'}) using the ${mapping ? 'given field mapping' : 'recorded form'}.`,
        resolveTotp,
      );
    }
  }
  // A mapping that submitted nothing must not turn into a guess.
  if (mapping && !progress.submitted) {
    return {
      ok: false,
      reason: 'mapping_failed',
      message: `Nothing was sent for "${entry.name}": a mapped input is gone, a value is missing in the saved item, or "password" was mapped to a non-password input.`,
    };
  }

  let plan = await inspectLoginForm(page);
  if (!plan) {
    return {
      ok: false,
      reason: 'no_form',
      message: `No login form detected on ${page.url()}. If a "Sign in with email/password" button is shown, click it first.`,
    };
  }

  const needsMapping = {
    ok: false,
    reason: 'needs_mapping',
    message: `The inputs for "${entry.name}" on ${page.url()} cannot be matched by name. Nothing was typed or sent.`,
  };
  if (plan.mode === 'ambiguous') return needsMapping;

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
    await fillConfirmInputs(userLocator, resolvedUsername);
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
    if (plan?.mode === 'ambiguous') return needsMapping;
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

  await fillConfirmInputs(pwLocator, resolvedUsername);

  try {
    await beforePasswordSubmit(pwLocator);
  } catch (err) {
    await clearPasswordInputs(page).catch(() => {});
    return { ok: false, reason: 'guard', message: err.message };
  }
  await submitAndWait(page, pwLocator, plan.hasSubmitButton, submitLocator);

  return finishLogin(
    page,
    entry,
    guard,
    submission,
    `Login submitted for "${entry.name}" (${resolvedUsername || 'no username'}).`,
    resolveTotp,
  );
}
