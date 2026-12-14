/**
 * A record of what was done with saved logins: when, what, which item and site.
 * Never a value (no password, ID, code or typed text). One JSON object per line,
 * readable only by the owner, with one older file kept.
 */
import fs from 'node:fs';
import path from 'node:path';

export const USAGE_LOG_NAME = 'playwright-usage-log.jsonl';
const MAX_BYTES = 1024 * 1024;
const KEYS = ['item', 'itemId', 'host', 'outcome', 'mode', 'action', 'prefill'];

export function usageLogPath(credentialsPath) {
  return path.join(path.dirname(credentialsPath), USAGE_LOG_NAME);
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

export function createUsageLog(filePath) {
  const record = (event, details = {}) => {
    const line = { at: new Date().toISOString(), event };
    const source = { ...details, host: details.host ?? (details.url ? hostOf(details.url) : undefined) };
    for (const key of KEYS) {
      const value = source[key];
      if (value === undefined || value === null || value === '') continue;
      line[key] = typeof value === 'string' ? value.slice(0, 120) : value;
    }
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      if (fs.existsSync(filePath) && fs.statSync(filePath).size > MAX_BYTES) {
        fs.renameSync(filePath, `${filePath}.1`);
      }
      fs.appendFileSync(filePath, `${JSON.stringify(line)}\n`, { mode: 0o600 });
      fs.chmodSync(filePath, 0o600);
    } catch (err) {
      console.error(`[playwright-mcp-dualhead] Usage log not written: ${err.message}`);
    }
  };
  return { record, path: filePath };
}

/** The last lines, oldest first, across the current and the older file. */
export function readUsageLog(filePath, tail = 50) {
  const lines = [`${filePath}.1`, filePath]
    .filter((file) => fs.existsSync(file))
    .flatMap((file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean));
  return lines.slice(-Math.max(1, tail)).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  }).filter(Boolean);
}
