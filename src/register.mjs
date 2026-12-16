/**
 * Sign-up support: the AI learns which inputs a form has and what they accept,
 * and supplies the values. The password is made here, saved to the password
 * manager before it is typed, and never shown to the AI.
 */
import crypto from 'node:crypto';
import vm from 'node:vm';
import { settleWithin } from './auto-login.mjs';

const MAX_INPUTS = 40;
const TEXT_LIMIT = 200;
const RULE_LIMIT = 12;
const PAGE_WAIT_MS = 5000;
const SETTLE_AFTER_BLUR_MS = 800;

export const NEW_PASSWORD = 'new_password';
export const DEFAULT_PASSWORD_LENGTH = 20;
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 64;
export const DEFAULT_SYMBOLS = '-_!@';

/**
 * Runs in the page: number the inputs a person fills in, with what the page says
 * about them. Values are never read, only whether an input holds one.
 */
function collectRegistrationInputs({ mark, maxInputs, textLimit, ruleLimit }) {
  const clip = (text) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, textLimit);
  // Only what a person can see; hidden text could carry instructions aimed at the AI.
  const seen = (el) => {
    if (!el || !el.isConnected) return false;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && !el.closest('[aria-hidden="true"]');
  };
  const fillable = (el) => {
    if (el.disabled || el.readOnly || !seen(el) || el.tabIndex < 0) return false;
    if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA') return true;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    const hint = `${el.name} ${el.id} ${el.placeholder}`;
    return ['text', 'email', 'tel', 'number', 'url', 'password', 'date', 'search'].includes(type) && !/search|検索|搜索|搜尋|검색/i.test(hint) && type !== 'search';
  };
  // innerText leaves out what is not rendered (display:none, visibility:hidden) and input values.
  const visibleText = (root) => clip(root.innerText);
  const textOf = (ids) =>
    clip(
      String(ids || '')
        .split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter((el) => el && seen(el))
        .map((el) => el.innerText)
        .join(' '),
    );

  const all = Array.from(document.querySelectorAll('input, select, textarea')).filter(fillable).slice(0, maxInputs);
  const inputs = all.map((el, index) => {
    el.setAttribute('data-mcp-reg', `${mark}-${index + 1}`);
    // The closest box that holds this input and no other: its own notes.
    let box = el.parentElement;
    while (box?.parentElement && box.parentElement.querySelectorAll('input, select, textarea').length <= 1) {
      box = box.parentElement;
    }
    const label = clip(el.labels?.[0]?.innerText || textOf(el.getAttribute('aria-labelledby')) || el.getAttribute('aria-label'));
    const near = box && box !== document.body ? visibleText(box) : '';
    const type = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : el.tagName.toLowerCase();
    const masked = type === 'password' || (window.getComputedStyle(el).webkitTextSecurity || 'none') !== 'none';
    return {
      input: index + 1,
      type,
      name: clip(el.getAttribute('name')).slice(0, 60),
      autocomplete: clip(el.getAttribute('autocomplete')).slice(0, 60),
      inputmode: clip(el.getAttribute('inputmode')).slice(0, 20),
      required: el.required || el.getAttribute('aria-required') === 'true',
      minlength: el.minLength > 0 ? el.minLength : null,
      maxlength: el.maxLength > 0 ? el.maxLength : null,
      pattern: el.getAttribute('pattern') ? String(el.getAttribute('pattern')).slice(0, textLimit) : null,
      // Shown as text by a "show password" toggle, but still a password input.
      secret:
        masked ||
        Boolean(el.__mcpWasPassword) ||
        el.hasAttribute('data-mcp-secret') ||
        /^(new|current)-password$/i.test(el.getAttribute('autocomplete') || ''),
      label,
      placeholder: clip(el.getAttribute('placeholder')),
      title: clip(el.getAttribute('title')),
      described: textOf(el.getAttribute('aria-describedby')),
      legend: clip(el.closest('fieldset')?.querySelector('legend')?.innerText),
      near: near && near !== label ? near : '',
      options:
        el.tagName === 'SELECT'
          ? Array.from(el.options)
              .slice(0, 30)
              .map((o) => clip(o.textContent).slice(0, 40))
          : null,
      filled: el.tagName === 'SELECT' ? el.selectedIndex > 0 : Boolean(el.value),
    };
  });

  // Rules written anywhere in the form, such as "8 or more characters, letters and digits".
  const ruleRe = /文字|半角|全角|カナ|かな|英数|英字|数字|記号|大文字|小文字|以上|以内|以下|桁|字符|字母|数字|符号|大写|小写|大寫|小寫|至少|\d ?[-~～到至] ?\d+ ?位|문자|숫자|기호|특수|대문자|소문자|영문|이상|이하|자리|characters?|letters?|digits?|numbers?|symbols?|upper|lower|special|at least|or more|maximum|minimum/i;
  const scope = all[0]?.form || all[0]?.closest('main') || document.body;
  const rules = [];
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node && rules.length < ruleLimit; node = walker.nextNode()) {
    const text = clip(node.textContent);
    if (text.length < 4 || !ruleRe.test(text) || !seen(node.parentElement)) continue;
    if (node.parentElement.closest('select, option, script, style, button')) continue;
    if (!rules.includes(text)) rules.push(text);
  }
  return { inputs, rules };
}

/** Number the sign-up inputs of the page. Throws when the page does not answer. */
export async function listRegistrationInputs(page) {
  const token = `mcp-${crypto.randomBytes(4).toString('hex')}`;
  const found = await settleWithin(
    page.evaluate(collectRegistrationInputs, { mark: token, maxInputs: MAX_INPUTS, textLimit: TEXT_LIMIT, ruleLimit: RULE_LIMIT }),
    PAGE_WAIT_MS,
  );
  if (!found) throw new Error('The page did not answer (an open dialog?).');
  return {
    token,
    rules: found.rules,
    inputs: found.inputs.map((input) => ({ ...input, selector: `[data-mcp-reg="${token}-${input.input}"]` })),
  };
}

/** The list as text for the AI. Everything taken from the page is marked as such. */
export function formatRegistrationInputs({ inputs, rules }) {
  const show = (key, value) => (value === null || value === '' || value === false ? '' : ` ${key}=${JSON.stringify(value)}`);
  const lines = inputs.map((f) =>
    [
      `${f.input}. type=${f.type}${f.secret ? ' (password: use "new_password")' : ''}`,
      show('label', f.label),
      show('name', f.name),
      show('autocomplete', f.autocomplete),
      show('inputmode', f.inputmode),
      f.required ? ' required' : '',
      show('minlength', f.minlength),
      show('maxlength', f.maxlength),
      show('pattern', f.pattern),
      show('placeholder', f.placeholder),
      show('title', f.title),
      show('described', f.described),
      show('legend', f.legend),
      show('near', f.near),
      f.options ? ` options=${JSON.stringify(f.options)}` : '',
      f.filled ? ' (has a value)' : '',
    ].join(''),
  );
  const ruleLines = rules.length > 0 ? ['', 'Rules written on the page:', ...rules.map((r) => `- ${JSON.stringify(r)}`)] : [];
  return [...lines, ...ruleLines].join('\n');
}

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const DIGITS = '0123456789';

function pick(chars) {
  return chars[crypto.randomInt(chars.length)];
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function toPattern(pattern) {
  if (!pattern) return null;
  try {
    return new RegExp(`^(?:${pattern})$`, 'v');
  } catch {
    try {
      return new RegExp(`^(?:${pattern})$`, 'u');
    } catch {
      return null;
    }
  }
}

const PATTERN_LIMIT_MS = 50;

/** A page's pattern runs with a time limit: a hostile one must not freeze the server. */
function matchesWithin(re, value) {
  try {
    return vm.runInNewContext('re.test(value)', { re, value }, { timeout: PATTERN_LIMIT_MS });
  } catch {
    throw new Error('The page\'s pattern is too complex to check. Leave the password to the user.');
  }
}

/**
 * Make a password that meets the rules the AI read from the page and the limits
 * of the inputs, but never weaker than our floor: at least 12 characters (fewer
 * only when the site allows no more), and always letters and digits.
 */
export function generatePassword(rules = {}, inputs = []) {
  const numbers = (key) => inputs.map((i) => i[key]).filter((n) => Number.isInteger(n) && n > 0);
  const ruleMax = Number.isInteger(rules.maxLength) && rules.maxLength > 0 ? rules.maxLength : Infinity;
  // Only the input itself may push the length below our floor; rules passed by the AI may not.
  const inputMax = Math.min(...numbers('maxlength'), Infinity);
  const floor = Math.min(MIN_PASSWORD_LENGTH, inputMax);
  const maxAllowed = Math.min(inputMax, Math.max(ruleMax, floor), MAX_PASSWORD_LENGTH);
  const ruleMin = Number.isInteger(rules.minLength) ? Math.min(rules.minLength, MAX_PASSWORD_LENGTH) : 0;
  const siteMin = Math.max(ruleMin, ...numbers('minlength'), 1);
  if (maxAllowed < siteMin) throw new Error(`The length rules contradict each other (at most ${maxAllowed}, at least ${siteMin}).`);
  if (maxAllowed < 8) throw new Error(`The site allows only ${maxAllowed} characters, too short for a safe password. Leave the password to the user.`);
  const length = Math.min(maxAllowed, Math.max(DEFAULT_PASSWORD_LENGTH, siteMin, floor));

  const forbidden = new Set(String(rules.forbidden || ''));
  const keep = (chars) => [...chars].filter((c) => !forbidden.has(c)).join('');
  if (rules.digit === false) throw new Error('A password without digits is weaker than allowed here. Leave the password to the user.');
  if (rules.lower === false && rules.upper === false) {
    throw new Error('A password without letters is weaker than allowed here. Leave the password to the user.');
  }
  let symbols = '';
  if (rules.symbol !== false) {
    const given = typeof rules.allowedSymbols === 'string' && rules.allowedSymbols ? rules.allowedSymbols : DEFAULT_SYMBOLS;
    symbols = keep([...new Set(given)].filter((c) => /^[\x21-\x7e]$/.test(c) && !/[a-z0-9]/i.test(c)).join(''));
  }
  const classes = [rules.lower === false ? '' : keep(LOWER), rules.upper === false ? '' : keep(UPPER), keep(DIGITS), symbols].filter(Boolean);
  if (!classes.some((c) => /[a-z]/i.test(c)) || !classes.some((c) => /[0-9]/.test(c))) {
    throw new Error('The forbidden characters leave no letters or digits.');
  }
  if (rules.symbol === true && !symbols) throw new Error('A symbol is required, but no allowed symbol is left.');
  if (classes.length > length) throw new Error('The password is too short to hold every required kind of character.');
  const pool = classes.join('');
  // A tiny alphabet would make the "generated" password guessable.
  if (pool.length < 36 || (length < MIN_PASSWORD_LENGTH ? false : length * Math.log2(pool.length) < 64)) {
    throw new Error('These rules leave too few possible passwords to be safe. Leave the password to the user.');
  }

  const patterns = inputs.map((i) => toPattern(i.pattern)).filter(Boolean);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const chars = classes.map(pick);
    while (chars.length < length) chars.push(pick(pool));
    const password = shuffle(chars).join('');
    if (patterns.every((re) => matchesWithin(re, password))) return password;
  }
  // Symbols were our guess, not the page's rule: try without them.
  if (rules.symbol === undefined && symbols) return generatePassword({ ...rules, symbol: false }, inputs);
  throw new Error('No password matching the page\'s pattern could be made. Read the rules again and pass passwordRules.');
}

/** Runs in the page: what the page says about each input now. */
function readValidation(selectors) {
  const errorRe = /error|invalid|alert|warning|danger|エラー/i;
  const seen = (el) => {
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && window.getComputedStyle(el).visibility !== 'hidden';
  };
  const perInput = selectors.map((selector) => {
    const el = document.querySelector(selector);
    if (!el) return { gone: true, message: '', invalid: false, near: '' };
    let box = el.parentElement;
    while (box?.parentElement && box.parentElement.querySelectorAll('input, select, textarea').length <= 1) {
      box = box.parentElement;
    }
    return {
      gone: false,
      message: el.validationMessage || '',
      invalid: el.getAttribute('aria-invalid') === 'true' || (el.matches(':invalid') && Boolean(el.value)),
      near: box && box !== document.body ? String(box.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 300) : '',
    };
  });
  const alerts = Array.from(document.querySelectorAll('[role="alert"], [aria-live], [class]'))
    .filter((el) => (el.getAttribute('role') === 'alert' || el.hasAttribute('aria-live') || errorRe.test(el.className?.baseVal ?? el.className)) && seen(el))
    .map((el) => String(el.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 200))
    .filter(Boolean);
  return { perInput, alerts: [...new Set(alerts)].slice(0, 20) };
}

export async function readRegistrationState(page, selectors) {
  return settleWithin(page.evaluate(readValidation, selectors), PAGE_WAIT_MS);
}

/** Leave every filled input, so that checks on blur run, then wait for them. */
export async function blurInputs(page, selectors) {
  await settleWithin(
    page.evaluate((list) => {
      for (const selector of list) {
        const el = document.querySelector(selector);
        if (!el) continue;
        el.focus();
        el.blur();
        el.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      }
    }, selectors),
    PAGE_WAIT_MS,
  );
  await page.waitForTimeout(SETTLE_AFTER_BLUR_MS);
}

/** What appeared after filling, per input and for the page, as text for the AI. */
export function describeValidation(inputs, before, after) {
  if (!after) return ['The page did not answer after filling; check it with browser_snapshot.'];
  const lines = [];
  inputs.forEach((input, index) => {
    const now = after.perInput[index];
    const was = before?.perInput[index];
    if (!now || now.gone) {
      lines.push(`${input.input}. the input is gone from the page`);
      return;
    }
    const notes = [];
    if (now.message) notes.push(`browser says ${JSON.stringify(now.message)}`);
    if (now.invalid) notes.push('marked invalid');
    if (now.near && now.near !== was?.near) notes.push(`text near it now reads ${JSON.stringify(now.near)}`);
    if (notes.length > 0) lines.push(`${input.input}. ${notes.join('; ')}`);
  });
  const fresh = after.alerts.filter((text) => !(before?.alerts ?? []).includes(text));
  for (const text of fresh) lines.push(`page message: ${JSON.stringify(text)}`);
  return lines;
}
