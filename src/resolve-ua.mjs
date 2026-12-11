import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const CHROME_PLATFORMS = {
  darwin: {
    apiPlatform: 'mac',
    osToken: 'Macintosh; Intel Mac OS X 10_15_7',
    fallbackMajor: '160',
  },
  win32: {
    apiPlatform: 'win64',
    osToken: 'Windows NT 10.0; Win64; x64',
    fallbackMajor: '160',
  },
  linux: {
    apiPlatform: 'linux',
    osToken: 'X11; Linux x86_64',
    fallbackMajor: '160',
  },
};

function extractMajorVersion(versionString) {
  const match = /^(\d+)\./.exec(String(versionString || '').trim());
  return match ? match[1] : null;
}

async function fetchLatestChromeMajorVersion(apiPlatform) {
  const url = `https://versionhistory.googleapis.com/v1/chrome/platforms/${apiPlatform}/channels/stable/versions?pageSize=1`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    const data = await res.json();
    return extractMajorVersion(data?.versions?.[0]?.version);
  } catch {
    return null;
  }
}

function readLocalChromeMajorVersion(platform) {
  try {
    if (platform === 'darwin') {
      const plist = '/Applications/Google Chrome.app/Contents/Info.plist';
      if (!fs.existsSync(plist)) return null;
      const out = execFileSync('defaults', ['read', plist, 'CFBundleShortVersionString'], {
        encoding: 'utf8',
        timeout: 2000,
      });
      return extractMajorVersion(out);
    }
    if (platform === 'linux') {
      for (const bin of ['google-chrome', 'chromium', 'chromium-browser']) {
        try {
          const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 2000 });
          const major = extractMajorVersion(out.replace(/^[^\d]*/, ''));
          if (major) return major;
        } catch {
          // try next
        }
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Resolve the latest stable Chrome User-Agent for the host OS,
 * falling back to local Chrome or a safe default if offline.
 */
export async function resolveLatestChromeUserAgent({
  explicitUa,
  platform = process.platform,
} = {}) {
  if (explicitUa) return explicitUa;
  if (process.env.PLAYWRIGHT_USER_AGENT) return process.env.PLAYWRIGHT_USER_AGENT;

  const profile = CHROME_PLATFORMS[platform] || CHROME_PLATFORMS.linux;
  const major =
    (await fetchLatestChromeMajorVersion(profile.apiPlatform)) ||
    readLocalChromeMajorVersion(platform) ||
    profile.fallbackMajor;

  return `Mozilla/5.0 (${profile.osToken}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}
