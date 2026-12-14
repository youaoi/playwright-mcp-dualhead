import { execFileSync } from 'node:child_process';
import {
  DEFAULT_CREDENTIAL_SCOPE,
  deleteMacKeychainSecret,
  extractHostsFromUris,
  findCliBinary,
  normalizeEnvIdentifier,
  parseJsonObjects,
  readMacKeychainSecret,
  runCliAsync,
  saveCredentialIndex,
  writeMacKeychainSecret,
} from './shared.mjs';

export const DEFAULT_OP_VAULT = DEFAULT_CREDENTIAL_SCOPE;
export const OP_TOKEN_KEYCHAIN_SERVICE = 'playwright-mcp-dualhead-op-token';

function findOpBinary() {
  const bin = findCliBinary('OP_BIN', 'op');
  if (!bin) {
    throw new Error('1Password CLI (op) not found. Install 1Password CLI first.');
  }
  return bin;
}

function getOpEnv() {
  const env = { ...process.env };
  if (!env.OP_SERVICE_ACCOUNT_TOKEN) {
    const token = readMacKeychainSecret(OP_TOKEN_KEYCHAIN_SERVICE);
    if (token) {
      env.OP_SERVICE_ACCOUNT_TOKEN = token;
    }
  }
  return env;
}

function findField(fields, matcher) {
  return (fields ?? []).find((f) => f && matcher(f)) || null;
}

function findUsernameField(fields) {
  return (
    findField(fields, (f) => String(f.purpose || '').toUpperCase() === 'USERNAME') ||
    findField(fields, (f) => String(f.id || '').toLowerCase() === 'username') ||
    findField(fields, (f) => String(f.label || '').trim().toLowerCase() === 'username')
  );
}

function findPasswordField(fields) {
  return (
    findField(fields, (f) => String(f.purpose || '').toUpperCase() === 'PASSWORD') ||
    findField(fields, (f) => String(f.id || '').toLowerCase() === 'password') ||
    findField(
      fields,
      (f) =>
        String(f.type || '').toUpperCase() === 'CONCEALED' &&
        String(f.label || '').trim().toLowerCase() === 'password',
    )
  );
}

/**
 * Build password-free auto-login metadata entries from 1Password `op item get --format json` items.
 */
export function buildOnePasswordIndexEntries(items) {
  const entries = [];
  const usedPrefixes = new Map();

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item || !item.id) continue;
    const category = String(item.category || '').toUpperCase();
    if (category && category !== 'LOGIN') continue;

    const hosts = extractHostsFromUris(item.urls);
    if (hosts.length === 0) continue;

    const fields = Array.isArray(item.fields) ? item.fields : [];
    const customKeyField = findField(
      fields,
      (f) => f.label && String(f.label).trim().toUpperCase() === 'MCP_KEY' && f.value,
    );
    const usernameField = findUsernameField(fields);
    const passwordField = findPasswordField(fields);

    const preferredRaw = customKeyField?.value || hosts[0]?.replace(/^www\./, '') || item.title;
    const basePrefix = normalizeEnvIdentifier(preferredRaw, `ITEM_${i + 1}`);
    const count = (usedPrefixes.get(basePrefix) ?? 0) + 1;
    usedPrefixes.set(basePrefix, count);
    const prefix = count === 1 ? basePrefix : `${basePrefix}_${count}`;

    entries.push({
      provider: '1password',
      itemId: item.id,
      vault: item.vault?.id || item.vault?.name || null,
      vaultName: item.vault?.name || null,
      secretPrefix: prefix,
      idAlias: customKeyField?.value ? String(customKeyField.value).trim() : null,
      name: item.title || prefix,
      hosts,
      username: usernameField?.value ? String(usernameField.value) : '',
      hasPassword: Boolean(passwordField),
      ...(fields.some((f) => String(f?.type || '').toUpperCase() === 'OTP') ? { hasTotp: true } : {}),
      revisionDate: item.updated_at || null,
      creationDate: item.created_at || null,
    });
  }

  return entries;
}

export function syncOnePassword({
  vault = DEFAULT_OP_VAULT,
  allVaults = false,
  jsonOutPath,
  merge = true,
}) {
  const opBin = findOpBinary();
  const env = getOpEnv();

  const listArgs = ['item', 'list', '--categories', 'Login', '--format', 'json'];
  if (!allVaults && vault) {
    listArgs.push('--vault', vault);
  }

  console.error(allVaults ? 'Listing 1Password Login items across all vaults...' : `Listing 1Password Login items in vault "${vault}"...`);
  const listJson = execFileSync(opBin, listArgs, {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });

  const summaryItems = JSON.parse(listJson);
  if (!Array.isArray(summaryItems) || summaryItems.length === 0) {
    throw new Error(
      allVaults
        ? 'No Login items found in 1Password.'
        : `No Login items found in 1Password vault "${vault}".`,
    );
  }

  // Fetch item metadata without `--reveal`, so passwords are never retrieved or persisted during sync.
  const detailsRaw = execFileSync(opBin, ['item', 'get', '-', '--format', 'json'], {
    encoding: 'utf8',
    env,
    input: listJson,
    stdio: ['pipe', 'pipe', 'inherit'],
    maxBuffer: 4 * 1024 * 1024,
  });

  const detailedItems = parseJsonObjects(detailsRaw);
  const indexEntries = buildOnePasswordIndexEntries(detailedItems);
  if (indexEntries.length === 0) {
    throw new Error(
      allVaults
        ? 'No 1Password Login items with valid http(s) URLs found.'
        : `No 1Password Login items with valid http(s) URLs found in vault "${vault}".`,
    );
  }

  const mergedEntries = saveCredentialIndex({
    jsonOutPath,
    provider: '1password',
    meta: allVaults ? { opScope: 'all' } : { opVault: vault },
    entries: indexEntries,
    merge,
  });

  return { autoLoginEntries: indexEntries, totalEntries: mergedEntries.length };
}

export async function syncOnePasswordAsync({
  vault = DEFAULT_OP_VAULT,
  allVaults = false,
  jsonOutPath,
  merge = true,
} = {}) {
  if (!jsonOutPath) {
    throw new Error('jsonOutPath is required to sync 1Password credentials.');
  }
  const opBin = findOpBinary();
  const env = getOpEnv();

  const listArgs = ['item', 'list', '--categories', 'Login', '--format', 'json'];
  if (!allVaults && vault) {
    listArgs.push('--vault', vault);
  }

  const listJson = await runCliAsync(opBin, listArgs, { env, timeout: 60000 });
  const summaryItems = JSON.parse(listJson);
  if (!Array.isArray(summaryItems) || summaryItems.length === 0) {
    throw new Error(
      allVaults
        ? 'No Login items found in 1Password.'
        : `No Login items found in 1Password vault "${vault}".`,
    );
  }

  // Fetch item metadata without `--reveal`, so passwords are never retrieved or persisted during sync.
  const detailsRaw = await runCliAsync(opBin, ['item', 'get', '-', '--format', 'json'], {
    env,
    input: listJson,
    timeout: 60000,
    maxBuffer: 4 * 1024 * 1024,
  });

  const detailedItems = parseJsonObjects(detailsRaw);
  const indexEntries = buildOnePasswordIndexEntries(detailedItems);
  if (indexEntries.length === 0) {
    throw new Error(
      allVaults
        ? 'No 1Password Login items with valid http(s) URLs found.'
        : `No 1Password Login items with valid http(s) URLs found in vault "${vault}".`,
    );
  }

  const mergedEntries = saveCredentialIndex({
    jsonOutPath,
    provider: '1password',
    meta: allVaults ? { opScope: 'all' } : { opVault: vault },
    entries: indexEntries,
    merge,
  });

  const hosts = Array.from(new Set(indexEntries.flatMap((e) => e.hosts || [])));
  return {
    provider: '1password',
    scope: allVaults ? 'all' : vault,
    syncedCount: indexEntries.length,
    totalEntries: mergedEntries.length,
    hosts,
    autoLoginEntries: indexEntries,
  };
}

export async function fetchOnePasswordPassword(entry) {
  const lookup = entry?.itemId || entry?.name;
  if (!lookup) {
    throw new Error('1Password entry is missing itemId; re-run `sync-1password`.');
  }
  const opBin = findOpBinary();
  const env = getOpEnv();

  const args = ['item', 'get', lookup];
  if (entry?.vault) {
    args.push('--vault', entry.vault);
  }
  args.push('--format', 'json', '--reveal');

  let raw;
  try {
    // Allow up to 60s in case 1Password Desktop app waits for Touch ID / biometric approval.
    raw = await runCliAsync(opBin, args, { env, timeout: 60000 });
  } catch (err) {
    throw new Error(
      `Failed to retrieve password from 1Password for "${entry?.name || lookup}": ${err.message}`,
    );
  }

  const item = JSON.parse(raw);
  const passwordField = findPasswordField(item?.fields);
  const password = passwordField?.value;
  if (!password) {
    throw new Error(`1Password item "${entry?.name || lookup}" has no password value.`);
  }
  return String(password);
}

/** The current 2FA code of one item (only with --allow-totp). */
export async function fetchOnePasswordTotp(entry) {
  const lookup = entry?.itemId || entry?.name;
  const args = ['item', 'get', lookup, '--otp'];
  if (entry?.vault) args.push('--vault', entry.vault);
  const code = (await runCliAsync(findOpBinary(), args, { env: getOpEnv(), timeout: 60000 })).trim();
  if (!/^\d{6,8}$/.test(code)) throw new Error(`1Password item "${entry?.name || lookup}" gave no 2FA code.`);
  return code;
}

export function setOnePasswordTokenInKeychain(token) {
  const clean = String(token || '').trim();
  if (!clean) {
    throw new Error('1Password Service Account token is empty.');
  }
  writeMacKeychainSecret(OP_TOKEN_KEYCHAIN_SERVICE, clean);
}

export function clearOnePasswordTokenInKeychain() {
  return deleteMacKeychainSecret(OP_TOKEN_KEYCHAIN_SERVICE);
}
