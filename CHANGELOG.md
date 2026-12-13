# アップデートログ（Changelog）

[README (English)](README.md) | [README (日本語)](README.ja.md)

このファイルでは `playwright-mcp-dualhead` の主な変更履歴を新しい順にまとめています。

---

## v0.6.0 (2026-12-13)

### 新機能
- **ログインフォームの構造を保存し、3項目以上のフォームに対応**
  - 手動ログインの保存時に、どの欄が何の値かを Bitwarden のカスタムフィールド `mcp_form` に記録します（値は含みません）。
  - 会社ID など 3 項目目以降の値は、欄の名前を付けた非表示のカスタムフィールドに保存します。
  - `browser_auto_login` は記録した欄に入力します（最大 3 画面）。パスワードはパスワード欄にしか入力しません。
  - 上書き対象と会社ID などの値が違う場合は、上書きせず新規作成します。
  - 対象外: プルダウン、ラジオボタン、チェックボックス。1Password は対象外です。

---

## v0.5.3 (2026-12-12)

### 修正
- **AI への応答にパスワードが含まれる不具合を修正**
  - ページのスナップショットには、パスワード欄の値が含まれます。すべてのツール応答で、パスワード欄の値と自動入力・保存したパスワードを `<secret>password</secret>` に置き換えるようにしました。
  - `browser_evaluate` などで値を加工して読み出した場合は、置き換えられません。
- **保存ボタンは、ログイン画面を離れてから表示するように変更**
  - パスワード欄が表示されておらず、URL のパスがログイン系でない場合に表示します。
- **取り込みの不具合を修正**
  - 同じ長さのパスワードに入力し直すと、古い値のままになる場合がありました。
  - 「パスワードを表示」に切り替えてから入力した内容が、取り込まれませんでした。

---

## v0.5.2 (2026-12-12)

### 修正
- **ローカル handoff 中に白紙タブが約2秒おきに開閉する不具合を修正**
  - ログイン状態の定期取得に使っていた `context.storageState()` は、開いていないオリジン（ログイン用 iframe など）の localStorage を読むために一時タブを作ります。
  - 定期取得はタブを作らない方法に変更しました。全オリジンの取得は、ウィンドウを閉じる直前の1回だけ行います。

---

## v0.5.1 (2026-12-12)

### 改善
- **サーバー起動時の Bitwarden フォルダ／1Password Vault 指定に対応**
  - `serve` オプションに `--bitwarden-folder <name>` と `--1password-vault <name>` を追加しました。
  - 環境変数 `BITWARDEN_FOLDER_NAME` / `ONEPASSWORD_VAULT` を、サーバー稼働中の `sync_credentials` および手動ログインからの Bitwarden 保存でも既定値として参照するようにしました。
  - 解決順を「ツール引数 → サーバーオプション → 環境変数 → `credentials.json` の前回値 → 既定値 `For Playwright MCP`」に統一しました。

---

## v0.5.0 (2026-12-12)

### 新機能
- **手動ログインからの Bitwarden 保存／上書き UI（ローカル GUI & スマホリモート両対応）**
  - 手動ログイン時に入力された ID / メールとパスワードを Node.js メモリ内のみで一時捕捉し、完了バーに保存ボタンを表示するようにしました（2段階ログインの「ID画面 → パスワード画面」にも対応）。
  - **新規保存時**はブルー系ボタン（`Bitwardenに保存して完了`）、既存インデックスに同一ホスト＆同一ユーザー名の項目がある**上書き保存時**は**ワーニング色（オレンジ）ボタン**（`Bitwardenを上書きして完了`）で視覚的に区別します。
  - OTP / 2FA コード入力欄（`one-time-code`, `totp_code` 等）は自動除外し、保存せずそのまま「完了して閉じる」ことも可能です。
  - Bitwarden CLI（`bw create item` / `bw edit item`）への JSON 受け渡しはすべて `stdin` パイプ経由で行い、コマンド引数・ログ・ディスク・MCP レスポンスにはパスワードを一切残しません。上書き時は既存のメモ・TOTP・カスタムフィールドを保持します。
  - 保存成功直後にローカルインデックス（`credentials.json`）も自動で再同期されるため、次回から即座に `browser_auto_login` が利用できます。

---

## v0.4.2 (2026-12-12)

### 新機能
- **オンデマンド認証情報再同期 MCP ツール `sync_credentials` を追加**
  - Bitwarden や 1Password に新しいログイン情報を追加・更新した際、MCP クライアント（Grok 等）から直接インデックスを再同期できるようになりました。
  - 既存の `credentials.json` からプロバイダ・対象フォルダ／Vault を自動判定し、パスワード平文を保存・返却せず同期件数と新規追加ホスト一覧のみ返します。

### 修正・改善
- **スマホリモート操作のタップ座標・フォーカス精度を大幅改善**
  - モバイル表示を `page.setViewportSize` から CDP **`Emulation.setDeviceMetricsOverride`**（`mobile: true`）へ切り替え、macOS Chrome の最小ウィンドウ幅 `500px` 制限による右側余白とクリック座標ズレを解消しました。
  - iOS ソフトキーボード開閉時の `resize` イベントによる不要なビューポート変更を抑止しました。
  - タップ位置の波紋表示、入力中フィールドの緑バッジ表示、パスワード欄フォーカス時のマスク表示＆👁切替、`Tab` キーボタン、クリック／入力後の即時フレーム再描画および WebSocket イベントの直列キュー処理を追加しました。

---

## v0.4.1 (2026-12-12)

### 改善
- **外部 LLM クライアント向けの誘導強化**
  - MCP の `initialize` レスポンスにサーバー全体の運用ガイド（`instructions`）を返すようにしました。
  - `browser_auto_login` / `handoff_to_human` のツール説明および Handoff 応答本文に `Next step for assistant:` を明記し、ワンタイム URL 発行後にポーリングせずユーザー返信を待つ流れが安定して伝わるようにしました。
  - 呼び出されたツール名のみ（引数・機密情報なし）を stderr へ記録する安全なログ出力を追加しました。

---

## v0.4.0 (2026-12-12)

### 新機能
- **ネイティブ共有ブラウザ Streamable HTTP モード（`--http-port`）**
  - `supergateway` を使わずに Bearer 認証付き Streamable HTTP MCP サーバー（`--http-port`, `--http-host`, `--http-path`, `--health-endpoint`, `--api-key`, `--api-key-file`）を直接起動できるようになりました。
  - すべての MCP セッションが単一の常駐ヘッドレスブラウザを共有するため、ツール呼び出しごとに `DELETE /mcp` で切断・再接続するクライアント（Grok 等）でも開いたタブ・Cookie・リモート Handoff 状態が維持されます。
- **自動ログイン後の `storageState` 自動永続化**
  - `browser_auto_login` 成功時にも `--storage-state` へ Cookie / `localStorage` を自動保存するようにしました。

---

## v0.3.2 (2026-12-12)

### 改善
- リモートスマホ接続時のモバイルビューポート自動最適化と **PC表示 / スマホ表示** 切替ボタンを追加しました。
- リモート UI に `notranslate` 属性を設定し、モバイルブラウザの自動翻訳干渉を防止しました。
- リモートモバイル操作のデモ GIF（`assets/demo-remote.gif`）とカバー画像（`assets/cover.jpg`）を更新しました。

---

## v0.3.1 (2026-12-12)

### 修正
- **ntfy 通知の非 ASCII タイトル対応**: 日本語やダッシュ（`—`）を含む `Title` ヘッダを RFC 2047 UTF-8 Base64 エンコードするように修正し、`ByteString` エラーを解消しました。
- 期限切れ・無効トークン時の 404 レスポンスを `text/html` で返すように修正しました（iOS ブラウザで `.txt` ファイルが誤ダウンロードされる問題を解消）。

---

## v0.3.0 (2026-12-12)

### 新機能
- **リモート／スマホ引き継ぎ（CDP Screencast Handoff）**
  - `--handoff-mode auto|local|remote`、`--remote-url`（Tailscale Serve 等）、`--remote-tunnel cloudflare`、`--remote-ttl`、`--notify-webhook`（ntfy / Discord / Slack / 汎用 JSON）を追加しました。
  - `auto` モードではローカル GUI とワンタイムリモート URL を同時起動し、先に操作された方を採用してもう一方を自動キャンセルする先着優先レースに対応しました。
  - 24 バイト乱数ワンタイムトークンと単一端末占有ロック（2 接続目は WebSocket `4001` 拒否）を実装しました。

---

## v0.2.0 (2026-12-11)

### 初回リリース
- `@playwright/mcp` をラップし、通常はヘッドレスで動作し必要時のみ表示ブラウザへ切り替える `handoff_to_human` を実装しました。
- Bitwarden / 1Password からパスワードをディスクへ保存せず都度取得する自動ログイン（`browser_auto_login`）および `sync-bitwarden` / `sync-1password` / `unlock-bitwarden` / `save-storage` CLI を実装しました。
- macOS ネイティブ通知・画面ロック検知・Bitwarden アンロックダイアログ（Keychain 連携）および最新 Chrome `User-Agent` 自動取得に対応しました。
