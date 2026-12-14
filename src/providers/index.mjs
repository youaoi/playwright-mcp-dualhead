import { DEFAULT_OP_VAULT, fetchOnePasswordPassword, fetchOnePasswordTotp, syncOnePasswordAsync } from './1password.mjs';
import {
  DEFAULT_BITWARDEN_FOLDER,
  fetchBitwardenCustomFields,
  fetchBitwardenFieldInfo,
  fetchBitwardenPassword,
  fetchBitwardenTotp,
  isBitwardenCliAvailable,
  saveCredentialToBitwardenAsync,
  syncBitwardenAsync,
  updateBitwardenItemAsync,
} from './bitwarden.mjs';

export { isBitwardenCliAvailable, saveCredentialToBitwardenAsync, updateBitwardenItemAsync };
import {
  findCliBinary,
  loadSecretsFile,
  readCredentialIndexMeta,
  resolveSecretFromEnvMap,
} from './shared.mjs';

function getActiveSecretsMap({ secrets, secretsPath } = {}) {
  const fromFile = secretsPath ? loadSecretsFile(secretsPath) : {};
  if (!secrets) return fromFile;
  return { ...secrets, ...fromFile };
}

/**
 * Resolve username from entry metadata first, falling back to secrets.env (`<PREFIX>_USER`) if present.
 */
export function resolveEntryUsername(entry, context = {}) {
  if (entry?.username) {
    return String(entry.username);
  }
  const activeSecrets = getActiveSecretsMap(context);
  return resolveSecretFromEnvMap(entry, activeSecrets, 'username') || '';
}

/**
 * Resolve password using precedence:
 * 1) embedded `entry.password` (legacy JSON)
 * 2) matching variable in `secrets.env` / `--secrets` (if user saved it there)
 * 3) on-demand fetch from the entry's backing provider (1Password / Bitwarden)
 */
export async function resolveEntryPassword(entry, context = {}) {
  if (entry?.password) {
    return String(entry.password);
  }

  const activeSecrets = getActiveSecretsMap(context);
  const savedPassword = resolveSecretFromEnvMap(entry, activeSecrets, 'password');
  if (savedPassword) {
    return savedPassword;
  }

  const provider = entry?.provider ? String(entry.provider).toLowerCase() : entry?.itemId ? 'bitwarden' : '';
  if (!provider) {
    throw new Error(
      `No password saved in secrets.env and no provider/itemId configured for "${entry?.name || 'unknown'}".`,
    );
  }
  if (provider === '1password') {
    return fetchOnePasswordPassword(entry, context);
  }
  if (provider === 'bitwarden') {
    return fetchBitwardenPassword(entry, context);
  }
  throw new Error(`Unsupported credential provider "${provider}" for entry "${entry?.name || 'unknown'}".`);
}

/** The current 2FA code, from the item's own password manager. */
export async function resolveEntryTotp(entry, context = {}) {
  if (entry?.provider === '1password') return fetchOnePasswordTotp(entry, context);
  if (entry?.provider === 'bitwarden') return fetchBitwardenTotp(entry, context);
  throw new Error(`No 2FA code source for "${entry?.name || 'unknown'}".`);
}

/** Values of the extra inputs named by `entry.form` (Bitwarden only). */
export async function resolveEntryFields(entry, context = {}) {
  return entry?.provider === 'bitwarden' ? fetchBitwardenCustomFields(entry, context) : {};
}

export async function resolveEntryFieldInfo(entry, context = {}) {
  return entry?.provider === 'bitwarden' ? fetchBitwardenFieldInfo(entry, context) : { values: {}, plain: [] };
}

/**
 * Determine which credential provider(s) should be synced when provider is "auto".
 */
export function resolveSyncTargets({ provider = 'auto', meta, hasBw = false, hasOp = false } = {}) {
  const normalized = String(provider || 'auto').trim().toLowerCase();
  if (normalized === 'bitwarden' || normalized === '1password') {
    return [normalized];
  }
  if (normalized !== 'auto') {
    throw new Error(`Unsupported provider "${provider}". Use "auto", "bitwarden", or "1password".`);
  }
  const fromMeta = [];
  if (meta?.providers?.includes('bitwarden') || meta?.folder) fromMeta.push('bitwarden');
  if (meta?.providers?.includes('1password') || meta?.opVault || meta?.opScope) fromMeta.push('1password');
  if (fromMeta.length > 0) return fromMeta;

  const detected = [];
  if (hasBw) detected.push('bitwarden');
  if (hasOp) detected.push('1password');
  return detected;
}

/**
 * Refresh the password-free credential metadata index on demand from Bitwarden and/or 1Password.
 */
export async function syncCredentialsIndex({
  jsonOutPath,
  provider = 'auto',
  folder,
  vault,
  allVaults = false,
  lang = 'en',
  notify = true,
  interactiveUnlock = true,
  timeoutSeconds,
  syncBitwardenFn = syncBitwardenAsync,
  syncOnePasswordFn = syncOnePasswordAsync,
} = {}) {
  if (!jsonOutPath) {
    throw new Error('Credentials index path is not configured (start with --credentials-file <path>).');
  }

  const prevMeta = readCredentialIndexMeta(jsonOutPath);
  const targets = resolveSyncTargets({
    provider,
    meta: prevMeta,
    hasBw: Boolean(findCliBinary('BW_BIN', 'bw')),
    hasOp: Boolean(findCliBinary('OP_BIN', 'op')),
  });
  if (targets.length === 0) {
    throw new Error('No supported password manager CLI found (install Bitwarden CLI `bw` or 1Password CLI `op`).');
  }

  const results = [];
  const errors = [];
  const envBwFolder = String(process.env.BITWARDEN_FOLDER_NAME || '').trim() || null;
  const envOpVault = String(process.env.ONEPASSWORD_VAULT || '').trim() || null;
  for (const target of targets) {
    try {
      if (target === 'bitwarden') {
        const folderName = String(folder || '').trim() || envBwFolder || prevMeta.folder || DEFAULT_BITWARDEN_FOLDER;
        const res = await syncBitwardenFn({
          folderName,
          jsonOutPath,
          merge: true,
          lang,
          notify,
          interactiveUnlock,
          timeoutSeconds,
        });
        results.push(res);
      } else if (target === '1password') {
        const cleanVault = String(vault || '').trim() || envOpVault;
        const useAll = Boolean(allVaults || (!cleanVault && prevMeta.opScope === 'all'));
        const vaultName = cleanVault || prevMeta.opVault || DEFAULT_OP_VAULT;
        const res = await syncOnePasswordFn({
          vault: vaultName,
          allVaults: useAll,
          jsonOutPath,
          merge: true,
        });
        results.push(res);
      }
    } catch (err) {
      errors.push({ provider: target, message: err.message });
    }
  }

  if (results.length === 0) {
    throw new Error(errors.map((e) => `${e.provider}: ${e.message}`).join('; ') || 'Credential sync failed.');
  }

  const nextMeta = readCredentialIndexMeta(jsonOutPath);
  const prevSet = new Set(prevMeta.hosts);
  const nextSet = new Set(nextMeta.hosts);
  const addedHosts = nextMeta.hosts.filter((h) => !prevSet.has(h));
  const removedHosts = prevMeta.hosts.filter((h) => !nextSet.has(h));

  return {
    results,
    errors,
    totalEntries: results[results.length - 1]?.totalEntries ?? 0,
    hosts: nextMeta.hosts,
    addedHosts,
    removedHosts,
  };
}
