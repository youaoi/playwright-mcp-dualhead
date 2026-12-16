#!/usr/bin/env node
// README の表紙（assets/cover.jpg, cover.ja.jpg）と、GitHub の共有画像（assets/social.jpg）を書き出す。
//
// 使い方（リポジトリの直下で）:
//   npm ci && npx playwright install chromium
//   node scripts/assets/cover.mjs
//
// 画面は本物を撮る。左の窓は headless の Chromium で開いた見本のログイン画面（架空のサイト）、
// スマートフォンはその画面を引き継いだリモート引き継ぎページ。外部への通信はしない。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { startRemoteHandoff } from '../../src/remote-handoff.mjs';

const assetsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'assets');
const SITE = 'https://accounts.example.com/verify';

const TEXT = {
  en: {
    headline: ['Let the AI browse.', 'Hand the risky', 'steps to a human.'],
    sub: 'A Playwright MCP server that runs headless. When a login, 2FA or CAPTCHA needs you, finish that one step yourself.',
    headless: 'AI · headless browser',
    phone: 'You · one-time link',
    reason: 'Enter the 2FA code',
    setup: 'Recommended setup',
    steps: [
      ['AI agent', 'Calls the browser tools over MCP'],
      ['Headless browser', 'Playwright, always running on your Mac'],
      ['Auto-login', 'Bitwarden or 1Password, hidden from the AI'],
      ['Push notification', 'ntfy, Slack, Discord or any webhook pings you'],
      ['Private handoff', 'Open the one-time link over Tailscale'],
    ],
    site: { brand: 'Example Cloud', title: 'Two-step verification', lead: 'Enter the 6-digit code from your authenticator app.', button: 'Verify' },
  },
  ja: {
    headline: ['ブラウザ操作は AI に。', '大事な一手は', '人の手に。'],
    sub: 'headless で動く Playwright MCP サーバー。ログイン、2段階認証、CAPTCHA で人が必要になったら、その操作だけを自分で済ませます。',
    headless: 'AI · headless ブラウザ',
    phone: 'あなた · 使い捨て URL',
    reason: '2段階認証コードを入力してください',
    setup: 'おすすめの構成',
    steps: [
      ['AI エージェント', 'MCP でブラウザのツールを呼ぶ'],
      ['headless ブラウザ', 'Playwright を Mac で常駐させる'],
      ['自動ログイン', 'Bitwarden か 1Password。パスワードは AI に見せない'],
      ['プッシュ通知', '出番が来たら ntfy・Slack・Discord などの Webhook に通知'],
      ['安全な引き継ぎ', '使い捨て URL は Tailscale 内だけ'],
    ],
    site: { brand: 'Example Cloud', title: '2段階認証', lead: '認証アプリの6桁のコードを入力してください。', button: '確認' },
  },
};

// 流れ図の各段に出すロゴと色（Simple Icons の SVG は単色なので、ここで色を付ける）
const STEP_ICONS = [
  [['modelcontextprotocol', '#111111']],
  [['playwright']],
  [['bitwarden', '#175ddc'], ['1password', '#1a285f']],
  [['ntfy', '#317f6f'], ['slack', '#4a154b', 'small'], ['discord', '#5865f2', 'small'], ['{ }', '#1c2333', 'small']],
  [['tailscale', '#242424']],
];

function icon(name, color) {
  const svg = fs.readFileSync(path.join(assetsDir, '..', 'scripts', 'assets', 'icons', `${name}.svg`), 'utf8');
  const tinted = color ? svg.replace('<svg ', `<svg fill="${color}" `) : svg;
  return `<img src="data:image/svg+xml;base64,${Buffer.from(tinted).toString('base64')}" alt="">`;
}

const FONT = `-apple-system, 'Hiragino Sans', 'Noto Sans JP', sans-serif`;
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const dataUrl = (buffer) => `data:image/png;base64,${buffer.toString('base64')}`;

const sitePage = (t) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>
* { box-sizing: border-box; margin: 0; }
body { font-family: ${FONT}; background: #eef1f6; color: #1c2333; min-height: 100vh; display: grid; place-items: center; padding: 20px; }
main { width: min(380px, 100%); background: #fff; border-radius: 16px; padding: 32px 28px; box-shadow: 0 10px 30px rgba(20, 30, 60, .1); text-align: center; }
p.brand { color: #3457d5; font-weight: 700; font-size: 15px; }
h1 { margin-top: 14px; font-size: 22px; }
p.lead { margin-top: 10px; font-size: 14px; line-height: 1.6; color: #5b6478; }
.code { margin-top: 22px; display: flex; gap: 8px; justify-content: center; }
.code span { width: 40px; height: 50px; border: 2px solid #d4d9e5; border-radius: 10px; }
.code span:first-child { border-color: #3457d5; }
button { margin-top: 24px; width: 100%; border: 0; border-radius: 10px; padding: 14px; background: #3457d5; color: #fff; font-size: 15px; font-weight: 700; }
</style></head><body><main>
<p class="brand">${esc(t.brand)}</p><h1>${esc(t.title)}</h1><p class="lead">${esc(t.lead)}</p>
<div class="code">${'<span></span>'.repeat(6)}</div><button>${esc(t.button)}</button>
</main></body></html>`;

async function capture(browser, lang) {
  const t = TEXT[lang];
  const context = await browser.newContext({ viewport: { width: 640, height: 560 }, deviceScaleFactor: 2 });
  await context.route('https://accounts.example.com/**', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: sitePage(t.site) }));
  const page = await context.newPage();
  await page.goto(SITE);
  const desktop = await page.screenshot();

  const handle = await startRemoteHandoff({ page, lang, reason: t.reason, remoteBind: '127.0.0.1', ttlSeconds: 120 });
  const viewerContext = await browser.newContext({ viewport: { width: 390, height: 780 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const viewer = await viewerContext.newPage();
  await viewer.goto(handle.shareUrl);
  await viewer.waitForTimeout(3000);
  const phone = await viewer.screenshot();
  await viewer.click('#done-btn').catch(() => {});
  await handle.waitForProgress(5).catch(() => {});
  await viewerContext.close();
  await context.close();
  return { desktop: dataUrl(desktop), phone: dataUrl(phone) };
}

function coverPage(lang, shots, height) {
  const t = TEXT[lang];
  const step = ([title, body], i) => `<li>
    <div class="icons">${STEP_ICONS[i].map(([name, color, size = '']) =>
      // '{ }' はロゴのない汎用 Webhook の印
      `<i class="${size}">${name === '{ }' ? `<em class="mono">{ }</em>` : icon(name, color)}</i>`).join('')}</div>
    <b>${esc(title)}</b><span>${esc(body)}</span></li>`;
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><style>
* { box-sizing: border-box; margin: 0; padding: 0; }
html, body { width: 1600px; height: ${height}px; overflow: hidden; }
body { font-family: ${FONT}; -webkit-font-smoothing: antialiased; background: #111723; color: #fff; display: flex; flex-direction: column; justify-content: center; }
.mono { font-family: ui-monospace, 'SF Mono', Menlo, monospace; }
.top { position: relative; height: 500px; }
.copy { position: absolute; left: 90px; top: 0; bottom: 0; width: 690px; display: flex; flex-direction: column; justify-content: center; }
.brand { display: flex; align-items: center; gap: 12px; }
.brand i { width: 46px; height: 46px; border-radius: 12px; background: #fff; display: grid; place-items: center; }
.brand img { width: 32px; height: 32px; }
.name { margin-left: 6px; font-size: 27px; color: #8fd8ff; }
h1 { margin-top: 24px; font-size: ${lang === 'ja' ? 52 : 62}px; line-height: 1.2; font-weight: 800; letter-spacing: ${lang === 'ja' ? '0' : '-.02em'}; }
h1 span { display: block; white-space: nowrap; }
h1 span:not(:first-child) { color: #b9a4ff; }
.sub { margin-top: 24px; max-width: 610px; font-size: ${lang === 'ja' ? 21 : 23}px; line-height: 1.6; color: #bcc5d8; }
.label { position: absolute; font-size: 20px; font-weight: 700; color: #dfe6f5; white-space: nowrap; }
.window { position: absolute; left: 850px; top: 95px; width: 420px; border-radius: 14px; overflow: hidden; background: #222b3d; box-shadow: 0 30px 60px rgba(0, 0, 0, .45); }
.bar { height: 38px; display: flex; align-items: center; gap: 7px; padding: 0 14px; }
.bar i { width: 11px; height: 11px; border-radius: 50%; background: #4a566f; }
.bar b { margin-left: 10px; flex: 1; font-weight: 400; font-size: 13px; color: #9aa6c0; background: #171e2d; border-radius: 6px; padding: 4px 10px; }
.window img, .phone img { display: block; width: 100%; }
.arrow { position: absolute; left: 1237px; top: 264px; width: 68px; height: 68px; border-radius: 50%; background: #7c5cf0; display: grid; place-items: center; box-shadow: 0 0 0 10px rgba(124, 92, 240, .22); z-index: 2; }
.phone { position: absolute; left: 1290px; top: 36px; width: 240px; padding: 8px; border-radius: 36px; background: #05070c; border: 1px solid #333d55; box-shadow: 0 30px 60px rgba(0, 0, 0, .55); }
.phone img { border-radius: 28px; }
.setup { margin: 26px 70px 0; }
.setup h2 { font-size: 19px; font-weight: 700; color: #8fd8ff; margin: 0 0 14px 20px; }
ol { display: flex; gap: 34px; list-style: none; }
ol li { position: relative; flex: 1; height: 184px; border: 1px solid #2d3750; border-radius: 18px; background: #171f30; padding: 20px 20px 0; }
ol li:not(:last-child)::after { content: ''; position: absolute; right: -23px; top: 84px; width: 11px; height: 11px; border-top: 3px solid #7c5cf0; border-right: 3px solid #7c5cf0; transform: rotate(45deg); }
.icons { display: flex; align-items: flex-end; gap: 8px; }
.icons i { width: 54px; height: 54px; border-radius: 13px; background: #fff; display: grid; place-items: center; }
.icons img { width: 34px; height: 34px; }
.icons i.small { width: 36px; height: 36px; border-radius: 9px; }
.icons i.small img { width: 22px; height: 22px; }
.icons em { font-style: normal; font-size: 13px; font-weight: 700; color: #1c2333; white-space: nowrap; }
ol b { display: block; margin-top: 16px; font-size: ${lang === 'ja' ? 19 : 21}px; white-space: nowrap; }
ol span { display: block; margin-top: 7px; font-size: ${lang === 'ja' ? 14 : 15}px; line-height: 1.5; color: #aab4ca; }
</style></head><body>
<div class="top">
  <div class="copy">
    <div class="brand"><i>${icon('playwright')}</i><i>${icon('modelcontextprotocol', '#111111')}</i><p class="name mono">playwright-mcp-dualhead</p></div>
    <h1>${t.headline.map((line) => `<span>${esc(line)}</span>`).join('')}</h1>
    <p class="sub">${esc(t.sub)}</p>
  </div>
  <p class="label" style="left:850px; top:56px">${esc(t.headless)}</p>
  <div class="window"><div class="bar"><i></i><i></i><i></i><b class="mono">accounts.example.com/verify</b></div><img src="${shots.desktop}"></div>
  <div class="arrow"><svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></div>
  <p class="label" style="left:1290px; top:0">${esc(t.phone)}</p>
  <div class="phone"><img src="${shots.phone}"></div>
</div>
<div class="setup"><h2>${esc(t.setup)}</h2><ol>${t.steps.map(step).join('')}</ol></div>
</body></html>`;
}

async function render(browser, html, file, { height, scale }) {
  const page = await browser.newPage({ viewport: { width: 1600, height }, deviceScaleFactor: scale });
  await page.setContent(html, { waitUntil: 'load' });
  await page.screenshot({ path: file, type: 'jpeg', quality: 90 });
  await page.close();
  console.log(`wrote ${path.relative(process.cwd(), file)} (${(fs.statSync(file).size / 1024).toFixed(0)} KB)`);
}

const browser = await chromium.launch();
try {
  for (const lang of ['en', 'ja']) {
    const shots = await capture(browser, lang);
    const suffix = lang === 'en' ? '' : `.${lang}`;
    await render(browser, coverPage(lang, shots, 900), path.join(assetsDir, `cover${suffix}.jpg`), { height: 900, scale: 1 });
    // GitHub の social preview は 1280×640。同じ構図の上下の余白を詰めて 2:1 にする。
    if (lang === 'en') await render(browser, coverPage(lang, shots, 800), path.join(assetsDir, 'social.jpg'), { height: 800, scale: 0.8 });
  }
} finally {
  await browser.close();
}
process.exit(0);
