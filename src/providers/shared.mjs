import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import dotenv from 'dotenv';

const execFileAsync = promisify(execFile);

export const DEFAULT_CREDENTIAL_SCOPE = 'For Playwright MCP';

export function normalizeEnvIdentifier(name, fallback = 'ITEM') {
  const normalized = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!normalized) return fallback;
  return /^[0-9]/.test(normalized) ? `${fallback}_${normalized}` : normalized;
}

export function formatDotenvValue(value) {
  const str = String(value);
  if (!str.includes('\n') && !str.includes('\r')) {
    if (!str.includes("'")) return `'${str}'`;
    if (!str.includes('`')) return `\`${str}\``;
    if (!str.includes('"')) return `"${str}"`;
  }
  return `"${str.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
}

export function extractHostsFromUris(uris) {
  const hosts = [];
  for (const entry of uris ?? []) {
    const raw = typeof entry === 'string' ? entry.trim() : String(entry?.uri || entry?.href || entry?.url || '').trim();
    if (!raw) continue;
    const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`;
    try {
      const parsed = new URL(withScheme);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      const host = parsed.hostname.toLowerCase();
      if (host && !hosts.includes(host)) {
        hosts.push(host);
      }
    } catch {
      // ignore invalid URIs
    }
  }
  return hosts;
}

/**
 * Parse a JSON array, single JSON object, or concatenated/NDJSON stream of JSON objects.
 */
export function parseJsonObjects(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return [];

  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    // Fall through to stream scanner for concatenated JSON objects (e.g. `op item get - --format json`)
  }

  const objects = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        objects.push(JSON.parse(trimmed.slice(start, i + 1)));
        start = -1;
      }
    }
  }

  return objects;
}

export function writeFileAtomic(filePath, content) {
  const outDir = path.dirname(filePath);
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(outDir, 0o700);

  const tmpPath = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, filePath);
}

/**
 * Merge provider entries into an existing credential index file, replacing entries from the same provider
 * while preserving entries from other providers.
 */
export function mergeEntriesByProvider(existingContent, provider, newEntries) {
  let existingEntries = [];
  if (existingContent) {
    try {
      const parsed = JSON.parse(existingContent);
      if (Array.isArray(parsed?.entries)) {
        existingEntries = parsed.entries.filter((entry) => {
          const entryProvider = entry?.provider || 'bitwarden';
          return entryProvider !== provider;
        });
      }
    } catch {
      existingEntries = [];
    }
  }
  return [...existingEntries, ...newEntries];
}

export function readCredentialIndexMeta(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { folder: null, opVault: null, opScope: null, providers: [], hosts: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    const providers = Array.from(
      new Set(
        entries
          .map((e) => (e?.provider ? String(e.provider).toLowerCase() : e?.itemId ? 'bitwarden' : ''))
          .filter(Boolean),
      ),
    );
    const hosts = Array.from(
      new Set(entries.flatMap((e) => (Array.isArray(e?.hosts) ? e.hosts.map((h) => String(h).toLowerCase()) : []))),
    );
    return {
      folder: typeof parsed?.folder === 'string' && parsed.folder.trim() ? parsed.folder.trim() : null,
      opVault: typeof parsed?.opVault === 'string' && parsed.opVault.trim() ? parsed.opVault.trim() : null,
      opScope: typeof parsed?.opScope === 'string' && parsed.opScope.trim() ? parsed.opScope.trim() : null,
      providers,
      hosts,
    };
  } catch {
    return { folder: null, opVault: null, opScope: null, providers: [], hosts: [] };
  }
}

export function saveCredentialIndex({ jsonOutPath, provider, meta = {}, entries, merge = true }) {
  const existing = merge && fs.existsSync(jsonOutPath) ? fs.readFileSync(jsonOutPath, 'utf8') : '';
  const mergedEntries = merge ? mergeEntriesByProvider(existing, provider, entries) : entries;
  let preservedMeta = {};
  if (merge && existing) {
    try {
      const prev = JSON.parse(existing);
      if (typeof prev?.folder === 'string') preservedMeta.folder = prev.folder;
      if (typeof prev?.opVault === 'string') preservedMeta.opVault = prev.opVault;
      if (typeof prev?.opScope === 'string') preservedMeta.opScope = prev.opScope;
    } catch {
      preservedMeta = {};
    }
  }
  const payload = {
    version: 2,
    updatedAt: new Date().toISOString(),
    ...preservedMeta,
    ...meta,
    entries: mergedEntries,
  };
  writeFileAtomic(jsonOutPath, `${JSON.stringify(payload, null, 2)}\n`);
  return mergedEntries;
}

export function findCliBinary(envVar, binaryName, extraPaths = []) {
  const candidates = [
    process.env[envVar],
    ...extraPaths,
    path.join(os.homedir(), '.local', 'bin', binaryName),
    `/opt/homebrew/bin/${binaryName}`,
    `/usr/local/bin/${binaryName}`,
    binaryName,
  ].filter(Boolean);

  for (const bin of candidates) {
    try {
      execFileSync(bin, ['--version'], { stdio: 'ignore' });
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

export async function runCliAsync(
  bin,
  args,
  { env = process.env, timeout = 30000, input, maxBuffer = 4 * 1024 * 1024 } = {},
) {
  if (input !== undefined) {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill('SIGKILL');
        reject(new Error(`Command timed out after ${timeout}ms: ${bin} ${args.join(' ')}`));
      }, timeout);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (Buffer.byteLength(stdout, 'utf8') > maxBuffer) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            child.kill('SIGKILL');
            reject(new Error(`Command output exceeded maxBuffer (${maxBuffer} bytes)`));
          }
        }
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(stderr.trim() || `Command exited with code ${code}`));
          return;
        }
        resolve(stdout);
      });
      child.stdin.end(String(input), 'utf8');
    });
  }
  const { stdout } = await execFileAsync(bin, args, {
    encoding: 'utf8',
    env,
    timeout,
    maxBuffer,
  });
  return stdout;
}

const cachedSecrets = {
  path: null,
  mtimeMs: -1,
  values: {},
};

/**
 * Load dotenv secrets file with mtime caching; returns empty object if absent or unreadable.
 */
export function loadSecretsFile(filePath) {
  if (!filePath) return {};
  try {
    const stat = fs.statSync(filePath);
    if (cachedSecrets.path === filePath && cachedSecrets.mtimeMs === stat.mtimeMs) {
      return cachedSecrets.values;
    }
    const parsed = dotenv.parse(fs.readFileSync(filePath, 'utf8'));
    cachedSecrets.path = filePath;
    cachedSecrets.mtimeMs = stat.mtimeMs;
    cachedSecrets.values = parsed;
    return parsed;
  } catch {
    return {};
  }
}

export function getSecretPrefixesForEntry(entry) {
  const candidates = [];
  const addPrefix = (raw) => {
    if (!raw) return;
    const normalized = normalizeEnvIdentifier(raw, '');
    if (normalized && !candidates.includes(normalized)) {
      candidates.push(normalized);
    }
  };

  addPrefix(entry?.secretPrefix);
  addPrefix(entry?.idAlias);
  for (const host of entry?.hosts ?? []) {
    const clean = String(host || '').trim().toLowerCase();
    if (!clean) continue;
    addPrefix(clean.replace(/^www\./, ''));
    addPrefix(clean);
  }
  addPrefix(entry?.name);
  return candidates;
}

export function resolveSecretFromEnvMap(entry, secretsMap, kind = 'password') {
  if (!secretsMap || typeof secretsMap !== 'object') return null;

  if (kind === 'password' && entry?.secretKey) {
    const direct = secretsMap[entry.secretKey];
    if (typeof direct === 'string' && direct.length > 0) {
      return direct;
    }
  }

  const suffixes = kind === 'username' ? ['USER', 'USERNAME'] : ['PASS', 'PASSWORD'];
  for (const prefix of getSecretPrefixesForEntry(entry)) {
    for (const suffix of suffixes) {
      const value = secretsMap[`${prefix}_${suffix}`];
      if (typeof value === 'string' && value.length > 0) {
        return value;
      }
    }
  }
  return null;
}

export function readMacKeychainSecret(service) {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('/usr/bin/security', ['find-generic-password', '-s', service, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function writeMacKeychainSecret(service, secretValue, account = os.userInfo().username || 'playwright-mcp-dualhead') {
  if (process.platform !== 'darwin') {
    throw new Error('macOS Keychain helpers are only supported on macOS.');
  }
  execFileSync(
    '/usr/bin/security',
    ['add-generic-password', '-U', '-a', account, '-s', service, '-w', secretValue],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
}

export function deleteMacKeychainSecret(service) {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync('/usr/bin/security', ['delete-generic-password', '-s', service], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    return true;
  } catch {
    return false;
  }
}
