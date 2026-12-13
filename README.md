# playwright-mcp-dualhead

[English](README.md) | [日本語](README.ja.md) | [Changelog (JA)](CHANGELOG.md)

![playwright-mcp-dualhead](./assets/cover.jpg)

A smart wrapper around [`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp) that runs **headless by default** for speed and stability, and dynamically hands off browser control whenever human intervention is needed — either to a **visible local desktop window (`headed`)** or to your **phone / remote browser via CDP Screencast** — then seamlessly syncs cookies and `localStorage` back to the headless session.

Supports **Tailscale Serve** / **Cloudflare Tunnel** exposure, **ntfy / Discord / Slack** push notifications, **Bitwarden & 1Password** integration (zero-plaintext on-demand auto-login, on-demand MCP re-sync, and manual-login Bitwarden save/overwrite UI), and a **native shared-browser Streamable HTTP mode**.

> Quick links: [Demos](#demos) · [Architecture & Features](#architecture--features) · [Quick Start](#installation--quick-start) · [CLI Reference](#cli-reference) · [MCP Tools](#mcp-tools-added) · [Security](#security-notes) · [Changelog (JA)](CHANGELOG.md)

---

## Demos

### 1. Remote / Mobile Handoff — CDP Screencast + Push Notification

![playwright-mcp-dualhead remote mobile demo](./assets/demo-remote.gif)

*Real execution: `browser_navigate` hits a 2FA OTP gate → `handoff_to_human` starts CDP `Page.startScreencast` + one-time URL (`/s/<token>`) and sends an **ntfy** push notification → user completes verification on mobile → taps **Done & Close** → authenticated session syncs straight back to headless.*

### 2. Local Desktop Handoff & Credential Auto-Login

![playwright-mcp-dualhead demo](./assets/demo.gif)

*Real execution: `browser_navigate` → `browser_auto_login` → 2FA gate → `handoff_to_human` opens a visible Chromium window (`960×620`) with live cookies and the floating banner → user approves & clicks **Done & Close** → session syncs straight back to headless.*

---

## Architecture & Features

```text
MCP Client (stdio / Streamable HTTP --http-port)
  └──▶ playwright-mcp-dualhead (Shared Headless @playwright/mcp + initialize.instructions)
         ├──▶ sync_credentials
         │       └─ Async metadata-only re-sync from Bitwarden / 1Password (zero plaintext passwords)
         │
         ├──▶ browser_auto_login
         │       ├─ Check login form & CAPTCHA first
         │       ├─ Resolve password (entry.password → secrets.env → op / bw CLI in memory)
         │       ├─ If Bitwarden locked on macOS: native hidden-password dialog
         │       ├─ Persist --storage-state automatically on success
         │       └─ On CAPTCHA / missing entry / "Manual Login" ──▶ handoff_to_human
         │
         └──▶ handoff_to_human (--handoff-mode auto | local | remote)
                 ├─ Local GUI (unlocked): 960×620 Chromium window + Done / Save-to-Bitwarden bar
                 ├─ First-Touch Race (auto): runs Local GUI & Remote URL in parallel; first touch wins
                 ├─ Manual-Login Save UI: Save to Bitwarden (blue) or Overwrite warning button (amber)
                 └─ Remote Mobile / Web:
                      ├─ Ephemeral HTTP + RFC 6455 WebSocket (/s/<24B-token>, TTL 60–900s)
                      ├─ CDP Page.startScreencast + Emulation.setDeviceMetricsOverride (mobile-fit)
                      ├─ Exposure: Tailscale Serve (--remote-url) or Cloudflare Quick Tunnel (cloudflared)
                      └─ Push Notification (--notify-webhook): ntfy (Click tap-to-open, RFC 2047 UTF-8) / Discord / Slack / JSON
```

### 1. Local Desktop & Mobile Remote Handoff (`handoff_to_human`)
- **Headless first, human on demand**: Carries live headless cookies & `localStorage` into a visible session and syncs authenticated state back to `--storage-state` and the live headless tab on completion.
- **First-Touch Wins (`--handoff-mode auto`)**: When `--remote-url` or `--remote-tunnel` is configured and the desktop is unlocked, starts both the local `960×620` GUI window and the one-time remote link simultaneously, cancelling the loser on first interaction. When locked or away, falls back cleanly to remote-only.
- **Mobile-Optimized Remote Screencast**:
  - Issues an ephemeral 24-byte random one-time URL (`/s/<token>`, TTL `60–900`s, single-client lock rejecting a 2nd connection with WebSocket close `4001`).
  - Uses CDP `Emulation.setDeviceMetricsOverride` (`mobile: true`) to bypass macOS Chrome's `500px` minimum window width, delivering edge-to-edge mobile layout with exact tap coordinates and restoring the desktop viewport on finish (with a one-tap **PC View / Mobile View** toggle).
  - Includes tap ripple feedback, active field focus badge, password input masking with `👁` toggle, `Tab` / `Enter` / `⌫` / `↻` controls, and keyboard-resize protection on iOS.
- **Push Notifications (`--notify-webhook`)**:
  - **ntfy** (`ntfy.sh` or self-hosted `?format=ntfy`): Sends an RFC 2047 UTF-8 `Title` header and `Click: <URL>` header so tapping a lock-screen notification opens the browser directly.
  - **Discord / Slack / Generic Webhooks**: Posts service-formatted payloads or `{ title, message, url, reason }` JSON.
- *Limitation*: Remote CDP Screencast cannot interact with host-local OS hardware WebAuthn Passkeys or scan QR codes against the same phone's screen (use `target: "local"` for hardware passkeys).

### 2. Bitwarden & 1Password Integration (Auto-Login, Sync & Manual Save)
- **Zero-Plaintext On-Demand Auto-Login (`browser_auto_login`)**:
  - Enabled when `--credentials-file <path>` is configured. Stores **metadata only** (`provider`, `itemId`, `vault`, `secretPrefix`, `idAlias`, `name`, `hosts`, `username`, timestamps) in `credentials.json` — no plaintext passwords on disk. Bitwarden and 1Password merge cleanly in one index file.
  - Supports 1-step and 2-step login forms, checks for CAPTCHAs before fetching a password, persists `storageState` on success, and selects among multiple accounts via `id` (`MCP_KEY` alias, item name, username/email) or `--pick newest|oldest`.
- **On-Demand Index Re-Sync (`sync_credentials`)**:
  - Refreshes the password-free credential index asynchronously from Bitwarden / 1Password directly from any MCP client right after you add or update an account, returning only counts and newly added hostnames.
- **Save / Overwrite to Bitwarden from Manual Login**:
  - During both local GUI and mobile remote handoff, transiently captures login ID/email and password in Node.js memory only (supporting 2-step logins and automatically excluding OTP/2FA fields) and shows a one-click save button on the completion bar.
  - Displays a blue **Save to Bitwarden & Done** button for new entries, or an amber warning **Overwrite Bitwarden & Done** button when an existing Bitwarden item matches the same host & username.
  - Writes via `bw create item` / `bw edit item` over `stdin` (preserving existing notes, TOTP, and custom fields on overwrite) and immediately refreshes the local index so `browser_auto_login` works on the next visit.
- **Native macOS Bitwarden Unlock & `secrets.env` Overrides**:
  - Prompts via a native macOS hidden-password dialog (`osascript`) when Bitwarden is locked (storing only the temporary `BW_SESSION` token in macOS Keychain; disable startup checks with `--no-startup-unlock`).
  - Optional `--secrets <secrets.env>` provides `@playwright/mcp` redaction and hot-reloaded local `<PREFIX>_PASS` overrides.

- **Folder / Vault Precedence**: Tool argument (`folder` / `vault`) → server CLI option (`--bitwarden-folder` / `--1password-vault`) → env var (`BITWARDEN_FOLDER_NAME` / `ONEPASSWORD_VAULT`) → previously synced value in `credentials.json` → default `For Playwright MCP`.

### 3. Shared-Browser Streamable HTTP Mode (`--http-port`)
- Runs directly as a Bearer-authenticated Streamable HTTP MCP server without `supergateway` (supports hot-reloaded `--api-key-file` or `--api-key`).
- Shares a **single persistent headless browser runtime** across all MCP sessions — keeping tabs, cookies, and active remote handoff links intact even for clients that reconnect or send `DELETE /mcp` after every tool call.
- Exposes MCP `initialize.instructions` and explicit assistant guidance on handoff responses so external LLM clients follow the workflow reliably without polling loops.
- Auto-updates to the latest stable Chrome `User-Agent` on startup (disable with `--no-auto-ua`).

---

## Requirements

- **Node.js** `>= 20`
- Optional for credential integration:
  - **Bitwarden**: [Bitwarden CLI (`bw`)](https://bitwarden.com/help/cli/)
  - **1Password**: [1Password CLI (`op`)](https://developer.1password.com/docs/cli/) (Desktop App Touch ID integration or Service Account token)

---

## Installation & Quick Start

### 1. Basic Usage (stdio MCP)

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

### 2. Optional 1Password / Bitwarden Initial Sync (Zero Passwords on Disk)

Create a dedicated vault/folder (recommended default: `For Playwright MCP`) and sync metadata only:

```bash
# 1Password (never passes --reveal during sync)
npx playwright-mcp-dualhead sync-1password --vault "For Playwright MCP"

# Bitwarden (stores only temporary BW_SESSION in macOS Keychain)
bw login
npx playwright-mcp-dualhead sync-bitwarden --folder "For Playwright MCP"
```

Both providers merge into `~/.config/playwright-mcp-dualhead/credentials.json` unless `--no-merge` is passed. Afterward, you can also refresh anytime via the `sync_credentials` MCP tool.

### 3. Start with Auto-Login Enabled (stdio)

```bash
npx playwright-mcp-dualhead \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --secrets ~/.config/playwright-mcp-dualhead/secrets.env
```

### 4. Shared-Browser Streamable HTTP + Remote Mobile Handoff

```bash
npx -y playwright-mcp-dualhead \
  --http-port 8789 \
  --http-host 127.0.0.1 \
  --api-key-file ~/.config/playwright-mcp-dualhead/api-keys \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --handoff-mode auto \
  --remote-url https://your-host.ts.net:8444 \
  --remote-port 8790 \
  --remote-ttl 900 \
  --notify-webhook https://ntfy.sh/your-secret-topic
```

### 5. Seed Login Cookies Interactively (`save-storage`)

```bash
npx playwright-mcp-dualhead save-storage https://example.com \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json
```

---

## CLI Reference

### Subcommands

| Command | Description |
| --- | --- |
| `serve` *(default)* | Start the stdio or Streamable HTTP (`--http-port`) MCP server |
| `sync-1password` | Sync password-free Login metadata from 1Password (`--vault <name>` / `--all-vaults`, `--json-out <path>`, `--no-merge`) |
| `sync-bitwarden` | Sync password-free Login metadata from Bitwarden (`--folder <name>`, `--json-out <path>`, `--no-merge`, `--no-keychain`, `--write-secrets-env --out <path>`) |
| `unlock-bitwarden` | Unlock Bitwarden interactively and store temporary `BW_SESSION` in macOS Keychain |
| `lock-bitwarden` | Lock Bitwarden CLI and remove `BW_SESSION` from macOS Keychain |
| `set-1password-token` | Store `OP_SERVICE_ACCOUNT_TOKEN` in macOS Keychain |
| `clear-1password-token` | Remove `OP_SERVICE_ACCOUNT_TOKEN` from macOS Keychain |
| `save-storage <url>` | Open interactive browser (`playwright codegen`) to pre-save cookies & `localStorage` |
| `reset-login-guard [<item name or id>]` | Lift the auto-login block for one item or all (`--credentials-file <path>`, default: the CLI default index) |

### Server Options

| Option | Description |
| --- | --- |
| `--storage-state <path>` | Load/save browser cookies & `localStorage` (`chmod 600`) |
| `--credentials-file <path>` | Enable `browser_auto_login` and `sync_credentials` using password-free credential index JSON |
| `--handoff-prefill <off\|local\|all>` | When `browser_auto_login` falls back to manual login (CAPTCHA etc.), fill the saved values without submitting. `off` (default), `local` (desktop window only), `all` (also the remote page: **anyone holding the URL can then submit them**). Also `PLAYWRIGHT_HANDOFF_PREFILL`. While a remote handoff is open, other browser tools are refused in every mode. This is not a security boundary: a script the AI planted in the page beforehand keeps running |
| `--allow-unsafe-code` | Expose `browser_run_code_unsafe` (runs arbitrary code on this machine). Off by default; also `PLAYWRIGHT_ALLOW_UNSAFE_CODE=1` |
| `--bitwarden-file <path>` | Legacy alias for `--credentials-file` |
| `--bitwarden-folder <name>` | Default Bitwarden folder for `sync_credentials` and manual-login Bitwarden save |
| `--1password-vault <name>` | Default 1Password vault for `sync_credentials` |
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

### Environment Variables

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
| `PLAYWRIGHT_REMOTE_URL` / `PLAYWRIGHT_REMOTE_TUNNEL` | Remote base URL / tunnel provider |
| `PLAYWRIGHT_REMOTE_PORT` / `PLAYWRIGHT_REMOTE_BIND` / `PLAYWRIGHT_REMOTE_TTL_SECONDS` | Remote handoff bind port, host, and TTL (`60–900`) |
| `PLAYWRIGHT_NOTIFY_WEBHOOK` | Default `--notify-webhook` URL |
| `PLAYWRIGHT_NO_STARTUP_UNLOCK` | Set to `1` to disable startup Bitwarden unlock prompt |
| `BITWARDEN_FOLDER_NAME` / `BW_BIN` / `BW_SESSION` | Bitwarden folder scope (default for `sync-bitwarden`, `sync_credentials`, and manual save), binary override, and session token |
| `ONEPASSWORD_VAULT` / `OP_BIN` / `OP_SERVICE_ACCOUNT_TOKEN` | 1Password vault scope (default for `sync-1password` and `sync_credentials`), binary override, and Service Account token |

---

## MCP Tools Added

All standard `@playwright/mcp` tools are exposed transparently, plus:

1. **`handoff_to_human`**
   - Opens a visible browser window (`local`), issues a one-time CDP Screencast URL (`remote`), or races both simultaneously on first touch (`auto`). When a manual login password is entered, offers one-click **Save to Bitwarden** (or amber **Overwrite Bitwarden**) on the completion bar.
   - Parameters: `reason?`, `url?`, `waitTimeoutSeconds?` (`5–45`), `target?` (`auto` | `local` | `remote`).
2. **`browser_auto_login`** *(only exposed when `--credentials-file` / `--bitwarden-file` is set)*
   - Matches credentials by hostname (`https://` and `localhost`/`127.0.0.1` only), resolves password in memory, submits 1-step or 2-step login forms, persists `storageState`, and falls back to `handoff_to_human` on missing credentials, CAPTCHA/verification challenges, or manual choice.
   - Parameters: `id?`, `pick?` (`newest` | `oldest`), `waitTimeoutSeconds?` (`5–45`).
   - Tip: Add a custom field named `MCP_KEY` to a Bitwarden or 1Password item to assign a short explicit alias (e.g. `id: "work"`).
3. **`sync_credentials`** *(only exposed when `--credentials-file` / `--bitwarden-file` is set)*
   - Refreshes the password-free credential metadata index on demand from Bitwarden and/or 1Password. Call this after adding or updating an account so `browser_auto_login` picks it up immediately.
   - Parameters: `provider?` (`auto` | `bitwarden` | `1password`), `folder?`, `vault?`, `waitTimeoutSeconds?` (`5–45`).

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

- **Login form structure**: saving a manual login records which input holds which value (`mcp_form`, no values) and stores a third or later value such as a company ID as a hidden custom field, so auto-login can fill forms with three or more fields (`<select>`, radio and checkbox inputs are not supported).
- **Account lock protection**: after one rejected password (the field is still shown after submitting), `browser_auto_login` will not submit that item again until it is edited in the password manager and synced, and every item is limited to 3 submissions per 15 minutes. Blocked items go to manual handoff. The state lives in `playwright-login-guard.json` next to the credential index (no secrets). Limits: a rejection that lands on a page without a password field is not detected, a slow login that keeps the form for more than 8 seconds is counted as rejected (use `reset-login-guard`), and a shell, or `browser_run_code_unsafe` when enabled, can bypass the guard.
- **Risky work goes to the human**: `browser_run_code_unsafe` is hidden and refused unless enabled. "Type it again" inputs are filled by name; when the inputs cannot be matched, `browser_auto_login` types nothing and asks the calling model which saved value goes where (values are never sent to it). `report_login_failure` lets the model stop an item when the page shows an error; it cannot lift a block. Saving a manual login first shows what will be written, in a separate window (local) or panel (remote).
- **Scope isolation**: Keep AI-accessible logins inside a dedicated Bitwarden folder or 1Password vault (e.g., `For Playwright MCP`).
- **No plaintext passwords on disk**: `sync-1password`, `sync-bitwarden`, and `sync_credentials` save only host/username/itemId metadata (`chmod 600` inside `chmod 700` directory).
- **In-memory handling & `stdin` piping**: Passwords handled by macOS unlock dialogs or manual-login capture live strictly in memory and are passed to `bw` via environment variable or `stdin` pipe — never through chat logs, disk files, or CLI arguments.
- **Redacted tool results**: password field values and auto-filled/saved passwords are replaced with `<secret>password</secret>` in MCP tool results. Tools that run arbitrary JavaScript (`browser_evaluate`, `browser_run_code_unsafe`) can still read a value and transform it, so only connect clients you trust.
- **Layered remote protection**: Always protect `--http-port` endpoints with strong Bearer keys (`--api-key-file` / `--api-key`) or Zero Trust, and combine `Tailscale Serve` (tailnet-only HTTPS) + 24-byte random one-time URLs + single-client WS lock (`4001`) + secret `ntfy` topics for remote handoff.

---

## Changelog & License

- Changelog: [CHANGELOG.md (Japanese)](CHANGELOG.md)
- License: [MIT](LICENSE)
