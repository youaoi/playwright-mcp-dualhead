/**
 * Stops auto-login from repeating a wrong password until the site locks the
 * account. The state file holds item ids, names and timestamps, never secrets.
 */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './providers/shared.mjs';

export const MAX_ATTEMPTS = 3;
export const WINDOW_MS = 15 * 60 * 1000;
const PENDING_MS = 60 * 1000;

export function loginGuardPath(credentialsPath) {
  return path.join(path.dirname(path.resolve(credentialsPath)), 'playwright-login-guard.json');
}

function entryKey(entry) {
  const id = entry.itemId || `${entry.name}|${(entry.hosts ?? []).join(',')}`;
  return `${entry.provider || 'file'}:${id}`;
}

function readState(statePath) {
  let raw;
  try {
    raw = fs.readFileSync(statePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { items: {} };
    throw err;
  }
  const state = JSON.parse(raw);
  if (!state?.items) throw new Error('invalid login guard state');
  return state;
}

function writeState(statePath, state) {
  writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`);
}

/** The stored record, or a fresh one once the credential item has been edited. */
function recordFor(state, entry, now) {
  const version = entry.revisionDate || null;
  const stored = state.items[entryKey(entry)];
  const record =
    stored && stored.version === version
      ? stored
      : { name: entry.name, version, attempts: [], pendingAt: null, rejectedAt: null, totpRejectedAt: null };
  record.attempts = record.attempts.filter((at) => now - at < WINDOW_MS);
  return record;
}

function blockReason(record, entry, now) {
  if (record.rejectedAt) {
    return `The site rejected the saved password for "${entry.name}" at ${new Date(record.rejectedAt).toISOString()}. Auto-login stays off until the user fixes that item in the password manager and it is synced with sync_credentials. Do not try to lift this yourself.`;
  }
  if (record.pendingAt && now - record.pendingAt < PENDING_MS) {
    return `Another login attempt for "${entry.name}" is still in progress.`;
  }
  if (record.attempts.length >= MAX_ATTEMPTS) {
    const until = new Date(record.attempts[0] + WINDOW_MS).toISOString();
    return `"${entry.name}" was already submitted ${MAX_ATTEMPTS} times in 15 minutes. Auto-login is paused until ${until}.`;
  }
  return null;
}

export function createLoginGuard(statePath, { clock = Date.now } = {}) {
  // An unreadable state file blocks: it may hold a rejection we must honour.
  const unreadable = () =>
    `The login guard state cannot be read (${statePath}). Run \`playwright-mcp-dualhead reset-login-guard\`.`;

  function update(entry, change) {
    const now = clock();
    let state;
    try {
      state = readState(statePath);
    } catch {
      return unreadable();
    }
    const record = recordFor(state, entry, now);
    const result = change(record, now);
    state.items[entryKey(entry)] = record;
    writeState(statePath, state);
    return result;
  }

  return {
    /** Why auto-login must not run for this entry, or null. */
    check(entry) {
      const now = clock();
      try {
        return blockReason(recordFor(readState(statePath), entry, now), entry, now);
      } catch {
        return unreadable();
      }
    },
    /** Call right before submitting the password. Returns a block reason, or null after recording the attempt. */
    begin(entry) {
      return update(entry, (record, now) => {
        const reason = blockReason(record, entry, now);
        if (!reason) {
          record.attempts.push(now);
          record.pendingAt = now;
        }
        return reason;
      });
    },
    /** Why the 2FA code must not be filled for this entry, or null. */
    totpBlocked(entry) {
      try {
        const record = recordFor(readState(statePath), entry, clock());
        return record.totpRejectedAt
          ? `The site refused the 2FA code for "${entry.name}" at ${new Date(record.totpRejectedAt).toISOString()}; codes are not filled again until the item is edited or the guard is reset.`
          : null;
      } catch {
        return unreadable();
      }
    },
    rejectTotp(entry) {
      update(entry, (record, now) => {
        record.totpRejectedAt = now;
        return null;
      });
    },
    finish(entry, { rejected = false } = {}) {
      update(entry, (record, now) => {
        record.pendingAt = null;
        if (rejected) record.rejectedAt = now;
        return null;
      });
    },
  };
}

/** Clear the guard for one item (name or id), or for all. Returns the cleared names. */
export function resetLoginGuard(statePath, target) {
  let state;
  try {
    state = readState(statePath);
  } catch (err) {
    if (target) throw err;
    writeState(statePath, { items: {} });
    return ['(unreadable state file)'];
  }
  const cleared = [];
  for (const [key, record] of Object.entries(state.items)) {
    if (target && record.name !== target && !key.endsWith(`:${target}`)) continue;
    cleared.push(record.name);
    delete state.items[key];
  }
  writeState(statePath, state);
  return cleared;
}
