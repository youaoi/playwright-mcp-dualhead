# playwright-mcp-dualhead

[English](README.md) | [日本語](README.ja.md)

![playwright-mcp-dualhead](./assets/cover.jpg)

[`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp) をベースに、**普段はヘッドレスで軽快に動作**し、CAPTCHA・2FA・パスキー・手動ログインなど人の操作が必要な場面だけ**表示ブラウザ（`headed`）またはスマホ／別端末向けリモート操作画面（CDP Screencast）へ引き継いでセッションを同期する** MCP ラッパーです。**Tailscale Serve**／**Cloudflare Tunnel** 経由の公開や、**ntfy / Discord / Slack** によるスマホプッシュ通知にも対応しています。

さらにオプションで、**ディスクに平文パスワードを保存せず都度取得する** Bitwarden / 1Password 自動ログイン（`browser_auto_login`）も備えています。

---

## 動作デモ

### 1. スマホ・リモート引き継ぎ（`v0.3` / CDP Screencast + Push 通知）

![playwright-mcp-dualhead リモートモバイルデモ](./assets/demo-remote.gif)

*実環境での動作例: ヘッドレス側が 2FA 認証コード画面に到達 → `handoff_to_human` が `Page.startScreencast` + ワンタイム URL（`/s/<token>`）を起動し **ntfy** 等へ通知送信 → スマホ画面から OTP 入力＆送信 → **Done & Close** をタップして即座に Headless 側へ認証済みセッションを同期。*

### 2. ローカル GUI 引き継ぎ & 自動ログイン

![playwright-mcp-dualhead 動作デモ](./assets/demo.gif)

*実環境での動作例: `browser_navigate` → `browser_auto_login` → 2段階認証画面 → `handoff_to_human` が Cookie を引き継いで表示ブラウザ（`960×620`）を起動 → 承認後に **Done & Close** → Headless 側へ即座にログイン状態を同期。*

---

## 特徴と仕組み

```text
MCP クライアント ──▶ playwright-mcp-dualhead (通常は Headless @playwright/mcp)
                          │
                          ├──▶ browser_auto_login
                          │       ├─ 先にフォーム有無・CAPTCHA を判定
                          │       ├─ パスワード解決 (JSON直書き → secrets.env → op / bw CLI 都度取得)
                          │       ├─ Bitwarden 未解錠時 (macOS): ネイティブ隠し入力ダイアログで解錠
                          │       └─ CAPTCHA / 認証情報なし / 手動ログイン選択時 ──▶ handoff_to_human
                          │
                          └──▶ handoff_to_human (--handoff-mode auto | local | remote)
                                  ├─ ローカルGUI (画面ロック解除時): 960×620 ウィンドウ + フローティングバー
                                  ├─ 先着優先レース (auto): ローカルGUIとリモートURLを同時起動し、先に操作された方を採用
                                  └─ リモートスマホ／別端末操作:
                                       ├─ 一時 HTTP + RFC 6455 WebSocket (/s/<24B-token>, TTL 60〜900秒)
                                       ├─ CDP Page.startScreencast + captureScreenshot + 入力イベント転送
                                       ├─ 公開経路: Tailscale Serve (--remote-url, Tailnet限定HTTPS) / Cloudflare Quick Tunnel (cloudflared)
                                       └─ Push 通知 Webhook (--notify-webhook):
                                            ├─ ntfy (ntfy.sh / セルフホスト ?format=ntfy, Clickヘッダ即起動, RFC 2047 UTF-8対応)
                                            ├─ Discord (Incoming Webhook)
                                            └─ Slack / 汎用 JSON POST ({ title, message, url, reason })
```

### 主な機能
- **通常ヘッドレス・必要時のみ GUI 表示（`handoff_to_human`）**
  - 現在のヘッドレスタブの Cookie と `localStorage` を表示ブラウザへ引き継ぎます。
  - 起動前にデスクトップ画面ロック／GUI 利用可否を確認します（画面ロック中に放置されない安全設計）。
  - ブラウザ上部にフローティングバー（「完了して閉じる」ボタン）を表示し、macOS デスクトップ通知を送ります。
  - 待機制御（`waitTimeoutSeconds`: `5〜45` 秒、既定 `20` 秒）：
    - タイムアウトまで操作なし → ウィンドウを自動クローズしてエラー返却
    - 操作を検知 → 完了するまでウィンドウを維持し、AI 側へ「作業中」を通知
    - 完了して閉じる → セッションを `--storage-state` へ保存し、ヘッドレス側を即座にリロード
- **スマホ／別マシン向けリモート引き継ぎ（CDP Screencast / `--handoff-mode auto|remote|local`）**
  - 外出先や Mac がスリープ／画面ロック中でも、ヘッドレスページを `Page.startScreencast` でリアルタイム配信するワンタイム URL（`/s/<ランダムトークン>`）を発行し、スマホブラウザ上からタップ・スクロール・テキスト送信・Enter/Backspace/リロード・「完了して閉じる」操作ができます（追加 npm 依存なしの軽量 HTTP + WebSocket UI）。
  - **公開経路の選択**: 自前の HTTPS リバースプロキシ／**Tailscale Serve**（`--remote-url https://<dns>:8444`、Tailnet 内限定公開）または一時的な **Cloudflare Quick Tunnel**（`--remote-tunnel cloudflare`、`cloudflared tunnel --url` 自動起動）を選択できます。
  - **Push 通知の仕組み（`--notify-webhook`）**:
    - **ntfy**（`https://ntfy.sh/<秘密トピック>`、セルフホストは `?format=ntfy` 付与）: 日本語タイトル等の非 ASCII 文字を RFC 2047 UTF-8 Base64（`=?UTF-8?B?...?=`）へ自動変換した上で、`Click: <ワンタイムURL>` ヘッダを付与して送信します。スマホのロック画面に出た通知をタップするだけで即座にブラウザで開きます。
    - **Discord**（`discord.com/api/webhooks/...`）・**Slack**（`hooks.slack.com/services/...`）・**汎用 Webhook**: サービス別の整形ペイロードまたは `{ title, message, url, reason, text, content }` の JSON POST を送信します。
    - **多層防御**: `Tailscale Serve`（Tailnet 外からの接続遮断）＋ 推測困難な秘密トピック ＋ 24 バイト乱数ワンタイム URL ＋ 単一端末占有（2 接続目は WebSocket `4001` 拒否）の組み合わせにより、外出先でも安全に運用できます。
  - **スマホ画面への自動レスポンシブ最適化**: リモート端末接続中はスマホ実画面サイズに合わせてヘッドレス側のビューポートを一時リサイズし（PC 表示の縮小で文字が小さくなる問題を解消）、完了時に元の PC ビューポートへ自動復元します。下部バーの **PC表示 / スマホ表示** ボタンでいつでも切り替え可能です。
  - **先着優先レース（`--handoff-mode auto`）**: `--remote-url` または `--remote-tunnel` 指定時は既定で `auto` になり、Mac の画面ロック解除中ならローカル GUI とリモート URL を同時起動し、先に操作があった方だけを残します。ローカル側が無操作でタイムアウトした場合も、リモート URL は TTL（`60〜900` 秒、既定 `300` 秒）のあいだ有効のまま待機します。
  - *制約*: リモート Screencast はサーバー側のブラウザ画面のみ転送するため、手元端末の OS 生体認証パスキー（WebAuthn）や同一スマホカメラでの QR 読み取りには非対応です（ハードウェアパスキー等は `target: "local"` を使用）。
- **パスワード非保存・都度取得の自動ログイン（`browser_auto_login`）**
  - `--credentials-file <path>`（旧 `--bitwarden-file <path>`）指定時のみツールを公開します。
  - `credentials.json` には**メタデータのみ**（`provider`, `itemId`, `vault`, `secretPrefix`, `idAlias`, `name`, `hosts`, `username`, 日時）を保存し、**パスワード平文も `secrets.env` も保存しません**。
  - 1 つの `credentials.json` に **Bitwarden と 1Password の両方を共存・マージ**できます。
  - 1 段階／2 段階ログインフォームに対応し、フォーム確認と CAPTCHA 検知を通過してパスワード入力欄へ入る直前だけパスワードを取得します。
  - 複数アカウントがある場合は `id`（`MCP_KEY` 別名・アイテム名・メールアドレス・`@` より前）指定や `--pick newest|oldest`（既定 `newest`）で選択します。
- **macOS ネイティブの Bitwarden アンロック導線**
  - **MCP 起動時**: Bitwarden 連携エントリがあり有効なセッションが無い場合、MCP 起動をブロックせずバックグラウンドで macOS 隠しパスワードダイアログを表示します（`--no-startup-unlock` で無効化可）。
  - **ログイン実行時**: セッション切れ／ロック中ならダイアログを出し、マスターパスワード入力で即アンロックして続行するか、「手動ログイン」で `handoff_to_human` へ切り替えられます。
  - **Keychain 保存**: macOS Keychain（`playwright-mcp-dualhead-bw-session`）には**一時セッションキー `BW_SESSION` のみ**を保存し、マスターパスワードは一切保存しません。
- **`secrets.env` による任意の上書き & 赤塗り（Redaction）**
  - もし手動で `--secrets` ファイル（`secrets.env`）に `<SECRET_PREFIX>_PASS`（または `<HOST>_PASS` / `<SECRET_PREFIX>_PASSWORD`）を書いておくと、CLI 都度取得より優先して使い、`mtime` 検知で再起動なしに反映されます。
- **最新 Chrome User-Agent の自動追従**
  - 起動時に最新安定版 Chrome の UA を取得して設定します（オフラインフォールバックおよび `--no-auto-ua` 対応）。

---

## 動作要件

- **Node.js** `>= 20`
- 自動ログインを使う場合（任意）：
  - **Bitwarden**: [Bitwarden CLI (`bw`)](https://bitwarden.com/help/cli/)
  - **1Password**: [1Password CLI (`op`)](https://developer.1password.com/docs/cli/)（デスクトップアプリ Touch ID 連携、または Service Account トークン）

---

## セットアップ & クイックスタート

### 1. 基本構成（ブラウザ操作 + 人間への引き継ぎのみ）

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

### 2. 1Password 連携（パスワード非保存・都度取得）

AI に渡してよい専用 Vault（既定名: `For Playwright MCP`）を作り、メタデータだけ同期します：

```bash
npx playwright-mcp-dualhead sync-1password --vault "For Playwright MCP"
```

- 同期時は `--reveal` なしの `op item get - --format json` を使うため、同期時点でパスワード値すら取得しません。
- ログイン実行時のみ `op item get <id> --format json --reveal` でメモリ上に取得します（Touch ID 連携、環境変数 `OP_SERVICE_ACCOUNT_TOKEN`、または `set-1password-token` で Keychain に保存したトークンを使用）。

### 3. Bitwarden 連携（パスワード非保存・都度取得）

専用フォルダ（既定名: `For Playwright MCP`）を作り、ログインして同期します：

```bash
bw login
npx playwright-mcp-dualhead sync-bitwarden --folder "For Playwright MCP"
```

- 一時セッションキー `BW_SESSION` のみが macOS Keychain に保存されます。
- `unlock-bitwarden` / `lock-bitwarden` でいつでもセッションの解錠・破棄ができます。
- 同じ `credentials.json` に対して `sync-1password` と `sync-bitwarden` の両方を実行すると、プロバイダごとにマージされます（上書きしたい場合は `--no-merge`）。

### 4. 自動ログイン有効で起動

```bash
npx playwright-mcp-dualhead \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --secrets ~/.config/playwright-mcp-dualhead/secrets.env
```

### 5. 事前ログインセッションの保存（`save-storage`）

```bash
npx playwright-mcp-dualhead save-storage https://example.com \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json
```

### 6. ネイティブ共有ブラウザ Streamable HTTP モード（`--http-port`）

`supergateway` を介さずに直接 Bearer 認証付き Streamable HTTP MCP サーバーとして起動できます。**全 MCP セッションが単一の常駐ヘッドレスブラウザ・タブ・Cookie・リモート Handoff 状態を共有**するため、ツール呼び出しごとにセッション切断（`DELETE /mcp`）＆再接続を行うクライアントでもタブやログイン状態が維持されます：

```bash
npx -y playwright-mcp-dualhead \
  --http-port 8789 \
  --http-host 127.0.0.1 \
  --api-key "your-secret-token" \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json
```

---

## CLI リファレンス

### サブコマンド

| コマンド | 説明 |
| --- | --- |
| `serve` *（既定）* | stdio MCP サーバーを起動 |
| `sync-1password` | 1Password からパスワード非保存のインデックスを同期（`--vault <name>` / `--all-vaults`, `--json-out <path>`, `--no-merge`） |
| `sync-bitwarden` | Bitwarden からパスワード非保存のインデックスを同期（`--folder <name>`, `--json-out <path>`, `--no-merge`, `--no-keychain`, `--write-secrets-env --out <path>`） |
| `unlock-bitwarden` | Bitwarden を解錠し一時 `BW_SESSION` のみ macOS Keychain に保存 |
| `lock-bitwarden` | Bitwarden CLI をロックし Keychain の `BW_SESSION` を削除 |
| `set-1password-token` | `OP_SERVICE_ACCOUNT_TOKEN` を macOS Keychain に保存 |
| `clear-1password-token` | macOS Keychain の `OP_SERVICE_ACCOUNT_TOKEN` を削除 |
| `save-storage <url>` | 対話ブラウザ（`playwright codegen`）を開き Cookie / `localStorage` を事前保存 |

### サーバーオプション

| オプション | 説明 |
| --- | --- |
| `--storage-state <path>` | Cookie と `localStorage` の読込／保存先（`chmod 600`） |
| `--credentials-file <path>` | パスワード非保存のインデックス JSON を指定して `browser_auto_login` を有効化 |
| `--bitwarden-file <path>` | `--credentials-file` の後方互換エイリアス |
| `--secrets <path>` | 任意の dotenv ファイル（`@playwright/mcp` の赤塗りおよびローカル上書き用） |
| `--output-dir <path>` | スナップショットやコンソールログの出力先 |
| `--user-agent <ua>` | 明示的な `User-Agent` 文字列 |
| `--no-auto-ua` | 最新 Chrome `User-Agent` の自動取得を無効化 |
| `--pick <newest\|oldest>` | `id` 省略時に複数アカウントがあった場合の選択方針（既定: `newest`） |
| `--wait-timeout <sec>` | `handoff_to_human` 時の無操作タイムアウト秒数（`5〜45`、既定: `20`） |
| `--lang <en\|ja>` | ダイアログ・オーバーレイ・通知の言語（既定: 環境変数 `LANG` から自動判定） |
| `--handoff-mode <auto\|local\|remote>` | 引き継ぎ方式（`--remote-url`/`--remote-tunnel` 指定時の既定は先着優先の `auto`） |
| `--remote-url <https://...>` | ワンタイムリモート URL（`/s/<token>`）の公開ベース URL（Tailscale Serve 等） |
| `--remote-tunnel <none\|cloudflare>` | トンネル機能（`cloudflare` は一時的な `cloudflared tunnel --url` を自動起動） |
| `--remote-port <port>` | リモート引き継ぎ用 HTTP/WebSocket ポート（`0` で空きポート自動割当） |
| `--remote-bind <host>` | リモート引き継ぎ HTTP サーバーのバインドアドレス（既定: `127.0.0.1`） |
| `--remote-ttl <sec>` | ワンタイムリモート URL の有効秒数（`60〜900`、既定: `300`） |
| `--notify-webhook <url>` | リモート URL 発行時の通知先 Webhook（`ntfy.sh`, Discord, Slack, 汎用 JSON） |
| `--http-port <port>` | stdio の代わりに共有ブラウザ Streamable HTTP MCP サーバーを `<port>` で起動 |
| `--http-host <host>` | HTTP モードのバインドアドレス（既定: `127.0.0.1`） |
| `--http-path <path>` | HTTP モードの MCP エンドポイントパス（既定: `/mcp`） |
| `--health-endpoint <path>` | HTTP モードのヘルスチェックパス（既定: `/healthz`） |
| `--api-key-file <path>` | HTTP モードの Bearer 鍵ファイル（1行1キー、`mtime` ホットリロード対応） |
| `--api-key <token>` | HTTP モードの単一 Bearer 鍵 |
| `--no-notify` | OS デスクトップ通知を無効化 |
| `--no-startup-unlock` | MCP 起動時の Bitwarden 自動アンロックダイアログを無効化 |

---

## 主な環境変数

| 変数名 | 用途 |
| --- | --- |
| `PLAYWRIGHT_STORAGE_STATE` | `--storage-state` の既定パス |
| `PLAYWRIGHT_CREDENTIALS_FILE` | `--credentials-file` の既定パス（互換: `PLAYWRIGHT_BITWARDEN_FILE`） |
| `PLAYWRIGHT_SECRETS_FILE` | `--secrets` の既定パス（互換: `PLAYWRIGHT_MCP_SECRETS_FILE`） |
| `PLAYWRIGHT_OUTPUT_DIR` | `--output-dir` の既定パス |
| `PLAYWRIGHT_AUTOLOGIN_DEFAULT_PICK` | `--pick` の既定値（`newest` / `oldest`） |
| `PLAYWRIGHT_HANDOFF_WAIT_SECONDS` | `--wait-timeout` の既定秒数 |
| `PLAYWRIGHT_DUALHEAD_LANG` | 表示言語（`en` / `ja`） |
| `PLAYWRIGHT_HANDOFF_MODE` | `--handoff-mode` の既定値（`auto` / `local` / `remote`） |
| `PLAYWRIGHT_REMOTE_URL` | `--remote-url` の既定ベース URL |
| `PLAYWRIGHT_REMOTE_TUNNEL` | `--remote-tunnel` の既定値（`none` / `cloudflare`） |
| `PLAYWRIGHT_REMOTE_PORT` / `PLAYWRIGHT_REMOTE_BIND` / `PLAYWRIGHT_REMOTE_TTL_SECONDS` | リモート HTTP バインドポート・アドレス・有効秒数（`60〜900`） |
| `PLAYWRIGHT_NOTIFY_WEBHOOK` | `--notify-webhook` の既定 URL |
| `PLAYWRIGHT_NO_STARTUP_UNLOCK` | `1` にすると起動時 Bitwarden アンロック確認をスキップ |
| `BITWARDEN_FOLDER_NAME` / `BW_BIN` / `BW_SESSION` | Bitwarden 対象フォルダ・バイナリパス・セッションキー |
| `ONEPASSWORD_VAULT` / `OP_BIN` / `OP_SERVICE_ACCOUNT_TOKEN` | 1Password 対象 Vault・バイナリパス・Service Account トークン |

---

## 追加される MCP ツール

標準の `@playwright/mcp` 全ツールに加えて、以下のツールを提供します：

1. **`handoff_to_human`**
   - 現在のヘッドレスタブのセッションを引き継いで、ローカル GUI ブラウザ（`local`）またはワンタイム CDP Screencast URL（`remote`）、あるいは両方同時起動の先着優先（`auto`）で人間へ引き継ぎます。
   - 引数: `reason?`, `url?`, `waitTimeoutSeconds?` (`5〜45`), `target?` (`auto` | `local` | `remote`)
2. **`browser_auto_login`** *（`--credentials-file` / `--bitwarden-file` 指定時のみ公開）*
   - `https://` または `localhost` / `127.0.0.1` のホスト名で認証情報を特定し、都度パスワードを取得して 1 段階／2 段階フォームへ入力・送信します。認証情報なし・CAPTCHA 検出・手動選択時は自動で `handoff_to_human` へ引き継ぎます。
   - 引数: `id?`, `pick?` (`newest` | `oldest`), `waitTimeoutSeconds?` (`5〜45`)
   - ヒント: Bitwarden / 1Password 側のカスタムフィールドに `MCP_KEY` を設定すると、`id: "work"` のような短い識別名で呼び出せます。

---

## セキュリティ設計

- **権限スコープの分離**: AI に使わせる認証情報は専用の Bitwarden フォルダ／1Password Vault（例: `For Playwright MCP`）に限定することを推奨します。
- **ディスク上の平文ゼロ**: 通常の `sync-1password` / `sync-bitwarden` ではホスト名・ユーザー名・ID のみを `chmod 600`（ディレクトリ `0700`）で保存し、パスワードを書き出しません。
- **マスターパスワード非露出**: macOS ダイアログで入力されたマスターパスワードは一時変数経由で `bw unlock --raw` に渡されるのみで、チャット・AI コンテキスト・ファイル・コマンドライン引数には残りません。
- **外部公開時の保護**: インターネット経由で公開する場合は、`supergateway` の `--apiKey` 認証や Cloudflare Zero Trust 等のアクセス制御を必ず併用してください。

## ライセンス

MIT
