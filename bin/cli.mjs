#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { resolveLang } from '../src/i18n.mjs';
import { loginGuardPath, resetLoginGuard } from '../src/login-guard.mjs';
import { readUsageLog, usageLogPath } from '../src/usage-log.mjs';
import {
  clearOnePasswordTokenInKeychain,
  DEFAULT_OP_VAULT,
  setOnePasswordTokenInKeychain,
  syncOnePassword,
} from '../src/providers/1password.mjs';
import {
  DEFAULT_BITWARDEN_FOLDER,
  lockBitwarden,
  syncBitwarden,
  unlockBitwardenToKeychain,
} from '../src/providers/bitwarden.mjs';
import { resolveLatestChromeUserAgent } from '../src/resolve-ua.mjs';
import { startHttpMcpServer, startMcpServer } from '../src/server.mjs';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const SUBCOMMANDS = new Set([
  'serve',
  'sync-bitwarden',
  'sync-1password',
  'unlock-bitwarden',
  'lock-bitwarden',
  'set-1password-token',
  'clear-1password-token',
  'save-storage',
  'reset-login-guard',
  'usage-log',
]);

const BOOLEAN_FLAGS = new Set([
  'no-auto-ua',
  'no-notify',
  'no-startup-unlock',
  'no-merge',
  'all-vaults',
  'write-secrets-env',
  'no-keychain',
  'allow-unsafe-code',
  'allow-totp',
]);

function defaultConfigDir() {
  return path.join(os.homedir(), '.config', 'playwright-mcp-dualhead');
}

function defaultCredentialsPath() {
  return path.join(defaultConfigDir(), 'credentials.json');
}

function printHelp() {
  console.log(`playwright-mcp-dualhead v${pkg.version}

Usage:
  playwright-mcp-dualhead [serve] [options]
  playwright-mcp-dualhead sync-bitwarden [--folder <name>] [--json-out <credentials.json>] [--no-merge] [--no-keychain] [--write-secrets-env --out <secrets.env>]
  playwright-mcp-dualhead sync-1password [--vault <name> | --all-vaults] [--json-out <credentials.json>] [--no-merge]
  playwright-mcp-dualhead unlock-bitwarden
  playwright-mcp-dualhead lock-bitwarden
  playwright-mcp-dualhead set-1password-token
  playwright-mcp-dualhead clear-1password-token
  playwright-mcp-dualhead save-storage <url> [--storage-state <path>] [--user-agent <ua>] [--no-auto-ua]
  playwright-mcp-dualhead reset-login-guard [<item name or id>] [--credentials-file <path>]
  playwright-mcp-dualhead usage-log [--tail <n>] [--credentials-file <path>]

Server options:
  --handoff-prefill <mode>   Fill saved values into manual login pages: off (default), local, or all.
                             all lets anyone holding the remote URL submit them
  --handoff-reload <on|off>  Load the page again before a remote handoff, dropping scripts the AI ran (default: on)
  --protect-secrets <on|off> Refuse AI reads and typing that could expose a password (default: on)
  --allow-totp               Fill 2FA codes from the password manager after an accepted password (off by default)
  --allow-unsafe-code        Expose browser_run_code_unsafe (runs arbitrary code on this machine; off by default)
  --storage-state <path>     Load/save browser cookies & localStorage (loads if present, saves on handoff)
  --credentials-file <path>  Enable browser_auto_login & sync_credentials using credential index JSON
  --bitwarden-file <path>    Alias for --credentials-file (legacy compatibility)
  --bitwarden-folder <name>  Default Bitwarden folder for sync_credentials and manual-login save
  --1password-vault <name>   Default 1Password vault for sync_credentials
  --secrets <path>           Optional dotenv secrets file for @playwright/mcp redaction
  --output-dir <path>        Directory for snapshots/console outputs
  --user-agent <ua>          Explicit User-Agent string
  --no-auto-ua               Disable automatic latest Chrome User-Agent resolution
  --pick <newest|oldest>     Multi-account selection when id is omitted (default: newest)
  --wait-timeout <sec>       Seconds to wait for human activity on handoff (5-45, default: 20)
  --lang <en|ja|zh-CN|ko>    Language of handoff screens, dialogs and notifications
                             (default: auto from LANG). The remote handoff page can switch it
  --no-notify                Disable OS desktop notifications
  --no-startup-unlock        Do not prompt to unlock Bitwarden automatically on MCP startup
  --handoff-mode <mode>      Handoff mode: local (default), remote, or auto (first-touch race)
  --remote-url <url>         Public base URL for remote handoff (e.g. https://handoff.example.com)
  --remote-tunnel <provider> Ephemeral public tunnel provider: none (default) or cloudflare
  --remote-port <port>       Local HTTP/WS port for remote handoff (default: 0 = random free port)
  --remote-bind <host>       Local bind address for remote handoff (default: 127.0.0.1)
  --remote-ttl <sec>         Lifetime of one-time remote handoff link (60-900, default: 300)
  --notify-webhook <url>     Webhook URL (ntfy/Discord/Slack/JSON) to send one-time handoff links
  --http-port <port>         Run shared-browser Streamable HTTP MCP server on <port> instead of stdio
  --http-host <host>         Bind host for Streamable HTTP MCP server (default: 127.0.0.1)
  --http-path <path>         Endpoint path for Streamable HTTP MCP server (default: /mcp)
  --health-endpoint <path>   Health check endpoint for HTTP mode (default: /healthz)
  --api-key-file <path>      Bearer API key file (one key per line) for HTTP mode
  --api-key <token>          Single Bearer API key for HTTP mode
  -h, --help                 Show help
  -v, --version              Show version`);
}

/** on/off switches; anything unclear keeps the safe default. */
function parseOnOff(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const clean = String(raw).trim().toLowerCase();
  if (['on', '1', 'true', 'yes'].includes(clean)) return true;
  if (['off', '0', 'false', 'no'].includes(clean)) return false;
  console.error(`[playwright-mcp-dualhead] Unknown value "${raw}" for --${name}; using "${fallback ? 'on' : 'off'}".`);
  return fallback;
}

function parseFlags(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') flags.help = true;
    else if (a === '-v' || a === '--version') flags.version = true;
    else if (a === '--no-auto-ua') flags.noAutoUa = true;
    else if (a === '--no-notify') flags.noNotify = true;
    else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < argv.length) {
          flags[key] = argv[++i];
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { flags, positional };
}

async function promptSecret(promptText) {
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(String(answer || '').trim());
    });
  });
}

async function runSaveStorage(url, flags) {
  if (!url) {
    console.error('Usage: playwright-mcp-dualhead save-storage <url> [--storage-state <path>]');
    process.exit(1);
  }
  const storagePath =
    flags['storage-state'] ||
    process.env.PLAYWRIGHT_STORAGE_STATE ||
    path.join(defaultConfigDir(), 'storage.json');

  fs.mkdirSync(path.dirname(storagePath), { recursive: true, mode: 0o700 });
  const userAgent = flags.noAutoUa
    ? flags['user-agent']
    : await resolveLatestChromeUserAgent({ explicitUa: flags['user-agent'] });

  const pwPkg = require.resolve('@playwright/mcp/package.json');
  const pwCli = path.join(
    path.dirname(require.resolve('playwright-core/package.json', { paths: [path.dirname(pwPkg)] })),
    'cli.js',
  );

  const args = [pwCli, 'codegen', `--save-storage=${storagePath}`];
  if (userAgent) args.push('--user-agent', userAgent);
  if (fs.existsSync(storagePath) && fs.statSync(storagePath).size > 0) {
    args.push(`--load-storage=${storagePath}`);
  }
  args.push(url);

  execFileSync(process.execPath, args, { stdio: 'inherit' });
  if (fs.existsSync(storagePath)) {
    fs.chmodSync(storagePath, 0o600);
    console.log(`Saved storage state to ${storagePath}`);
  }
}

async function main() {
  const argv = process.argv.slice(2);
  let subcommand = 'serve';
  let rest = argv;
  if (argv[0] && SUBCOMMANDS.has(argv[0])) {
    subcommand = argv[0];
    rest = argv.slice(1);
  }

  const { flags, positional } = parseFlags(rest);
  if (flags.help) {
    printHelp();
    return;
  }
  if (flags.version) {
    console.log(pkg.version);
    return;
  }

  if (subcommand === 'sync-bitwarden') {
    const folderName = flags.folder || process.env.BITWARDEN_FOLDER_NAME || DEFAULT_BITWARDEN_FOLDER;
    const jsonOutPath =
      flags['json-out'] ||
      process.env.PLAYWRIGHT_CREDENTIALS_FILE ||
      process.env.PLAYWRIGHT_BITWARDEN_FILE ||
      defaultCredentialsPath();
    const writeSecretsEnv = Boolean(flags['write-secrets-env']);
    const secretsOutPath = writeSecretsEnv
      ? flags.out || process.env.PLAYWRIGHT_SECRETS_FILE || path.join(defaultConfigDir(), 'secrets.env')
      : undefined;

    const { keys, autoLoginEntries, totalEntries } = syncBitwarden({
      folderName,
      jsonOutPath,
      secretsOutPath,
      writeSecretsEnv,
      merge: !flags['no-merge'],
      saveSessionToKeychain: !flags['no-keychain'],
    });
    console.log(
      `Synced ${autoLoginEntries.length} Bitwarden index entry(ies) from "${folderName}" to ${jsonOutPath} (total entries: ${totalEntries}, plaintext passwords saved: ${writeSecretsEnv ? 'yes' : 'no'}).`,
    );
    for (const e of autoLoginEntries) console.log(`  - ${e.name}: ${e.hosts.join(', ')}`);
    if (writeSecretsEnv && secretsOutPath) {
      console.log(`Wrote ${keys.length} secret variable(s) to ${secretsOutPath}.`);
    }
    return;
  }

  if (subcommand === 'sync-1password') {
    const allVaults = Boolean(flags['all-vaults']);
    const vault = flags.vault || process.env.ONEPASSWORD_VAULT || DEFAULT_OP_VAULT;
    const jsonOutPath =
      flags['json-out'] ||
      process.env.PLAYWRIGHT_CREDENTIALS_FILE ||
      process.env.PLAYWRIGHT_BITWARDEN_FILE ||
      defaultCredentialsPath();

    const { autoLoginEntries, totalEntries } = syncOnePassword({
      vault,
      allVaults,
      jsonOutPath,
      merge: !flags['no-merge'],
    });
    console.log(
      `Synced ${autoLoginEntries.length} 1Password index entry(ies) (${allVaults ? 'all vaults' : `vault "${vault}"`}) to ${jsonOutPath} (total entries: ${totalEntries}, plaintext passwords saved: no).`,
    );
    for (const e of autoLoginEntries) console.log(`  - ${e.name}: ${e.hosts.join(', ')}`);
    return;
  }

  if (subcommand === 'unlock-bitwarden') {
    unlockBitwardenToKeychain({ saveToKeychain: true });
    console.log('Unlocked Bitwarden and stored temporary BW_SESSION key in macOS Keychain (master password was not saved).');
    return;
  }

  if (subcommand === 'lock-bitwarden') {
    lockBitwarden();
    console.log('Locked Bitwarden CLI and removed BW_SESSION from macOS Keychain.');
    return;
  }

  if (subcommand === 'set-1password-token') {
    const token = await promptSecret('Enter 1Password Service Account token (OP_SERVICE_ACCOUNT_TOKEN): ');
    setOnePasswordTokenInKeychain(token);
    console.log('Saved OP_SERVICE_ACCOUNT_TOKEN in macOS Keychain.');
    return;
  }

  if (subcommand === 'clear-1password-token') {
    clearOnePasswordTokenInKeychain();
    console.log('Removed OP_SERVICE_ACCOUNT_TOKEN from macOS Keychain.');
    return;
  }

  if (subcommand === 'reset-login-guard') {
    const statePath = loginGuardPath(
      flags['credentials-file'] ||
        flags['bitwarden-file'] ||
        process.env.PLAYWRIGHT_CREDENTIALS_FILE ||
        process.env.PLAYWRIGHT_BITWARDEN_FILE ||
        defaultCredentialsPath(),
    );
    const cleared = resetLoginGuard(statePath, positional[0]);
    console.log(`Cleared ${cleared.length} login guard record(s) in ${statePath}.`);
    for (const name of cleared) console.log(`  - ${name}`);
    return;
  }

  if (subcommand === 'usage-log') {
    const logPath = usageLogPath(
      flags['credentials-file'] ||
        flags['bitwarden-file'] ||
        process.env.PLAYWRIGHT_CREDENTIALS_FILE ||
        process.env.PLAYWRIGHT_BITWARDEN_FILE ||
        defaultCredentialsPath(),
    );
    const tail = Number.parseInt(flags.tail || '50', 10);
    const lines = readUsageLog(logPath, Number.isFinite(tail) ? tail : 50);
    if (lines.length === 0) console.log(`No usage recorded yet (${logPath}).`);
    for (const { at, event, ...rest } of lines) {
      const details = Object.entries(rest).map(([key, value]) => `${key}=${value}`).join(' ');
      console.log(`${at}  ${event}${details ? `  ${details}` : ''}`);
    }
    return;
  }

  if (subcommand === 'save-storage') {
    await runSaveStorage(positional[0], flags);
    return;
  }

  const waitTimeout = Number.parseInt(
    flags['wait-timeout'] || process.env.PLAYWRIGHT_HANDOFF_WAIT_SECONDS || '20',
    10,
  );
  const defaultPick =
    (flags.pick || process.env.PLAYWRIGHT_AUTOLOGIN_DEFAULT_PICK) === 'oldest' ? 'oldest' : 'newest';

  const credentialsPath =
    flags['credentials-file'] ||
    flags['bitwarden-file'] ||
    process.env.PLAYWRIGHT_CREDENTIALS_FILE ||
    process.env.PLAYWRIGHT_BITWARDEN_FILE;

  const remotePort = Number.parseInt(
    flags['remote-port'] || process.env.PLAYWRIGHT_REMOTE_PORT || '0',
    10,
  );
  const remoteTtl = Number.parseInt(
    flags['remote-ttl'] || process.env.PLAYWRIGHT_REMOTE_TTL_SECONDS || '300',
    10,
  );

  const commonOptions = {
    autoUa: !flags.noAutoUa,
    userAgent: flags['user-agent'],
    storageStatePath: flags['storage-state'] || process.env.PLAYWRIGHT_STORAGE_STATE,
    secretsPath: flags.secrets || process.env.PLAYWRIGHT_SECRETS_FILE || process.env.PLAYWRIGHT_MCP_SECRETS_FILE,
    credentialsPath,
    bitwardenFolder: flags['bitwarden-folder'] || process.env.BITWARDEN_FOLDER_NAME,
    onePasswordVault: flags['1password-vault'] || process.env.ONEPASSWORD_VAULT,
    outputDir: flags['output-dir'] || process.env.PLAYWRIGHT_OUTPUT_DIR,
    defaultPick,
    defaultWaitTimeoutSeconds: Number.isFinite(waitTimeout) ? waitTimeout : 20,
    lang: resolveLang(flags.lang),
    notify: !flags.noNotify,
    startupUnlock: !flags['no-startup-unlock'] && process.env.PLAYWRIGHT_NO_STARTUP_UNLOCK !== '1',
    handoffMode: flags['handoff-mode'] || process.env.PLAYWRIGHT_HANDOFF_MODE,
    remoteUrl: flags['remote-url'] || process.env.PLAYWRIGHT_REMOTE_URL,
    remoteTunnel: flags['remote-tunnel'] || process.env.PLAYWRIGHT_REMOTE_TUNNEL || 'none',
    remotePort: Number.isFinite(remotePort) ? remotePort : 0,
    remoteBind: flags['remote-bind'] || process.env.PLAYWRIGHT_REMOTE_BIND || '127.0.0.1',
    remoteTtlSeconds: Number.isFinite(remoteTtl) ? remoteTtl : 300,
    notifyWebhook: flags['notify-webhook'] || process.env.PLAYWRIGHT_NOTIFY_WEBHOOK,
    handoffPrefill: flags['handoff-prefill'] || process.env.PLAYWRIGHT_HANDOFF_PREFILL || 'off',
    allowUnsafeCode:
      Boolean(flags['allow-unsafe-code']) ||
      process.env.PLAYWRIGHT_ALLOW_UNSAFE_CODE === '1',
    handoffReload: parseOnOff(flags['handoff-reload'] ?? process.env.PLAYWRIGHT_HANDOFF_RELOAD, true, 'handoff-reload'),
    protectSecrets: parseOnOff(flags['protect-secrets'] ?? process.env.PLAYWRIGHT_PROTECT_SECRETS, true, 'protect-secrets'),
    allowTotp: Boolean(flags['allow-totp']) || process.env.PLAYWRIGHT_ALLOW_TOTP === '1',
  };

  const rawHttpPort = flags['http-port'] ?? process.env.PLAYWRIGHT_HTTP_PORT;
  if (rawHttpPort !== undefined && String(rawHttpPort).trim() !== '') {
    const httpPort = Number.parseInt(String(rawHttpPort), 10);
    if (!Number.isFinite(httpPort) || httpPort < 0) {
      throw new Error(`Invalid --http-port: ${rawHttpPort}`);
    }
    const handle = await startHttpMcpServer({
      ...commonOptions,
      httpPort,
      httpHost: flags['http-host'] || process.env.PLAYWRIGHT_HTTP_HOST || '127.0.0.1',
      httpPath: flags['http-path'] || process.env.PLAYWRIGHT_HTTP_PATH || '/mcp',
      healthEndpoint: flags['health-endpoint'] || process.env.PLAYWRIGHT_HEALTH_ENDPOINT || '/healthz',
      apiKey: flags['api-key'] || process.env.PLAYWRIGHT_API_KEY,
      apiKeyFile: flags['api-key-file'] || process.env.PLAYWRIGHT_API_KEY_FILE || process.env.SUPERGATEWAY_API_KEY_FILE,
    });
    const shutdown = async () => {
      await handle.close().catch(() => {});
      process.exit(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }

  await startMcpServer(commonOptions);
}

main().catch((err) => {
  console.error(`[playwright-mcp-dualhead] Fatal error: ${err.stack || err.message}`);
  process.exit(1);
});
