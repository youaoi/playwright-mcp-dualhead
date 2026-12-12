import { findMatchingEntries, isAllowedLoginUrl } from './auto-login.mjs';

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
    .replace(/\s*[-|–—:｜]\s*(ログイン|サインイン|log\s*in|sign\s*in|login|signin).*$/i, '')
    .replace(/^(ログイン|サインイン|log\s*in|sign\s*in)\s*[-|–—:｜]\s*/i, '')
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
    const exactUser = matches.find((entry) => String(entry?.username || '').trim().toLowerCase() === cleanUser);
    if (exactUser) {
      return { mode: 'overwrite', existingEntry: exactUser };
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
  }

  record({ url, title = '', username = '', password = '' } = {}) {
    if (!url || !isAllowedLoginUrl(url)) return false;
    const host = normalizeHostKey(url);
    if (!host) return false;

    const cleanUser = String(username || '').trim();
    if (cleanUser) {
      this._usernamesByHost.set(host, cleanUser);
    }

    const cleanPass = String(password || '');
    if (!cleanPass) {
      return false;
    }

    const resolvedUser = cleanUser || this._usernamesByHost.get(host) || '';
    this._latest = {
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
    const { mode, existingEntry } = classifyBitwardenSaveTarget(existingEntries, {
      url: this._latest.url,
      username: this._latest.username,
    });
    return {
      visible: true,
      mode,
      host: this._latest.host,
      existingItemId: existingEntry?.itemId || null,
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
  }
}

/**
 * Inspect visible login inputs on a live Playwright page (used by remote handoff).
 * Skips OTP/2FA fields and returns null when neither username nor password is present.
 */
export async function readLoginInputsFromPage(page) {
  if (!page || typeof page.evaluate !== 'function') return null;
  try {
    return await page.evaluate(() => {
      const otpRe =
        /(^|[^a-z0-9])(otp|totp|2fa|mfa|one[-_\s]?time|auth[-_\s]?code|verification[-_\s]?code|security[-_\s]?code|sms[-_\s]?code)(?=$|[^a-z0-9])/i;
      const isVisible = (el) => {
        if (!el || el.disabled) return false;
        const st = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
      };
      const metaOf = (el) =>
        `${el.getAttribute('name') || ''} ${el.getAttribute('id') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`;
      const isOtp = (el) => {
        const ac = String(el.getAttribute('autocomplete') || '').toLowerCase();
        if (ac.includes('one-time-code')) return true;
        return otpRe.test(metaOf(el));
      };

      for (const el of document.querySelectorAll('input[type="password"]')) el.__mcpWasPassword = true;
      const pwInputs = Array.from(document.querySelectorAll('input')).filter(
        (el) => (el.type === 'password' || el.__mcpWasPassword) && isVisible(el) && !isOtp(el),
      );
      const filledPw = pwInputs.find((el) => el.value && el.value.length > 0) || null;

      const userSelectors = [
        'input[autocomplete="username"]',
        'input[autocomplete="email"]',
        'input[type="email"]',
        'input[type="text"]',
        'input:not([type])',
      ];
      const scope = filledPw?.form || pwInputs[0]?.form || document;
      const candidates = [];
      for (const sel of userSelectors) {
        for (const el of scope.querySelectorAll(sel)) {
          if (!candidates.includes(el) && !el.__mcpWasPassword && isVisible(el) && !isOtp(el) && el.value && el.value.trim()) {
            candidates.push(el);
          }
        }
      }
      const userHintRe = /(mail|email|user|login|account|id)/i;
      const pickedUser =
        candidates.find((el) => el.type === 'email' || /username|email/i.test(el.getAttribute('autocomplete') || '')) ||
        candidates.find((el) => userHintRe.test(metaOf(el))) ||
        (filledPw ? candidates[0] : null);

      const username = pickedUser ? pickedUser.value.trim() : '';
      const password = filledPw ? filledPw.value : '';
      if (!username && !password) return null;
      return {
        url: window.location.href,
        title: document.title || '',
        username,
        password,
      };
    });
  } catch {
    return null;
  }
}
