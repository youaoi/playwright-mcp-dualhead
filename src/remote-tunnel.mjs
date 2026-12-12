import { spawn } from 'node:child_process';
import { findCliBinary } from './providers/shared.mjs';

const TUNNEL_URL_REGEX = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

export function extractTryCloudflareUrl(text) {
  const m = String(text || '').match(TUNNEL_URL_REGEX);
  return m ? m[0] : null;
}

/**
 * Start a temporary Cloudflare Quick Tunnel (`cloudflared tunnel --url http://127.0.0.1:<port>`).
 * Requires no Cloudflare account or domain; cleanly terminated on `close()`.
 */
export function openPublicTunnel(localPort, { timeoutMs = 20000 } = {}) {
  const bin = findCliBinary('CLOUDFLARED_BIN', 'cloudflared');
  if (!bin) {
    return Promise.reject(
      new Error('cloudflared CLI not found. Install cloudflared or configure --remote-url instead.'),
    );
  }

  return new Promise((resolve, reject) => {
    const child = spawn(
      bin,
      ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${localPort}`],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );

    let settled = false;
    let outputBuf = '';

    const close = () =>
      new Promise((done) => {
        if (child.exitCode !== null || child.killed) {
          done();
          return;
        }
        const killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {}
          done();
        }, 2000);
        child.once('exit', () => {
          clearTimeout(killTimer);
          done();
        });
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(killTimer);
          done();
        }
      });

    const timer = setTimeout(async () => {
      if (settled) return;
      settled = true;
      await close();
      reject(new Error('Timed out waiting for cloudflared Quick Tunnel URL.'));
    }, timeoutMs);

    const onData = (chunk) => {
      if (settled) return;
      outputBuf += chunk.toString('utf8');
      const found = extractTryCloudflareUrl(outputBuf);
      if (found) {
        settled = true;
        clearTimeout(timer);
        resolve({ url: found, close });
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`Failed to launch cloudflared: ${err.message}`));
    });

    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`cloudflared exited before issuing a tunnel URL (code ${code ?? 'unknown'}).`));
    });
  });
}

export function encodeRfc2047Header(value) {
  const clean = String(value || '').replace(/[\r\n]+/g, ' ').trim();
  if (/^[\x20-\x7e]*$/.test(clean)) {
    return clean;
  }
  return `=?UTF-8?B?${Buffer.from(clean, 'utf8').toString('base64')}?=`;
}

/**
 * Send a one-time handoff notification to ntfy, Discord, Slack, or generic JSON webhook.
 */
export async function sendWebhookNotification(webhookUrl, { title, message, url, reason }) {
  const parsed = new URL(webhookUrl);
  const host = parsed.hostname.toLowerCase();

  if (host === 'ntfy.sh' || parsed.searchParams.get('format') === 'ntfy') {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        Title: encodeRfc2047Header(title || 'Playwright MCP Dualhead'),
        ...(url ? { Click: String(url) } : {}),
      },
      body: String(message || url || reason || ''),
    });
    if (!res.ok) {
      throw new Error(`Webhook HTTP ${res.status}`);
    }
    return;
  }

  let body;
  if (host.includes('discord.com') || host.includes('discordapp.com')) {
    body = { content: `**${title}**\n${message}` };
  } else if (host.includes('hooks.slack.com')) {
    body = { text: `*${title}*\n${message}` };
  } else {
    body = { title, message, url, reason, text: message, content: message };
  }

  const res = await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(`Webhook HTTP ${res.status}`);
  }
}
