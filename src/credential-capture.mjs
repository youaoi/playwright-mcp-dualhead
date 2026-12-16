import { findMatchingEntries, isAllowedLoginUrl, isLikelyLoginPath } from './auto-login.mjs';
import { collectLoginFields } from './login-form.mjs';

const OTP_HINT_RE =
  /(^|[^a-z0-9])(otp|totp|2fa|mfa|one[-_\s]?time|auth[-_\s]?code|verification[-_\s]?code|security[-_\s]?code|sms[-_\s]?code)(?=$|[^a-z0-9])/i;

export function isLikelyOtpInputMeta({ autocomplete = '', name = '', id = '', placeholder = '', ariaLabel = '' } = {}) {
  if (String(autocomplete).toLowerCase().includes('one-time-code')) {
    return true;
  }
  const combined = `${name} ${id} ${placeholder} ${ariaLabel}`;
  return OTP_HINT_RE.test(combined);
}

export function normalizeHostKey(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function deriveItemName({ title, url }) {
  const host = normalizeHostKey(url);
  const cleanTitle = String(title || '')
    .replace(/\s*[-|–—:｜]\s*(ログイン|サインイン|log\s*in|sign\s*in|login|signin|登录|登入|로그인).*$/i, '')
    .replace(/^(ログイン|サインイン|log\s*in|sign\s*in|登录|登入|로그인)\s*[-|–—:｜]\s*/i, '')
    .trim();
  if (cleanTitle && cleanTitle.length <= 48 && !/^https?:\/\//i.test(cleanTitle)) {
    return cleanTitle;
  }
  return host || 'Login';
}

/**
 * Determine whether saving the captured credential would create a new Bitwarden entry
 * or overwrite an existing Bitwarden entry for the same host/account.
 */
export function classifyBitwardenSaveTarget(entries, { url, username = '' } = {}) {
  if (!url || !isAllowedLoginUrl(url)) {
    return { mode: 'create', existingEntry: null };
  }
  const matches = findMatchingEntries(entries || [], url).filter(
    (entry) => (entry?.provider ? String(entry.provider).toLowerCase() : 'bitwarden') === 'bitwarden',
  );
  if (matches.length === 0) {
    return { mode: 'create', existingEntry: null };
  }

  const cleanUser = String(username || '').trim().toLowerCase();
  if (cleanUser) {
    const sameUser = matches.filter((entry) => String(entry?.username || '').trim().toLowerCase() === cleanUser);
    if (sameUser.length > 0) {
      return { mode: 'overwrite', existingEntry: sameUser[0], sameUserEntries: sameUser };
    }
    return { mode: 'create', existingEntry: null };
  }

  if (matches.length === 1) {
    return { mode: 'overwrite', existingEntry: matches[0] };
  }
  return { mode: 'create', existingEntry: null };
}

/**
 * In-memory ephemeral store for login credentials captured during human handoff.
 * Never writes credentials to disk; clears memory immediately on clear().
 */
export class CapturedCredentialStore {
  constructor() {
    this._latest = null;
    this._usernamesByHost = new Map();
    this._earlierFields = new Map();
  }

  record({ url, title = '', username = '', password = '', fields = [] } = {}) {
    if (!url || !isAllowedLoginUrl(url)) return false;
    const host = normalizeHostKey(url);
    if (!host) return false;

    const cleanUser = String(username || '').trim();
    if (cleanUser) {
      this._usernamesByHost.set(host, cleanUser);
    }

    const { pathname } = new URL(url);
    const pageFields = Array.isArray(fields) ? fields : [];
    const cleanPass = String(password || '');
    if (!cleanPass) {
      // A first screen of a multi-step login; merged when the password arrives.
      if (pageFields.length > 0) {
        this._earlierFields.set(`${host}\0${pathname}`, { host, pathname, url: String(url), fields: pageFields });
      }
      return false;
    }

    const resolvedUser = cleanUser || this._usernamesByHost.get(host) || '';
    const keyOf = (field) => field.selector || `${field.role}:${field.label}`;
    const merged = new Map();
    const hasUserField = pageFields.some((f) => f.role === 'username');
    for (const earlier of this._earlierFields.values()) {
      // Only this URL (screens swapped in place) and other login screens, so
      // values typed elsewhere on the site are never stored.
      if (earlier.host !== host) continue;
      if (earlier.pathname !== pathname && !isLikelyLoginPath(earlier.url)) continue;
      for (const field of earlier.fields) {
        if (!(hasUserField && field.role === 'username')) merged.set(keyOf(field), field);
      }
    }
    for (const field of pageFields) merged.set(keyOf(field), field);

    this._latest = {
      fields: [...merged.values()],
      path: pathname,
      url: String(url),
      host,
      title: String(title || ''),
      username: resolvedUser,
      password: cleanPass,
      capturedAt: Date.now(),
    };
    return true;
  }

  hasCredential() {
    return Boolean(this._latest?.password);
  }

  /**
   * Returns a password-free summary safe to send to handoff UIs.
   */
  getOfferSummary(existingEntries = []) {
    if (!this._latest?.password) {
      return { visible: false };
    }
    const { mode, existingEntry, sameUserEntries } = classifyBitwardenSaveTarget(existingEntries, {
      url: this._latest.url,
      username: this._latest.username,
    });
    return {
      visible: true,
      mode,
      host: this._latest.host,
      existingItemId: existingEntry?.itemId || null,
      candidateItemIds: (sameUserEntries || [existingEntry]).map((e) => e?.itemId).filter(Boolean),
      labels: this._latest.fields.map((f) => f.label).filter(Boolean),
      existingName: existingEntry?.name || null,
      suggestedName: deriveItemName({ title: this._latest.title, url: this._latest.url }),
      hasUsername: Boolean(this._latest.username),
    };
  }

  peekRaw() {
    return this._latest ? { ...this._latest } : null;
  }

  clear() {
    this._latest = null;
    this._usernamesByHost.clear();
    this._earlierFields.clear();
  }
}

/**
 * Inspect visible login inputs on a live Playwright page (used by remote handoff).
 */
export async function readLoginInputsFromPage(page) {
  if (!page || typeof page.evaluate !== 'function') return null;
  try {
    return await page.evaluate(collectLoginFields);
  } catch {
    return null;
  }
}
