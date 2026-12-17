import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import {
  DASHBOARD_API_KEYS_URL,
  DASHBOARD_ORIGIN,
  DASHBOARD_PAYMENTS_URL,
  DASHBOARD_WEBHOOKS_URL,
  dashboardApiKeysGuidance,
  dashboardHandoffGuidance,
  dashboardPaymentDestination,
  dashboardPaymentGuidance,
  dashboardSelectionNote,
  dashboardWebhooksGuidance,
  isAllowedDashboardUrl,
  openDashboardUrl,
  safeDashboardPaymentId,
  safeDashboardResourceId,
} from '../src/dashboard.ts';

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'wizard-dashboard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitForFile(path: string, timeoutMs = 3_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = readFileSync(path, 'utf8');
      if (content.length > 0) return content;
    }
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${path}`);
}

test('verified Dashboard destination constants point to exact routes', () => {
  assert.equal(DASHBOARD_ORIGIN, 'https://dashboard.straddle.com');
  assert.equal(DASHBOARD_API_KEYS_URL, 'https://dashboard.straddle.com/api-keys');
  assert.equal(DASHBOARD_WEBHOOKS_URL, 'https://dashboard.straddle.com/webhooks');
  assert.equal(DASHBOARD_PAYMENTS_URL, 'https://dashboard.straddle.com/payments');
});

test('safeDashboardResourceId accepts opaque IDs and trims spaces', () => {
  assert.equal(safeDashboardResourceId('chg_abc123'), 'chg_abc123');
  assert.equal(safeDashboardResourceId('  payout-9_Z  '), 'payout-9_Z');
  assert.equal(safeDashboardResourceId('550e8400-e29b-41d4-a716-446655440000'), '550e8400-e29b-41d4-a716-446655440000');
  assert.equal(safeDashboardResourceId('a'.repeat(64)), 'a'.repeat(64));
  assert.equal(safeDashboardResourceId('1234567'), '1234567');
});

test('safeDashboardResourceId rejects secrets, PII, traversal, injection, sentinel, oversized, and control inputs', () => {
  const rejected = [
    null,
    undefined,
    '',
    '   ',
    'none',
    'NONE',
    'None',
    'sk_test_123',
    'SK_LIVE_abc',
    'pk_live_123',
    'rk_test_123',
    'whsec_abc',
    'paykey_123',
    'bearer_tok',
    'user@example.com',
    '12345678',
    '123456789',
    '123-45-6789',
    '--help',
    '415-555-0199',
    '../api-keys',
    'chg_1/extra',
    'chg_1\\extra',
    'chg_1?a=b',
    'chg_1#x',
    'chg%2F1',
    'chg 1',
    'chg_1\n',
    '\rchg_1',
    'chg_1\t',
    'chg_1\u0000',
    'chg_1\u001b',
    'a'.repeat(65),
  ];
  for (const input of rejected) {
    assert.equal(safeDashboardResourceId(input), null, `expected null for ${JSON.stringify(input)}`);
  }
});

test('safeDashboardPaymentId accepts only canonical UUIDs and rejects names, tokens, and synthetic non-UUID IDs', () => {
  const chargeUuid = '550e8400-e29b-41d4-a716-446655440000';
  const payoutUuid = '6BA7B810-9DAD-11D1-80B4-00C04FD430C8';
  assert.equal(safeDashboardPaymentId(chargeUuid), chargeUuid);
  assert.equal(safeDashboardPaymentId(`  ${payoutUuid}  `), payoutUuid);

  const rejected = [
    null,
    undefined,
    '',
    '   ',
    'Alice-Smith',
    'John_Doe',
    'eyJhbGciOiJIUzI1NiJ9',
    'ghp_1234567890abcdef',
    'chg_abc',
    'payout_abc',
    'none',
    'sk_test_123',
    'whsec_abc',
    'paykey_123',
    'user@example.com',
    '12345678',
    '123-45-6789',
    '../api-keys',
    `${chargeUuid}\n`,
    `${chargeUuid}?a=b`,
    `${chargeUuid}#x`,
    '550e8400e29b41d4a716446655440000',
    '550e8400-e29b-41d4-a716-44665544000g',
  ];
  for (const input of rejected) {
    assert.equal(safeDashboardPaymentId(input), null, `expected null for ${JSON.stringify(input)}`);
  }
});

test('dashboardPaymentDestination returns direct charge/payout links only for canonical UUIDs and falls back to /payments otherwise', () => {
  const chargeUuid = '550e8400-e29b-41d4-a716-446655440000';
  const payoutUuid = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
  assert.deepEqual(dashboardPaymentDestination('charge', chargeUuid), {
    url: `https://dashboard.straddle.com/charges/${chargeUuid}`,
    direct: true,
  });
  assert.deepEqual(dashboardPaymentDestination('payout', `  ${payoutUuid}  `), {
    url: `https://dashboard.straddle.com/payouts/${payoutUuid}`,
    direct: true,
  });

  const fallbacks: Array<[Parameters<typeof dashboardPaymentDestination>[0], Parameters<typeof dashboardPaymentDestination>[1]]> = [
    [undefined, chargeUuid],
    ['charge', undefined],
    ['charge', null],
    ['charge', 'none'],
    ['charge', 'Alice-Smith'],
    ['payout', 'John_Doe'],
    ['charge', 'eyJhbGciOiJIUzI1NiJ9'],
    ['payout', 'ghp_1234567890abcdef'],
    ['charge', 'chg_abc'],
    ['payout', 'payout_abc'],
    ['charge', 'sk_test_123'],
    ['payout', 'whsec_abc'],
    ['charge', 'paykey_123'],
    ['charge', 'user@example.com'],
    ['charge', '12345678'],
    ['charge', '123-45-6789'],
    ['charge', '../api-keys'],
    ['charge', `${chargeUuid}?a=b`],
    ['charge', `${chargeUuid}#x`],
    ['charge', 'chg%2F1'],
  ];
  for (const [kind, id] of fallbacks) {
    assert.deepEqual(dashboardPaymentDestination(kind, id), {
      url: DASHBOARD_PAYMENTS_URL,
      direct: false,
    }, `expected /payments fallback for (${String(kind)}, ${JSON.stringify(id)})`);
  }
});

test('dashboardSelectionNote keeps Sandbox free of Production and only interpolates safe account IDs', () => {
  const sandbox = dashboardSelectionNote('sandbox');
  assert.match(sandbox, /Sandbox/);
  assert.match(sandbox, /account/i);
  assert.doesNotMatch(sandbox, /Production/i);

  const sandboxAccount = dashboardSelectionNote('sandbox', 'tenantA');
  assert.match(sandboxAccount, /Sandbox/);
  assert.match(sandboxAccount, /account tenantA/);
  assert.doesNotMatch(sandboxAccount, /Production/i);

  const prod = dashboardSelectionNote('production', 'acc_live_1');
  assert.match(prod, /Production/);
  assert.match(prod, /account acc_live_1/);

  const selected = dashboardSelectionNote('selected');
  assert.match(selected, /Sandbox/);
  assert.match(selected, /Production/);
  assert.match(selected, /account/i);

  for (const hostile of ['sk_test_123', 'whsec_abc', 'paykey_123', 'user@example.com', '12345678', '123-45-6789', '../api-keys', 'none']) {
    const note = dashboardSelectionNote('sandbox', hostile);
    assert.ok(!note.includes(hostile), `hostile account leaked: ${hostile}`);
    assert.doesNotMatch(note, /Production/i);
  }
});

test('dashboardApiKeysGuidance, dashboardWebhooksGuidance, and dashboardPaymentGuidance include verified URLs, selection, and remaining nav', () => {
  const apiKeys = dashboardApiKeysGuidance('sandbox', 'acc_1');
  assert.ok(apiKeys.includes(DASHBOARD_API_KEYS_URL));
  assert.match(apiKeys, /Sandbox/);
  assert.match(apiKeys, /account acc_1/);
  assert.doesNotMatch(apiKeys, /Production/i);

  const configure = dashboardWebhooksGuidance('sandbox', 'configure');
  assert.ok(configure.startsWith(DASHBOARD_WEBHOOKS_URL));
  assert.match(configure, /Sandbox/);
  assert.match(configure, /whsec_/);
  assert.match(configure, /polling/i);
  assert.match(configure, /replay/i);
  assert.doesNotMatch(configure, /Production/i);

  const secret = dashboardWebhooksGuidance('production', 'signing-secret', 'acc_2');
  assert.ok(secret.startsWith(DASHBOARD_WEBHOOKS_URL));
  assert.match(secret, /Production/);
  assert.match(secret, /account acc_2/);
  assert.match(secret, /whsec_/);

  const polling = dashboardWebhooksGuidance('sandbox', 'polling');
  assert.ok(polling.startsWith(DASHBOARD_WEBHOOKS_URL));
  assert.match(polling, /polling URL and token/i);

  const replay = dashboardWebhooksGuidance('selected', 'replay');
  assert.ok(replay.startsWith(DASHBOARD_WEBHOOKS_URL));
  assert.match(replay, /replay/i);

  const chargeUuid = '550e8400-e29b-41d4-a716-446655440000';
  const directPayment = dashboardPaymentGuidance({ environment: 'sandbox', kind: 'charge', id: chargeUuid, accountId: 'acc_1' });
  assert.equal(directPayment.url, `https://dashboard.straddle.com/charges/${chargeUuid}`);
  assert.equal(directPayment.direct, true);
  assert.ok(directPayment.line.includes(directPayment.url));
  assert.ok(directPayment.line.includes(directPayment.note));
  assert.doesNotMatch(directPayment.line, /Production/i);

  const fallbackPayment = dashboardPaymentGuidance({ environment: 'sandbox', kind: 'charge', id: 'sk_test_123' });
  assert.equal(fallbackPayment.url, DASHBOARD_PAYMENTS_URL);
  assert.equal(fallbackPayment.direct, false);
  assert.match(fallbackPayment.note, /Payments list/i);
  assert.ok(!fallbackPayment.line.includes('sk_test_123'));
  assert.doesNotMatch(fallbackPayment.line, /Production/i);
});

test('dashboardHandoffGuidance enforces CLI/MCP first, verified links, selection, no secrets in URLs, and opt-in browser opening', () => {
  const sandbox = dashboardHandoffGuidance('sandbox');
  assert.match(sandbox, /Straddle CLI.*MCP/i);
  assert.ok(sandbox.includes(DASHBOARD_API_KEYS_URL));
  assert.ok(sandbox.includes(DASHBOARD_WEBHOOKS_URL));
  assert.ok(sandbox.includes(DASHBOARD_PAYMENTS_URL));
  assert.match(sandbox, /\/charges\/<id>.*\/payouts\/<id>.*`<id>` is a canonical UUID/);
  assert.match(sandbox, /Sandbox/);
  assert.doesNotMatch(sandbox, /Production/i);
  assert.match(sandbox, /never open a browser automatically/i);
  assert.match(sandbox, /Never include API keys, tokens, secrets, or personal data/i);

  const selected = dashboardHandoffGuidance();
  assert.match(selected, /Sandbox or Production/);

  const allGuidance = [
    dashboardSelectionNote('sandbox'),
    dashboardSelectionNote('production'),
    dashboardSelectionNote('selected'),
    dashboardApiKeysGuidance('sandbox'),
    dashboardWebhooksGuidance('sandbox', 'configure'),
    dashboardWebhooksGuidance('sandbox', 'signing-secret'),
    dashboardWebhooksGuidance('sandbox', 'polling'),
    dashboardWebhooksGuidance('sandbox', 'replay'),
    dashboardPaymentGuidance({ environment: 'sandbox', kind: 'charge', id: '550e8400-e29b-41d4-a716-446655440000' }).line,
    dashboardPaymentGuidance({ environment: 'sandbox' }).line,
    sandbox,
    selected,
  ].join('\n');
  assert.doesNotMatch(allGuidance, /\b(destination|destinations|isolated|disposable|worktree)\b/i);
});

test('isAllowedDashboardUrl allows only exact verified routes with canonical UUID payment IDs', () => {
  const chargeUuid = '550e8400-e29b-41d4-a716-446655440000';
  const payoutUuid = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
  const allowed = [
    DASHBOARD_API_KEYS_URL,
    DASHBOARD_WEBHOOKS_URL,
    DASHBOARD_PAYMENTS_URL,
    `https://dashboard.straddle.com/charges/${chargeUuid}`,
    `https://dashboard.straddle.com/payouts/${payoutUuid}`,
  ];
  for (const url of allowed) {
    assert.equal(isAllowedDashboardUrl(url), true, `expected allowed: ${url}`);
  }

  const disallowed = [
    '',
    'https://dashboard.straddle.com',
    'https://dashboard.straddle.com/',
    'http://dashboard.straddle.com/api-keys',
    'https://evil.example/api-keys',
    'https://dashboard.straddle.com.evil.example/api-keys',
    'https://user:pass@dashboard.straddle.com/api-keys',
    'https://dashboard.straddle.com:443/api-keys',
    'https://dashboard.straddle.com:8443/api-keys',
    'https://dashboard.straddle.com/api-keys?key=sk_test_1',
    'https://dashboard.straddle.com/api-keys?',
    'https://dashboard.straddle.com/api-keys#section',
    'https://dashboard.straddle.com/api-keys#',
    'https://dashboard.straddle.com/api-keys/',
    `https://dashboard.straddle.com/payments/${chargeUuid}`,
    'https://dashboard.straddle.com/charges/../api-keys',
    `https://dashboard.straddle.com/charges/${chargeUuid}/refund`,
    'https://dashboard.straddle.com/charges/Alice-Smith',
    'https://dashboard.straddle.com/payouts/John_Doe',
    'https://dashboard.straddle.com/charges/eyJhbGciOiJIUzI1NiJ9',
    'https://dashboard.straddle.com/payouts/ghp_1234567890abcdef',
    'https://dashboard.straddle.com/charges/chg_abc',
    'https://dashboard.straddle.com/payouts/payout_abc',
    'https://dashboard.straddle.com/charges/none',
    'https://dashboard.straddle.com/charges/sk_test_123',
    'https://dashboard.straddle.com/charges/whsec_abc',
    'https://dashboard.straddle.com/charges/paykey_123',
    'https://dashboard.straddle.com/charges/user@example.com',
    'https://dashboard.straddle.com/charges/12345678',
    'https://dashboard.straddle.com/charges/123-45-6789',
    `https://dashboard.straddle.com/charges/${chargeUuid}?a=b`,
    `https://dashboard.straddle.com/charges/${chargeUuid}#x`,
    'https://dashboard.straddle.com/charges/chg%2F1',
    'https://dashboard.straddle.com/api-keys\n',
    ' https://dashboard.straddle.com/api-keys',
    'javascript:alert(1)',
  ];
  for (const url of disallowed) {
    assert.equal(isAllowedDashboardUrl(url), false, `expected rejected: ${url}`);
  }
});

test('openDashboardUrl rejects disallowed URLs without spawning and launches verified URLs per platform', async t => {
  const dir = makeTempDir(t);
  const marker = join(dir, 'invoked.txt');

  if (process.platform !== 'win32') {
    for (const [name, platform, script] of [
      ['xdg-open', 'linux', `#!/bin/sh\nprintf '%s' "$1" > "${marker}"\n`],
      ['open', 'darwin', `#!/bin/sh\nprintf '%s' "$1" > "${marker}"\n`],
      ['powershell.exe', 'win32', `#!/bin/sh\nprintf '%s|%s' "$*" "$STRADDLE_WIZARD_URL" > "${marker}"\n`],
    ] as const) {
      const bin = join(dir, name);
      writeFileSync(bin, script, 'utf8');
      chmodSync(bin, 0o755);

      for (const bad of [
        'https://evil.example/api-keys',
        'https://dashboard.straddle.com/api-keys?key=sk_test_1',
        'http://dashboard.straddle.com/api-keys',
        'https://dashboard.straddle.com',
      ]) {
        assert.equal(openDashboardUrl(bad, { PATH: dir }, platform), false);
      }
      await delay(50);
      assert.equal(existsSync(marker), false, `${name} must not spawn for disallowed URLs`);

      assert.equal(openDashboardUrl(DASHBOARD_API_KEYS_URL, { PATH: dir }, platform), true);
      const recorded = await waitForFile(marker);
      if (platform === 'win32') {
        assert.equal(recorded, `-NoProfile -NonInteractive -Command Start-Process $env:STRADDLE_WIZARD_URL|${DASHBOARD_API_KEYS_URL}`);
      } else {
        assert.equal(recorded, DASHBOARD_API_KEYS_URL);
      }
      rmSync(marker, { force: true });
    }
  } else {
    for (const bad of [
      'https://evil.example/api-keys',
      'https://dashboard.straddle.com/api-keys?key=sk_test_1',
      'http://dashboard.straddle.com/api-keys',
    ]) {
      assert.equal(openDashboardUrl(bad, { PATH: '' }, 'win32'), false);
    }
  }

  assert.equal(openDashboardUrl(DASHBOARD_API_KEYS_URL, { PATH: '' }, 'linux'), false);
  assert.equal(openDashboardUrl(DASHBOARD_API_KEYS_URL, { PATH: '' }, 'darwin'), false);
  assert.equal(openDashboardUrl(DASHBOARD_API_KEYS_URL, { PATH: '' }, 'win32'), false);
});
