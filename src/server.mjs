import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ToolListChangedNotificationSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { createConnection } from '@playwright/mcp';
import {
  loadCredentialEntries,
  performAutoLogin,
  selectCredentialEntry,
} from './auto-login.mjs';
import { ensureBitwardenSessionOnStartup } from './providers/bitwarden.mjs';
import { resolveEntryPassword, resolveEntryUsername } from './providers/index.mjs';
import {
  checkGuiAvailability,
  clampWaitTimeoutSeconds,
  openHandoffWindow,
  persistContextStorageState,
} from './handoff.mjs';
import { getMessages } from './i18n.mjs';
import {
  getRemoteHandoffState,
  startRemoteHandoff,
} from './remote-handoff.mjs';
import { resolveLatestChromeUserAgent } from './resolve-ua.mjs';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');
const { ensureTracker } = require('./tab-tracker.cjs');

const HANDOFF_TOOL = {
  name: 'handoff_to_human',
  description:
    'Hand off browser control to the human user, either via a visible local GUI browser window (carrying over session cookies/localStorage) or via a one-time remote CDP Screencast URL for mobile / other machines. Use whenever human intervention is needed (CAPTCHA, 2FA, passkey, manual login, approval dialog). In auto mode when remote handoff is configured, starts local GUI (if unlocked) and remote URL simultaneously on a first-touch-wins basis.',
  inputSchema: {
    type: 'object',
    properties: {
      reason: {
        type: 'string',
        description:
          'Short description shown to the user explaining what action is needed (e.g. "Complete CAPTCHA verification", "Enter 2FA code").',
      },
      url: {
        type: 'string',
        description: 'Target URL to open. Defaults to the current active tab URL.',
      },
      waitTimeoutSeconds: {
        type: 'integer',
        minimum: 5,
        maximum: 45,
        description: 'Seconds to wait for user activity before returning/timing out (default: 20, max: 45).',
      },
      target: {
        type: 'string',
        enum: ['auto', 'local', 'remote'],
        description: 'Override configured handoff mode ("auto", "local", or "remote").',
      },
    },
    additionalProperties: false,
  },
  annotations: {
    title: 'Hand off browser task to human (Local GUI / Remote URL)',
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
};

const AUTO_LOGIN_TOOL = {
  name: 'browser_auto_login',
  description:
    'Log in to the currently open page using configured credential metadata (Bitwarden / 1Password) matching the page hostname, fetching passwords on demand without storing them on disk. When multiple accounts exist without id, picks the newest by default (or oldest via pick="oldest"). If no credentials exist or a challenge/CAPTCHA blocks auto-login, checks desktop lock/GUI state and hands off to a visible browser window for human completion.',
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description:
          'Optional account identifier (item name, MCP_KEY alias, username/email, or email local-part) when choosing a specific account.',
      },
      pick: {
        type: 'string',
        enum: ['newest', 'oldest'],
        description: 'When id is omitted and multiple accounts exist, choose "newest" (default) or "oldest".',
      },
      waitTimeoutSeconds: {
        type: 'integer',
        minimum: 5,
        maximum: 45,
        description: 'Seconds to wait for user activity if falling back to the visible GUI window (default: 20, max: 45).',
      },
    },
    additionalProperties: false,
  },
  annotations: {
    title: 'Auto-login using on-demand credentials (Bitwarden / 1Password)',
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
};

async function getSnapshotContent(client) {
  try {
    const snap = await client.callTool({ name: 'browser_snapshot', arguments: {} });
    return Array.isArray(snap?.content) ? snap.content : [];
  } catch {
    return [];
  }
}

export function resolveHandoffMode({ handoffMode, remoteUrl, remoteTunnel } = {}) {
  const clean = String(handoffMode || '').trim().toLowerCase();
  if (clean === 'local' || clean === 'remote' || clean === 'auto') {
    return clean;
  }
  if (remoteUrl || (remoteTunnel && remoteTunnel !== 'none')) {
    return 'auto';
  }
  return 'local';
}

function formatRemoteResponse(res, reasonMessage, bannerReason) {
  const prefix = reasonMessage ? `${reasonMessage} ` : '';
  if (res.status === 'remote_active') {
    return {
      content: [
        {
          type: 'text',
          text: `### Remote Handoff In Progress\n${prefix}A remote device is actively controlling the browser (${bannerReason}). Ask the user to click "Done & Close" when finished, then check again.\nURL: ${res.shareUrl}`,
        },
      ],
      isError: false,
    };
  }
  return {
    content: [
      {
        type: 'text',
        text: `### Remote Handoff Ready\n${prefix}Open this one-time URL on your phone or another browser to complete "${bannerReason}":\n${res.shareUrl}\nExpires in ${res.remainingTtlSeconds}s. Click "Done & Close" after completing the action, then check again.`,
      },
    ],
    isError: false,
  };
}

async function runHumanHandoff({
  client,
  page,
  targetUrl,
  userAgent,
  storagePath,
  lang,
  notify,
  reasonMessage,
  bannerReason,
  waitTimeoutSeconds,
  handoffMode = 'local',
  targetOverride,
  remoteConfig = {},
}) {
  const existingRemote = getRemoteHandoffState();
  const seconds = clampWaitTimeoutSeconds(waitTimeoutSeconds);

  if (existingRemote.recentCompleted) {
    const snap = await getSnapshotContent(client);
    return {
      content: [
        {
          type: 'text',
          text: `### Human Handoff Completed\nRemote handoff action finished and session state is live in headless browser. Current URL: ${page ? page.url() : existingRemote.recentCompleted.url}`,
        },
        ...snap,
      ],
      isError: false,
    };
  }

  if (existingRemote.active) {
    const res = await existingRemote.session.handle.waitForProgress(seconds);
    if (res.status === 'completed') {
      const snap = await getSnapshotContent(client);
      return {
        content: [
          {
            type: 'text',
            text: `### Human Handoff Completed\nRemote handoff finished and session state is live in headless browser. Current URL: ${page ? page.url() : targetUrl}`,
          },
          ...snap,
        ],
        isError: false,
      };
    }
    return formatRemoteResponse(res, reasonMessage, bannerReason);
  }

  const effectiveMode = resolveHandoffMode({
    handoffMode: targetOverride || handoffMode,
    remoteUrl: remoteConfig.remoteUrl,
    remoteTunnel: remoteConfig.remoteTunnel,
  });

  const startRemote = async (onClientConnect) => {
    if (!page) {
      throw new Error('No active headless tab is available for remote handoff.');
    }
    if (targetUrl && page.url() !== targetUrl) {
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(() => {});
    }
    return startRemoteHandoff({
      page,
      reason: bannerReason,
      lang,
      remoteUrl: remoteConfig.remoteUrl,
      remoteTunnel: remoteConfig.remoteTunnel,
      remotePort: remoteConfig.remotePort,
      remoteBind: remoteConfig.remoteBind,
      ttlSeconds: remoteConfig.remoteTtlSeconds,
      notifyWebhook: remoteConfig.notifyWebhook,
      storagePath,
      persistStateFn: persistContextStorageState,
      onClientConnect,
    });
  };

  if (effectiveMode === 'remote') {
    let remoteHandle;
    try {
      remoteHandle = await startRemote();
    } catch (err) {
      const snap = await getSnapshotContent(client);
      return {
        content: [
          {
            type: 'text',
            text: `### Error\n${reasonMessage ? `${reasonMessage} ` : ''}Failed to start remote handoff: ${err.message}`,
          },
          ...snap,
        ],
        isError: true,
      };
    }
    const res = await remoteHandle.waitForProgress(seconds);
    if (res.status === 'completed') {
      const snap = await getSnapshotContent(client);
      return {
        content: [
          {
            type: 'text',
            text: `### Human Handoff Completed\nRemote handoff finished and session state is live in headless browser. Current URL: ${page ? page.url() : targetUrl}`,
          },
          ...snap,
        ],
        isError: false,
      };
    }
    return formatRemoteResponse(res, reasonMessage, bannerReason);
  }

  const gui = await checkGuiAvailability();
  if (!gui.available) {
    if (effectiveMode === 'auto') {
      return runHumanHandoff({
        client,
        page,
        targetUrl,
        userAgent,
        storagePath,
        lang,
        notify,
        reasonMessage,
        bannerReason,
        waitTimeoutSeconds: seconds,
        handoffMode: 'remote',
        targetOverride: 'remote',
        remoteConfig,
      });
    }
    const snap = await getSnapshotContent(client);
    return {
      content: [
        {
          type: 'text',
          text: `### Error\n${reasonMessage ? `${reasonMessage} ` : ''}${gui.reason}, so a handoff window cannot be opened.`,
        },
        ...snap,
      ],
      isError: true,
    };
  }

  let remoteHandle = null;
  let cancelLocal = null;
  if (effectiveMode === 'auto' && page) {
    try {
      remoteHandle = await startRemote(() => cancelLocal?.());
    } catch (err) {
      console.error(`[playwright-mcp-dualhead] Auto remote handoff setup skipped: ${err.message}`);
    }
  }

  let interactiveResult;
  try {
    interactiveResult = await openHandoffWindow({
      url: targetUrl,
      reason: bannerReason,
      userAgent,
      headlessContext: page ? page.context() : null,
      storagePath,
      lang,
      notify,
      waitForActivity: true,
      waitTimeoutSeconds: seconds,
      onUserActivity: remoteHandle ? () => remoteHandle.cancel() : undefined,
      registerCancel: remoteHandle
        ? (fn) => {
            cancelLocal = fn;
            if (remoteHandle.isConnected) {
              void fn();
            }
          }
        : undefined,
    });
  } catch (err) {
    if (remoteHandle && !remoteHandle.isFinished) {
      if (remoteHandle.isConnected) {
        return formatRemoteResponse(
          { status: 'remote_active', shareUrl: remoteHandle.shareUrl, remainingTtlSeconds: remoteHandle.remainingTtlSeconds },
          reasonMessage,
          bannerReason,
        );
      }
      return formatRemoteResponse(
        { status: 'remote_pending', shareUrl: remoteHandle.shareUrl, remainingTtlSeconds: remoteHandle.remainingTtlSeconds },
        reasonMessage,
        bannerReason,
      );
    }
    return {
      content: [
        {
          type: 'text',
          text: `### Error\n${reasonMessage ? `${reasonMessage} ` : ''}Failed to open human handoff window: ${err.message}`,
        },
      ],
      isError: true,
    };
  }

  if (interactiveResult.status === 'cancelled_by_remote' && remoteHandle) {
    if (remoteHandle.isFinished) {
      const snap = await getSnapshotContent(client);
      return {
        content: [
          {
            type: 'text',
            text: `### Human Handoff Completed\nRemote handoff finished and session state is live in headless browser. Current URL: ${page ? page.url() : targetUrl}`,
          },
          ...snap,
        ],
        isError: false,
      };
    }
    return formatRemoteResponse(
      {
        status: 'remote_active',
        shareUrl: remoteHandle.shareUrl,
        remainingTtlSeconds: remoteHandle.remainingTtlSeconds,
      },
      reasonMessage,
      bannerReason,
    );
  }

  if (interactiveResult.status === 'timeout') {
    if (remoteHandle) {
      if (remoteHandle.isFinished) {
        const snap = await getSnapshotContent(client);
        return {
          content: [
            {
              type: 'text',
              text: `### Human Handoff Completed\nRemote handoff finished and session state is live in headless browser. Current URL: ${page ? page.url() : targetUrl}`,
            },
            ...snap,
          ],
          isError: false,
        };
      }
      return formatRemoteResponse(
        {
          status: remoteHandle.isConnected ? 'remote_active' : 'remote_pending',
          shareUrl: remoteHandle.shareUrl,
          remainingTtlSeconds: remoteHandle.remainingTtlSeconds,
        },
        reasonMessage,
        bannerReason,
      );
    }
    return {
      content: [
        {
          type: 'text',
          text: `### Error\n${reasonMessage ? `${reasonMessage} ` : ''}Opened a visible browser window for human handoff, but no user activity was detected within ${seconds} seconds, so the window was closed.`,
        },
      ],
      isError: true,
    };
  }

  if (remoteHandle && !remoteHandle.isConnected) {
    await remoteHandle.cancel().catch(() => {});
  }

  if (interactiveResult.status === 'active') {
    return {
      content: [
        {
          type: 'text',
          text: `### Human Handoff In Progress\n${reasonMessage ? `${reasonMessage} ` : ''}Detected user interaction in the visible browser window (${bannerReason}). Ask the user to finish and click "Done & Close" (or close the window), then check again.`,
        },
      ],
      isError: false,
    };
  }

  if (page) {
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
  }
  const snap = await getSnapshotContent(client);
  return {
    content: [
      {
        type: 'text',
        text: `### Human Handoff Completed\nHuman action finished and session state was synced back to headless browser. Current URL: ${page ? page.url() : targetUrl}`,
      },
      ...snap,
    ],
    isError: false,
  };
}

/**
 * Start the playwright-mcp-dualhead MCP server over stdio.
 */
export async function startMcpServer(options = {}) {
  const {
    autoUa = true,
    userAgent: explicitUa,
    storageStatePath,
    secretsPath,
    credentialsPath,
    bitwardenPath,
    outputDir,
    defaultPick = 'newest',
    defaultWaitTimeoutSeconds = 20,
    lang = 'en',
    notify = true,
    startupUnlock = true,
    handoffMode,
    remoteUrl,
    remoteTunnel = 'none',
    remotePort = 0,
    remoteBind = '127.0.0.1',
    remoteTtlSeconds = 300,
    notifyWebhook,
    viewportSize,
  } = options;
  const resolvedCredentialsPath = credentialsPath || bitwardenPath;
  const resolvedHandoffMode = resolveHandoffMode({ handoffMode, remoteUrl, remoteTunnel });
  const remoteConfig = {
    remoteUrl,
    remoteTunnel,
    remotePort,
    remoteBind,
    remoteTtlSeconds,
    notifyWebhook,
  };

  const userAgent = autoUa
    ? await resolveLatestChromeUserAgent({ explicitUa })
    : explicitUa;

  if (userAgent) {
    console.error(`[playwright-mcp-dualhead] Using User-Agent: ${userAgent}`);
  }

  const msg = getMessages(lang);
  const trackerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tab-tracker.cjs');
  const existingStorage = storageStatePath && fs.existsSync(storageStatePath) ? storageStatePath : undefined;

  let secrets;
  if (secretsPath && fs.existsSync(secretsPath)) {
    secrets = dotenv.parse(fs.readFileSync(secretsPath, 'utf8'));
  }

  const userConfig = {
    browser: {
      isolated: true,
      launchOptions: { headless: true },
      contextOptions: {
        ...(userAgent ? { userAgent } : {}),
        ...(existingStorage ? { storageState: existingStorage } : {}),
        ...(viewportSize ? { viewport: viewportSize } : {}),
      },
      initPage: [trackerPath],
    },
    ...(outputDir ? { outputDir } : {}),
    ...(secrets ? { secrets } : {}),
  };

  const upstreamServer = await createConnection(userConfig);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await upstreamServer.connect(serverTransport);

  const frontendServer = new Server(
    { name: 'playwright-mcp-dualhead', version: pkg.version },
    { capabilities: { tools: { listChanged: true } } },
  );

  const client = new Client(
    { name: 'playwright-mcp-dualhead-wrapper', version: pkg.version },
    { capabilities: {} },
  );
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    await frontendServer.sendToolListChanged().catch(() => {});
  });
  await client.connect(clientTransport);

  const credentialsEnabled = Boolean(resolvedCredentialsPath);

  frontendServer.setRequestHandler(ListToolsRequestSchema, async () => {
    const list = await client.listTools();
    const tools = [...(list.tools || [])];
    const extraTools = credentialsEnabled ? [AUTO_LOGIN_TOOL, HANDOFF_TOOL] : [HANDOFF_TOOL];
    for (const extra of extraTools) {
      if (!tools.some((t) => t.name === extra.name)) {
        tools.push(extra);
      }
    }
    return { tools };
  });

  frontendServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    if (name === HANDOFF_TOOL.name) {
      const tracker = ensureTracker();
      const activePage = tracker.getActivePage();
      const targetUrl = args.url || activePage?.url();
      if (!targetUrl || targetUrl === 'about:blank') {
        return {
          content: [
            {
              type: 'text',
              text: '### Error\nNo URL specified and no active tab URL found. Pass `url` or navigate first.',
            },
          ],
          isError: true,
        };
      }
      return runHumanHandoff({
        client,
        page: activePage,
        targetUrl,
        userAgent,
        storagePath: storageStatePath,
        lang,
        notify,
        reasonMessage: '',
        bannerReason: args.reason || msg.defaultHandoffReason,
        waitTimeoutSeconds: args.waitTimeoutSeconds ?? defaultWaitTimeoutSeconds,
        handoffMode: resolvedHandoffMode,
        targetOverride: args.target,
        remoteConfig,
      });
    }

    if (name === AUTO_LOGIN_TOOL.name) {
      if (!credentialsEnabled) {
        return {
          content: [
            {
              type: 'text',
              text: '### Error\nAuto-login credentials integration is not enabled (start with --credentials-file <path>).',
            },
          ],
          isError: true,
        };
      }

      const tracker = ensureTracker();
      const page = tracker.getActivePage();
      if (!page) {
        return {
          content: [{ type: 'text', text: '### Error\nNo active browser tab. Navigate to a URL first.' }],
          isError: true,
        };
      }

      const entries = loadCredentialEntries(resolvedCredentialsPath);
      const waitSec = args.waitTimeoutSeconds ?? defaultWaitTimeoutSeconds;
      if (entries.length === 0) {
        return runHumanHandoff({
          client,
          page,
          targetUrl: page.url(),
          userAgent,
          storagePath: storageStatePath,
          lang,
          notify,
          reasonMessage: 'No credentials found in the configured index file.',
          bannerReason: msg.defaultLoginReason,
          waitTimeoutSeconds: waitSec,
          handoffMode: resolvedHandoffMode,
          remoteConfig,
        });
      }

      const pick = args.pick || defaultPick;
      const selection = selectCredentialEntry(entries, page.url(), args.id, pick);
      if (!selection.ok) {
        if (selection.reason === 'no_credentials') {
          return runHumanHandoff({
            client,
            page,
            targetUrl: page.url(),
            userAgent,
            storagePath: storageStatePath,
            lang,
            notify,
            reasonMessage: selection.error,
            bannerReason: msg.defaultLoginReason,
            waitTimeoutSeconds: waitSec,
            handoffMode: resolvedHandoffMode,
            remoteConfig,
          });
        }
        return {
          content: [{ type: 'text', text: `### Error\n${selection.error}` }],
          isError: true,
        };
      }

      let outcome;
      try {
        const providerContext = {
          secrets,
          secretsPath,
          lang,
          notify,
          timeoutSeconds: waitSec,
        };
        outcome = await performAutoLogin(page, selection.entry, {
          resolvePassword: (entry) => resolveEntryPassword(entry, providerContext),
          resolveUsername: (entry) => resolveEntryUsername(entry, providerContext),
        });
      } catch (err) {
        outcome = { ok: false, reason: 'error', message: `Auto-login failed: ${err.message}` };
      }

      if (!outcome.ok && (outcome.reason === 'challenge' || outcome.reason === 'manual_handoff')) {
        return runHumanHandoff({
          client,
          page,
          targetUrl: page.url(),
          userAgent,
          storagePath: storageStatePath,
          lang,
          notify,
          reasonMessage: outcome.message,
          bannerReason:
            outcome.reason === 'manual_handoff' ? msg.defaultBwManualReason : msg.defaultChallengeReason,
          waitTimeoutSeconds: waitSec,
          handoffMode: resolvedHandoffMode,
          remoteConfig,
        });
      }

      const snapshotContent = await getSnapshotContent(client);
      const header = outcome.ok ? `### Auto-login\n${outcome.message}` : `### Error\n${outcome.message}`;
      return {
        content: [{ type: 'text', text: header }, ...snapshotContent],
        isError: !outcome.ok,
      };
    }

    if (name === 'browser_tabs' && args?.action === 'select' && typeof args?.index === 'number') {
      ensureTracker().selectIndex(args.index);
    }
    return client.callTool({ name, arguments: args });
  });

  const stdioTransport = new StdioServerTransport();
  frontendServer.onclose = async () => {
    const activeRemote = getRemoteHandoffState();
    if (activeRemote.active) {
      await activeRemote.session.handle.cancel().catch(() => {});
    }
    await client.close().catch(() => {});
    await upstreamServer.close().catch(() => {});
  };
  await frontendServer.connect(stdioTransport);

  if (credentialsEnabled && startupUnlock) {
    const startupEntries = loadCredentialEntries(resolvedCredentialsPath);
    void ensureBitwardenSessionOnStartup({
      entries: startupEntries,
      secrets,
      secretsPath,
      lang,
      notify,
      timeoutSeconds: Math.max(30, clampWaitTimeoutSeconds(defaultWaitTimeoutSeconds)),
    }).catch((err) => {
      console.error(`[playwright-mcp-dualhead] Startup Bitwarden check failed: ${err.message}`);
    });
  }
}
