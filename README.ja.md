# playwright-mcp-dualhead

[English](README.md) | [日本語](README.ja.md) | [简体中文](README.zh-CN.md) | [한국어](README.ko.md) | [アップデートログ](CHANGELOG.md)

![playwright-mcp-dualhead](./assets/cover.ja.jpg)

**ブラウザ作業はAIに。危ない一歩は人に。**

[`@playwright/mcp`](https://www.npmjs.com/package/@playwright/mcp) をベースにした MCP サーバーです。普段は AI がヘッドレスブラウザで作業します。ログイン、CAPTCHA、2段階認証、取り返しのつかない操作など、人が判断すべき場面だけを、手元の窓かスマホに引き継ぎます。終わったら、ログイン状態ごと AI に戻します。

> クイックリンク: [コンセプト](#コンセプト) · [動作デモ](#動作デモ) · [AIと人の分担](#aiと人の分担) · [セットアップ](#セットアップ) · [MCP ツール](#mcp-ツール) · [危険になりうるオプション](#危険になりうるオプション) · [守れること・守れないこと](#守れること守れないこと) · [対応言語](#対応言語) · [CLI リファレンス](#cli-リファレンス)

---

## コンセプト

1. **普段は AI、要所だけ人へ**
   ブラウザはヘッドレスで動き続けます。人の操作が必要になると、Mac の画面に窓を開くか、スマホ用のワンタイム URL を発行します。両方を同時に出して、先に触った方を使うこともできます。
2. **AI にパスワードを見せない**
   パスワードは Bitwarden / 1Password に置いたまま、入力する直前にだけ取り出します。ディスクにもツールの応答にも平文を残しません。保存するときは、書き込む内容を人が確認してから保存します。
3. **迷ったら止まって、人か AI に聞く**
   欄が特定できないときは何も入力せず、呼び出し元の AI に対応を尋ねます。パスワードが拒否されたら、その項目では二度と送信しません。危険な作業は人に任せます。
4. **危険になりうる機能は、既定で無効**
   便利でも安全性を下げる機能は、起動オプションで明示的に有効にした場合だけ動きます。

---

## 動作デモ

### 1. スマホへの引き継ぎ（CDP Screencast + プッシュ通知）

![playwright-mcp-dualhead リモートモバイルデモ](./assets/demo-remote.gif)

*2段階認証の画面で止まると、ワンタイム URL を ntfy で通知します。スマホで操作して「完了して閉じる」を押すと、ログイン状態がヘッドレス側に戻ります。*

### 2. 手元の窓への引き継ぎと自動ログイン

![playwright-mcp-dualhead 動作デモ](./assets/demo.gif)

*`browser_auto_login` が保存済みの情報で入力し、2段階認証で手元の窓を開きます。承認して「完了して閉じる」を押すと、ヘッドレス側へ同期します。*

---

## AIと人の分担

| 場面 | AI | 人 | サーバーが守ること |
| --- | --- | --- | --- |
| 通常の閲覧・操作 | すべて行う | — | — |
| 保存済みのログイン | `browser_auto_login` を呼ぶ | — | パスワードは都度取り出し、応答では伏せ字にする |
| 入力欄が判別できない | 欄と値の名前の対応を答える | — | AI には値を渡さない |
| CAPTCHA・2段階認証・パスキー | 引き継ぎを依頼して待つ | 手元の窓かスマホで操作 | 遠隔の引き継ぎ中は AI のブラウザ操作を拒否する |
| ログインエラーが出た | `report_login_failure` で報告 | 項目を直す | 直して同期するまで、その項目は送信しない |
| 手動ログインの保存 | — | 内容を確認して保存 | 確認していない内容は保存しない |
| 任意コードの実行 | 人に任せる | 必要なら自分で行う | 既定でツールを隠し、呼ばれても拒否する |

---

## 仕組み

```text
MCP クライアント (stdio / Streamable HTTP)
  └─▶ playwright-mcp-dualhead（常駐するヘッドレス Chromium）
        ├─ 標準の @playwright/mcp ツール
        ├─ browser_auto_login ─┬─ 保存済みの欄の記録 → 名称による判定 → AI への相談
        │                      ├─ 送信前に回数制限、送信後に拒否を判定
        │                      └─ CAPTCHA / 情報なし / 停止中 ──┐
        ├─ handoff_to_human ◀──────────────────────────────────┘
        │     ├─ local : Mac の画面に表示ブラウザを開く（ロック中は使わない）
        │     ├─ remote: ワンタイム URL でヘッドレス画面をスマホへ配信
        │     └─ auto  : 両方を出して先着を採用
        │     終了時: Cookie と localStorage を同期し、パスワード欄を空にする
        ├─ report_login_failure（止めるだけで、解除はできない）
        └─ sync_credentials（Bitwarden / 1Password から、パスワードを含まない索引を作る）
```

---

## 機能

### 人への引き継ぎ（`handoff_to_human`）
- **手元の窓**: ヘッドレス側の Cookie と `localStorage` を持った表示ブラウザ（`960×620`）を開きます。Mac がロック中なら開きません。
- **スマホ**: 24 バイト乱数のワンタイム URL（有効期限 60〜900 秒、1 台だけ接続可）で、AI が使っているページそのものを映します。スマホの画面幅に合わせて表示し、終わったら元に戻します。
- **先着優先（`auto`）**: 両方を同時に出し、先に操作された方を残します。
- **通知**: `--notify-webhook` で ntfy / Discord / Slack / 汎用 Webhook に URL を送ります。ntfy はロック画面の通知から直接開けます。
- **公開経路**: Tailscale Serve（`--remote-url`）か Cloudflare Quick Tunnel（`--remote-tunnel cloudflare`）。
- **拒否**: スマホの画面の「拒否」で依頼を断れます。理由（アカウントがない／今は確認できない／ログインせずに進めてほしい／心当たりがない／サイトに拒否された）を選び、一言メモも送れます。URL は無効になり、何も保存せず、AI には次のツール呼び出しで伝えます。
- *制約*: スマホへの引き継ぎでは、手元端末のパスキーやカメラは使えません。必要なら `target: "local"` を指定してください。

### パスワード管理アプリとの連携
- **自動ログイン（`browser_auto_login`）**: URL のホスト名で項目を選び、入力する直前にパスワードを取り出します。1画面と2画面のログインに対応します。複数アカウントは `id`（`MCP_KEY`、項目名、メールなど）か `--pick` で選びます。
- **3項目以上のフォーム**: 手動ログインから保存すると、どの欄に何を入れたか（値なし）を `mcp_form` に記録します。会社 ID などの追加の値は、非表示のカスタムフィールドに保存します。次回からは自動で入力します。
- **確認入力欄**: 「もう一度入力」の欄は、名称で判断して同じ値を入れます。
- **保存と上書き**: 手動ログインで入力した値を、メモリ上だけで一時的に覚えます。ログインが終わると「保存内容を確認」ボタンが出ます。確認画面で内容を見てから保存します。既存の項目がある場合は上書きになり、メモ・TOTP・自分で作ったカスタムフィールドは残します。
- **会員登録（`browser_register_account`）**: 欄の一覧と、ページに書かれた制限（文字種・文字数・規則の文章）を AI に渡し、AI から値をもらって入力します。パスワードはサーバーが作り、入力する前に Bitwarden へ「（未確認）」として保存します。AI はパスワードを見ません。送信は AI が行い、完了を確かめたら `confirm` で「（未確認）」を外します。入力後にページが出したエラー文も AI に返し、直してもらいます。
- **2段階認証コード（`--allow-totp`）**: パスワードが受け付けられた後に認証アプリのコード欄が出たら、パスワード管理アプリからコードを取り出して 1 回だけ入力します。SMS やメールで届くコードは対象外です。
- **利用記録**: 自動ログイン・2段階認証・引き継ぎ・保存・会員登録の出来事を、索引と同じフォルダの `playwright-usage-log.jsonl` に残します。値は記録しません。`usage-log` で見られます。
- **再同期（`sync_credentials`）**: 項目を追加した直後でも、AI から呼ぶだけで索引を更新できます。
- **解錠**: Bitwarden がロック中なら、macOS の入力ダイアログで解錠します。一時セッションキーだけを Keychain に保存します。

### 安全装置
- **アカウントロック対策**: 送信後もパスワード欄が残れば拒否とみなし、項目を直して同期するまで送信しません。送信は 1 項目につき 15 分に 3 回までです。
- **AI への相談**: 欄を特定できないときは、番号付きの欄の一覧と値の名前だけを AI に渡し、対応を答えてもらいます。
- **エラーの報告**: ログイン後にエラーが見えたら、AI が `report_login_failure` で項目を止めます。
- **引き継ぎ中の保護**: 遠隔の引き継ぎ中は、AI のブラウザ操作を読み取りも含めて拒否します。終わったら、ページのパスワード欄を空にしてから AI に返します。
- **引き継ぐ前の読み直し（`--handoff-reload`、既定で有効）**: AI がコードを実行したページなら、遠隔の引き継ぎの前に同じ URL を開き直し、仕込まれたスクリプトを消します。そのコードが開いたタブは閉じます。
- **秘密の保護（`--protect-secrets`、既定で有効）**: どれかのタブにパスワードがある間の `browser_evaluate`、パスワードが見えている状態のスクリーンショット、パスワード欄への `browser_type` / `browser_fill_form` / `browser_press_key` / `browser_drop`、伏せ字を通らないファイル出力（`filename`）を拒否します。入力先を確かめられない指定（ref 以外の書き方）も拒否します。AI がコードを実行したページは、自動ログインや会員登録の前に開き直し、そのコードが開いたタブを閉じます。

### 共有ブラウザ Streamable HTTP モード（`--http-port`）
- Bearer 認証付きの HTTP MCP サーバーとして起動します（`--api-key-file` はホットリロード対応）。
- すべてのセッションが 1 つのブラウザを共有します。呼び出しごとに切断するクライアントでも、タブと Cookie が残ります。
- 起動時に最新の安定版 Chrome の `User-Agent` に合わせます（`--no-auto-ua` で無効）。

---

## 危険になりうるオプション

どれも既定では無効です（下の2つは、既定で有効な保護を外すオプションです）。意味を理解した上で使ってください。

| オプション | できるようになること | 危険 |
| --- | --- | --- |
| `--handoff-prefill local` | 手動ログインに切り替わるとき、手元の窓に保存値を入力して渡す（送信はしない） | 手元の画面でサイトの「パスワードを表示」を押すと見える |
| `--handoff-prefill all` | スマホへの引き継ぎでも入力して渡す | **URL を知る人は、CAPTCHA を解くだけでログインできる** |
| `--allow-unsafe-code` | `browser_run_code_unsafe`（このマシンで任意のコードを実行）を公開 | AI がシェルと同等の権限を持つ。他の安全装置も回避できる |
| `--allow-totp` | 自動ログインで 2 段階認証コードも入力する | **パスワード管理アプリを使える者は、2 段階認証も通れる**。2 要素目の意味が薄れる |
| `--remote-tunnel cloudflare` | ワンタイム URL をインターネットに公開 | URL が漏れると誰でも開ける。Tailscale Serve を推奨 |
| `--protect-secrets off` / `--handoff-reload off` | 既定で有効な保護を外す | AI がページ経由でパスワードを読み出せる余地が戻る |

入力して渡す場合でも、拒否された項目と回数の上限に達した項目には ID だけを入れます。欄を特定できないときは何も入れません。

---

## 対応言語

| 言語 | コード | README |
| --- | --- | --- |
| English（英語） | `en` | [README.md](README.md) |
| 日本語 | `ja` | [README.ja.md](README.ja.md) |
| 简体中文（簡体字中国語） | `zh-CN` | [README.zh-CN.md](README.zh-CN.md) |
| 한국어（韓国語） | `ko` | [README.ko.md](README.ko.md) |

- **翻訳される範囲**: 引き継ぎの画面、ダイアログ、デスクトップ通知と Webhook 通知、パスワードマネージャーに保存する項目のメモ。MCP のツール説明・ツール結果・CLI の出力は英語です。
- **起動時**: `--lang`、`PLAYWRIGHT_DUALHEAD_LANG`、ロケール（`LC_ALL` / `LANG`）の順に決まり、どれもなければ英語です。`zh_TW` などの繁体字ロケールは非対応のため英語になります。`--lang zh` は `zh-CN` です。
- **スマホへの引き継ぎ画面**: URL の右の一覧から言語を選べます。その画面と、サーバーが動いている間の次回以降の引き継ぎに反映されます。手元の窓と macOS のダイアログは起動時の言語のままです。
- **ログインフォームの判定**: 英語・日本語・中国語（簡体字と主な繁体字）・韓国語の文言で、入力欄とボタンを見分けます。
  - 「验证码」「인증번호」とだけ書かれた欄は SMS や画像認証のことが多いため、`--allow-totp` は、ページに認証アプリの記載がある場合だけ入力します。
- 中国語と韓国語の翻訳・判定キーワードは、**母語話者の校正を受けていません**。誤りの指摘を歓迎します。

---

## 動作要件

- **Node.js** `>= 20`
- 自動ログインを使う場合（任意）: [Bitwarden CLI (`bw`)](https://bitwarden.com/help/cli/) または [1Password CLI (`op`)](https://developer.1password.com/docs/cli/)

---

## セットアップ

### 1. 最小構成（stdio）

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

### 2. パスワード管理アプリの索引を作る

AI に使わせる項目だけを入れた専用のフォルダ／Vault（既定名: `For Playwright MCP`）を作り、パスワードを含まない索引を同期します。

```bash
npx playwright-mcp-dualhead sync-1password --vault "For Playwright MCP"
bw login && npx playwright-mcp-dualhead sync-bitwarden --folder "For Playwright MCP"
```

両方を実行すると、同じ索引にまとめます。以降は MCP ツール `sync_credentials` でも更新できます。

### 3. 自動ログインを有効にして起動

```bash
npx playwright-mcp-dualhead \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json
```

### 4. 常駐させてスマホにも引き継ぐ

```bash
npx -y playwright-mcp-dualhead \
  --http-port 8789 --api-key-file ~/.config/playwright-mcp-dualhead/api-keys \
  --storage-state ~/.config/playwright-mcp-dualhead/storage.json \
  --credentials-file ~/.config/playwright-mcp-dualhead/credentials.json \
  --handoff-mode auto --remote-url https://your-host.ts.net:8444 --remote-port 8790 --remote-ttl 900 \
  --notify-webhook https://ntfy.sh/your-secret-topic
```

### 5. 事前にログインしておく（`save-storage`）

```bash
npx playwright-mcp-dualhead save-storage https://example.com --storage-state ~/.config/playwright-mcp-dualhead/storage.json
```

### 6. プログラムから使う

```js
import { startMcpServer } from 'playwright-mcp-dualhead';

await startMcpServer({
  storageStatePath: '/path/to/storage.json',
  credentialsPath: '/path/to/credentials.json',
  lang: 'ja',
});
```

---

## MCP ツール

標準の `@playwright/mcp` のツール（`browser_run_code_unsafe` を除く）に加えて、次のツールを提供します。

| ツール | 内容 | 主な引数 |
| --- | --- | --- |
| `handoff_to_human` | 今のページを人に引き継ぐ。終わったら同期して返す | `reason?`, `url?`, `waitTimeoutSeconds?`, `target?`（`auto` / `local` / `remote`） |
| `browser_auto_login` | 保存済みの情報でログインする。できなければ人に引き継ぐ | `id?`, `pick?`, `fields?`（「Login fields need your help」と言われた後だけ）, `waitTimeoutSeconds?` |
| `report_login_failure` | ログインエラーが出た項目を止める（解除はできない） | `message?` |
| `sync_credentials` | Bitwarden / 1Password から索引を作り直す | `provider?`, `folder?`, `vault?`, `waitTimeoutSeconds?` |
| `browser_register_account` | 会員登録。パスワードはサーバーが作って保存し、送信は AI が行う | 引数なし（欄の一覧）→ `fields`, `loginId?`, `passwordRules?`, `newPassword?` → `confirm: true` |

`browser_auto_login`、`report_login_failure`、`sync_credentials` は `--credentials-file` を指定したときだけ公開します。`browser_register_account` は、さらに Bitwarden CLI があるときだけ公開します。サーバーは MCP の `instructions` で、この流れを AI に案内します。

---

## 守れること・守れないこと

**守れること**
- パスワードをディスク（索引、ログ、コマンド引数）に平文で書きません。`bw` へは標準入力か環境変数で渡します。
- ツールの応答に含まれるパスワード欄の値と、扱ったパスワードは `<secret>password</secret>` に置き換えます。
- 誤ったパスワードを繰り返し送信しません。
- 確認していない内容を、パスワード管理アプリに保存しません。

**守れないこと**
- **このサーバーは完全な防壁ではありません。** 信頼できる AI クライアントだけを接続してください。
- 手元の窓への引き継ぎと読み直しの後も、Service Worker は残ります。読み直すと、入力途中の内容や SPA の状態は消えます。
- `browser_evaluate` で値を入れること（パスワード欄が空のとき）までは止めません。
- パスワード欄のないページへ移る拒否は検出できません。8 秒以上フォームが残る遅いログインは、拒否と数えます（`reset-login-guard` で解除）。
- AI がこのサーバー以外のシェルやブラウザを持つ場合、ワンタイム URL を開けます。

**推奨する運用**
- AI に使わせる項目は、専用のフォルダ／Vault に限ります。
- HTTP モードには必ず Bearer 鍵を設定します。
- スマホへの引き継ぎは、Tailscale Serve（Tailnet 内だけ）と秘密の ntfy トピックで運用します。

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
| `usage-log [--tail <n>]` | 利用記録を表示（既定は最新 50 件。`--credentials-file <path>`） |

### サーバーオプション

| オプション | 説明 |
| --- | --- |
| `--storage-state <path>` | Cookie と `localStorage` の読込／保存先（`chmod 600`） |
| `--credentials-file <path>` | パスワード非保存のインデックス JSON を指定して `browser_auto_login` / `sync_credentials` を有効化 |
| `--handoff-prefill <off\|local\|all>` | 手動ログインに保存値を入力して渡す範囲（既定: `off`）。[危険になりうるオプション](#危険になりうるオプション) を参照 |
| `--allow-unsafe-code` | `browser_run_code_unsafe` を公開（既定: 無効）。[危険になりうるオプション](#危険になりうるオプション) を参照 |
| `--allow-totp` | 2 段階認証コードを自動入力（既定: 無効）。[危険になりうるオプション](#危険になりうるオプション) を参照 |
| `--handoff-reload <on\|off>` | 遠隔の引き継ぎの前にページを開き直す（既定: `on`） |
| `--protect-secrets <on\|off>` | パスワードを読み出しうる AI の操作を拒否する（既定: `on`） |
| `--bitwarden-file <path>` | `--credentials-file` の後方互換エイリアス |
| `--bitwarden-folder <name>` | サーバー稼働中の `sync_credentials`・手動ログイン保存先となる既定 Bitwarden フォルダ名 |
| `--1password-vault <name>` | サーバー稼働中の `sync_credentials` 対象となる既定 1Password Vault 名 |
| `--secrets <path>` | 任意の dotenv ファイル（`@playwright/mcp` の赤塗りおよびローカル上書き用） |
| `--output-dir <path>` | スナップショットやコンソールログの出力先 |
| `--user-agent <ua>` | 明示的な `User-Agent` 文字列 |
| `--no-auto-ua` | 最新 Chrome `User-Agent` の自動取得を無効化 |
| `--pick <newest\|oldest>` | `id` 省略時に複数アカウントがあった場合の選択方針（既定: `newest`） |
| `--wait-timeout <sec>` | `handoff_to_human` 時の無操作タイムアウト秒数（`5〜45`、既定: `20`） |
| `--lang <en\|ja\|zh-CN\|ko>` | 引き継ぎ画面・ダイアログ・通知の言語（既定: `LANG` から自動判定。[対応言語](#対応言語)） |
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
| `PLAYWRIGHT_DUALHEAD_LANG` | 表示言語（`en` / `ja` / `zh-CN` / `ko`） |
| `PLAYWRIGHT_HANDOFF_MODE` | `--handoff-mode` の既定値（`auto` / `local` / `remote`） |
| `PLAYWRIGHT_REMOTE_URL` / `PLAYWRIGHT_REMOTE_TUNNEL` | リモート公開ベース URL / トンネル設定 |
| `PLAYWRIGHT_REMOTE_PORT` / `PLAYWRIGHT_REMOTE_BIND` / `PLAYWRIGHT_REMOTE_TTL_SECONDS` | リモート HTTP バインドポート・アドレス・有効秒数（`60〜900`） |
| `PLAYWRIGHT_NOTIFY_WEBHOOK` | `--notify-webhook` の既定 URL |
| `PLAYWRIGHT_HANDOFF_PREFILL` | `--handoff-prefill` の既定値（`off` / `local` / `all`） |
| `PLAYWRIGHT_ALLOW_UNSAFE_CODE` | `1` にすると `--allow-unsafe-code` と同じ |
| `PLAYWRIGHT_ALLOW_TOTP` | `1` にすると `--allow-totp` と同じ |
| `PLAYWRIGHT_HANDOFF_RELOAD` / `PLAYWRIGHT_PROTECT_SECRETS` | `--handoff-reload` / `--protect-secrets` の既定値（`on` / `off`） |
| `PLAYWRIGHT_NO_STARTUP_UNLOCK` | `1` にすると起動時 Bitwarden アンロック確認をスキップ |
| `BITWARDEN_FOLDER_NAME` / `BW_BIN` / `BW_SESSION` | Bitwarden 対象フォルダ（`sync-bitwarden`・`sync_credentials`・手動保存の既定値）・バイナリパス・セッションキー |
| `ONEPASSWORD_VAULT` / `OP_BIN` / `OP_SERVICE_ACCOUNT_TOKEN` | 1Password 対象 Vault（`sync-1password`・`sync_credentials` の既定値）・バイナリパス・Service Account トークン |

---

## 更新履歴・ライセンス

- 更新履歴: [CHANGELOG.md](CHANGELOG.md)
- ライセンス: [MIT](LICENSE)
