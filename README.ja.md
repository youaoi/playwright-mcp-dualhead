# playwright-mcp-dualhead

[English](README.md) | [日本語](README.ja.md) | [アップデートログ](CHANGELOG.md)

![playwright-mcp-dualhead](./assets/cover.jpg)

[`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp) をベースに、**普段はヘッドレスで軽快に動作**し、CAPTCHA・2FA・パスキー・手動ログインなど人の操作が必要な場面だけ**ローカル表示ブラウザ（`headed`）またはスマホ／別端末向けリモート画面（CDP Screencast）へ引き継いでセッションを同期する** MCP サーバーです。

**Tailscale Serve**／**Cloudflare Tunnel** での公開、**ntfy / Discord / Slack** へのプッシュ通知、**Bitwarden / 1Password** 連携（パスワード非保存の自動ログイン・MCP からのオンデマンド再同期・手動ログイン時の Bitwarden 保存／上書き UI）、および **共有ブラウザ Streamable HTTP モード** に対応しています。

> クイックリンク: [動作デモ](#動作デモ) · [仕組みと機能](#仕組みと機能) · [セットアップ](#セットアップ--クイックスタート) · [CLI リファレンス](#cli-リファレンス) · [MCP ツール](#追加される-mcp-ツール) · [セキュリティ設計](#セキュリティ設計) · [アップデートログ](CHANGELOG.md)

---

## 動作デモ

### 1. スマホ・リモート引き継ぎ（CDP Screencast + Push 通知）

![playwright-mcp-dualhead リモートモバイルデモ](./assets/demo-remote.gif)

*実環境での動作例: ヘッドレス側が 2FA 認証コード画面に到達 → `handoff_to_human` が `Page.startScreencast` + ワンタイム URL（`/s/<token>`）を起動し **ntfy** へ通知送信 → スマホ画面から操作 → **完了して閉じる** をタップして即座に Headless 側へ認証済みセッションを同期。*

### 2. ローカル GUI 引き継ぎ & 自動ログイン

![playwright-mcp-dualhead 動作デモ](./assets/demo.gif)

*実環境での動作例: `browser_navigate` → `browser_auto_login` → 2段階認証画面 → `handoff_to_human` が Cookie を引き継いで表示ブラウザ（`960×620`）を起動 → 承認後に **完了して閉じる** → Headless 側へ即座にログイン状態を同期。*

---

## 仕組みと機能

```text
MCP クライアント (stdio / Streamable HTTP --http-port)
  └──▶ playwright-mcp-dualhead (共有 Headless @playwright/mcp + initialize.instructions)
         ├──▶ sync_credentials
         │       └─ Bitwarden / 1Password からメタデータのみ非同期再同期 (平文パスワード非保存)
         │
         ├──▶ browser_auto_login
         │       ├─ 先にログインフォーム・CAPTCHA を判定
         │       ├─ パスワード解決 (JSON直書き → secrets.env → op / bw CLI 都度取得)
         │       ├─ Bitwarden 未解錠時 (macOS): ネイティブ隠し入力ダイアログで解錠
         │       ├─ 成功時は --storage-state へ自動永続化
         │       └─ CAPTCHA / 認証情報なし / 手動ログイン選択時 ──▶ handoff_to_human
         │
         └──▶ handoff_to_human (--handoff-mode auto | local | remote)
                 ├─ ローカル GUI (ロック解除時): 960×620 Chromium + 完了 / Bitwarden保存バー
                 ├─ 先着優先レース (auto): ローカル GUI とリモート URL を同時起動し先着を採用
                 ├─ 手動ログイン保存 (案A): 入力捕捉時に新規保存(青) / 上書き保存(警告オレンジ)ボタン表示
                 └─ リモートスマホ／別端末操作:
                      ├─ 一時 HTTP + RFC 6455 WebSocket (/s/<24B-token>, TTL 60〜900秒)
                      ├─ CDP Page.startScreencast + Emulation.setDeviceMetricsOverride (モバイル最適化)
                      ├─ 公開経路: Tailscale Serve (--remote-url) / Cloudflare Quick Tunnel (cloudflared)
                      └─ Push 通知 (--notify-webhook): ntfy (Click即起動・RFC 2047 UTF-8) / Discord / Slack / JSON
```

### 1. ローカル GUI & スマホ・リモート引き継ぎ（`handoff_to_human`）
- **通常ヘッドレス・必要時のみ人へ引き継ぎ**: ヘッドレスタブの Cookie と `localStorage` を引き継いで操作でき、完了後は `--storage-state` へ保存してヘッドレス側を即座に同期します。
- **先着優先レース（`--handoff-mode auto`）**: `--remote-url` または `--remote-tunnel` 設定時は、Mac の画面ロック解除中ならローカル GUI（`960×620`）とリモート URL を同時起動し、先に操作があった方だけを残します。ロック中や外出先ならリモート側のみで安全に動作します。
- **スマホ最適化リモート操作（CDP Screencast）**:
  - 24 バイト乱数トークンの一時 URL（`/s/<token>`, TTL `60〜900` 秒、単一端末占有・2 接続目は WebSocket `4001` 拒否）でヘッドレス画面を配信。
  - CDP `Emulation.setDeviceMetricsOverride` により、macOS Chrome の最小ウィンドウ幅制限（500px）を回避してスマホ画面へ余白ゼロ・高精度タップで最適化し、完了時に元の PC ビューポートへ自動復元します（**PC表示 / スマホ表示** 切替付き）。
  - タップ波紋・フォーカス中フィールドの緑バッジ・パスワード入力時のマスク＆👁切替・`Tab` / `Enter` / `⌫` / `↻` ボタンを備え、iOS キーボード開閉による不要リサイズも抑止します。
- **Push 通知（`--notify-webhook`）**:
  - **ntfy**（`ntfy.sh` / セルフホスト `?format=ntfy`）: RFC 2047 UTF-8 `Title` と `Click: <URL>` ヘッダを付与し、ロック画面通知のタップで即開きます。
  - **Discord / Slack / 汎用 Webhook**: サービス別の整形メッセージまたは JSON POST を送信します。
- *制約*: リモート Screencast では手元端末のハードウェア WebAuthn パスキーや自端末カメラでの QR 読み取りは使えません（必要な場合は `target: "local"` を使用してください）。

### 2. Bitwarden & 1Password 連携（自動ログイン・再同期・手動保存）
- **ゼロ平文・都度取得の自動ログイン（`browser_auto_login`）**:
  - `--credentials-file <path>` 指定時に有効化。`credentials.json` にはホスト名・ユーザー名・`itemId` などの**メタデータのみ**を保存し、ログイン直前だけメモリ上へパスワードを取得します（Bitwarden と 1Password を 1 ファイルで併用可能）。
  - 1 段階／2 段階フォームに対応し、フォーム確認と CAPTCHA 検知を通過した直前のみパスワードを取得。成功時は `storageState` も自動保存します。
  - 複数アカウントは `id`（`MCP_KEY` カスタムフィールド・アイテム名・メールアドレス等）または `--pick newest|oldest` で選択できます。
- **MCP からのオンデマンド再同期（`sync_credentials`）**:
  - Bitwarden / 1Password に新しいアカウントを追加・更新した直後でも、AI クライアントから `sync_credentials` を呼ぶだけで既存フォルダ／Vault のメタデータを非同期更新し、そのまま `browser_auto_login` へ進めます。
- **手動ログインからの Bitwarden 保存／上書き UI**:
  - ローカル GUI・スマホリモート操作のいずれでも、手動入力された ID/メールとパスワード（2 段階ログイン含む）をメモリ内のみで一時捕捉し（OTP/2FA 欄は自動除外）、完了バーへ保存ボタンを表示します。
  - 新規サイトなら通常色（ブルー）の **「Bitwardenに保存して完了」**、既存インデックスに同一ホスト＆同一ユーザー名の項目がある場合は**ワーニング色（オレンジ）の「Bitwardenを上書きして完了」** を表示します。
  - 保存時は `bw create item` / `bw edit item` へ `stdin` パイプ経由で渡し（既存のメモ・TOTP・カスタムフィールドを保持）、直後にインデックスも自動再同期します。
- **macOS ネイティブ Bitwarden 解錠 & `secrets.env` 上書き**:
  - Bitwarden 未解錠時は macOS 隠しパスワードダイアログ（`osascript`）で解錠し、一時セッションキー `BW_SESSION` のみ macOS Keychain へ保存します（`--no-startup-unlock` で起動時確認を無効化可）。
  - `--secrets <secrets.env>` に `<PREFIX>_PASS` を置いた場合はローカル上書き＆赤塗り（Redaction）が優先されます。

- フォルダ／Vault 名の解決順: ツール引数（`folder` / `vault`） → サーバーオプション（`--bitwarden-folder` / `--1password-vault`） → 環境変数（`BITWARDEN_FOLDER_NAME` / `ONEPASSWORD_VAULT`） → `credentials.json` に記録された前回値 → 既定値 `For Playwright MCP`。

### 3. 共有ブラウザ Streamable HTTP モード（`--http-port`）
- `supergateway` なしで Bearer 認証付きの Streamable HTTP MCP サーバーを直接起動できます（`--api-key` / `--api-key-file` のホットリロード対応）。
- すべての MCP セッションが単一の常駐ヘッドレスブラウザを共有するため、ツール呼び出しごとに `DELETE /mcp` で切断・再接続する外部クライアント（Grok 等）でもタブ・Cookie・リモート Handoff 状態が維持されます。
- MCP `initialize` の `instructions` とツール説明で一連のフロー（`browser_navigate` → `sync_credentials` → `browser_auto_login` → `handoff_to_human`）を自動案内します。
- 起動時に最新安定版 Chrome の `User-Agent` を自動追従します（`--no-auto-ua` で無効化可）。

---

## 動作要件

- **Node.js** `>= 20`
- 自動ログイン・同期を使う場合（任意）：
  - **Bitwarden**: [Bitwarden CLI (`bw`)](https://bitwarden.com/help/cli/)
  - **1Password**: [1Password CLI (`op`)](https://developer.1password.com/docs/cli/)（Touch ID 連携または Service Account トークン）

---

## セットアップ & クイックスタート

### 1. 基本構成（stdio MCP）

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

### 2. 1Password / Bitwarden 連携の初回同期（パスワード非保存）

専用 Vault / フォルダ（既定名: `For Playwright MCP`）を作成してメタデータだけ同期します：

```bash
# 1Password（--reveal なしでメタデータのみ取得）
npx playwright-mcp-dualhead sync-1password --vault "For Playwright MCP"

# Bitwarden（一時 BW_SESSION のみ macOS Keychain に保存）
bw login
npx playwright-mcp-dualhead sync-bitwarden --folder "For Playwright MCP"
```

同じ `credentials.json` に対して両方を実行するとプロバイダごとにマージされます（上書きは `--no-merge`）。以降は MCP ツール `sync_credentials` でも再同期できます。

### 3. 自動ログイン有効で起動（stdio）

```bash
npx playwright-mcp-dualhead \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --secrets ~/.config/playwright-mcp-dualhead/secrets.env
```

### 4. 共有ブラウザ Streamable HTTP + リモート引き継ぎ構成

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

### 5. 事前ログインセッション保存（`save-storage`）

```bash
npx playwright-mcp-dualhead save-storage https://example.com \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json
```

---

## CLI リファレンス

### サブコマンド

| コマンド | 説明 |
| --- | --- |
| `serve` *（既定）* | stdio または Streamable HTTP（`--http-port` 指定時）MCP サーバーを起動 |
| `sync-1password` | 1Password からパスワード非保存のインデックスを同期（`--vault <name>` / `--all-vaults`, `--json-out <path>`, `--no-merge`） |
| `sync-bitwarden` | Bitwarden からパスワード非保存のインデックスを同期（`--folder <name>`, `--json-out <path>`, `--no-merge`, `--no-keychain`, `--write-secrets-env --out <path>`） |
| `unlock-bitwarden` | Bitwarden を解錠し一時 `BW_SESSION` のみ macOS Keychain に保存 |
| `lock-bitwarden` | Bitwarden CLI をロックし Keychain の `BW_SESSION` を削除 |
| `set-1password-token` | `OP_SERVICE_ACCOUNT_TOKEN` を macOS Keychain に保存 |
| `clear-1password-token` | macOS Keychain の `OP_SERVICE_ACCOUNT_TOKEN` を削除 |
| `save-storage <url>` | 対話ブラウザ（`playwright codegen`）を開き Cookie / `localStorage` を事前保存 |
| `reset-login-guard [<項目名または id>]` | 自動ログインの停止を解除（項目指定または全件。`--credentials-file <path>`、省略時は CLI の既定の索引） |

### サーバーオプション

| オプション | 説明 |
| --- | --- |
| `--storage-state <path>` | Cookie と `localStorage` の読込／保存先（`chmod 600`） |
| `--credentials-file <path>` | パスワード非保存のインデックス JSON を指定して `browser_auto_login` / `sync_credentials` を有効化 |
| `--handoff-prefill <off\|local\|all>` | `browser_auto_login` が手動ログインに切り替わるとき（画像認証など）に、保存した値を入力して渡します（送信はしません）。`off`（既定）、`local`（手元の窓だけ）、`all`（遠隔の画面も。**URLを知る人はそのまま送信できます**）。`PLAYWRIGHT_HANDOFF_PREFILL` でも指定できます。遠隔の引き継ぎ中は、設定に関係なく他のブラウザ操作を拒否します。ただし完全な防壁ではなく、AIが事前にページへ仕込んだスクリプトは動き続けます |
| `--allow-unsafe-code` | `browser_run_code_unsafe`（このマシンで任意のコードを実行）を有効化。既定は無効。`PLAYWRIGHT_ALLOW_UNSAFE_CODE=1` でも可 |
| `--bitwarden-file <path>` | `--credentials-file` の後方互換エイリアス |
| `--bitwarden-folder <name>` | サーバー稼働中の `sync_credentials`・手動ログイン保存先となる既定 Bitwarden フォルダ名 |
| `--1password-vault <name>` | サーバー稼働中の `sync_credentials` 対象となる既定 1Password Vault 名 |
| `--secrets <path>` | 任意の dotenv ファイル（`@playwright/mcp` の赤塗りおよびローカル上書き用） |
| `--output-dir <path>` | スナップショットやコンソールログの出力先 |
| `--user-agent <ua>` | 明示的な `User-Agent` 文字列 |
| `--no-auto-ua` | 最新 Chrome `User-Agent` の自動取得を無効化 |
| `--pick <newest\|oldest>` | `id` 省略時に複数アカウントがあった場合の選択方針（既定: `newest`） |
| `--wait-timeout <sec>` | `handoff_to_human` 時の無操作タイムアウト秒数（`5〜45`、既定: `20`） |
| `--lang <en\|ja>` | ダイアログ・オーバーレイ・通知の言語（既定: `LANG` から自動判定） |
| `--handoff-mode <auto\|local\|remote>` | 引き継ぎ方式（`--remote-url`/`--remote-tunnel` 指定時の既定は `auto`） |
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
| `--api-key-file <path>` | HTTP モードの Bearer 鍵ファイル（1 行 1 キー、`mtime` ホットリロード対応） |
| `--api-key <token>` | HTTP モードの単一 Bearer 鍵 |
| `--no-notify` | OS デスクトップ通知を無効化 |
| `--no-startup-unlock` | MCP 起動時の Bitwarden 自動アンロックダイアログを無効化 |

### 主な環境変数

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
| `PLAYWRIGHT_REMOTE_URL` / `PLAYWRIGHT_REMOTE_TUNNEL` | リモート公開ベース URL / トンネル設定 |
| `PLAYWRIGHT_REMOTE_PORT` / `PLAYWRIGHT_REMOTE_BIND` / `PLAYWRIGHT_REMOTE_TTL_SECONDS` | リモート HTTP バインドポート・アドレス・有効秒数（`60〜900`） |
| `PLAYWRIGHT_NOTIFY_WEBHOOK` | `--notify-webhook` の既定 URL |
| `PLAYWRIGHT_NO_STARTUP_UNLOCK` | `1` にすると起動時 Bitwarden アンロック確認をスキップ |
| `BITWARDEN_FOLDER_NAME` / `BW_BIN` / `BW_SESSION` | Bitwarden 対象フォルダ（`sync-bitwarden`・`sync_credentials`・手動保存の既定値）・バイナリパス・セッションキー |
| `ONEPASSWORD_VAULT` / `OP_BIN` / `OP_SERVICE_ACCOUNT_TOKEN` | 1Password 対象 Vault（`sync-1password`・`sync_credentials` の既定値）・バイナリパス・Service Account トークン |

---

## 追加される MCP ツール

標準の `@playwright/mcp` 全ツールに加えて、以下の 3 ツールを提供します：

1. **`handoff_to_human`**
   - 現在のヘッドレスタブのセッションを引き継いで、ローカル GUI ブラウザ（`local`）、ワンタイム CDP Screencast URL（`remote`）、または先着優先の同時起動（`auto`）で人間へ引き継ぎます。手動ログイン時は完了バーから Bitwarden への保存／上書きも選べます。
   - 引数: `reason?`, `url?`, `waitTimeoutSeconds?` (`5〜45`), `target?` (`auto` | `local` | `remote`)
2. **`browser_auto_login`** *（`--credentials-file` / `--bitwarden-file` 指定時のみ公開）*
   - `https://` または `localhost` / `127.0.0.1` のホスト名で認証情報を特定し、都度パスワードを取得して 1 段階／2 段階フォームへ入力・送信します。認証情報なし・CAPTCHA 検出・手動選択時は自動で `handoff_to_human` へ引き継ぎます。
   - 引数: `id?`, `pick?` (`newest` | `oldest`), `waitTimeoutSeconds?` (`5〜45`)
   - ヒント: Bitwarden / 1Password 側のカスタムフィールドに `MCP_KEY` を設定すると、`id: "work"` のような短い識別名で呼び出せます。
3. **`sync_credentials`** *（`--credentials-file` / `--bitwarden-file` 指定時のみ公開）*
   - Bitwarden / 1Password からパスワード非保存の認証情報インデックスをオンデマンドで再同期します。新しくアカウントを登録した直後に呼ぶと、そのまま `browser_auto_login` で利用できるようになります。
   - 引数: `provider?` (`auto` | `bitwarden` | `1password`), `folder?`, `vault?`, `waitTimeoutSeconds?` (`5〜45`)

---

## セキュリティ設計

- **ログインフォーム構造の保存**: 手動ログインから保存すると、欄の指定（値なし）を `mcp_form`、3 項目目以降（会社ID など）を非表示カスタムフィールドに記録し、次回の自動ログインで使います（`<select>`・ラジオ・チェックボックスは対象外）。
- **アカウントロック対策**: 送信後もパスワード欄が残ったら拒否とみなし、項目をパスワード管理アプリで修正して同期するまで、`browser_auto_login` は同じ項目を送信しません。成否にかかわらず、送信は 1 項目につき 15 分に 3 回までです。停止中は手動ログインに切り替えます。状態は索引と同じ場所の `playwright-login-guard.json`（秘密情報なし）に保存します。限界: パスワード欄のないページへ移る拒否は検出できません。8 秒を超えてフォームが残る遅いログインは拒否と数えます（`reset-login-guard` で解除）。シェルや、有効にした場合の `browser_run_code_unsafe` からは回避できます。
- **危険な作業は人へ**: `browser_run_code_unsafe` は有効にしない限り一覧に出ず、呼んでも拒否します。確認入力欄は名称で判断して入力します。欄を特定できないときは何も入力せず、どの値をどこに入れるかを呼び出し元のAIに尋ねます（値は渡しません）。ページにエラーが出た場合、AIは `report_login_failure` でその項目を停止できます（解除はできません）。手動ログインの保存は、書き込む内容を別の窓（スマホは画面内）で確認してから実行します。
- **権限スコープの分離**: AI に使わせる認証情報は専用の Bitwarden フォルダ／1Password Vault（例: `For Playwright MCP`）に限定することを推奨します。
- **ディスク上の平文パスワードゼロ**: `sync-1password` / `sync-bitwarden` / `sync_credentials` ではホスト名・ユーザー名・ID のみを `chmod 600`（ディレクトリ `0700`）で保存し、パスワードを書き出しません。
- **メモリ限定保持 & `stdin` パイプ渡し**: macOS 解錠ダイアログや手動ログイン捕捉で扱うパスワードはメモリ上のみで処理し、`bw` CLI へも環境変数または `stdin` パイプ経由で渡します（チャット・ログ・コマンド引数・ディスクには残しません）。
- **ツール応答の伏せ字化**: パスワード欄の値と、自動入力・保存したパスワードは、MCP のツール応答で `<secret>password</secret>` に置き換えます。任意の JavaScript を実行するツール（`browser_evaluate` / `browser_run_code_unsafe`）は値を加工して読み出せるため、信頼できるクライアントだけを接続してください。
- **外部公開時の多層保護**: Streamable HTTP モード（`--http-port`）には強力な `--api-key` / `--api-key-file` Bearer 認証を設定し、リモート Handoff は `Tailscale Serve`（Tailnet 限定）＋ 24 バイト乱数ワンタイム URL ＋ 単一端末占有（WS `4001`）＋ 秘密 ntfy トピック等の多層防御で運用してください。

---

## 更新履歴・ライセンス

- 更新履歴: [CHANGELOG.md（日本語）](CHANGELOG.md)
- ライセンス: [MIT](LICENSE)
