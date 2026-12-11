import { fetchOnePasswordPassword } from './1password.mjs';
import { fetchBitwardenPassword } from './bitwarden.mjs';
import { loadSecretsFile, resolveSecretFromEnvMap } from './shared.mjs';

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
