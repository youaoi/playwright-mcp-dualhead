/**
 * "What will be saved" confirmation, shared by the local and remote handoff.
 * Only the human's handoff screens receive these values.
 */

/** Ask the save function what it would do, and pin the save to that answer. */
export async function prepareSave({ saveFn, raw, offer, msg }) {
  const payload = {
    url: raw.url,
    title: raw.title,
    username: raw.username,
    password: raw.password,
    fields: raw.fields,
    existingItemId: offer.mode === 'overwrite' ? offer.existingItemId : null,
    candidateItemIds: offer.mode === 'overwrite' ? offer.candidateItemIds : [],
  };
  const planned = await saveFn({ ...payload, dryRun: true });
  return {
    payload: {
      ...payload,
      existingItemId: planned.targetId || null,
      candidateItemIds: [],
      requireTarget: Boolean(planned.targetId),
    },
    preview: describeSave(planned, payload, msg),
  };
}

export function describeSave(planned, payload, msg) {
  const rows = [
    { label: msg.previewAction, value: planned.action === 'updated' ? msg.previewUpdate : msg.previewCreate },
    { label: msg.previewName, value: planned.itemName },
    ...(planned.folder ? [{ label: msg.previewFolder, value: planned.folder }] : []),
    { label: 'URL', value: planned.uri },
    { label: msg.previewUser, value: planned.username || msg.previewNone },
    { label: msg.previewPassword, value: payload.password, secret: true },
    ...(planned.customFields ?? []).map((f) => ({ label: f.name, value: f.value, secret: f.secret })),
  ];
  return { rows, note: msg.previewNote };
}

/** Browser-side row renderer, embedded in both handoff UIs. */
export const PREVIEW_ROWS_SCRIPT = `function renderPreviewRows(container, rows, showLabel) {
  container.textContent = '';
  for (const row of rows) {
    const line = document.createElement('div');
    line.className = 'pv-row';
    const label = document.createElement('div');
    label.className = 'pv-label';
    label.textContent = row.label;
    const value = document.createElement('div');
    value.className = 'pv-value';
    const text = document.createElement('span');
    const masked = '\\u2022'.repeat(String(row.value).length);
    text.textContent = row.secret ? masked : row.value;
    value.appendChild(text);
    if (row.secret) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'pv-show';
      toggle.textContent = showLabel;
      toggle.addEventListener('click', () => {
        text.textContent = text.textContent === masked ? row.value : masked;
      });
      value.appendChild(toggle);
    }
    line.append(label, value);
    container.appendChild(line);
  }
}`;

export const PREVIEW_CSS = `
  .pv-row { display:flex; gap:10px; padding:8px 0; border-bottom:1px solid #334155; text-align:left; }
  .pv-label { flex:0 0 7.5em; color:#94a3b8; word-break:break-all; }
  .pv-value { flex:1; min-width:0; word-break:break-all; white-space:pre-wrap; }
  .pv-show { margin-left:8px; padding:1px 8px; border:1px solid #475569; border-radius:5px; background:none; color:#cbd5e1; cursor:pointer; }
  .pv-note { color:#94a3b8; font-size:12px; margin:10px 0; text-align:left; }
  .pv-actions { display:flex; gap:8px; justify-content:flex-end; margin-top:14px; flex-wrap:wrap; }
  .pv-actions button { border:none; border-radius:8px; padding:9px 14px; font-weight:600; cursor:pointer; }
  .pv-ok { background:#0284c7; color:#fff; }
  .pv-back { background:#334155; color:#f8fafc; }
`;

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * A standalone page for the separate local window. It calls
 * `window.__mcpPreviewChoice(true|false)`.
 */
export function renderSavePreviewHtml({ rows = [], note = '', error = '' }, msg) {
  const data = JSON.stringify(rows).replace(/</g, '\\u003c');
  return `<!doctype html><meta charset="utf-8"><title>${escapeHtml(msg.previewTitle)}</title>
<style>body{margin:0;padding:18px;background:#0f172a;color:#f8fafc;font:14px/1.5 -apple-system,BlinkMacSystemFont,sans-serif}h1{font-size:16px;margin:0 0 10px}${PREVIEW_CSS}</style>
<h1>${escapeHtml(msg.previewTitle)}</h1>
<div id="rows"></div>
<p class="pv-note">${escapeHtml(error ? msg.previewFailed(error) : note)}</p>
<div class="pv-actions">
  <button id="back" class="pv-back" type="button">${escapeHtml(msg.previewBack)}</button>
  ${error ? '' : `<button id="ok" class="pv-ok" type="button">${escapeHtml(msg.previewConfirm)}</button>`}
</div>
<script>
${PREVIEW_ROWS_SCRIPT}
renderPreviewRows(document.getElementById('rows'), ${data}, ${JSON.stringify(msg.previewShow)});
document.getElementById('back').addEventListener('click', () => window.__mcpPreviewChoice(false));
document.getElementById('ok')?.addEventListener('click', (event) => {
  event.target.disabled = true;
  window.__mcpPreviewChoice(true);
});
</script>`;
}
