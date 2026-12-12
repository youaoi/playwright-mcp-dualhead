# playwright-mcp-dualhead

[English](README.md) | [日本語](README.ja.md)

![playwright-mcp-dualhead](./assets/cover.jpg)

A smart wrapper around [`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp) that runs **headless by default** for speed and stability, and dynamically hands off browser control whenever human intervention is needed — either to a **visible local desktop window (`headed`)** or to your **phone / remote browser via CDP Screencast** (with **Tailscale Serve** / **Cloudflare Tunnel** and **ntfy / Discord / Slack** push notifications) — then seamlessly syncs cookies and `localStorage` back to the headless session.

Optionally provides **zero-plaintext, on-demand auto-login** (`browser_auto_login`) backed by **Bitwarden (`bw`)** and **1Password (`op`)**.

---

## Demos

### 1. Remote / Mobile Handoff (`v0.3`) — CDP Screencast + Push Notification

![playwright-mcp-dualhead remote mobile demo](./assets/demo-remote.gif)

*Real execution: `browser_navigate` hits a 2FA OTP gate → `handoff_to_human` starts CDP `Page.startScreencast` + one-time URL (`/s/<token>`) and sends an **ntfy** push notification → user taps OTP & clicks **Verify** on mobile → clicks **Done & Close** → authenticated session syncs straight back to headless.*

### 2. Local Desktop Handoff & Credential Auto-Login

![playwright-mcp-dualhead demo](./assets/demo.gif)

*Real execution: `browser_navigate` → `browser_auto_login` → 2FA gate → `handoff_to_human` opens a visible Chromium window (`960×620`) with live cookies and the floating banner → user approves & clicks **Done & Close** → session syncs straight back to headless.*

---

## Why Dualhead?

Pure headless browser automation breaks as soon as a website presents a passkey prompt, 2FA/OTP check, Turnstile/reCAPTCHA challenge, or complex SSO login. Conversely, running permanently in headed mode clutters your desktop and breaks when screens are locked.

`playwright-mcp-dualhead` solves both:
- **Headless first**: Runs silently with zero window clutter and auto-updated stable Chrome `User-Agent`.
- **On-demand Human Handoff (`handoff_to_human`)**: Carries live session cookies & `localStorage` into a visible Chromium window (`960×620`) with an inline **"Done & Close"** floating bar and macOS desktop notifications, or issues a one-time **CDP Screencast** URL for phones/other machines (supporting simultaneous local + remote first-touch-wins in `--handoff-mode auto`), then syncs the updated session straight back to headless.
- **On-demand Credential Auto-Login (`browser_auto_login`)**: Stores **no plaintext passwords on disk** (`credentials.json` holds metadata only). Fetches passwords in memory right before filling the form — supporting Bitwarden, 1Password, or optional `secrets.env` overrides.

---

## Architecture Flow

```text
MCP Client ──▶ playwright-mcp-dualhead (Headless @playwright/mcp)
                    │
                    ├──▶ browser_auto_login
                    │       ├─ Check login form & CAPTCHA first
                    │       ├─ Resolve password (entry.password → secrets.env → op / bw CLI)
                    │       ├─ If Bitwarden locked on macOS: native hidden-password dialog
                    │       └─ On CAPTCHA / missing entry / "Manual Login" ──▶ handoff_to_human
                    │
                    └──▶ handoff_to_human (--handoff-mode auto | local | remote)
                            ├─ Local GUI (desktop unlocked): 960×620 Chromium window + floating Done banner
                            ├─ First-Touch Race (auto): runs Local GUI & Remote URL in parallel; first touch cancels the other
                            └─ Remote Mobile / Web:
                                 ├─ Ephemeral HTTP + RFC 6455 WebSocket (/s/<24B-token>, TTL 60–900s)
                                 ├─ Live CDP Page.startScreencast + Page.captureScreenshot + Input forwarding
                                 ├─ Exposure: Tailscale Serve (--remote-url, tailnet-only HTTPS) or Cloudflare Quick Tunnel (--remote-tunnel cloudflare via cloudflared)
                                 └─ Push Notification (--notify-webhook):
                                      ├─ ntfy (ntfy.sh / self-hosted ?format=ntfy, Click header tap-to-open, RFC 2047 UTF-8 Title)
                                      ├─ Discord (Incoming Webhook markdown payload)
                                      └─ Slack / Generic JSON POST ({ title, message, url, reason })
```

---

## Features

- **Headless by Default, Headed on Demand (`handoff_to_human`)**
  - Transfers live headless cookies & `localStorage` into a visible Chromium window.
  - Checks host GUI availability before opening a window (macOS screen lock via `ioreg`, Linux `DISPLAY`/`WAYLAND_DISPLAY`).
  - Displays a floating banner with a **Done & Close** button and triggers OS desktop notifications (macOS).
  - Smart inactivity handling (`waitTimeoutSeconds`: `5–45`, default `20`):
    - No interaction within timeout → automatically closes window and returns an error.
    - User activity detected → leaves window open for completion and tells the AI to check back.
    - Completed & closed within timeout → persists cookies/`localStorage` (`--storage-state` if configured) and reloads the headless page immediately.
- **Remote / Mobile Handoff via CDP Screencast (`--handoff-mode auto|remote|local`)**
  - When away from your Mac or when your desktop screen is locked, `handoff_to_human` exposes an ephemeral one-time URL (`/s/<random-token>`) streaming the live headless page via `Page.startScreencast` over a zero-dependency WebSocket UI (supports tap-to-click, scroll, text input, Enter/Backspace/Reload, and **Done & Close**).
  - **Transport options**: pair with your own HTTPS reverse proxy / **Tailscale Serve** (`--remote-url https://<dns>:8444`, tailnet-private HTTPS/WSS) or an ephemeral **Cloudflare Quick Tunnel** (`--remote-tunnel cloudflare`, spawns `cloudflared tunnel --url` on demand).
  - **Push Notification Architecture (`--notify-webhook`)**:
    - **ntfy** (`https://ntfy.sh/<secret-topic>` or self-hosted `?format=ntfy`): Sends an RFC 2047 UTF-8 `Title` header (preventing non-ASCII `fetch` header errors) and a `Click: <one-time URL>` header so tapping the lock-screen notification opens the browser directly.
    - **Discord** (`discord.com/api/webhooks/...`): Posts formatted markdown (`**title**\nmessage` with clickable URL).
    - **Slack** (`hooks.slack.com/services/...`) & **Generic Webhooks**: Sends `{ title, message, url, reason, text, content }` JSON.
    - Combining **Tailscale Serve (`tailnet only`) + secret ntfy topic + 24-byte random one-time token + single-client lock (WS close `4001`)** ensures that even if a notification URL were leaked, external devices outside your Tailnet cannot connect.
  - **Auto-Responsive Mobile Viewport**: Automatically resizes the headless page viewport to fit the phone's screen while active (rendering mobile layouts cleanly without tiny desktop text) and restores the original desktop viewport upon completion, with a one-tap **PC View / Mobile View** toggle.
  - **First-Touch Wins (`--handoff-mode auto`)**: When `--remote-url` or `--remote-tunnel` is configured and the desktop GUI is unlocked, `handoff_to_human` launches both the local window and the remote URL simultaneously and cancels the loser on first interaction. If the local window times out unattended, the remote link stays active for its full TTL (`60–900`s, default `300`s).
  - *Limitation*: Remote CDP Screencast cannot interact with host-local OS security keys / WebAuthn Passkeys or scan QR codes requiring the device camera against the phone's own screen (use `target: "local"` for hardware passkeys).
- **Zero-Plaintext On-Demand Auto-Login (`browser_auto_login`)**
  - Only exposed when `--credentials-file <path>` (or legacy `--bitwarden-file <path>`) is provided.
  - Syncs **metadata only** (`provider`, `itemId`, `vault`, `secretPrefix`, `idAlias`, `name`, `hosts`, `username`, timestamps) to `credentials.json`. No passwords are written to `credentials.json` or `secrets.env`.
  - Supports **Bitwarden** and **1Password** side by side in a single merged index file (`sync-bitwarden`, `sync-1password`).
  - Checks for CAPTCHAs and inspects 1-step / 2-step login forms **before** fetching a password (so 1Password Touch ID / Bitwarden unlock isn't triggered unnecessarily).
  - Supports multi-account selection by `id` (`MCP_KEY` alias, item name, full email/username, or email local-part) or `--pick newest|oldest` (default: `newest`).
- **Native macOS Bitwarden Session Unlock**
  - **On MCP startup**: Non-blocking background check prompts via a native macOS hidden-password dialog (`osascript`) if Bitwarden entries exist without an active session (disable with `--no-startup-unlock`).
  - **During `browser_auto_login`**: Automatically prompts to unlock if a session expired or was locked, or lets you click **Manual Login** to jump straight to `handoff_to_human`.
  - **Keychain-only session persistence**: Stores only the temporary `BW_SESSION` token in macOS Keychain (`playwright-mcp-dualhead-bw-session`) — never the master password.
- **Optional `secrets.env` Override & Redaction**
  - If you explicitly save `<SECRET_PREFIX>_PASS` (or `<HOST>_PASS` / `<SECRET_PREFIX>_PASSWORD`) in `--secrets <secrets.env>`, `browser_auto_login` prioritizes it before calling `op`/`bw` and hot-reloads file changes via `mtime`.
- **Auto-Updated Stable Chrome User-Agent**
  - Queries Chrome version metadata on startup and sets a matching User-Agent (with offline fallback and `--no-auto-ua`).

---

## Requirements

- **Node.js** `>= 20`
- Optional for `browser_auto_login`:
  - **Bitwarden**: [Bitwarden CLI (`bw`)](https://bitwarden.com/help/cli/)
  - **1Password**: [1Password CLI (`op`)](https://developer.1password.com/docs/cli/) with Desktop App Touch ID integration or a Service Account token

---

## Installation & Quick Start

### 1. Basic Usage (Core Dualhead Mode)

Add to any MCP client (`Claude Desktop`, `Cursor`, `T3 Code`, etc.):

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": [
        "-y",
        "playwright-mcp-dualhead",
        "--storage-state",
        "/path/to/storage.json"
      ]
    }
  }
}
```

Or install locally/globally:

```bash
npm install -g playwright-mcp-dualhead
```

### 2. Optional 1Password Integration (Zero Passwords on Disk)

Create a dedicated vault (recommended default name: `For Playwright MCP`) and sync metadata only:

```bash
npx playwright-mcp-dualhead sync-1password --vault "For Playwright MCP"
```

- Uses `op item get - --format json` **without `--reveal`**, so passwords are never retrieved during sync.
- At login time, `browser_auto_login` runs `op item get <id> --format json --reveal` in memory using macOS 1Password Touch ID integration, `OP_SERVICE_ACCOUNT_TOKEN`, or a token saved in macOS Keychain (`set-1password-token`).

### 3. Optional Bitwarden Integration (Zero Passwords on Disk)

Create a dedicated folder (recommended default name: `For Playwright MCP`), log in, and sync:

```bash
bw login
npx playwright-mcp-dualhead sync-bitwarden --folder "For Playwright MCP"
```

- Stores only the temporary `BW_SESSION` key in macOS Keychain (never your master password).
- Use `unlock-bitwarden` / `lock-bitwarden` anytime to manage the Keychain session.
- Both 1Password and Bitwarden entries merge cleanly into `~/.config/playwright-mcp-dualhead/credentials.json` unless `--no-merge` is passed.

### 4. Start Server with Auto-Login Enabled

```bash
npx playwright-mcp-dualhead \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --secrets ~/.config/playwright-mcp-dualhead/secrets.env
```

### 5. Seed Login Cookies Interactively (`save-storage`)

```bash
npx playwright-mcp-dualhead save-storage https://example.com \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json
```

### 6. Native Shared-Browser Streamable HTTP Mode (`--http-port`)

Run directly as a Streamable HTTP MCP server with Bearer auth and a **single persistent browser runtime shared across MCP sessions** — so even clients that reconnect or send `DELETE /mcp` after every tool call keep open tabs, cookies, and active remote handoff links intact:

```bash
npx -y playwright-mcp-dualhead \
  --http-port 8789 \
  --http-host 127.0.0.1 \
  --api-key "your-secret-token" \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json
```

---

## CLI Reference

### Subcommands

| Command | Description |
| --- | --- |
| `serve` *(default)* | Start the MCP stdio server |
| `sync-1password` | Sync password-free Login metadata from 1Password (`--vault <name>` or `--all-vaults`, `--json-out <path>`, `--no-merge`) |
| `sync-bitwarden` | Sync password-free Login metadata from Bitwarden (`--folder <name>`, `--json-out <path>`, `--no-merge`, `--no-keychain`, `--write-secrets-env --out <path>`) |
| `unlock-bitwarden` | Unlock Bitwarden interactively and store temporary `BW_SESSION` in macOS Keychain |
| `lock-bitwarden` | Lock Bitwarden CLI and remove `BW_SESSION` from macOS Keychain |
| `set-1password-token` | Store `OP_SERVICE_ACCOUNT_TOKEN` in macOS Keychain |
| `clear-1password-token` | Remove `OP_SERVICE_ACCOUNT_TOKEN` from macOS Keychain |
| `save-storage <url>` | Open interactive browser (`playwright codegen`) to pre-save cookies & `localStorage` |

### Server Options

| Option | Description |
| --- | --- |
| `--storage-state <path>` | Load/save browser cookies & `localStorage` (`chmod 600`) |
| `--credentials-file <path>` | Enable `browser_auto_login` using password-free credential index JSON |
| `--bitwarden-file <path>` | Legacy alias for `--credentials-file` |
| `--secrets <path>` | Optional dotenv secrets file (`secrets.env`) for `@playwright/mcp` redaction and local password overrides |
| `--output-dir <path>` | Directory for snapshots and console logs |
| `--user-agent <ua>` | Explicit browser `User-Agent` string |
| `--no-auto-ua` | Disable automatic latest stable Chrome `User-Agent` lookup |
| `--pick <newest\|oldest>` | Default tie-breaker when multiple accounts match a host and `id` is omitted (default: `newest`) |
| `--wait-timeout <sec>` | Inactivity timeout in seconds for human handoff (`5–45`, default: `20`) |
| `--lang <en\|ja>` | Dialog, overlay, and notification language (auto-detected from `LANG` by default) |
| `--handoff-mode <auto\|local\|remote>` | Handoff strategy (`auto` defaults to local+remote race when `--remote-url`/`--remote-tunnel` is set) |
| `--remote-url <https://...>` | Base public/Tailscale HTTPS URL used to build one-time remote handoff links (`/s/<token>`) |
| `--remote-tunnel <none\|cloudflare>` | Built-in tunnel provider (`cloudflare` spawns temporary `cloudflared tunnel --url`) |
| `--remote-port <port>` | HTTP/WebSocket bind port for remote handoff (`0` = ephemeral port) |
| `--remote-bind <host>` | Bind address for remote handoff HTTP server (default: `127.0.0.1`) |
| `--remote-ttl <sec>` | One-time remote URL TTL in seconds (`60–900`, default: `300`) |
| `--notify-webhook <url>` | Push notification webhook URL (`ntfy.sh`, Discord, Slack, or JSON POST) |
| `--http-port <port>` | Run built-in shared-browser Streamable HTTP MCP server on `<port>` instead of stdio |
| `--http-host <host>` | Bind address for Streamable HTTP mode (default: `127.0.0.1`) |
| `--http-path <path>` | MCP endpoint path for HTTP mode (default: `/mcp`) |
| `--health-endpoint <path>` | Health check endpoint for HTTP mode (default: `/healthz`) |
| `--api-key-file <path>` | Bearer API key file (one key per line, hot-reloaded via `mtime`) for HTTP mode |
| `--api-key <token>` | Single Bearer API key for HTTP mode |
| `--no-notify` | Disable OS desktop notifications |
| `--no-startup-unlock` | Disable automatic Bitwarden unlock dialog on MCP startup |

---

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `PLAYWRIGHT_STORAGE_STATE` | Default `--storage-state` path |
| `PLAYWRIGHT_CREDENTIALS_FILE` | Default `--credentials-file` path (fallback: `PLAYWRIGHT_BITWARDEN_FILE`) |
| `PLAYWRIGHT_SECRETS_FILE` | Default `--secrets` path (fallback: `PLAYWRIGHT_MCP_SECRETS_FILE`) |
| `PLAYWRIGHT_OUTPUT_DIR` | Default `--output-dir` path |
| `PLAYWRIGHT_AUTOLOGIN_DEFAULT_PICK` | Default `--pick` (`newest` or `oldest`) |
| `PLAYWRIGHT_HANDOFF_WAIT_SECONDS` | Default `--wait-timeout` |
| `PLAYWRIGHT_DUALHEAD_LANG` | UI/notification language (`en` or `ja`) |
| `PLAYWRIGHT_HANDOFF_MODE` | Default `--handoff-mode` (`auto`, `local`, or `remote`) |
| `PLAYWRIGHT_REMOTE_URL` | Default `--remote-url` base URL |
| `PLAYWRIGHT_REMOTE_TUNNEL` | Default `--remote-tunnel` (`none` or `cloudflare`) |
| `PLAYWRIGHT_REMOTE_PORT` / `PLAYWRIGHT_REMOTE_BIND` / `PLAYWRIGHT_REMOTE_TTL_SECONDS` | Remote handoff bind port, host, and TTL (`60–900`) |
| `PLAYWRIGHT_NOTIFY_WEBHOOK` | Default `--notify-webhook` URL |
| `PLAYWRIGHT_NO_STARTUP_UNLOCK` | Set to `1` to disable startup Bitwarden unlock prompt |
| `BITWARDEN_FOLDER_NAME` / `BW_BIN` / `BW_SESSION` | Bitwarden folder scope, binary override, and session token |
| `ONEPASSWORD_VAULT` / `OP_BIN` / `OP_SERVICE_ACCOUNT_TOKEN` | 1Password vault scope, binary override, and Service Account token |

---

## MCP Tools Added

All standard `@playwright/mcp` tools are exposed transparently, plus:

1. **`handoff_to_human`**
   - Opens a visible browser window (`local`) or issues a one-time CDP Screencast URL (`remote`), or races both simultaneously on first touch (`auto`).
   - Parameters: `reason?`, `url?`, `waitTimeoutSeconds?` (`5–45`), `target?` (`auto` | `local` | `remote`).
2. **`browser_auto_login`** *(only exposed when `--credentials-file` / `--bitwarden-file` is set)*
   - Matches credentials by hostname (`https://` and `localhost`/`127.0.0.1` only), resolves password in memory, submits 1-step or 2-step login forms, and falls back to `handoff_to_human` on missing credentials, CAPTCHA/verification challenges, or manual choice.
   - Parameters: `id?`, `pick?` (`newest` | `oldest`), `waitTimeoutSeconds?` (`5–45`).
   - Tip: Add a custom field named `MCP_KEY` to a Bitwarden or 1Password item to assign a short explicit alias (e.g. `id: "work"`).

---

## Programmatic Usage

```js
import { startMcpServer } from 'playwright-mcp-dualhead';

await startMcpServer({
  storageStatePath: '/path/to/storage.json',
  credentialsPath: '/path/to/credentials.json',
  lang: 'en',
  notify: true,
});
```

---

## Security Notes

- **Scope isolation**: Keep AI-accessible logins inside a dedicated Bitwarden folder or 1Password vault (e.g., `For Playwright MCP`).
- **No plaintext passwords on disk**: Default `sync-1password` / `sync-bitwarden` saves only host/username/itemId metadata (`chmod 600` inside `chmod 700` directory).
- **Local macOS dialogs only**: Master password prompts via `osascript` pass the password strictly through environment memory to `bw unlock --raw` — never through chat logs, MCP payloads, or CLI arguments.
- **Remote exposure**: Always front remote `supergateway` endpoints with strong Bearer authentication or Zero Trust access controls.

## License

MIT
