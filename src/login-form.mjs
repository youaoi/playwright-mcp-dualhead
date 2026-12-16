/**
 * Login form structure: which input holds which value. Stored in the Bitwarden
 * item (custom field `mcp_form`, never with values) so forms with three or more
 * fields can be filled again.
 */
export const FORM_FIELD_NAME = 'mcp_form';
const RESERVED_NAMES = new Set([FORM_FIELD_NAME, 'mcp_key']);
const ROLES = new Set(['username', 'password', 'extra']);
const MAX_FIELDS = 10;

/**
 * Read the filled login inputs of the current document. Runs inside the page
 * (also serialized into an init script), so it must stay self-contained.
 */
export function collectLoginFields() {
  const otpRe =
    /(^|[^a-z0-9])(otp|totp|2fa|mfa|one[-_\s]?time|auth[-_\s]?code|verification[-_\s]?code|security[-_\s]?code|sms[-_\s]?code)(?=$|[^a-z0-9])/i;
  const skipRe = /captcha|search|検索|認証コード|確認コード|搜索|搜尋|검색|验证码|驗證碼|校验码|校驗碼|动态码|動態碼|인증 ?번호|인증 ?코드|보안 ?문자|자동 ?입력 ?방지/i;

  for (const el of document.querySelectorAll('input[type="password"]')) el.__mcpWasPassword = true;

  const isPassword = (el) => el.type === 'password' || el.__mcpWasPassword === true;
  const isVisible = (el) => {
    if (!el || el.disabled) return false;
    const st = window.getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  };
  const labelOf = (el) =>
    String(
      el.labels?.[0]?.innerText ||
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.getAttribute('name') ||
        '',
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 40);
  const metaOf = (el) =>
    `${el.getAttribute('name') || ''} ${el.getAttribute('id') || ''} ${el.getAttribute('placeholder') || ''} ${el.getAttribute('aria-label') || ''}`;
  const autocompleteOf = (el) => String(el.getAttribute('autocomplete') || '').toLowerCase();
  const usable = (el) =>
    isVisible(el) &&
    el.value &&
    el.value.trim() &&
    !autocompleteOf(el).includes('one-time-code') &&
    !otpRe.test(metaOf(el)) &&
    !skipRe.test(`${metaOf(el)} ${labelOf(el)}`) &&
    el.type !== 'search';

  const selectorOf = (el) => {
    const unique = (sel) => {
      try {
        return document.querySelectorAll(sel).length === 1;
      } catch {
        return false;
      }
    };
    const attr = (name) => {
      const value = el.getAttribute(name);
      return value ? `input[${name}=${JSON.stringify(value)}]` : '';
    };
    const autocomplete = autocompleteOf(el);
    const id = el.getAttribute('id') || '';
    const candidates = [
      attr('name'),
      autocomplete && !['on', 'off', 'new-password'].includes(autocomplete) ? attr('autocomplete') : '',
      // Skip ids that look generated per page load.
      id && !/\d{3,}|:|[-_][a-z0-9]{8,}$/i.test(id) ? `#${CSS.escape(id)}` : '',
      attr('placeholder'),
      attr('aria-label'),
      attr('type'),
    ];
    return candidates.find((sel) => sel && unique(sel)) || '';
  };

  const inputs = Array.from(document.querySelectorAll('input'));
  const passwords = inputs.filter((el) => isPassword(el) && usable(el));
  const passwordInput = passwords[0] || null;
  const anyPassword = passwordInput || inputs.find((el) => isPassword(el) && isVisible(el));
  const scope = anyPassword?.form || document;
  const texts = Array.from(scope.querySelectorAll('input')).filter(
    (el) => !isPassword(el) && ['text', 'email', 'tel', 'number', 'url'].includes(el.type) && usable(el),
  );

  const isConfirm = (el) => /confirm|re[-_ ]?enter|re[-_ ]?type|repeat|again|mail[-_]?2(?![a-z0-9])|確認|再入力|もう一度|确认|再次输入|再次輸入|重复|重複輸入|再输入|再一次|(?<!중복 ?)확인|재입력|다시 ?입력/i.test(`${metaOf(el)} ${labelOf(el)}`);
  // "Type it again" inputs repeat a value that is already recorded.
  const own = texts.filter(
    (el) => !(isConfirm(el) && texts.some((other) => other !== el && !isConfirm(other) && other.value.trim() === el.value.trim())),
  );

  const userScore = (el) => {
    const hint = `${metaOf(el)} ${labelOf(el)}`;
    if (/username|email/.test(autocompleteOf(el))) return 100;
    if (el.type === 'email') return 80;
    if (/company|corp|organi[sz]ation|tenant|domain|group|企業|会社|法人|組織|団体|契約|公司|企业|单位|單位|组织|회사|법인|기업|조직/i.test(hint)) return 20;
    if (/user|login|ユーザ|利用者|ログイン|用户|用戶|登录|登入|사용자|아이디|로그인/i.test(hint)) return 70;
    if (/mail|account|メール|アカウント|邮箱|郵箱|邮件|郵件|账号|帳號|账户|帳戶|手机号|手機號|메일|계정/i.test(hint)) return 60;
    if (/id/i.test(hint)) return 30;
    return 10;
  };
  // Ties go to the later input, which is the one closest to the password.
  let userInput = null;
  for (const el of own) {
    if (!userInput || userScore(el) >= userScore(userInput)) userInput = el;
  }
  if (userInput && !passwordInput && userScore(userInput) < 30) userInput = null;

  const describe = (el, role) => ({ role, selector: selectorOf(el), label: labelOf(el) });
  const fields = [];
  for (const el of own) {
    fields.push(
      el === userInput ? describe(el, 'username') : { ...describe(el, 'extra'), value: el.value.trim(), secret: false },
    );
  }
  if (passwordInput) {
    fields.push(describe(passwordInput, 'password'));
    for (const el of passwords.slice(1)) {
      if (autocompleteOf(el) === 'new-password' || el.value === passwordInput.value) continue;
      fields.push({ ...describe(el, 'extra'), value: el.value, secret: true });
    }
  }
  if (fields.length === 0) return null;

  return {
    url: window.location.href,
    title: document.title || '',
    username: userInput ? userInput.value.trim() : '',
    password: passwordInput ? passwordInput.value : '',
    fields: fields.slice(0, 10),
  };
}

/**
 * Turn captured fields into Bitwarden custom fields and the value-free form description.
 */
export function planCustomFields(fields = [], path = '') {
  const used = new Set(RESERVED_NAMES);
  const customFields = [];
  const formFields = [];

  for (const field of fields.slice(0, MAX_FIELDS)) {
    if (!field || !ROLES.has(field.role)) continue;
    if (field.role !== 'extra') {
      if (field.selector) formFields.push({ role: field.role, selector: field.selector });
      continue;
    }
    if (!field.value) continue;
    const base = String(field.label || 'field').trim() || 'field';
    let name = base;
    for (let i = 2; used.has(name.toLowerCase()); i += 1) name = `${base} ${i}`;
    used.add(name.toLowerCase());
    customFields.push({ name, value: String(field.value), secret: Boolean(field.secret) });
    if (field.selector) {
      formFields.push({ role: 'extra', selector: field.selector, name, secret: Boolean(field.secret) });
    }
  }

  const form = formFields.length > 0 ? { v: 1, path: String(path || ''), fields: formFields } : null;
  return { customFields, form };
}

/** Parse and sanitize a stored `mcp_form` value; values are never carried over. */
export function parseFormMeta(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || !Array.isArray(parsed.fields)) return null;
  const fields = parsed.fields
    .filter((f) => f && ROLES.has(f.role) && typeof f.selector === 'string' && f.selector.length <= 300)
    .filter((f) => f.role !== 'extra' || typeof f.name === 'string')
    .slice(0, MAX_FIELDS)
    .map((f) => ({
      role: f.role,
      selector: f.selector,
      ...(f.role === 'extra' ? { name: f.name, secret: Boolean(f.secret) } : {}),
    }));
  if (fields.length === 0) return null;
  return { v: 1, path: typeof parsed.path === 'string' ? parsed.path : '', fields };
}

/**
 * True unless the item is known to be the same account: every captured identifier
 * (e.g. company ID) must match, and none the item was saved with may be missing.
 * Otherwise a new item is created rather than destroying another account.
 */
export function hasConflictingExtra(item, customFields = []) {
  const existing = item?.fields ?? [];
  const identifiers = customFields.filter((field) => !field.secret);
  if (identifiers.some((field) => !existing.some((f) => f?.name === field.name && f.value === field.value))) {
    return true;
  }
  const saved = parseFormMeta(existing.find((f) => f?.name === FORM_FIELD_NAME)?.value);
  return (saved?.fields ?? []).some(
    (f) => f.role === 'extra' && !f.secret && !identifiers.some((field) => field.name === f.name),
  );
}

/**
 * Merge captured extras and form into the item's fields. Only fields a previous
 * save created (listed in `mcp_form`) are updated; the user's own are left alone.
 */
export function mergeItemFields(existingFields = [], { customFields = [], form = null } = {}) {
  const fields = (existingFields ?? []).map((f) => ({ ...f }));
  const index = fields.findIndex((f) => f?.name === FORM_FIELD_NAME);
  const previous = index >= 0 ? parseFormMeta(fields[index].value) : null;
  const owned = new Set((previous?.fields ?? []).map((f) => f.name).filter(Boolean));
  const renamed = new Map();

  for (const custom of customFields) {
    let name = custom.name;
    let found = fields.find((f) => f?.name === name);
    for (let i = 2; found && found.value !== custom.value; i += 1) {
      if (owned.has(found.name) && (found.type === 0 || found.type === 1)) break;
      name = `${custom.name} ${i}`;
      found = fields.find((f) => f?.name === name);
    }
    if (found) found.value = custom.value;
    else fields.push({ name, value: custom.value, type: 1, linkedId: null });
    renamed.set(custom.name, name);
  }
  if (!form) return fields;

  const current = form.fields.map((f) => (f.name ? { ...f, name: renamed.get(f.name) ?? f.name } : f));
  const names = new Set(current.map((f) => f.name).filter(Boolean));
  const kept = (previous?.fields ?? []).filter((f) => f.role === 'extra' && !names.has(f.name));
  const value = JSON.stringify({ ...form, fields: [...current, ...kept] });
  const metaIndex = fields.findIndex((f) => f?.name === FORM_FIELD_NAME);
  if (metaIndex >= 0) fields[metaIndex].value = value;
  else fields.push({ name: FORM_FIELD_NAME, value, type: 0, linkedId: null });
  return fields;
}
