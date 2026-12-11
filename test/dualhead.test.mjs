import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import dotenv from 'dotenv';
import {
  findMatchingEntries,
  isAllowedLoginUrl,
  performAutoLogin,
  selectBitwardenEntry,
  selectCredentialEntry,
} from '../src/auto-login.mjs';
import {
  clampWaitTimeoutSeconds,
  isLikelyLoginPath,
  mergeStorageStates,
  parseIoConsoleLocked,
} from '../src/handoff.mjs';
import { buildOnePasswordIndexEntries } from '../src/providers/1password.mjs';
import {
  buildBitwardenIndexEntries,
  ensureBitwardenSessionOnStartup,
  entryNeedsBitwardenUnlock,
  parseMacUnlockDialogOutput,
} from '../src/providers/bitwarden.mjs';
import { resolveEntryPassword, resolveEntryUsername } from '../src/providers/index.mjs';
import {
  mergeEntriesByProvider,
  parseJsonObjects,
  saveCredentialIndex,
} from '../src/providers/shared.mjs';
import {
  buildSecretsFromItems,
  extractHostsFromUris,
  formatDotenvValue,
  normalizeEnvIdentifier,
} from '../src/sync-bitwarden.mjs';

test('normalizeEnvIdentifier handles spaces, punctuation, leading digits, and non-ASCII', () => {
  assert.equal(normalizeEnvIdentifier('Example Site'), 'EXAMPLE_SITE');
  assert.equal(normalizeEnvIdentifier('GitHub - Work'), 'GITHUB_WORK');
  assert.equal(normalizeEnvIdentifier('1Password'), 'ITEM_1PASSWORD');
  assert.equal(normalizeEnvIdentifier('テスト', 'ITEM_1'), 'ITEM_1');
});

test('extractHostsFromUris ignores non-http schemes and normalizes hosts', () => {
  assert.deepEqual(
    extractHostsFromUris([
      { uri: 'https://GitHub.com/login' },
      { uri: 'app.example.co.jp' },
      { href: 'https://Portal.Example.org/auth' },
      { uri: 'androidapp://com.example.app' },
    ]),
    ['github.com', 'app.example.co.jp', 'portal.example.org'],
  );
});

test('formatDotenvValue round-trips special characters through dotenv.parse', () => {
  const samples = [
    'simple123',
    'p@ss#word$with spaces',
    `has'single"double\\slash`,
    'has`backtick\'and"double',
    'line1\nline2',
  ];
  for (const sample of samples) {
    const line = `VAL=${formatDotenvValue(sample)}`;
    const parsed = dotenv.parse(line);
    assert.equal(parsed.VAL, sample);
  }
});

test('buildBitwardenIndexEntries and buildOnePasswordIndexEntries emit metadata without passwords', () => {
  const bwEntries = buildBitwardenIndexEntries([
    {
      id: 'bw-uuid-1',
      type: 1,
      name: 'Work GitHub',
      revisionDate: '2026-12-01T00:00:00.000Z',
      login: {
        username: 'bob',
        password: 'super-secret-bw-password',
        uris: [{ uri: 'https://github.com/login' }],
      },
      fields: [{ type: 0, name: 'MCP_KEY', value: 'WORK_GH' }],
    },
  ]);

  assert.equal(bwEntries.length, 1);
  assert.equal(bwEntries[0].provider, 'bitwarden');
  assert.equal(bwEntries[0].itemId, 'bw-uuid-1');
  assert.equal(bwEntries[0].secretPrefix, 'WORK_GH');
  assert.equal(bwEntries[0].idAlias, 'WORK_GH');
  assert.equal(bwEntries[0].hasPassword, true);
  assert.equal('password' in bwEntries[0], false);

  const opRaw = [
    JSON.stringify({
      id: 'op-uuid-1',
      title: 'Wantedly',
      category: 'LOGIN',
      vault: { id: 'v1', name: 'For Playwright MCP' },
      created_at: '2026-10-25T12:00:00Z',
      updated_at: '2026-12-11T09:00:00Z',
      urls: [{ href: 'https://accounts.wantedly.com/login', primary: true }],
      fields: [
        { id: 'username', type: 'STRING', purpose: 'USERNAME', label: 'username', value: 'alice@example.com' },
        { id: 'password', type: 'CONCEALED', purpose: 'PASSWORD', label: 'パスワード' },
        { id: 'custom1', type: 'STRING', label: 'MCP_KEY', value: 'MAIN_W' },
      ],
    }),
    JSON.stringify({
      id: 'op-note-ignored',
      title: 'Note',
      category: 'SECURE_NOTE',
      fields: [],
    }),
  ].join('\n');

  const parsedOp = parseJsonObjects(opRaw);
  assert.equal(parsedOp.length, 2);

  const opEntries = buildOnePasswordIndexEntries(parsedOp);
  assert.equal(opEntries.length, 1);
  assert.deepEqual(opEntries[0], {
    provider: '1password',
    itemId: 'op-uuid-1',
    vault: 'v1',
    vaultName: 'For Playwright MCP',
    secretPrefix: 'MAIN_W',
    idAlias: 'MAIN_W',
    name: 'Wantedly',
    hosts: ['accounts.wantedly.com'],
    username: 'alice@example.com',
    hasPassword: true,
    revisionDate: '2026-12-11T09:00:00Z',
    creationDate: '2026-10-25T12:00:00Z',
  });
  assert.equal('password' in opEntries[0], false);
});

test('mergeEntriesByProvider and saveCredentialIndex keep Bitwarden and 1Password entries together without passwords', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dualhead-test-'));
  const credFile = path.join(tmpDir, 'credentials.json');
  try {
    saveCredentialIndex({
      jsonOutPath: credFile,
      provider: 'bitwarden',
      entries: [{ provider: 'bitwarden', itemId: 'bw-1', name: 'GitHub', hosts: ['github.com'], username: 'b' }],
    });
    saveCredentialIndex({
      jsonOutPath: credFile,
      provider: '1password',
      entries: [{ provider: '1password', itemId: 'op-1', name: 'Wantedly', hosts: ['wantedly.com'], username: 'o' }],
    });
    const merged = saveCredentialIndex({
      jsonOutPath: credFile,
      provider: 'bitwarden',
      entries: [{ provider: 'bitwarden', itemId: 'bw-2', name: 'GitLab', hosts: ['gitlab.com'], username: 'b2' }],
    });

    assert.equal(merged.length, 2);
    assert.deepEqual(
      merged.map((e) => e.itemId).sort(),
      ['bw-2', 'op-1'],
    );
    const stat = fs.statSync(credFile);
    assert.equal(stat.mode & 0o777, 0o600);
    assert.deepEqual(
      mergeEntriesByProvider('not-json', 'bitwarden', [{ provider: 'bitwarden', itemId: 'x' }]),
      [{ provider: 'bitwarden', itemId: 'x' }],
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('legacy buildSecretsFromItems still extracts env secrets and host-indexed entries', () => {
  const items = [
    {
      id: 'bw-1',
      type: 1,
      name: '日本語タイトル',
      revisionDate: '2026-12-01T00:00:00.000Z',
      login: {
        username: 'alice@example.com',
        password: 'pw#1$2"3',
        uris: [{ uri: 'https://www.example.com/login' }],
      },
      fields: [
        { type: 0, name: 'Workspace ID', value: 'ws-42' },
        { type: 1, name: 'API Token', value: 'tok_abc' },
      ],
    },
    {
      id: 'bw-2',
      type: 1,
      name: 'Work GitHub',
      creationDate: '2026-10-01T00:00:00.000Z',
      login: {
        username: 'bob',
        password: 'pw2',
        uris: [{ uri: 'https://github.com' }],
      },
      fields: [{ type: 0, name: 'MCP_KEY', value: 'WORK_GH' }],
    },
  ];

  const { keys, content, autoLoginEntries } = buildSecretsFromItems(items);
  assert.deepEqual(keys, [
    'EXAMPLE_COM_USER',
    'EXAMPLE_COM_PASS',
    'EXAMPLE_COM_WORKSPACE_ID',
    'EXAMPLE_COM_API_TOKEN',
    'WORK_GH_USER',
    'WORK_GH_PASS',
  ]);
  assert.equal(dotenv.parse(content).EXAMPLE_COM_PASS, 'pw#1$2"3');
  assert.equal(autoLoginEntries[0].revisionDate, '2026-12-01T00:00:00.000Z');
  assert.equal(autoLoginEntries[1].idAlias, 'WORK_GH');
});

test('host matching and newest/oldest/id selection behave as expected', () => {
  const entries = [
    {
      provider: '1password',
      itemId: 'op-1',
      idAlias: 'main',
      name: 'Example Main',
      hosts: ['auth.example.com'],
      username: 'alice.main@example.com',
      revisionDate: '2026-10-25T12:00:00.000Z',
    },
    {
      provider: 'bitwarden',
      itemId: 'bw-2',
      idAlias: 'work',
      name: 'Example Work',
      hosts: ['auth.example.com'],
      username: 'work@company.jp',
      revisionDate: '2026-12-11T09:00:00.000Z',
    },
    {
      provider: 'bitwarden',
      itemId: 'bw-bad',
      idAlias: null,
      name: 'BroadReject',
      hosts: ['co.jp'],
      username: 'bad',
    },
  ];

  assert.equal(isAllowedLoginUrl('http://example.com/login'), false);
  assert.equal(isAllowedLoginUrl('https://example.com/login'), true);
  assert.equal(isAllowedLoginUrl('http://127.0.0.1:9000/login'), true);
  assert.equal(findMatchingEntries(entries, 'https://shop.co.jp/login').length, 0);

  assert.equal(selectCredentialEntry(entries, 'https://auth.example.com/login').entry.username, 'work@company.jp');
  assert.equal(
    selectBitwardenEntry(entries, 'https://auth.example.com/login', undefined, 'oldest').entry.username,
    'alice.main@example.com',
  );
  assert.equal(
    selectCredentialEntry(entries, 'https://auth.example.com/login', 'alice.main').entry.idAlias,
    'main',
  );
  assert.equal(selectCredentialEntry(entries, 'https://unknown.example.com/login').reason, 'no_credentials');
  assert.equal(selectCredentialEntry(entries, 'https://auth.example.com/login', 'missing').reason, 'bad_id');
});

test('performAutoLogin resolves password lazily only when submitting password step', async () => {
  let resolveCalls = 0;
  const filledValues = [];

  const mockPage = {
    url: () => 'https://example.com/login',
    evaluate: async (fn) => {
      const src = fn.toString();
      if (src.includes('recaptcha')) return false;
      return {
        mode: 'password_step',
        token: 'tok1',
        hasUserField: true,
        hasSubmitButton: true,
      };
    },
    locator: (selector) => ({
      inputValue: async () => '',
      fill: async (val) => {
        filledValues.push({ selector, val });
      },
      click: async () => {},
      press: async () => {},
    }),
    waitForLoadState: async () => {},
  };

  const entry = {
    provider: '1password',
    itemId: 'op-99',
    name: 'Example',
    username: 'alice@example.com',
  };

  const result = await performAutoLogin(mockPage, entry, {
    resolvePassword: async (item) => {
      resolveCalls += 1;
      assert.equal(item.itemId, 'op-99');
      return 'ephemeral-pass';
    },
  });

  assert.equal(result.ok, true);
  assert.equal(resolveCalls, 1);
  assert.deepEqual(filledValues, [
    { selector: '[data-mcp-autologin-user="tok1"]', val: 'alice@example.com' },
    { selector: '[data-mcp-autologin-pw="tok1"]', val: 'ephemeral-pass' },
  ]);

  // Should NOT call resolvePassword if challenge is present
  let challengeResolveCalls = 0;
  const challengePage = {
    url: () => 'https://example.com/login',
    evaluate: async () => true,
  };
  const challengeRes = await performAutoLogin(challengePage, entry, {
    resolvePassword: async () => {
      challengeResolveCalls += 1;
      return 'should-not-run';
    },
  });
  assert.equal(challengeRes.reason, 'challenge');
  assert.equal(challengeResolveCalls, 0);
});

test('resolveEntryPassword and resolveEntryUsername prefer secrets.env values when present and reload updates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dualhead-secrets-'));
  const secretsFile = path.join(tmpDir, 'secrets.env');
  try {
    fs.writeFileSync(
      secretsFile,
      [
        "AUTH_EXAMPLE_COM_USER='env-user@example.com'",
        "AUTH_EXAMPLE_COM_PASS='from-secrets-env'",
      ].join('\n'),
    );

    const entryWithHost = {
      provider: '1password',
      itemId: 'op-does-not-need-cli',
      name: 'Example',
      hosts: ['auth.example.com'],
      username: '',
    };

    // Uses password & username from secrets.env without invoking `op`
    assert.equal(await resolveEntryPassword(entryWithHost, { secretsPath: secretsFile }), 'from-secrets-env');
    assert.equal(resolveEntryUsername(entryWithHost, { secretsPath: secretsFile }), 'env-user@example.com');

    // Secret prefix / alias / explicit secretKey also work and hot-reload on file modification
    fs.writeFileSync(
      secretsFile,
      [
        "CUSTOM_SECRET_KEY='explicit-key-pass'",
        "WORK_GH_PASS='alias-pass'",
      ].join('\n'),
    );
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(secretsFile, future, future);

    assert.equal(
      await resolveEntryPassword(
        { name: 'GitHub', hosts: ['github.com'], idAlias: 'WORK_GH' },
        { secretsPath: secretsFile },
      ),
      'alias-pass',
    );
    assert.equal(
      await resolveEntryPassword(
        { name: 'Explicit', hosts: ['explicit.example.com'], secretKey: 'CUSTOM_SECRET_KEY' },
        { secretsPath: secretsFile },
      ),
      'explicit-key-pass',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('parseMacUnlockDialogOutput and MANUAL_HANDOFF fallback handle special passwords cleanly', async () => {
  assert.deepEqual(parseMacUnlockDialogOutput('TIMEOUT\n'), { action: 'timeout' });
  assert.deepEqual(parseMacUnlockDialogOutput('HANDOFF\n'), { action: 'handoff' });
  assert.deepEqual(parseMacUnlockDialogOutput('UNLOCK\np@ss"word,with\\chars:1\n'), {
    action: 'unlock',
    password: 'p@ss"word,with\\chars:1',
  });
  assert.deepEqual(parseMacUnlockDialogOutput(''), { action: 'cancel' });

  const mockPage = {
    url: () => 'https://example.com/login',
    evaluate: async (fn) => {
      if (fn.toString().includes('recaptcha')) return false;
      return { mode: 'password_step', token: 't2', hasUserField: true, hasSubmitButton: true };
    },
    locator: () => ({
      inputValue: async () => '',
      fill: async () => {},
    }),
  };

  const manualRes = await performAutoLogin(
    mockPage,
    { name: 'Site', username: 'u' },
    {
      resolvePassword: async () => {
        throw Object.assign(new Error('manual handoff chosen'), { code: 'MANUAL_HANDOFF' });
      },
    },
  );
  assert.equal(manualRes.ok, false);
  assert.equal(manualRes.reason, 'manual_handoff');
});

test('entryNeedsBitwardenUnlock and ensureBitwardenSessionOnStartup skip prompt when not needed', async () => {
  assert.equal(entryNeedsBitwardenUnlock({ provider: '1password', itemId: 'op-1' }), false);
  assert.equal(entryNeedsBitwardenUnlock({ provider: 'bitwarden', itemId: 'bw-1', password: 'raw' }), false);
  assert.equal(
    entryNeedsBitwardenUnlock(
      { provider: 'bitwarden', itemId: 'bw-1', secretPrefix: 'GITHUB_COM', hosts: ['github.com'] },
      { GITHUB_COM_PASS: 'saved-in-env' },
    ),
    false,
  );
  assert.equal(
    entryNeedsBitwardenUnlock({ provider: 'bitwarden', itemId: 'bw-1', hosts: ['github.com'] }, {}),
    true,
  );

  const resNotNeeded = await ensureBitwardenSessionOnStartup({
    entries: [{ provider: '1password', itemId: 'op-1' }],
  });
  if (process.platform === 'darwin') {
    assert.equal(resNotNeeded.status, 'not_needed');
  } else {
    assert.equal(resNotNeeded.status, 'unsupported_platform');
  }
});

test('mergeStorageStates, parseIoConsoleLocked, and clampWaitTimeoutSeconds', () => {
  const merged = mergeStorageStates(
    { cookies: [{ name: 'a', value: '1', domain: 'one.com', path: '/' }], origins: [] },
    { cookies: [{ name: 'b', value: '2', domain: 'two.com', path: '/' }], origins: [] },
  );
  assert.equal(merged.cookies.length, 2);
  assert.equal(isLikelyLoginPath('https://accounts.wantedly.com/login'), true);
  assert.equal(isLikelyLoginPath('https://www.wantedly.com/projects'), false);
  assert.equal(parseIoConsoleLocked('<key>IOConsoleLocked</key>\n\t<true/>'), true);
  assert.equal(parseIoConsoleLocked('<key>IOConsoleLocked</key>\n\t<false/>'), false);
  assert.equal(clampWaitTimeoutSeconds(undefined), 20);
  assert.equal(clampWaitTimeoutSeconds(2), 5);
  assert.equal(clampWaitTimeoutSeconds(120), 45);
});
