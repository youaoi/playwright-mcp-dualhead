const MESSAGES = {
  en: {
    bannerPending: (reason) =>
      `${reason} — Click "Done & Close" or close this window when finished`,
    bannerDone: 'Action completed! You can close this window and return to chat.',
    buttonLabel: 'Done & Close',
    buttonSaving: 'Saving...',
    notifyNeedAction: (reason) => `Human action required (${reason}). Please complete it in the browser window.`,
    notifyDone: 'Action completed. Close the browser window to return to chat.',
    defaultHandoffReason: 'Manual action required',
    defaultLoginReason: 'Manual login',
    defaultChallengeReason: 'Verification challenge',
    defaultBwManualReason: 'Bitwarden locked (manual login chosen)',
    bwUnlockTitle: 'Bitwarden Unlock Required',
    bwUnlockPrompt: (itemName) =>
      `Bitwarden session is locked or expired.\nEnter your master password to log in with "${itemName}" (only the temporary session key is saved in macOS Keychain):`,
    bwStartupUnlockPrompt:
      'Bitwarden integration is enabled, but no active Bitwarden session was found.\nEnter your master password to unlock now (only the temporary session key is saved in macOS Keychain):',
    bwUnlockCancel: 'Cancel',
    bwUnlockLater: 'Later',
    bwUnlockManual: 'Manual Login',
    bwUnlockConfirm: 'Unlock',
    bwUnlockNotify: (itemName) =>
      `Bitwarden unlock required for "${itemName}". Enter master password in the dialog.`,
    bwStartupUnlockNotify:
      'MCP started with Bitwarden integration locked. Enter your master password in the dialog to unlock.',
    remoteTitle: 'Playwright MCP — Remote Handoff',
    remoteBannerPending: (reason) => `${reason} — Tap/type below, then click "Done & Close"`,
    remoteInputPlaceholder: 'Type or paste text / 2FA code...',
    remoteSendText: 'Send',
    remoteCompletedTitle: 'Handoff Completed',
    remoteCompletedBody: 'Session saved. You can close this tab and return to your chat.',
    remoteExpiredTitle: 'Session Expired',
    remoteExpiredBody: 'This one-time remote link has expired or was cancelled.',
    remoteBusyTitle: 'Already Claimed',
    remoteBusyBody: 'Another browser window already claimed this remote session.',
    remoteViewDesktop: 'PC View',
    remoteViewMobile: 'Mobile View',
    remoteFocusPrefix: 'Focused:',
    remoteInputFieldFallback: 'Input field',
    remoteTapFieldHint: 'Tap a field above, then type here...',
    saveBwCreateBtn: 'Save to Bitwarden & Done',
    saveBwOverwriteBtn: 'Overwrite Bitwarden & Done',
    saveBwSavingBtn: 'Saving to Bitwarden...',
    saveBwCreateHint: (host) => `Save login for ${host} to Bitwarden?`,
    saveBwOverwriteHint: (name) => `Existing Bitwarden item "${name}" will be overwritten`,
    saveBwSavedCreated: (host) => `Session & Bitwarden login saved for ${host}.`,
    saveBwSavedUpdated: (host) => `Session saved & Bitwarden login overwritten for ${host}.`,
    saveBwSaveFailed: (msg) => `Session saved, but Bitwarden save failed: ${msg}`,
  },
  ja: {
    bannerPending: (reason) =>
      `${reason} — 完了したら「完了して閉じる」を押すかウィンドウを閉じてください`,
    bannerDone: '操作完了を検知しました！このウィンドウを閉じてチャットへ戻ってください',
    buttonLabel: '完了して閉じる',
    buttonSaving: '保存中...',
    notifyNeedAction: (reason) => `人の操作が必要です（${reason}）。開いたブラウザで対応してください。`,
    notifyDone: '操作完了を検知しました。ブラウザウィンドウを閉じてチャットへ戻ってください。',
    defaultHandoffReason: '手動操作・認証の対応',
    defaultLoginReason: '手動ログイン',
    defaultChallengeReason: '認証チャレンジの対応',
    defaultBwManualReason: 'Bitwarden 未解錠のため手動ログイン',
    bwUnlockTitle: 'Bitwarden のアンロックが必要です',
    bwUnlockPrompt: (itemName) =>
      `Bitwarden のセッションがロックされているか期限切れです。\n「${itemName}」でログインするためマスターパスワードを入力してください（一時セッションキーのみ Keychain に保存します）:`,
    bwStartupUnlockPrompt:
      'Bitwarden 連携が有効ですが、有効なセッションが見つかりません。\n今すぐアンロックする場合はマスターパスワードを入力してください（一時セッションキーのみ Keychain に保存します）:',
    bwUnlockCancel: 'キャンセル',
    bwUnlockLater: '後で',
    bwUnlockManual: '手動ログイン',
    bwUnlockConfirm: 'アンロック',
    bwUnlockNotify: (itemName) =>
      `「${itemName}」の自動ログインのため Bitwarden のマスターパスワード入力が必要です。`,
    bwStartupUnlockNotify:
      'Bitwarden 連携がロック状態で MCP が起動しました。ダイアログからアンロックできます。',
    remoteTitle: 'Playwright MCP — リモート操作',
    remoteBannerPending: (reason) => `${reason} — 操作後に「完了して閉じる」を押してください`,
    remoteInputPlaceholder: 'テキスト / 2FA コードを入力または貼付...',
    remoteSendText: '送信',
    remoteCompletedTitle: '操作が完了しました',
    remoteCompletedBody: 'セッションを保存しました。このタブを閉じてチャットへ戻ってください。',
    remoteExpiredTitle: 'セッション期限切れ',
    remoteExpiredBody: 'このワンタイムリンクは期限切れまたはキャンセルされました。',
    remoteBusyTitle: '他の端末で操作中です',
    remoteBusyBody: 'すでに別のブラウザがこのリモートセッションに接続しています。',
    remoteViewDesktop: 'PC表示',
    remoteViewMobile: 'スマホ表示',
    remoteFocusPrefix: '入力中:',
    remoteInputFieldFallback: '入力欄',
    remoteTapFieldHint: '上の入力欄をタップしてからここで入力...',
    saveBwCreateBtn: 'Bitwardenに保存して完了',
    saveBwOverwriteBtn: 'Bitwardenを上書きして完了',
    saveBwSavingBtn: 'Bitwarden保存中...',
    saveBwCreateHint: (host) => `${host} のログイン情報を Bitwarden に保存しますか？`,
    saveBwOverwriteHint: (name) => `既存の Bitwarden 項目「${name}」を上書きします`,
    saveBwSavedCreated: (host) => `セッションと ${host} のログイン情報を Bitwarden に保存しました。`,
    saveBwSavedUpdated: (host) => `セッションを保存し、${host} の Bitwarden 項目を上書き更新しました。`,
    saveBwSaveFailed: (msg) => `セッションは保存しましたが、Bitwarden への保存に失敗しました: ${msg}`,
  },
};

export function resolveLang(explicitLang) {
  const raw = (explicitLang || process.env.PLAYWRIGHT_DUALHEAD_LANG || '').trim().toLowerCase();
  if (raw === 'ja' || raw === 'en') return raw;
  const locale = (process.env.LC_ALL || process.env.LANG || '').toLowerCase();
  return locale.startsWith('ja') ? 'ja' : 'en';
}

export function getMessages(lang) {
  return MESSAGES[lang === 'ja' ? 'ja' : 'en'];
}
