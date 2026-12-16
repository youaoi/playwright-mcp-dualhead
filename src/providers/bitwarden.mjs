import { execFile, execFileSync } from 'node:child_process';
import {
  checkGuiAvailability,
  clampWaitTimeoutSeconds,
  sendDesktopNotification,
} from '../handoff.mjs';
import {
  FORM_FIELD_NAME,
  hasConflictingExtra,
  mergeItemFields,
  parseFormMeta,
  planCustomFields,
} from '../login-form.mjs';
import { getMessages } from '../i18n.mjs';
import {
  DEFAULT_CREDENTIAL_SCOPE,
  deleteMacKeychainSecret,
  extractHostsFromUris,
  findCliBinary,
  formatDotenvValue,
  loadSecretsFile,
  normalizeEnvIdentifier,
  readCredentialIndexMeta,
  readMacKeychainSecret,
  resolveSecretFromEnvMap,
  runCliAsync,
  saveCredentialIndex,
  writeFileAtomic,
  writeMacKeychainSecret,
} from './shared.mjs';

export const DEFAULT_BITWARDEN_FOLDER = DEFAULT_CREDENTIAL_SCOPE;
export const BW_SESSION_KEYCHAIN_SERVICE = 'playwright-mcp-dualhead-bw-session';

let inFlightUnlock = null;

function findBwBinary() {
  const bin = findCliBinary('BW_BIN', 'bw');
  if (!bin) {
    throw new Error('Bitwarden CLI (bw) not found. Install Bitwarden CLI and run `bw login` first.');
  }
  return bin;
}

function runBwSync(bin, args, session) {
  const env = { ...process.env };
  if (session) env.BW_SESSION = session;
  return execFileSync(bin, args, {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
}

function getStoredBwSession() {
  return process.env.BW_SESSION || readMacKeychainSecret(BW_SESSION_KEYCHAIN_SERVICE) || undefined;
}

function ensureUnlockedSession(bin, { interactive = true, saveToKeychain = true } = {}) {
  const existingSession = getStoredBwSession();
  const env = existingSession ? { ...process.env, BW_SESSION: existingSession } : process.env;
  const statusObj = JSON.parse(
    execFileSync(bin, ['status'], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  );

  if (statusObj.status === 'unauthenticated') {
    throw new Error('Bitwarden CLI is not logged in. Run `bw login` first.');
  }
  if (existingSession && statusObj.status === 'unlocked') {
    return existingSession;
  }
  if (statusObj.status === 'unlocked') {
    return undefined;
  }
  if (!interactive) {
    throw new Error(
      'Bitwarden vault is locked. Run `playwright-mcp-dualhead unlock-bitwarden` (or set BW_SESSION).',
    );
  }

  console.error('Unlocking Bitwarden vault...');
  const token = execFileSync(bin, ['unlock', '--raw'], {
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'inherit'],
  }).trim();
  if (!token) {
    throw new Error('Failed to obtain Bitwarden session token from `bw unlock --raw`.');
  }
  if (saveToKeychain && process.platform === 'darwin') {
    writeMacKeychainSecret(BW_SESSION_KEYCHAIN_SERVICE, token);
  }
  return token;
}

function resolveFolderId(folders, folderName) {
  const matches = folders.filter((f) => f?.name === folderName && f?.id);
  if (matches.length === 0) {
    throw new Error(`Bitwarden folder "${folderName}" not found.`);
  }
  if (matches.length > 1) {
    throw new Error(`Multiple Bitwarden folders named "${folderName}" found; keep the name unique.`);
  }
  return matches[0].id;
}

/**
 * Build password-free auto-login metadata entries from Bitwarden items.
 */
export function buildBitwardenIndexEntries(items) {
  const entries = [];
  const usedPrefixes = new Map();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || item.type !== 1 || !item.login) continue;

    const hosts = extractHostsFromUris(item.login.uris);
    const customKeyField = (item.fields ?? []).find(
      (f) => f?.name && f.name.trim().toUpperCase() === 'MCP_KEY' && f.value,
    );
    const preferredRaw = customKeyField?.value || hosts[0]?.replace(/^www\./, '') || item.name;
    const basePrefix = normalizeEnvIdentifier(preferredRaw, `ITEM_${i + 1}`);
    const count = (usedPrefixes.get(basePrefix) ?? 0) + 1;
    usedPrefixes.set(basePrefix, count);
    const prefix = count === 1 ? basePrefix : `${basePrefix}_${count}`;

    if (hosts.length === 0) continue;

    // Structure only: the values stay in Bitwarden and are fetched at login time.
    const form = parseFormMeta((item.fields ?? []).find((f) => f?.name === FORM_FIELD_NAME)?.value);

    entries.push({
      ...(form ? { form } : {}),
      provider: 'bitwarden',
      itemId: item.id || null,
      secretPrefix: prefix,
      idAlias: customKeyField?.value ? String(customKeyField.value).trim() : null,
      name: item.name || prefix,
      hosts,
      username: item.login.username || '',
      hasPassword: Boolean(item.login.password),
      // Whether a 2FA secret exists; the secret itself never leaves Bitwarden.
      ...(item.login.totp ? { hasTotp: true } : {}),
      revisionDate: item.revisionDate || null,
      creationDate: item.creationDate || null,
    });
  }

  return entries;
}

/**
 * Legacy helper: build dotenv secrets and full entries (only used when explicitly requested).
 */
export function buildSecretsFromItems(items) {
  const lines = ['# Generated from Bitwarden by playwright-mcp-dualhead. Do not edit manually.'];
  const keys = [];
  const autoLoginEntries = [];
  const usedPrefixes = new Map();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || item.type !== 1 || !item.login) continue;

    const hosts = extractHostsFromUris(item.login.uris);
    const customKeyField = (item.fields ?? []).find(
      (f) => f?.name && f.name.trim().toUpperCase() === 'MCP_KEY' && f.value,
    );
    const preferredRaw = customKeyField?.value || hosts[0]?.replace(/^www\./, '') || item.name;
    const basePrefix = normalizeEnvIdentifier(preferredRaw, `ITEM_${i + 1}`);
    const count = (usedPrefixes.get(basePrefix) ?? 0) + 1;
    usedPrefixes.set(basePrefix, count);
    const prefix = count === 1 ? basePrefix : `${basePrefix}_${count}`;

    const candidates = [];
    if (item.login.username) {
      candidates.push([`${prefix}_USER`, item.login.username]);
    }
    if (item.login.password) {
      candidates.push([`${prefix}_PASS`, item.login.password]);
    }
    for (const field of item.fields ?? []) {
      if (!field?.name || field.value === undefined || field.value === null || field.value === '') {
        continue;
      }
      if (field.name.trim().toUpperCase() === 'MCP_KEY' || field.name === FORM_FIELD_NAME) continue;
      if (field.type !== 0 && field.type !== 1) continue;
      const fieldSuffix = normalizeEnvIdentifier(field.name, 'FIELD');
      candidates.push([`${prefix}_${fieldSuffix}`, field.value]);
    }

    for (const [key, value] of candidates) {
      if (keys.includes(key)) continue;
      keys.push(key);
      lines.push(`${key}=${formatDotenvValue(value)}`);
    }

    if (hosts.length > 0 && item.login.password) {
      autoLoginEntries.push({
        provider: 'bitwarden',
        itemId: item.id || null,
        idAlias: customKeyField?.value ? String(customKeyField.value).trim() : null,
        name: item.name || prefix,
        hosts,
        username: item.login.username || '',
        password: item.login.password,
        revisionDate: item.revisionDate || null,
        creationDate: item.creationDate || null,
      });
    }
  }

  return {
    keys,
    content: `${lines.join('\n')}\n`,
    autoLoginEntries,
  };
}

export function syncBitwarden({
  folderName = DEFAULT_BITWARDEN_FOLDER,
  jsonOutPath,
  bitwardenOutPath,
  secretsOutPath,
  writeSecretsEnv = false,
  merge = true,
  saveSessionToKeychain = true,
}) {
  const targetJsonPath = jsonOutPath || bitwardenOutPath;
  const bwBin = findBwBinary();
  const session = ensureUnlockedSession(bwBin, {
    interactive: true,
    saveToKeychain: saveSessionToKeychain,
  });

  console.error('Syncing Bitwarden vault...');
  runBwSync(bwBin, ['sync'], session);

  const folders = JSON.parse(runBwSync(bwBin, ['list', 'folders'], session));
  const folderId = resolveFolderId(folders, folderName);
  const items = JSON.parse(runBwSync(bwBin, ['list', 'items', '--folderid', folderId], session));

  if (writeSecretsEnv && secretsOutPath) {
    const { keys, content, autoLoginEntries } = buildSecretsFromItems(items);
    if (autoLoginEntries.length === 0 && keys.length === 0) {
      throw new Error(`No login items found in Bitwarden folder "${folderName}".`);
    }
    writeFileAtomic(secretsOutPath, content);
    const mergedEntries = saveCredentialIndex({
      jsonOutPath: targetJsonPath,
      provider: 'bitwarden',
      meta: { folder: folderName },
      entries: autoLoginEntries,
      merge,
    });
    return { keys, autoLoginEntries, totalEntries: mergedEntries.length };
  }

  const indexEntries = buildBitwardenIndexEntries(items);
  if (indexEntries.length === 0) {
    throw new Error(`No login items with valid URLs found in Bitwarden folder "${folderName}".`);
  }

  const mergedEntries = saveCredentialIndex({
    jsonOutPath: targetJsonPath,
    provider: 'bitwarden',
    meta: { folder: folderName },
    entries: indexEntries,
    merge,
  });

  return { keys: [], autoLoginEntries: indexEntries, totalEntries: mergedEntries.length };
}

export function parseMacUnlockDialogOutput(stdout) {
  const clean = String(stdout ?? '').replace(/\r?\n$/, '');
  if (clean === 'TIMEOUT') return { action: 'timeout' };
  if (clean === 'HANDOFF') return { action: 'handoff' };
  if (clean.startsWith('UNLOCK\n')) {
    return { action: 'unlock', password: clean.slice('UNLOCK\n'.length) };
  }
  if (clean.startsWith('UNLOCK\r\n')) {
    return { action: 'unlock', password: clean.slice('UNLOCK\r\n'.length) };
  }
  return { action: 'cancel' };
}

function promptMacBitwardenUnlock({
  promptText,
  notifyText,
  manualButtonLabel = null,
  cancelButtonLabel,
  lang = 'en',
  notify = true,
  timeoutSeconds = 35,
}) {
  const msg = getMessages(lang);
  sendDesktopNotification(msg.bwUnlockTitle, notifyText, { enabled: notify }).catch(() => {});

  const cancelBtn = cancelButtonLabel || msg.bwUnlockCancel;
  const buttons = manualButtonLabel
    ? [cancelBtn, manualButtonLabel, msg.bwUnlockConfirm]
    : [cancelBtn, msg.bwUnlockConfirm];

  const script = [
    'on run argv',
    '  set promptMsg to item 1 of argv',
    '  set dlgTitle to item 2 of argv',
    '  set btnCancel to item 3 of argv',
    '  set btnUnlock to item 4 of argv',
    '  set timeoutSec to (item 5 of argv) as integer',
    '  set btnManual to item 6 of argv',
    '  if btnManual is not "" then',
    '    set btnList to {btnCancel, btnManual, btnUnlock}',
    '  else',
    '    set btnList to {btnCancel, btnUnlock}',
    '  end if',
    '  activate',
    '  set res to display dialog promptMsg with title dlgTitle default answer "" with hidden answer buttons btnList cancel button btnCancel default button btnUnlock giving up after timeoutSec',
    '  if gave up of res then',
    '    return "TIMEOUT"',
    '  end if',
    '  if btnManual is not "" and button returned of res is btnManual then',
    '    return "HANDOFF"',
    '  end if',
    '  return "UNLOCK" & linefeed & (text returned of res)',
    'end run',
  ].join('\n');

  const argv = [
    '-e',
    script,
    promptText,
    msg.bwUnlockTitle,
    cancelBtn,
    msg.bwUnlockConfirm,
    String(timeoutSeconds),
    manualButtonLabel || '',
  ];

  return new Promise((resolve, reject) => {
    execFile(
      'osascript',
      argv,
      { encoding: 'utf8', timeout: (timeoutSeconds + 10) * 1000 },
      (err, stdout, stderr) => {
        if (err) {
          const errText = `${err.message || ''} ${stderr || ''}`;
          if (/User canceled|-128/i.test(errText)) {
            resolve({ action: 'cancel' });
            return;
          }
          reject(new Error(`Bitwarden unlock dialog failed: ${err.message}`));
          return;
        }
        resolve(parseMacUnlockDialogOutput(stdout));
      },
    );
  });
}

async function readBwStatus(bwBin, session) {
  const env = session ? { ...process.env, BW_SESSION: session } : { ...process.env };
  const statusRaw = await runCliAsync(bwBin, ['status'], { env, timeout: 15000 });
  return { statusObj: JSON.parse(statusRaw), env };
}

async function runInteractiveUnlock({
  bwBin,
  promptText,
  notifyText,
  manualButtonLabel = null,
  cancelButtonLabel,
  lang = 'en',
  notify = true,
  timeoutSeconds = 35,
}) {
  const promptTimeout = Math.max(30, clampWaitTimeoutSeconds(timeoutSeconds));
  const promptRes = await promptMacBitwardenUnlock({
    promptText,
    notifyText,
    manualButtonLabel,
    cancelButtonLabel,
    lang,
    notify,
    timeoutSeconds: promptTimeout,
  });

  if (promptRes.action === 'handoff') {
    throw Object.assign(new Error('Bitwarden is locked; user chose manual browser login.'), {
      code: 'MANUAL_HANDOFF',
    });
  }
  if (promptRes.action === 'cancel') {
    throw Object.assign(new Error('Bitwarden unlock was cancelled by user.'), { code: 'UNLOCK_CANCELLED' });
  }
  if (promptRes.action === 'timeout') {
    throw Object.assign(new Error(`Bitwarden unlock dialog timed out after ${promptTimeout}s.`), {
      code: 'UNLOCK_TIMEOUT',
    });
  }
  if (!promptRes.password) {
    throw new Error('Bitwarden unlock failed: empty master password.');
  }

  let unlockedToken;
  try {
    unlockedToken = (
      await runCliAsync(bwBin, ['unlock', '--raw', '--passwordenv', 'BW_MASTER_PASSWORD'], {
        env: { ...process.env, BW_MASTER_PASSWORD: promptRes.password },
        timeout: 30000,
      })
    ).trim();
  } catch (err) {
    throw new Error(`Bitwarden unlock failed (wrong master password or decryption error): ${err.message}`);
  }
  if (!unlockedToken) {
    throw new Error('Failed to obtain Bitwarden session token from `bw unlock --raw`.');
  }

  writeMacKeychainSecret(BW_SESSION_KEYCHAIN_SERVICE, unlockedToken);
  return unlockedToken;
}

export function entryNeedsBitwardenUnlock(entry, activeSecrets = {}) {
  const provider = entry?.provider ? String(entry.provider).toLowerCase() : 'bitwarden';
  if (provider !== 'bitwarden') return false;
  if (entry?.password) return false;
  if (resolveSecretFromEnvMap(entry, activeSecrets, 'password')) return false;
  return true;
}

/**
 * Non-blocking startup helper: if Bitwarden entries are configured without a valid session,
 * prompts via the macOS secure dialog right at MCP startup when Desktop GUI is available.
 */
export async function ensureBitwardenSessionOnStartup({
  entries = [],
  secrets = {},
  secretsPath,
  lang = 'en',
  notify = true,
  timeoutSeconds = 45,
} = {}) {
  if (process.platform !== 'darwin') {
    return { status: 'unsupported_platform' };
  }
  const activeSecrets = {
    ...secrets,
    ...(secretsPath ? loadSecretsFile(secretsPath) : {}),
  };
  if (!entries.some((entry) => entryNeedsBitwardenUnlock(entry, activeSecrets))) {
    return { status: 'not_needed' };
  }

  const bwBin = findCliBinary('BW_BIN', 'bw');
  if (!bwBin) {
    console.error('[playwright-mcp-dualhead] Bitwarden CLI (bw) not found; skipping startup unlock dialog.');
    return { status: 'bw_not_found' };
  }

  if (inFlightUnlock) {
    await inFlightUnlock.catch(() => null);
  }

  let statusObj;
  try {
    ({ statusObj } = await readBwStatus(bwBin, getStoredBwSession()));
  } catch (err) {
    console.error(`[playwright-mcp-dualhead] Failed to check Bitwarden status on startup: ${err.message}`);
    return { status: 'error' };
  }

  if (statusObj.status === 'unlocked') {
    return { status: 'already_unlocked' };
  }
  if (statusObj.status === 'unauthenticated') {
    console.error('[playwright-mcp-dualhead] Bitwarden CLI is not logged in; skipping startup unlock dialog.');
    return { status: 'unauthenticated' };
  }

  const gui = await checkGuiAvailability();
  if (!gui.available) {
    console.error(`[playwright-mcp-dualhead] Bitwarden is locked on startup (${gui.reason}); skipping unlock dialog.`);
    return { status: 'gui_unavailable' };
  }

  const msg = getMessages(lang);
  inFlightUnlock = runInteractiveUnlock({
    bwBin,
    promptText: msg.bwStartupUnlockPrompt,
    notifyText: msg.bwStartupUnlockNotify,
    cancelButtonLabel: msg.bwUnlockLater,
    lang,
    notify,
    timeoutSeconds,
  });

  try {
    await inFlightUnlock;
    console.error('[playwright-mcp-dualhead] Bitwarden unlocked on startup and BW_SESSION stored in macOS Keychain.');
    return { status: 'unlocked' };
  } catch (err) {
    console.error(`[playwright-mcp-dualhead] Startup Bitwarden unlock did not complete: ${err.message}`);
    return { status: 'deferred', message: err.message };
  } finally {
    inFlightUnlock = null;
  }
}

async function ensureBitwardenEnvAsync({
  bwBin,
  itemLabel = 'Bitwarden',
  lang = 'en',
  notify = true,
  interactiveUnlock = true,
  allowManualHandoff = false,
  timeoutSeconds,
} = {}) {
  // If an unlock dialog is currently open, wait for it before checking status or prompting again.
  if (inFlightUnlock) {
    await inFlightUnlock.catch(() => null);
  }

  let statusObj;
  let env;
  try {
    ({ statusObj, env } = await readBwStatus(bwBin, getStoredBwSession()));
  } catch (err) {
    throw new Error(`Failed to check Bitwarden status: ${err.message}`);
  }

  if (statusObj.status === 'unauthenticated') {
    throw new Error('Bitwarden CLI is not logged in. Run `bw login` and `playwright-mcp-dualhead unlock-bitwarden`.');
  }

  if (statusObj.status !== 'unlocked') {
    if (!interactiveUnlock || process.platform !== 'darwin') {
      throw new Error(
        'Bitwarden vault is locked. Run `playwright-mcp-dualhead unlock-bitwarden` (or set BW_SESSION).',
      );
    }

    const gui = await checkGuiAvailability();
    if (!gui.available) {
      throw new Error(
        `Bitwarden vault is locked (${gui.reason}). Unlock your screen or run \`playwright-mcp-dualhead unlock-bitwarden\`.`,
      );
    }

    const msg = getMessages(lang);
    inFlightUnlock = runInteractiveUnlock({
      bwBin,
      promptText: msg.bwUnlockPrompt(itemLabel),
      notifyText: msg.bwUnlockNotify(itemLabel),
      manualButtonLabel: allowManualHandoff ? msg.bwUnlockManual : null,
      cancelButtonLabel: msg.bwUnlockCancel,
      lang,
      notify,
      timeoutSeconds,
    });

    try {
      const unlockedToken = await inFlightUnlock;
      env.BW_SESSION = unlockedToken;
    } finally {
      inFlightUnlock = null;
    }
  }

  return env;
}

export async function syncBitwardenAsync({
  folderName = DEFAULT_BITWARDEN_FOLDER,
  jsonOutPath,
  merge = true,
  lang = 'en',
  notify = true,
  interactiveUnlock = true,
  timeoutSeconds,
} = {}) {
  if (!jsonOutPath) {
    throw new Error('jsonOutPath is required to sync Bitwarden credentials.');
  }
  const bwBin = findBwBinary();
  const env = await ensureBitwardenEnvAsync({
    bwBin,
    itemLabel: `Bitwarden (${folderName})`,
    lang,
    notify,
    interactiveUnlock,
    allowManualHandoff: false,
    timeoutSeconds,
  });

  await runCliAsync(bwBin, ['sync'], { env, timeout: 45000 });
  const foldersRaw = await runCliAsync(bwBin, ['list', 'folders'], { env, timeout: 30000 });
  const folders = JSON.parse(foldersRaw);
  const folderId = resolveFolderId(folders, folderName);
  const itemsRaw = await runCliAsync(bwBin, ['list', 'items', '--folderid', folderId], { env, timeout: 30000 });
  const items = JSON.parse(itemsRaw);

  const indexEntries = buildBitwardenIndexEntries(items);
  if (indexEntries.length === 0) {
    throw new Error(`No login items with valid URLs found in Bitwarden folder "${folderName}".`);
  }

  const mergedEntries = saveCredentialIndex({
    jsonOutPath,
    provider: 'bitwarden',
    meta: { folder: folderName },
    entries: indexEntries,
    merge,
  });

  const hosts = Array.from(new Set(indexEntries.flatMap((e) => e.hosts || [])));
  return {
    provider: 'bitwarden',
    scope: folderName,
    syncedCount: indexEntries.length,
    totalEntries: mergedEntries.length,
    hosts,
    autoLoginEntries: indexEntries,
  };
}

export function isBitwardenCliAvailable() {
  return Boolean(findCliBinary('BW_BIN', 'bw'));
}

export function buildBitwardenCreatePayload({
  folderId = null,
  name,
  uri,
  username = '',
  password,
  customFields = [],
  form = null,
  notes = null,
}) {
  return {
    type: 1,
    folderId,
    name: String(name || 'Login'),
    favorite: false,
    reprompt: 0,
    notes: notes ? String(notes) : null,
    fields: mergeItemFields([], { customFields, form }),
    login: {
      uris: uri ? [{ match: null, uri: String(uri) }] : [],
      username: String(username || ''),
      password: String(password || ''),
      totp: null,
    },
  };
}

export function applyBitwardenUpdatePayload(
  existingItem,
  { uri, username = '', password, customFields = [], form = null },
) {
  const updated = structuredClone(existingItem);
  if (!updated.login || typeof updated.login !== 'object') {
    updated.login = { uris: [], username: '', password: '', totp: null };
  }
  if (username) {
    updated.login.username = String(username);
  }
  updated.login.password = String(password || '');
  const uris = Array.isArray(updated.login.uris) ? [...updated.login.uris] : [];
  if (uri) {
    const targetHost = extractHostsFromUris([uri])[0];
    const existingHosts = extractHostsFromUris(uris);
    if (targetHost && !existingHosts.includes(targetHost)) {
      uris.push({ match: null, uri: String(uri) });
    }
  }
  updated.login.uris = uris;
  if (customFields.length > 0 || form) {
    updated.fields = mergeItemFields(updated.fields, { customFields, form });
  }
  return updated;
}

function encodeBwPayload(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
}

async function resolveOrCreateFolderIdAsync(bwBin, folderName, env) {
  const foldersRaw = await runCliAsync(bwBin, ['list', 'folders'], { env, timeout: 30000 });
  const folders = JSON.parse(foldersRaw);
  const matches = folders.filter((f) => f?.name === folderName && f?.id);
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) {
    throw new Error(`Multiple Bitwarden folders named "${folderName}" found; keep the name unique.`);
  }
  const createdRaw = await runCliAsync(bwBin, ['create', 'folder'], {
    env,
    input: encodeBwPayload({ name: folderName }),
    timeout: 30000,
  });
  const created = JSON.parse(createdRaw);
  if (!created?.id) {
    throw new Error(`Failed to create Bitwarden folder "${folderName}".`);
  }
  return created.id;
}

/**
 * Create or overwrite a Login item in Bitwarden (stdin base64 pipe; password never appears in argv)
 * and immediately refresh the local password-free credential index.
 */
export async function saveCredentialToBitwardenAsync({
  url,
  title = '',
  name,
  username = '',
  password,
  existingItemId = null,
  candidateItemIds = [],
  fields = [],
  folderName,
  jsonOutPath,
  lang = 'en',
  notify = true,
  interactiveUnlock = true,
  timeoutSeconds,
  dryRun = false,
  requireTarget = false,
  notes = null,
} = {}) {
  if (!password) {
    throw new Error('Cannot save to Bitwarden: password is empty.');
  }
  const parsedUrl = new URL(url);
  const originUri = `${parsedUrl.protocol}//${parsedUrl.host}`;
  const meta = jsonOutPath ? readCredentialIndexMeta(jsonOutPath) : { folder: null };
  const envFolder = String(process.env.BITWARDEN_FOLDER_NAME || '').trim() || null;
  const cleanFolder = String(folderName || '').trim() || null;
  const targetFolder = cleanFolder || envFolder || meta.folder || DEFAULT_BITWARDEN_FOLDER;
  const displayName =
    name ||
    String(title || '')
      .replace(/\s*[-|–—:｜]\s*(ログイン|サインイン|log\s*in|sign\s*in|login|signin|登录|登入|로그인).*$/i, '')
      .trim() ||
    parsedUrl.hostname.replace(/^www\./, '');

  const bwBin = findBwBinary();
  const env = await ensureBitwardenEnvAsync({
    bwBin,
    itemLabel: displayName,
    lang,
    notify,
    interactiveUnlock,
    allowManualHandoff: false,
    timeoutSeconds,
  });

  await runCliAsync(bwBin, ['sync'], { env, timeout: 45000 }).catch(() => {});

  let action = 'created';
  let savedItem;

  const { customFields, form } = planCustomFields(fields, parsedUrl.pathname);

  // Overwrite only an item whose identifiers (e.g. company ID) agree.
  let targetId = null;
  let existingItem = null;
  for (const id of existingItemId ? [...new Set([existingItemId, ...candidateItemIds])] : []) {
    // A deleted or stale candidate must not abort the save.
    const item = await runCliAsync(bwBin, ['get', 'item', id], { env, timeout: 30000 })
      .then((raw) => JSON.parse(raw))
      .catch(() => null);
    if (item && !hasConflictingExtra(item, customFields)) {
      targetId = id;
      existingItem = item;
      break;
    }
  }

  if (requireTarget && !targetId) {
    throw new Error('The item shown for overwriting could not be read or has changed. Nothing was saved.');
  }

  // What the handoff screen shows before anything is written.
  if (dryRun) {
    return {
      action: targetId ? 'updated' : 'created',
      targetId,
      itemName: targetId ? existingItem.name : displayName,
      folder: targetId ? null : targetFolder,
      uri: originUri,
      username: username || existingItem?.login?.username || '',
      customFields,
    };
  }

  if (targetId) {
    const updatedPayload = applyBitwardenUpdatePayload(existingItem, {
      uri: originUri,
      username,
      password,
      customFields,
      form,
    });
    const editedRaw = await runCliAsync(bwBin, ['edit', 'item', targetId], {
      env,
      input: encodeBwPayload(updatedPayload),
      timeout: 30000,
    });
    savedItem = JSON.parse(editedRaw);
    action = 'updated';
  } else {
    const folderId = await resolveOrCreateFolderIdAsync(bwBin, targetFolder, env);
    const createPayload = buildBitwardenCreatePayload({
      folderId,
      name: displayName,
      uri: originUri,
      username,
      password,
      customFields,
      form,
      notes,
    });
    const createdRaw = await runCliAsync(bwBin, ['create', 'item'], {
      env,
      input: encodeBwPayload(createPayload),
      timeout: 30000,
    });
    savedItem = JSON.parse(createdRaw);
    action = 'created';
  }

  let totalEntries = null;
  if (jsonOutPath) {
    // The item is saved either way; a failed index refresh must not read as a failed save.
    const syncRes = await syncBitwardenAsync({
      folderName: targetFolder,
      jsonOutPath,
      merge: true,
      lang,
      notify,
      interactiveUnlock: false,
      timeoutSeconds,
    }).catch((err) => {
      console.error(`[playwright-mcp-dualhead] Saved to Bitwarden, but the index refresh failed: ${err.message}`);
      return null;
    });
    totalEntries = syncRes?.totalEntries ?? null;
  }

  return {
    action,
    itemId: savedItem?.id || targetId || null,
    name: savedItem?.name || displayName,
    host: parsedUrl.hostname.toLowerCase(),
    folderName: targetFolder,
    totalEntries,
  };
}

/**
 * Change one item made by this tool (a sign-up): its password, username, name or
 * notes. The password goes through stdin, never argv. The index is synced after.
 */
export async function updateBitwardenItemAsync({
  itemId,
  password,
  username,
  name,
  notes,
  folderName,
  jsonOutPath,
  lang = 'en',
  notify = true,
  interactiveUnlock = true,
  timeoutSeconds,
} = {}) {
  if (!itemId) throw new Error('Cannot update a Bitwarden item without its id.');
  const bwBin = findBwBinary();
  const env = await ensureBitwardenEnvAsync({
    bwBin,
    itemLabel: name || itemId,
    lang,
    notify,
    interactiveUnlock,
    allowManualHandoff: false,
    timeoutSeconds,
  });
  const item = JSON.parse(await runCliAsync(bwBin, ['get', 'item', itemId], { env, timeout: 30000 }));
  const updated = structuredClone(item);
  updated.login = { uris: [], totp: null, ...(updated.login || {}) };
  if (password !== undefined) updated.login.password = String(password);
  if (username !== undefined) updated.login.username = String(username);
  if (name !== undefined) updated.name = String(name);
  if (notes !== undefined) updated.notes = notes ? String(notes) : null;
  const saved = JSON.parse(
    await runCliAsync(bwBin, ['edit', 'item', itemId], { env, input: encodeBwPayload(updated), timeout: 30000 }),
  );
  if (jsonOutPath) {
    const meta = readCredentialIndexMeta(jsonOutPath);
    await syncBitwardenAsync({
      folderName: String(folderName || '').trim() || meta.folder || DEFAULT_BITWARDEN_FOLDER,
      jsonOutPath,
      merge: true,
      lang,
      notify,
      interactiveUnlock: false,
      timeoutSeconds,
    }).catch((err) => {
      console.error(`[playwright-mcp-dualhead] Updated the Bitwarden item, but the index refresh failed: ${err.message}`);
    });
  }
  return { itemId: saved?.id || itemId, name: saved?.name || updated.name };
}

export async function fetchBitwardenPassword(entry, context = {}) {
  const lookup = entry?.itemId || entry?.name;
  if (!lookup) {
    throw new Error('Bitwarden entry is missing itemId; re-run `sync-bitwarden`.');
  }
  const {
    lang = 'en',
    notify = true,
    interactiveUnlock = true,
    timeoutSeconds,
  } = context;

  const bwBin = findBwBinary();
  const env = await ensureBitwardenEnvAsync({
    bwBin,
    itemLabel: entry?.name || lookup,
    lang,
    notify,
    interactiveUnlock,
    allowManualHandoff: true,
    timeoutSeconds,
  });

  const password = (await runCliAsync(bwBin, ['get', 'password', lookup], { env, timeout: 30000 })).replace(/[\r\n]+$/, '');
  if (!password) {
    throw new Error(`Bitwarden item "${entry?.name || lookup}" has no password.`);
  }
  return password;
}

/** The current 2FA code of one item (only with --allow-totp). */
export async function fetchBitwardenTotp(entry, context = {}) {
  const lookup = entry?.itemId || entry?.name;
  const { lang = 'en', notify = true, interactiveUnlock = true, timeoutSeconds } = context;
  const bwBin = findBwBinary();
  const env = await ensureBitwardenEnvAsync({
    bwBin,
    itemLabel: entry?.name || lookup,
    lang,
    notify,
    interactiveUnlock,
    allowManualHandoff: true,
    timeoutSeconds,
  });
  const code = (await runCliAsync(bwBin, ['get', 'totp', lookup], { env, timeout: 30000 })).trim();
  if (!/^\d{6,8}$/.test(code)) throw new Error(`Bitwarden item "${entry?.name || lookup}" gave no 2FA code.`);
  return code;
}

/** Fetch the custom field values of one item (only when a recorded form needs them). */
export async function fetchBitwardenCustomFields(entry, context = {}) {
  return (await fetchBitwardenFieldInfo(entry, context)).values;
}

/** Custom field values, plus the names of those Bitwarden shows in clear text. */
export async function fetchBitwardenFieldInfo(entry, context = {}) {
  const lookup = entry?.itemId || entry?.name;
  const { lang = 'en', notify = true, interactiveUnlock = true, timeoutSeconds } = context;
  const bwBin = findBwBinary();
  const env = await ensureBitwardenEnvAsync({
    bwBin,
    itemLabel: entry?.name || lookup,
    lang,
    notify,
    interactiveUnlock,
    allowManualHandoff: true,
    timeoutSeconds,
  });
  const item = JSON.parse(await runCliAsync(bwBin, ['get', 'item', lookup], { env, timeout: 30000 }));
  const fields = (item.fields ?? []).filter((f) => f?.name && f.value);
  return {
    values: Object.fromEntries(fields.map((f) => [f.name, String(f.value)])),
    plain: fields.filter((f) => f.type === 0).map((f) => f.name),
  };
}

export function unlockBitwardenToKeychain({ saveToKeychain = true } = {}) {
  const bwBin = findBwBinary();
  const statusObj = JSON.parse(runBwSync(bwBin, ['status']));
  if (statusObj.status === 'unauthenticated') {
    throw new Error('Bitwarden CLI is not logged in. Run `bw login` first.');
  }
  const token = execFileSync(bwBin, ['unlock', '--raw'], {
    encoding: 'utf8',
    stdio: ['inherit', 'pipe', 'inherit'],
  }).trim();
  if (!token) {
    throw new Error('Failed to obtain Bitwarden session token from `bw unlock --raw`.');
  }
  if (saveToKeychain && process.platform === 'darwin') {
    writeMacKeychainSecret(BW_SESSION_KEYCHAIN_SERVICE, token);
  }
  return token;
}

export function lockBitwarden() {
  const removed = deleteMacKeychainSecret(BW_SESSION_KEYCHAIN_SERVICE);
  const bwBin = findCliBinary('BW_BIN', 'bw');
  if (bwBin) {
    try {
      execFileSync(bwBin, ['lock'], { stdio: 'ignore' });
    } catch {
      // ignore if already locked/unauthenticated
    }
  }
  return { removedKeychainSession: removed };
}
