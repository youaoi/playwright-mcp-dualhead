# playwright-mcp-dualhead

[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [한국어](README.ko.md) | [Changelog](CHANGELOG.md)

![playwright-mcp-dualhead](./assets/cover.jpg)

**Let the AI browse. Hand the risky steps to a human.**

An MCP server built on [`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp). The AI normally works in a headless browser. When a step needs a human (login, CAPTCHA, 2FA, irreversible actions), only that step is handed off to a local window or your phone. When the human is done, the login state goes back to the AI.

> Quick links: [Concept](#concept) · [Demos](#demos) · [Who Does What](#who-does-what-ai-and-human) · [Setup](#setup) · [MCP Tools](#mcp-tools) · [Risky Options](#risky-options) · [What It Protects](#what-it-protects-and-what-it-doesnt) · [Languages](#languages) · [CLI Reference](#cli-reference)

---

## Concept

1. **AI most of the time, humans at the key moments**
   The browser keeps running headless. When a human needs to act, a window opens on your Mac, or a one-time URL is issued for your phone. You can offer both at once and use whichever one is touched first.
2. **Never show passwords to the AI**
   Passwords stay in Bitwarden / 1Password and are fetched only right before typing. Plaintext is never written to disk or to tool responses. When saving, a human checks the content before it is stored.
3. **When unsure, stop and ask a human or the AI**
   If the field can't be identified, nothing is typed and the calling AI is asked what to do. If a password is rejected, that item is never submitted again. Risky operations are left to a human.
4. **Risky features are off by default**
   Features that are convenient but lower safety only run when you explicitly enable them with a startup option.

---

## Demos

### 1. Handoff to Your Phone (CDP Screencast + Push Notification)

![playwright-mcp-dualhead remote mobile demo](./assets/demo-remote.gif)

*When it stops at a 2FA screen, a one-time URL is sent via ntfy. Operate it on your phone and tap "Done & Close" to return the login state to the headless side.*

### 2. Handoff to a Local Window and Auto-Login

![playwright-mcp-dualhead demo](./assets/demo.gif)

*`browser_auto_login` fills in saved details and opens a local window for 2FA. Approve it and tap "Done & Close" to sync back to the headless side.*

---

## Who Does What (AI and Human)

| Situation | AI | Human | What the server enforces |
| --- | --- | --- | --- |
| Normal browsing and actions | Does everything | — | — |
| Saved login | Calls `browser_auto_login` | — | Passwords are fetched on demand and masked in responses |
| Input field can't be identified | Answers which field matches which value name | — | No values are passed to the AI |
| CAPTCHA, 2FA, passkeys | Requests a handoff and waits | Operates in a local window or on the phone | Rejects AI browser operations during a remote handoff |
| Login error appears | Reports it with `report_login_failure` | Fixes the item | The item is not submitted until it is fixed and synced |
| Saving a manual login | — | Reviews and saves | Unconfirmed content is not saved |
| Running arbitrary code | Leaves it to a human | Does it themselves if needed | Tool is hidden by default and rejected if called |

---

## How It Works

```text
MCP client (stdio / Streamable HTTP)
  └─▶ playwright-mcp-dualhead (persistent headless Chromium)
        ├─ Standard @playwright/mcp tools
        ├─ browser_auto_login ─┬─ saved field records → name matching → ask AI
        │                      ├─ rate limit before submit, rejection check after submit
        │                      └─ CAPTCHA / no info / stopped ──┐
        ├─ handoff_to_human ◀──────────────────────────────────┘
        │     ├─ local : open a visible browser on the Mac (not used while locked)
        │     ├─ remote: stream the headless screen to a phone via one-time URL
        │     └─ auto  : offer both and take whichever is used first
        │     On finish: sync cookies and localStorage, clear password fields
        ├─ report_login_failure (only stops an item; cannot be lifted)
        └─ sync_credentials (builds a password-free index from Bitwarden / 1Password)
```

---

## Features

### Human Handoff (`handoff_to_human`)
- **Local window**: Opens a visible browser (`960×620`) with the headless side's cookies and `localStorage`. It does not open if the Mac is locked.
- **Phone**: A one-time URL made from 24 random bytes (valid for 60–900 seconds, one device at a time) shows the exact page the AI is using. It fits the phone's screen width and returns to normal when done.
- **First touch wins (`auto`)**: Offers both at once and keeps whichever one is used first.
- **Notifications**: `--notify-webhook` sends the URL to ntfy / Discord / Slack / a generic webhook. ntfy links open directly from the lock screen notification.
- **Public access**: Tailscale Serve (`--remote-url`) or Cloudflare Quick Tunnel (`--remote-tunnel cloudflare`).
- **Deny**: The phone page has a "Deny" button. You can pick a reason (no account / can't check now / continue without logging in / don't recognize it / the site refused my login) and add a note. The URL stops working, nothing is saved, and the AI is told on its next tool call.
- *Limitation*: Passkeys and cameras on the local device can't be used during a phone handoff. If needed, specify `target: "local"`.

### Password Manager Integration
- **Auto-login (`browser_auto_login`)**: Picks an item by the URL's hostname and fetches the password right before typing. Supports one-step and two-step logins. For multiple accounts, choose with `id` (`MCP_KEY`, item name, email, etc.) or `--pick`.
- **Forms with three or more fields**: When you save from a manual login, the fields that were filled (names only, no values) are recorded in `mcp_form`. Extra values such as a company ID are stored in hidden custom fields. They are filled in automatically from the next time.
- **Confirmation fields**: "Re-enter password" fields are identified by their name and filled with the same value.
- **Saving and overwriting**: Values typed during a manual login are remembered in memory only. When the login finishes, a "Review before saving" (or "Review before overwriting") button appears. You check the content on a confirmation screen before saving. An existing item is overwritten, but notes, TOTP, and custom fields you created are kept.
- **Account registration (`browser_register_account`)**: Passes the list of fields and the page's restrictions (character types, length, rule text) to the AI, which returns the values to type. The server generates the password and saves it to Bitwarden as "(unconfirmed)" before typing. The AI never sees the password. The AI submits the form, and once it confirms success, calls `confirm` to remove "(unconfirmed)". Error text the page shows after typing is returned to the AI so it can fix the input.
- **Two-factor codes (`--allow-totp`)**: When an authenticator code field appears after the password is accepted, the code is taken from the password manager and typed once. SMS and email codes are not covered.
- **Usage log**: Records auto-login, 2FA, handoff, save, and registration events in `playwright-usage-log.jsonl` in the same folder as the index. No values are recorded. View it with `usage-log`.
- **Re-sync (`sync_credentials`)**: Updates the index from the AI right after you add an item.
- **Unlock**: If Bitwarden is locked, it is unlocked through a macOS input dialog. Only a temporary session key is stored in the Keychain.

### Safety Guards
- **Account lockout protection**: If a password field is still there after submitting, it is treated as a rejection. The item is not submitted again until it is fixed and synced. Submissions are limited to 3 per item in any 15-minute window.
- **Asking the AI**: When a field can't be identified, only a numbered list of fields and value names is given to the AI, and it answers what to do.
- **Error reporting**: If an error is visible after login, the AI stops the item with `report_login_failure`.
- **Protection during handoff**: During a remote handoff, AI browser operations are rejected, including reads. When finished, password fields on the page are cleared before control goes back to the AI.
- **Reload before handoff (`--handoff-reload`, on by default)**: If the AI ran code in the page, the same URL is reopened before a remote handoff, removing any planted scripts, and tabs that code opened are closed.
- **Secret protection (`--protect-secrets`, on by default)**: Rejects `browser_evaluate` while any tab holds a password, screenshots while a password is visible, `browser_type` / `browser_fill_form` / `browser_press_key` / `browser_drop` into password fields, and file output (`filename`) that does not pass through masking. Targets that cannot be checked (anything but a snapshot ref) are refused too. Pages where the AI ran code are reopened before auto-login or registration, and tabs that code opened are closed.

### Shared Browser Streamable HTTP Mode (`--http-port`)
- Starts as an HTTP MCP server with Bearer authentication (`--api-key-file` supports hot reload).
- All sessions share one browser. Even clients that disconnect after every call keep their tabs and cookies.
- At startup, the `User-Agent` is matched to the latest stable Chrome (disable with `--no-auto-ua`).

---

## Risky Options

All of these are disabled by default (the last row's two options turn off protections that are on by default). Enable them only after you understand what they do.

| Option | What it enables | Risk |
| --- | --- | --- |
| `--handoff-prefill local` | When switching to a manual login, the local window is pre-filled with saved values (not submitted) | Visible if someone clicks the site's "Show password" on the local screen |
| `--handoff-prefill all` | Pre-fills during phone handoffs too | **Anyone who knows the URL can log in just by solving the CAPTCHA** |
| `--allow-unsafe-code` | Exposes `browser_run_code_unsafe` (runs arbitrary code on this machine) | The AI gets shell-equivalent privileges. It can also bypass the other safety guards |
| `--allow-totp` | Enters the 2FA code during auto-login | **Anyone who can use the password manager can also pass 2FA. The second factor loses most of its value** |
| `--remote-tunnel cloudflare` | Exposes the one-time URL to the internet | Anyone can open it if the URL leaks. Tailscale Serve is recommended |
| `--protect-secrets off` / `--handoff-reload off` | Turns off the protections that are on by default | The AI can again read passwords through the page |

Even when pre-filling, items that were rejected and items that reached the retry limit get only their ID. If the field can't be identified, nothing is filled in.

---

## Languages

| Language | Code | README |
| --- | --- | --- |
| English | `en` | [README.md](README.md) |
| 日本語 (Japanese) | `ja` | [README.ja.md](README.ja.md) |
| 简体中文 (Simplified Chinese) | `zh-CN` | [README.zh-CN.md](README.zh-CN.md) |
| 한국어 (Korean) | `ko` | [README.ko.md](README.ko.md) |

- **What is translated**: the handoff screens, dialogs, desktop and webhook notifications, and the notes written to saved password-manager items. MCP tool descriptions, tool results and CLI output are in English.
- **At startup**: `--lang`, then `PLAYWRIGHT_DUALHEAD_LANG`, then the locale (`LC_ALL` / `LANG`), then English. Traditional Chinese locales such as `zh_TW` are not supported and get English; `--lang zh` selects `zh-CN`.
- **On the remote handoff page**: pick a language from the list next to the URL. It applies to that page and to later handoffs while the server keeps running. The local window and macOS dialogs stay in the startup language.
- **Login forms**: inputs and buttons are recognized by English, Japanese, Chinese (Simplified, and common Traditional words) and Korean wording.
  - A box labeled only 验证码 or 인증번호 is usually for an SMS or picture code, so `--allow-totp` fills it only when the page names an authenticator app.
- The Chinese and Korean translations and keywords have **not been proofread by native speakers**. Corrections are welcome.

---

## Requirements

- **Node.js** `>= 20`
- For auto-login (optional): [Bitwarden CLI (`bw`)](https://bitwarden.com/help/cli/) or [1Password CLI (`op`)](https://developer.1password.com/docs/cli/)

---

## Setup

### 1. Minimal Setup (stdio)

```json
{
  "mcpServers": {
    "playwright": {
      "command": "npx",
      "args": ["-y", "playwright-mcp-dualhead", "--storage-state", "/path/to/storage.json"]
    }
  }
}
```

### 2. Build the Password Manager Index

Create a dedicated folder / vault (default name: `For Playwright MCP`) that contains only the items the AI may use, then sync a password-free index.

```bash
npx playwright-mcp-dualhead sync-1password --vault "For Playwright MCP"
bw login && npx playwright-mcp-dualhead sync-bitwarden --folder "For Playwright MCP"
```

Running both merges them into the same index. After that, you can also update it with the MCP tool `sync_credentials`.

### 3. Enable Auto-Login and Start

```bash
npx playwright-mcp-dualhead \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json
```

### 4. Run Persistently and Hand Off to Your Phone

```bash
npx -y playwright-mcp-dualhead \
  --http-port 8789 --api-key-file ~/.config/playwright-mcp-dualhead/api-keys \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --handoff-mode auto --remote-url https://your-host.ts.net:8444 --remote-port 8790 --remote-ttl 900 \
  --notify-webhook https://ntfy.sh/your-secret-topic
```

### 5. Log In in Advance (`save-storage`)

```bash
npx playwright-mcp-dualhead save-storage https://example.com --storage-state ~/.config/playwright-mcp-dualhead/storage.json
```

### 6. Use Programmatically

```js
import { startMcpServer } from 'playwright-mcp-dualhead';

await startMcpServer({
  storageStatePath: '/path/to/storage.json',
  credentialsPath: '/path/to/credentials.json',
  lang: 'en',
});
```

---

## MCP Tools

In addition to the standard `@playwright/mcp` tools (except `browser_run_code_unsafe`), this server provides the following tools.

| Tool | Description | Main arguments |
| --- | --- | --- |
| `handoff_to_human` | Hands the current page to a human. Syncs and returns when done | `reason?`, `url?`, `waitTimeoutSeconds?`, `target?` (`auto` / `local` / `remote`) |
| `browser_auto_login` | Logs in with saved details. Hands off to a human if that fails | `id?`, `pick?`, `fields?` (only after being told "Login fields need your help"), `waitTimeoutSeconds?` |
| `report_login_failure` | Stops an item that shows a login error (cannot be lifted) | `message?` |
| `sync_credentials` | Rebuilds the index from Bitwarden / 1Password | `provider?`, `folder?`, `vault?`, `waitTimeoutSeconds?` |
| `browser_register_account` | Account registration. The server generates and saves the password, and the AI submits | No arguments (lists fields) → `fields`, `loginId?`, `passwordRules?`, `newPassword?` → `confirm: true` |

`browser_auto_login`, `report_login_failure`, and `sync_credentials` are exposed only when `--credentials-file` is specified. `browser_register_account` is also exposed only when the Bitwarden CLI is available. The server guides the AI through this flow via the MCP `instructions`.

---

## What It Protects and What It Doesn't

**What it protects**
- Passwords are never written to disk in plaintext (index, logs, command arguments). They are passed to `bw` via stdin or environment variables.
- Password field values in tool responses, and any passwords handled, are replaced with `<secret>password</secret>`.
- Wrong passwords are not submitted repeatedly.
- Unconfirmed content is not saved to the password manager.

**What it doesn't protect**
- **This server is not a complete barrier.** Connect only AI clients you trust.
- After a handoff to the local window and a reload, Service Workers remain. Reloading clears in-progress input and SPA state.
- `browser_evaluate` cannot be stopped from writing a value into a field (when the password field is empty).
- A rejection that moves to a page without a password field can't be detected. A login where the form stays for more than 8 seconds is counted as a rejection (clear it with `reset-login-guard`).
- If the AI has a shell or browser outside this server, it can open the one-time URL.

**Recommended practices**
- Limit the items the AI can use to a dedicated folder / vault.
- Always set a Bearer key in HTTP mode.
- Run phone handoffs through Tailscale Serve (inside the tailnet only) and a private ntfy topic.

---

## CLI Reference

### Subcommands

| Command | Description |
| --- | --- |
| `serve` *(default)* | Starts a stdio MCP server, or a Streamable HTTP one when `--http-port` is set |
| `sync-1password` | Syncs a password-free index from 1Password (`--vault <name>` / `--all-vaults`, `--json-out <path>`, `--no-merge`) |
| `sync-bitwarden` | Syncs a password-free index from Bitwarden (`--folder <name>`, `--json-out <path>`, `--no-merge`, `--no-keychain`, `--write-secrets-env --out <path>`) |
| `unlock-bitwarden` | Unlocks Bitwarden and stores only a temporary `BW_SESSION` in the macOS Keychain |
| `lock-bitwarden` | Locks the Bitwarden CLI and deletes `BW_SESSION` from the Keychain |
| `set-1password-token` | Stores `OP_SERVICE_ACCOUNT_TOKEN` in the macOS Keychain |
| `clear-1password-token` | Deletes `OP_SERVICE_ACCOUNT_TOKEN` from the macOS Keychain |
| `save-storage <url>` | Opens an interactive browser (`playwright codegen`) and saves cookies / `localStorage` in advance |
| `reset-login-guard [<item name or id>]` | Lifts the auto-login stop for one item or all items (`--credentials-file <path>`; defaults to the CLI's default index if omitted) |
| `usage-log [--tail <n>]` | Shows the usage log (latest 50 by default; `--credentials-file <path>`) |

### Server Options

| Option | Description |
| --- | --- |
| `--storage-state <path>` | Where cookies and `localStorage` are read from and saved to (`chmod 600`) |
| `--credentials-file <path>` | Enables `browser_auto_login` / `sync_credentials` by specifying a password-free index JSON |
| `--handoff-prefill <off\|local\|all>` | Scope in which saved values are pre-filled for manual logins (default: `off`). See [Risky Options](#risky-options) |
| `--allow-unsafe-code` | Exposes `browser_run_code_unsafe` (default: disabled). See [Risky Options](#risky-options) |
| `--allow-totp` | Auto-fills 2FA codes (default: disabled). See [Risky Options](#risky-options) |
| `--handoff-reload <on\|off>` | Reloads the page before a remote handoff (default: `on`) |
| `--protect-secrets <on\|off>` | Rejects AI operations that could read out passwords (default: `on`) |
| `--bitwarden-file <path>` | Backward-compatible alias for `--credentials-file` |
| `--bitwarden-folder <name>` | Default Bitwarden folder used by `sync_credentials` while the server runs, and as the save target for manual logins |
| `--1password-vault <name>` | Default 1Password vault used by `sync_credentials` while the server runs |
| `--secrets <path>` | Optional dotenv file (for `@playwright/mcp` redaction and local overrides) |
| `--output-dir <path>` | Output directory for snapshots and console logs |
| `--user-agent <ua>` | Explicit `User-Agent` string |
| `--no-auto-ua` | Disables automatic fetching of the latest Chrome `User-Agent` |
| `--pick <newest\|oldest>` | Selection policy when `id` is omitted and several accounts match (default: `newest`) |
| `--wait-timeout <sec>` | Idle timeout in seconds for `handoff_to_human` (`5–45`, default: `20`) |
| `--lang <en\|ja\|zh-CN\|ko>` | Language for handoff screens, dialogs, and notifications (default: auto-detected from `LANG`; see [Languages](#languages)) |
| `--handoff-mode <auto\|local\|remote>` | Handoff method (default is `auto` when `--remote-url` / `--remote-tunnel` is set) |
| `--remote-url <https://...>` | Public base URL for the one-time remote URL (`/s/<token>`), e.g. Tailscale Serve |
| `--remote-tunnel <none\|cloudflare>` | Tunnel feature (`cloudflare` automatically starts a temporary `cloudflared tunnel --url`) |
| `--remote-port <port>` | HTTP/WebSocket port for remote handoff (`0` picks a free port automatically) |
| `--remote-bind <host>` | Bind address for the remote handoff HTTP server (default: `127.0.0.1`) |
| `--remote-ttl <sec>` | Validity period of the one-time remote URL (`60–900`, default: `300`) |
| `--notify-webhook <url>` | Webhook to notify when a remote URL is issued (`ntfy.sh`, Discord, Slack, generic JSON) |
| `--http-port <port>` | Starts the shared-browser Streamable HTTP MCP server on `<port>` instead of stdio |
| `--http-host <host>` | Bind address in HTTP mode (default: `127.0.0.1`) |
| `--http-path <path>` | MCP endpoint path in HTTP mode (default: `/mcp`) |
| `--health-endpoint <path>` | Health check path in HTTP mode (default: `/healthz`) |
| `--api-key-file <path>` | Bearer key file in HTTP mode (one key per line, hot-reloaded on `mtime` change) |
| `--api-key <token>` | Single Bearer key in HTTP mode |
| `--no-notify` | Disables OS desktop notifications |
| `--no-startup-unlock` | Disables the Bitwarden auto-unlock dialog at MCP startup |

### Environment Variables

| Variable | Purpose |
| --- | --- |
| `PLAYWRIGHT_STORAGE_STATE` | Default path for `--storage-state` |
| `PLAYWRIGHT_CREDENTIALS_FILE` | Default path for `--credentials-file` (compat: `PLAYWRIGHT_BITWARDEN_FILE`) |
| `PLAYWRIGHT_SECRETS_FILE` | Default path for `--secrets` (compat: `PLAYWRIGHT_MCP_SECRETS_FILE`) |
| `PLAYWRIGHT_OUTPUT_DIR` | Default path for `--output-dir` |
| `PLAYWRIGHT_AUTOLOGIN_DEFAULT_PICK` | Default for `--pick` (`newest` / `oldest`) |
| `PLAYWRIGHT_HANDOFF_WAIT_SECONDS` | Default idle timeout in seconds for `--wait-timeout` |
| `PLAYWRIGHT_DUALHEAD_LANG` | Display language (`en` / `ja` / `zh-CN` / `ko`) |
| `PLAYWRIGHT_HANDOFF_MODE` | Default for `--handoff-mode` (`auto` / `local` / `remote`) |
| `PLAYWRIGHT_REMOTE_URL` / `PLAYWRIGHT_REMOTE_TUNNEL` | Remote public base URL / tunnel setting |
| `PLAYWRIGHT_REMOTE_PORT` / `PLAYWRIGHT_REMOTE_BIND` / `PLAYWRIGHT_REMOTE_TTL_SECONDS` | Remote HTTP bind port, address, and validity period (`60–900`) |
| `PLAYWRIGHT_NOTIFY_WEBHOOK` | Default URL for `--notify-webhook` |
| `PLAYWRIGHT_HANDOFF_PREFILL` | Default for `--handoff-prefill` (`off` / `local` / `all`) |
| `PLAYWRIGHT_ALLOW_UNSAFE_CODE` | Setting this to `1` is the same as `--allow-unsafe-code` |
| `PLAYWRIGHT_ALLOW_TOTP` | Setting this to `1` is the same as `--allow-totp` |
| `PLAYWRIGHT_HANDOFF_RELOAD` / `PLAYWRIGHT_PROTECT_SECRETS` | Defaults for `--handoff-reload` / `--protect-secrets` (`on` / `off`) |
| `PLAYWRIGHT_NO_STARTUP_UNLOCK` | Setting this to `1` skips the Bitwarden unlock prompt at startup |
| `BITWARDEN_FOLDER_NAME` / `BW_BIN` / `BW_SESSION` | Bitwarden target folder (default for `sync-bitwarden`, `sync_credentials`, and manual saves) / binary path / session key |
| `ONEPASSWORD_VAULT` / `OP_BIN` / `OP_SERVICE_ACCOUNT_TOKEN` | 1Password target vault (default for `sync-1password` and `sync_credentials`) / binary path / Service Account token |

---

## Changelog & License

- Changelog: [CHANGELOG.md](CHANGELOG.md)
- License: [MIT](LICENSE)
