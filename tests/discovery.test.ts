import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_PROVIDER_FILES, MAX_STRADDLE_FILES, PROVIDER_LABEL, PROVIDER_NAMES, discover, discoverWorkspaceApps, snapshot, changedFiles } from '../src/discovery.ts';
import { programSkills } from '../src/programs.ts';
import { nextRepo, tempDir, writeFiles } from './helpers.ts';

test('detects language, framework, provider code and the declared Straddle SDK from manifests', () => {
  const repo = nextRepo();
  writeFiles(repo, { 'package.json': JSON.stringify({ dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.0.4', stripe: '17.0.0' }, devDependencies: { typescript: '5.6.0' } }) });

  const facts = discover(repo, []);

  assert.equal(facts.language.value, 'TypeScript');
  assert.equal(facts.framework.value, 'Next.js');
  assert.deepEqual(facts.straddleSdk, { package: '@straddlecom/straddle', version: '^1.0.4', manifest: 'package.json' });
  assert.deepEqual(facts.providers, ['stripe']);
});

// Plaid Transfer and Identity Verification calls make Plaid a provider to migrate from; Link and processor tokens make it
// a bank connection for Plan. Calls as plaid-node, plaid-python and plaid-go spell them.
const PLAID_MANIFESTS = {
  node: { 'package.json': JSON.stringify({ dependencies: { express: '4.21.0', plaid: '29.0.0' } }) },
  python: { 'requirements.txt': 'flask==3.0.0\nplaid-python==25.0.0\n' },
  go: { 'go.mod': 'module shop\n\nrequire github.com/plaid/plaid-go/v29 v29.0.0\n' },
};
const PLAID_CALLS = {
  transfer: {
    node: { 'src/pay.ts': 'const { data } = await plaid.transferCreate({ access_token, account_id, authorization_id, description: "Order" });\n' },
    python: { 'app/pay.py': 'from plaid.model.transfer_create_request import TransferCreateRequest\nresponse = client.transfer_create(request)\n' },
    go: { 'pay.go': 'resp, _, err := client.PlaidApi.TransferCreate(ctx).TransferCreateRequest(request).Execute()\n' },
  },
  transferIntent: {
    node: { 'src/pay.ts': 'const { data } = await plaid.transferIntentCreate({ mode: "PAYMENT", amount, description });\n' },
    python: { 'app/pay.py': 'response = client.transfer_intent_create(request)\n' },
    go: { 'pay.go': 'resp, _, err := client.PlaidApi.TransferIntentCreate(ctx).TransferIntentCreateRequest(request).Execute()\n' },
  },
  transferRecurring: {
    node: { 'src/pay.ts': 'await plaid.transferRecurringCreate({ access_token, account_id, schedule });\n' },
    python: { 'app/pay.py': 'response = client.transfer_recurring_create(request)\n' },
    go: { 'pay.go': 'resp, _, err := client.PlaidApi.TransferRecurringCreate(ctx).TransferRecurringCreateRequest(request).Execute()\n' },
  },
  bankTransfer: {
    node: { 'src/pay.ts': 'await plaid.bankTransferCreate({ idempotency_key, access_token, account_id });\n' },
    python: { 'app/pay.py': 'response = client.bank_transfer_create(request)\n' },
    go: { 'pay.go': 'resp, _, err := client.PlaidApi.BankTransferCreate(ctx).BankTransferCreateRequest(request).Execute()\n' },
  },
  identityVerification: {
    node: { 'src/kyc.ts': 'await plaid.identityVerificationCreate({ template_id, client_user_id, gave_consent: true });\n' },
    python: { 'app/kyc.py': 'response = client.identity_verification_create(request)\n' },
    go: { 'kyc.go': 'resp, _, err := client.PlaidApi.IdentityVerificationCreate(ctx).IdentityVerificationCreateRequest(request).Execute()\n' },
  },
  identityVerificationGet: {
    node: { 'src/kyc.ts': 'const { data } = await plaid.identityVerificationGet({ identity_verification_id });\n' },
    python: { 'app/kyc.py': 'response = client.identity_verification_get(request)\n' },
    go: { 'kyc.go': 'resp, _, err := client.PlaidApi.IdentityVerificationGet(ctx).IdentityVerificationGetRequest(request).Execute()\n' },
  },
  // Plaid's standard Identity Verification flow starts from a Link token; the create call is optional.
  identityVerificationLink: {
    node: { 'src/kyc.ts': 'await plaid.linkTokenCreate({ user: { client_user_id }, products: [Products.IdentityVerification], identity_verification: { template_id } });\n' },
    python: { 'app/kyc.py': 'request = LinkTokenCreateRequest(products=[Products("identity_verification")], user=user)\nclient.link_token_create(request)\n' },
    go: { 'kyc.go': 'request.SetProducts([]plaid.Products{plaid.PRODUCTS_IDENTITY_VERIFICATION})\nresp, _, err := client.PlaidApi.LinkTokenCreate(ctx).LinkTokenCreateRequest(*request).Execute()\n' },
  },
  link: {
    node: { 'src/link.ts': 'await plaid.linkTokenCreate({ products: [Products.Auth] });\nconst { data } = await plaid.itemPublicTokenExchange({ public_token });\n' },
    python: { 'app/link.py': 'client.link_token_create(request)\nexchange = client.item_public_token_exchange(exchange_request)\n' },
    go: { 'link.go': 'resp, _, err := client.PlaidApi.ItemPublicTokenExchange(ctx).ItemPublicTokenExchangeRequest(request).Execute()\n' },
  },
  processorTokens: {
    node: { 'src/processor.ts': 'await plaid.processorTokenCreate({ access_token, account_id, processor });\n' },
    python: { 'app/processor.py': 'client.processor_token_create(processor_request)\n' },
    go: { 'processor.go': 'resp, _, err := client.PlaidApi.ProcessorTokenCreate(ctx).ProcessorTokenCreateRequest(request).Execute()\n' },
  },
  balanceOnly: {
    node: { 'src/balance.ts': 'await plaid.accountsBalanceGet({ access_token });\n' },
    python: { 'app/balance.py': 'client.accounts_balance_get(request)\n' },
    go: { 'balance.go': 'resp, _, err := client.PlaidApi.AccountsBalanceGet(ctx).AccountsBalanceGetRequest(request).Execute()\n' },
  },
  // Transfer named where the app doesn't call it: the app's own names and routes, tests and installed packages.
  notCalls: {
    node: {
      'src/notes.ts': 'export const TRANSFER_CREATE = "transfer/create";\nawait fetch("/api/transfer/create");\n',
      'src/__tests__/pay.test.ts': 'const plaid = { transferCreate: vi.fn() };\nawait plaid.transferCreate(request);\n',
    },
    python: {
      'app/views.py': 'def transfer_create(request):\n    return None\n',
      'tests/test_pay.py': 'client.transfer_create(request)\n',
      'env/lib/python3.12/site-packages/plaid/api/plaid_api.py': "self.transfer_create_endpoint = _Endpoint(settings={'endpoint_path': '/transfer/create'})\nself.api_client.call_api('/transfer/create')\n",
    },
    go: {
      'pay_test.go': 'resp, _, err := client.PlaidApi.TransferCreate(ctx).Execute()\n',
    },
  },
  // Comments aren't parsed out, so a call named in one counts: the safe direction.
  commentOnly: {
    node: { 'src/notes.ts': '// await plaid.transferCreate(request)\n' },
    python: { 'app/notes.py': '# client.transfer_create(request)\n' },
    go: { 'notes.go': '// resp, _, err := client.PlaidApi.TransferCreate(ctx).Execute()\n' },
  },
  // A Link call that's commented out is no bank connection, so it can't remove Migrate: line comments, unstarred and
  // starred blocks, trailing comments, Python docstrings, and blocks that open after a URL's `//` or a "#" string.
  commentedLink: {
    node: {
      'src/old-link.ts': '// await plaid.linkTokenCreate(request)\n/*\n * await plaid.itemPublicTokenExchange({ public_token })\n */\n',
      'src/old-block.ts': '/*\nawait plaid.linkTokenCreate(request)\n*/\nexport const unused = 1; // await plaid.itemPublicTokenExchange({ public_token })\n',
      'src/old-url.ts': "const base = 'https://sandbox.plaid.com'; /* example\nawait plaid.linkTokenCreate(request)\n*/\nconst docs = 'https://plaid.com/docs'; /**\n * await plaid.itemPublicTokenExchange({ public_token })\n */\n",
    },
    python: {
      'app/old_link.py': '# client.link_token_create(request)\n    # client.item_public_token_exchange(exchange_request)\n',
      'app/old_doc.py': '"""\nclient.link_token_create(request)\n"""\nunused = 1  # client.item_public_token_exchange(exchange_request)\n',
      'app/old_hash.py': 'x = "#"; """\nclient.link_token_create(request)\n"""\n',
    },
    go: {
      'old_link.go': '// resp, _, err := client.PlaidApi.LinkTokenCreate(ctx).Execute()\n',
      'old_block.go': '/*\nresp, _, err := client.PlaidApi.LinkTokenCreate(ctx).Execute()\n*/\nvar unused = 1 // client.PlaidApi.ItemPublicTokenExchange(ctx).Execute()\n',
      'old_url.go': 'var base = "https://sandbox.plaid.com" /* example\nresp, _, err := client.PlaidApi.LinkTokenCreate(ctx).Execute()\n*/\n',
    },
  },
  commentedProcessor: {
    node: { 'src/old-processor.ts': '// await plaid.processorTokenCreate({ access_token, account_id, processor })\nexport const unused = 1; // await plaid.processorTokenCreate(request)\n' },
    python: { 'app/old_processor.py': "# client.processor_token_create(processor_request)\n'''\nclient.processor_token_create(processor_request)\n'''\n" },
    go: { 'old_processor.go': '// resp, _, err := client.PlaidApi.ProcessorTokenCreate(ctx).Execute()\n/*\nresp, _, err := client.PlaidApi.ProcessorTokenCreate(ctx).Execute()\n*/\n' },
  },
};
const WITH_MIGRATE = ['straddle-setup', 'straddle-plan', 'straddle-migrate', 'straddle-integrate', 'straddle-test', 'straddle-go-live'];
const WITHOUT_MIGRATE = ['straddle-setup', 'straddle-plan', 'straddle-integrate', 'straddle-test', 'straddle-go-live'];
const LINK = { source: 'plaid', processorTokens: false };

for (const ecosystem of ['node', 'python', 'go'] as const) {
  const cases: Array<[string, Array<keyof typeof PLAID_CALLS>, { steps: string[]; bankLink: typeof LINK | null }]> = [
    ['a Transfer repo adds Migrate', ['transfer'], { steps: WITH_MIGRATE, bankLink: null }],
    ['a Transfer UI repo adds Migrate', ['transferIntent'], { steps: WITH_MIGRATE, bankLink: null }],
    ['a recurring Transfer repo adds Migrate', ['transferRecurring'], { steps: WITH_MIGRATE, bankLink: null }],
    ['a legacy Bank Transfers repo adds Migrate', ['bankTransfer'], { steps: WITH_MIGRATE, bankLink: null }],
    ['an Identity Verification repo adds Migrate', ['identityVerification'], { steps: WITH_MIGRATE, bankLink: null }],
    ['an Identity Verification repo that only reads results adds Migrate', ['identityVerificationGet'], { steps: WITH_MIGRATE, bankLink: null }],
    ['Identity Verification started from a Link token adds Migrate and is no bank connection', ['identityVerificationLink'], { steps: WITH_MIGRATE, bankLink: null }],
    ['a Link-only repo adds no Migrate and reports Plaid Link', ['link'], { steps: WITHOUT_MIGRATE, bankLink: LINK }],
    ['processor tokens add no Migrate and are reported', ['processorTokens'], { steps: WITHOUT_MIGRATE, bankLink: { source: 'plaid', processorTokens: true } }],
    ['a repo with Link and Transfer adds Migrate and reports Plaid Link', ['link', 'transfer'], { steps: WITH_MIGRATE, bankLink: LINK }],
    ['a Plaid dependency with no Link, Transfer or Identity Verification call keeps Migrate and claims no Link', ['balanceOnly'], { steps: WITH_MIGRATE, bankLink: null }],
    ['Link with Transfer named only in tests, its own names and routes, or installed packages adds no Migrate', ['link', 'notCalls'], { steps: WITHOUT_MIGRATE, bankLink: LINK }],
    ['Link with Transfer named in a comment keeps Migrate', ['link', 'commentOnly'], { steps: WITH_MIGRATE, bankLink: LINK }],
    ['a Plaid Link call only in a comment keeps Migrate and claims no Link', ['commentedLink'], { steps: WITH_MIGRATE, bankLink: null }],
    ['a processor-token call only in a comment claims no processor tokens', ['link', 'commentedProcessor'], { steps: WITHOUT_MIGRATE, bankLink: LINK }],
  ];
  for (const [name, calls, expected] of cases) {
    test(`Plaid (${ecosystem}): ${name}`, () => {
      const repo = tempDir(`plaid-${ecosystem}`);
      writeFiles(repo, Object.assign({}, PLAID_MANIFESTS[ecosystem], ...calls.map((c) => PLAID_CALLS[c][ecosystem])));

      const facts = discover(repo, []);

      assert.deepEqual({ steps: programSkills('integration', facts.providers), bankLink: facts.bankLink }, expected);
    });
  }
}

test('a comment between the parts of a Plaid call never joins them into Link evidence', () => {
  const repo = tempDir('plaid-rejoin');
  writeFiles(repo, Object.assign({}, PLAID_MANIFESTS.node, { 'src/pay.ts': 'await plaid.processor/**/TokenCreate(request);\n' }));

  const facts = discover(repo, []);

  assert.deepEqual({ steps: programSkills('integration', facts.providers), bankLink: facts.bankLink }, { steps: WITH_MIGRATE, bankLink: null });
});

// Each unclosed opener used to rescan the rest of the file, about 9 s for this one; a linear scan takes milliseconds.
// Discovery is synchronous, so it runs in a child process the test kills after 5 s, which leaves no answer to compare.
test('a source file full of unclosed comment openers still gets a Link-only answer', () => {
  const repo = tempDir('plaid-unclosed');
  writeFiles(repo, Object.assign({}, PLAID_MANIFESTS.node, PLAID_CALLS.link.node, { 'src/generated.ts': 'const glob = "/*";\n'.repeat(60_000) }));
  const script = `import { discover } from ${JSON.stringify(new URL('../src/discovery.ts', import.meta.url).href)};
const facts = discover(process.env.REPO, []);
console.log(JSON.stringify({ providers: facts.providers, bankLink: facts.bankLink }));`;

  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 5_000, env: { ...process.env, REPO: repo } });

  assert.deepEqual(run.stdout ? JSON.parse(run.stdout) : { killed: run.signal }, { providers: [], bankLink: LINK });
});

test('Plaid Link keeps Migrate when the scan may not see some source, and only then', () => {
  const outside = tempDir('plaid-shared');
  writeFiles(outside, { 'pay.ts': 'export const CENTS = 100;\n', LICENSE: 'MIT\n' });
  const helpers = 'export const CENTS = 100;\n';
  // Files, --exclude globs, and symlinks by name and target.
  const cases: Record<string, [Record<string, string>, string[], Record<string, string>]> = {
    'nothing hidden': [{ 'src/private/helpers.ts': helpers }, [], {}],
    'CLAUDE.md -> AGENTS.md': [{ 'AGENTS.md': '# Agents\n' }, [], { 'CLAUDE.md': 'AGENTS.md' }],
    'an extensionless LICENSE symlink to a file': [{}, [], { LICENSE: join(outside, 'LICENSE') }],
    'a symlinked node_modules': [{}, [], { node_modules: outside }],
    'an excluded file': [{ 'src/private/helpers.ts': helpers }, ['src/private/**'], {}],
    'an excluded directory': [{ 'src/private/helpers.ts': helpers }, ['src/private'], {}],
    'a directory with a sensitive name': [{ 'src/credentials/helpers.ts': helpers }, [], {}],
    'a symlinked directory': [{}, [], { shared: outside }],
    'a symlinked directory with a dotted name': [{}, [], { 'shared.v1': outside }],
    'a dangling symlink': [{}, [], { ghost: join(outside, 'missing') }],
  };
  const providers = ([files, exclude, links]: [Record<string, string>, string[], Record<string, string>]) => {
    const repo = tempDir('plaid-hidden');
    writeFiles(repo, Object.assign({}, PLAID_MANIFESTS.node, PLAID_CALLS.link.node, files));
    for (const [name, target] of Object.entries(links)) symlinkSync(target, join(repo, name));
    return discover(repo, exclude).providers;
  };

  const result = Object.fromEntries(Object.entries(cases).map(([name, setup]) => [name, providers(setup)]));

  assert.deepEqual(result, {
    'nothing hidden': [],
    'CLAUDE.md -> AGENTS.md': [],
    'an extensionless LICENSE symlink to a file': [],
    'a symlinked node_modules': [],
    'an excluded file': ['plaid'],
    'an excluded directory': ['plaid'],
    'a directory with a sensitive name': ['plaid'],
    'a symlinked directory': ['plaid'],
    'a symlinked directory with a dotted name': ['plaid'],
    'a dangling symlink': ['plaid'],
  });
});

test('Plaid calls count wherever the app makes them: under env/, around comments and strings, in a #field, destructured, in a template literal, and in Ruby without parentheses, but not a Ruby Link call in =begin or # comments', () => {
  const RUBY = { Gemfile: "source 'https://rubygems.org'\ngem 'rails'\ngem 'plaid'\n", 'app/services/link.rb': 'client.link_token_create request\nclient.item_public_token_exchange request\n' };
  const repos: Array<[string, Record<string, string>]> = [
    ['env directory', { 'src/env/payments.ts': 'await plaid.transferCreate(request);\n' }],
    ['after a block comment', { 'src/pay.ts': '/* payment */ await plaid.transferCreate(request);\n' }],
    ['between a "/*" string and a JSDoc', { 'src/pay.ts': "app.use('/api/*', auth);\nawait plaid.transferCreate(request);\n/** Audit trail. */\nexport const audited = true;\n" }],
    ['#field', { 'src/account.ts': 'class Account {\n  #transfer = plaid.transferCreate(request);\n}\n' }],
    ['destructured', { 'src/pay.ts': 'const { transferCreate } = plaid;\nawait transferCreate.call(plaid, request);\n' }],
    ['template literal', { 'src/pay.ts': 'await axios.post(`${PLAID_BASE}/transfer/create`, body);\n' }],
  ];
  const facts = (files: Record<string, string>) => {
    const repo = tempDir('plaid-calls');
    writeFiles(repo, files);
    const found = discover(repo, []);
    return { steps: programSkills('integration', found.providers), bankLink: found.bankLink };
  };

  const node = Object.fromEntries(repos.map(([name, files]) => [name, facts(Object.assign({}, PLAID_MANIFESTS.node, PLAID_CALLS.link.node, files))]));
  const ruby = {
    link: facts(RUBY),
    transfer: facts({ ...RUBY, 'app/services/pay.rb': 'client.transfer_create request\n' }),
    identityVerification: facts({ ...RUBY, 'app/services/kyc.rb': 'client.identity_verification_get request\n' }),
    commentedLink: facts({ Gemfile: RUBY.Gemfile, 'app/services/old.rb': '=begin\nclient.link_token_create request\n=end\nunused = 1 # client.item_public_token_exchange request\n' }),
  };

  const migrate = { steps: WITH_MIGRATE, bankLink: LINK };
  assert.deepEqual({ node, ruby }, {
    node: { 'env directory': migrate, 'after a block comment': migrate, 'between a "/*" string and a JSDoc': migrate, '#field': migrate, destructured: migrate, 'template literal': migrate },
    ruby: { link: { steps: WITHOUT_MIGRATE, bankLink: LINK }, transfer: migrate, identityVerification: migrate, commentedLink: { steps: WITH_MIGRATE, bankLink: null } },
  });
});

test('reports unknown instead of guessing when no manifest names a language', () => {
  const repo = tempDir('empty');
  writeFiles(repo, { 'README.md': '# app\n' });

  const facts = discover(repo, []);

  assert.equal(facts.language.value, 'unknown');
  assert.equal(facts.framework.value, 'unknown');
  assert.equal(facts.straddleSdk, null);
});

test('malformed package.json yields detection error without false detection', () => {
  const repo = tempDir('malformed');
  writeFiles(repo, { 'package.json': '{ invalid json: }', 'tsconfig.json': '{}' });

  const facts = discover(repo, []);

  assert.equal(facts.language.value, 'unknown');
  assert.equal(facts.framework.value, 'unknown');
  assert.equal(facts.straddleSdk, null);
  assert.deepEqual(facts.errors, ['package.json is malformed JSON']);
});

test('never opens secrets, keys, CLI configuration or configured sensitive paths', () => {
  const repo = nextRepo();
  writeFiles(repo, {
    '.env': 'STRADDLE_API_KEY=sk_live_never',
    '.env.local': 'x',
    'config/server.pem': 'x',
    'deploy/id_ed25519': 'x',
    '.npmrc': '//registry/:_authToken=x',
    '.straddle/config.toml': 'x',
    'secrets/prod.json': 'x',
    'internal/customers.csv': 'x',
  });
  // Unreadable files prove discovery and snapshots do not open them: any read would throw EACCES.
  for (const path of ['.env', '.env.local', 'config/server.pem', 'deploy/id_ed25519', '.npmrc', '.straddle/config.toml', 'secrets/prod.json', 'internal/customers.csv']) {
    chmodSync(join(repo, path), 0o000);
  }

  const facts = discover(repo, ['internal/**']);
  const snap = snapshot(repo, ['internal/**']);

  const excluded = Object.fromEntries(facts.excluded.map((e) => [e.path, e.reason]));
  assert.equal(excluded['.env'], 'environment file');
  assert.equal(excluded['.env.local'], 'environment file');
  assert.equal(excluded['config/server.pem'], 'private key or certificate');
  assert.equal(excluded['deploy/id_ed25519'], 'private key or certificate');
  assert.equal(excluded['.npmrc'], 'credential or CLI configuration');
  assert.equal(excluded['.straddle'], 'credential or CLI configuration');
  assert.equal(excluded['secrets'], 'credential or CLI configuration');
  assert.equal(excluded['internal/customers.csv'], 'configured sensitive path');
  assert.ok(!Object.keys(snap.hashes).some((p) => p.startsWith('.env') || p.startsWith('internal/')));
});

test('does not follow symlinks, and names the ones that escape the repository', () => {
  const outside = tempDir('outside');
  writeFiles(outside, { 'requirements.txt': 'django==5.0\n', 'secret.txt': 'hunter2' });
  const repo = nextRepo();
  symlinkSync(outside, join(repo, 'vendor-link'));
  symlinkSync(join(outside, 'secret.txt'), join(repo, 'notes.txt'));
  symlinkSync(join(repo, 'src'), join(repo, 'src-alias'));

  const facts = discover(repo, []);
  const snap = snapshot(repo, []);

  const excluded = Object.fromEntries(facts.excluded.map((e) => [e.path, e.reason]));
  assert.equal(excluded['vendor-link'], 'symlink escapes the repository');
  assert.equal(excluded['notes.txt'], 'symlink escapes the repository');
  assert.equal(excluded['src-alias'], 'symlink not followed');
  assert.equal(facts.language.value, 'TypeScript');
  assert.ok(!('notes.txt' in snap.hashes));
});

test('changed files compare two snapshots, including created and deleted files', () => {
  const repo = nextRepo();
  const before = snapshot(repo, []);
  writeFiles(repo, { 'src/app/page.tsx': 'changed', 'src/straddle.ts': 'new' });

  assert.deepEqual(changedFiles(before, snapshot(repo, [])), ['src/app/page.tsx', 'src/straddle.ts']);
});

test('an unreadable directory is skipped and named, and the snapshot says which paths it could not compare', () => {
  const repo = nextRepo();
  mkdirSync(join(repo, 'locked'));
  writeFiles(repo, { 'locked/build.log': 'x' });
  chmodSync(join(repo, 'locked'), 0o000);

  const facts = discover(repo, []);
  const snap = snapshot(repo, []);

  assert.deepEqual(facts.excluded, [{ path: 'locked', reason: 'unreadable' }]);
  assert.equal(facts.language.value, 'TypeScript');
  assert.deepEqual(snap.limits, ['not readable, so not compared: locked']);
  chmodSync(join(repo, 'locked'), 0o755);
});

test('visits regular files in a directory before recursing so large early subdirectories never starve root manifests', () => {
  const repo = tempDir('discovery-root-first');
  mkdirSync(join(repo, 'aaa-assets'), { recursive: true });
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0', '@straddlecom/straddle': '^1.0.4' } }),
  };
  for (let i = 0; i < 5005; i++) {
    files[`aaa-assets/f-${String(i).padStart(4, '0')}.txt`] = 'x';
  }
  writeFiles(repo, files);

  const facts = discover(repo, []);
  assert.equal(facts.truncated, true);
  assert.equal(facts.language.value, 'JavaScript');
  assert.equal(facts.framework.value, 'Express');
  assert.deepEqual(facts.straddleSdk, { package: '@straddlecom/straddle', version: '^1.0.4', manifest: 'package.json' });
});

test('normalizes --exclude globs with backslashes, leading ./, and trailing /', () => {
  const repo = nextRepo();
  writeFiles(repo, {
    'src/private/ledger.ts': 'export const x = 1;\n',
    'vault/keys.txt': 'k\n',
    'nested/win/data.ts': 'export const y = 2;\n',
    'src/public.ts': 'export const ok = true;\n',
  });

  const exclude = ['src/private/', './vault/**', 'nested\\win\\'];
  const facts = discover(repo, exclude);
  const excluded = Object.fromEntries(facts.excluded.map((e) => [e.path, e.reason]));
  assert.equal(excluded['src/private'], 'configured sensitive path');
  assert.equal(excluded['vault/keys.txt'], 'configured sensitive path');
  assert.equal(excluded['nested/win'], 'configured sensitive path');
  const snap = snapshot(repo, exclude);
  assert.ok('src/public.ts' in snap.hashes);
  assert.ok(!('src/private/ledger.ts' in snap.hashes));
  assert.ok(!('vault/keys.txt' in snap.hashes));
  assert.ok(!('nested/win/data.ts' in snap.hashes));
});

test('Plaid Link detection preserves https:// URLs and "/*" route literals and ignores commented identity_verification', () => {
  const urlRepo = tempDir('plaid-url-link');
  writeFiles(urlRepo, {
    ...PLAID_MANIFESTS.node,
    'src/link.ts': [
      "app.use('/api/*', auth);",
      "// Note: we do not request 'identity_verification' or Products.IdentityVerification here.",
      "const res = await fetch('https://sandbox.plaid.com/link/token/create', { method: 'POST' });",
      "const docs = 'http://localhost:3000/docs'; const ex = await fetch('https://sandbox.plaid.com/item/public_token/exchange');",
    ].join('\n'),
  });
  const urlFacts = discover(urlRepo, []);
  assert.deepEqual(
    { steps: programSkills('integration', urlFacts.providers), bankLink: urlFacts.bankLink },
    { steps: WITHOUT_MIGRATE, bankLink: LINK },
  );

  const pyRepo = tempDir('plaid-py-commented-idv');
  writeFiles(pyRepo, {
    ...PLAID_MANIFESTS.python,
    'app/link.py': "# We do not use 'identity_verification'\nfragment = '#'; client.link_token_create(request)\n",
  });
  const pyFacts = discover(pyRepo, []);
  assert.deepEqual(
    { steps: programSkills('integration', pyFacts.providers), bankLink: pyFacts.bankLink },
    { steps: WITHOUT_MIGRATE, bankLink: LINK },
  );
});

test('parses single-line PEP 621 dependencies arrays and Poetry versions in pyproject.toml', () => {
  const pep621Repo = tempDir('py-pep621');
  writeFiles(pep621Repo, {
    'pyproject.toml': [
      '[project]',
      'name = "demo"',
      'dependencies = ["fastapi[standard]>=0.115.0", "straddle>=1.0.4", "stripe>=11.0.0"]',
      '[dependency-groups]',
      'test = [{include-group = "plaid-python"}]',
      'plaid-python = ["pytest"]',
    ].join('\n'),
  });
  const pepFacts = discover(pep621Repo, []);
  assert.equal(pepFacts.language.value, 'Python');
  assert.equal(pepFacts.framework.value, 'FastAPI');
  assert.deepEqual(pepFacts.straddleSdk, { package: 'straddle', version: '>=1.0.4', manifest: 'pyproject.toml' });
  assert.deepEqual(pepFacts.providers, ['stripe']);

  const poetryRepo = tempDir('py-poetry');
  writeFiles(poetryRepo, {
    'pyproject.toml': [
      '[tool.poetry.dependencies]',
      'python = "^3.12"',
      'django = "^5.1.0"',
      'straddle = "^1.0.4"',
      'plaid-python = { version = "^25.0.0", optional = true }',
      '# stripe = "^10.0.0"',
    ].join('\n'),
  });
  const poetryFacts = discover(poetryRepo, []);
  assert.equal(poetryFacts.language.value, 'Python');
  assert.equal(poetryFacts.framework.value, 'Django');
  assert.deepEqual(poetryFacts.straddleSdk, { package: 'straddle', version: '^1.0.4', manifest: 'pyproject.toml' });
  assert.deepEqual(poetryFacts.providers, ['plaid']);
});

test('skips .direnv, .pnpm-store, .yarn, and env virtualenvs with a regular pyvenv.cfg without skipping plain env directories', () => {
  const repo = tempDir('skipped-caches-and-venv');
  writeFiles(repo, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    '.direnv/flake-profile/file.txt': 'x',
    '.pnpm-store/v3/files/pkg.tgz': 'x',
    '.yarn/cache/pkg.zip': 'x',
    'env/pyvenv.cfg': 'home = /usr/bin\n',
    'env/lib/python3.12/site-packages/mod.py': 'x = 1\n',
    'src/env/config.ts': 'export const ok = true;\n',
  });

  const facts = discover(repo, []);
  const snap = snapshot(repo, []);

  assert.equal(facts.files, 2);
  assert.deepEqual(Object.keys(snap.hashes).sort(), ['package.json', 'src/env/config.ts']);
  assert.deepEqual(facts.excluded, []);

  // A symlinked pyvenv.cfg must never be followed to hide an env/ directory.
  const symlinkVenv = tempDir('symlink-pyvenv');
  const outside = tempDir('outside-pyvenv');
  writeFiles(outside, { 'pyvenv.cfg': 'home = /usr/bin\n' });
  writeFiles(symlinkVenv, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'env/app.ts': 'export const visible = true;\n',
  });
  symlinkSync(join(outside, 'pyvenv.cfg'), join(symlinkVenv, 'env/pyvenv.cfg'));

  const symlinkFacts = discover(symlinkVenv, []);
  const symlinkSnap = snapshot(symlinkVenv, []);
  assert.ok('env/app.ts' in symlinkSnap.hashes);
  assert.deepEqual(symlinkFacts.excluded, [{ path: 'env/pyvenv.cfg', reason: 'symlink escapes the repository' }]);
});

test('missing, non-directory, and unreadable repository paths fail safely in discover() and snapshot()', () => {
  const missing = join(tempDir('missing-parent'), 'does-not-exist');
  const missingFacts = discover(missing, []);
  const missingSnap = snapshot(missing, []);

  assert.equal(missingFacts.language.value, 'unknown');
  assert.equal(missingFacts.framework.value, 'unknown');
  assert.equal(missingFacts.files, 0);
  assert.deepEqual(missingFacts.excluded, [{ path: '.', reason: 'unreadable' }]);
  assert.equal(missingFacts.errors.length, 1);
  assert.match(missingFacts.errors[0]!, /does not exist/);
  assert.deepEqual(missingSnap.hashes, {});
  assert.deepEqual(missingSnap.limits, ['not readable, so not compared: .']);

  const fileRepo = join(tempDir('file-repo-parent'), 'not-a-dir.txt');
  writeFiles(join(fileRepo, '..'), { 'not-a-dir.txt': 'hello' });
  const fileFacts = discover(fileRepo, []);
  const fileSnap = snapshot(fileRepo, []);
  assert.equal(fileFacts.language.value, 'unknown');
  assert.deepEqual(fileFacts.excluded, [{ path: '.', reason: 'unreadable' }]);
  assert.equal(fileFacts.errors.length, 1);
  assert.match(fileFacts.errors[0]!, /not a directory/);
  assert.deepEqual(fileSnap.limits, ['not readable, so not compared: .']);

  const locked = tempDir('locked-root');
  writeFiles(locked, { 'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }), 'nested/package.json': '{}' });
  chmodSync(locked, 0o000);
  try {
    for (const target of [locked, join(locked, 'nested')]) {
      const lockedFacts = discover(target, []);
      const lockedSnap = snapshot(target, []);
      assert.equal(lockedFacts.language.value, 'unknown');
      assert.equal(lockedFacts.framework.value, 'unknown');
      assert.deepEqual(lockedFacts.excluded, [{ path: '.', reason: 'unreadable' }]);
      assert.equal(lockedFacts.errors.length, 1);
      assert.match(lockedFacts.errors[0]!, /permission denied/);
      assert.deepEqual(lockedSnap.hashes, {});
      assert.deepEqual(lockedSnap.limits, ['not readable, so not compared: .']);
    }
  } finally {
    chmodSync(locked, 0o755);
  }
});

test('detects Java projects from pom.xml, build.gradle, and build.gradle.kts including comments, exclusions, and malformed XML', () => {
  const mavenRepo = tempDir('java-maven');
  writeFiles(mavenRepo, {
    'pom.xml': [
      '<project>',
      '  <!-- <dependency><groupId>com.dwolla</groupId><artifactId>dwolla-java</artifactId></dependency> -->',
      '  <dependencies>',
      '    <dependency>',
      '      <groupId> org.springframework.boot </groupId>',
      '      <artifactId> spring-boot-starter-web </artifactId>',
      '      <version>3.3.0</version>',
      '      <exclusions>',
      '        <exclusion><groupId>com.plaid</groupId><artifactId>plaid-java</artifactId></exclusion>',
      '      </exclusions>',
      '    </dependency>',
      '    <dependency>',
      '      <groupId>com.stripe</groupId>',
      '      <artifactId>stripe-java</artifactId>',
      '      <version>25.0.0</version>',
      '    </dependency>',
      '    <dependency>',
      '      <groupId>io.moov</groupId>',
      '      <artifactId>moov-java</artifactId>',
      '    </dependency>',
      '    <dependency>',
      '      <groupId>com.moderntreasury</groupId>',
      '      <artifactId>modern-treasury-java</artifactId>',
      '    </dependency>',
      '  </dependencies>',
      '</project>',
    ].join('\n'),
  });
  const mavenFacts = discover(mavenRepo, []);
  assert.equal(mavenFacts.language.value, 'Java');
  assert.deepEqual(mavenFacts.language.evidence, ['pom.xml']);
  assert.equal(mavenFacts.framework.value, 'Spring Boot');
  assert.deepEqual(mavenFacts.providers, ['modern-treasury', 'moov', 'stripe']);

  const gradleGroovyRepo = tempDir('java-gradle');
  writeFiles(gradleGroovyRepo, {
    'build.gradle': [
      '// implementation "com.stripe:stripe-java:25.0.0"',
      'dependencies {',
      "  implementation 'io.quarkus:quarkus-rest:3.15.0'",
      "  implementation group: 'com.plaid', name: 'plaid-java', version: '29.0.0'",
      "  implementation 'com.dwolla:dwolla-v2-kotlin:0.3.0'",
      '}',
    ].join('\n'),
  });
  const groovyFacts = discover(gradleGroovyRepo, []);
  assert.equal(groovyFacts.language.value, 'Java');
  assert.equal(groovyFacts.framework.value, 'Quarkus');
  assert.deepEqual(groovyFacts.providers, ['dwolla', 'plaid']);

  const gradleKtsRepo = tempDir('java-gradle-kts');
  writeFiles(gradleKtsRepo, {
    'build.gradle.kts': [
      'plugins { id("io.ktor.plugin") version "2.3.12" }',
      'dependencies {',
      '  implementation("io.ktor:ktor-server-netty:2.3.12")',
      '  implementation("com.stripe:stripe-java:25.0.0")',
      '}',
    ].join('\n'),
  });
  const ktsFacts = discover(gradleKtsRepo, []);
  assert.equal(ktsFacts.language.value, 'Java');
  assert.equal(ktsFacts.framework.value, 'Ktor');
  assert.deepEqual(ktsFacts.providers, ['stripe']);

  const badPom = tempDir('java-bad-pom');
  writeFiles(badPom, { 'pom.xml': '<<< not valid xml' });
  const badPomFacts = discover(badPom, []);
  assert.equal(badPomFacts.language.value, 'unknown');
  assert.deepEqual(badPomFacts.errors, ['pom.xml is malformed XML']);
});

test('detects PHP projects from composer.json and reports malformed JSON cleanly', () => {
  const laravelRepo = tempDir('php-laravel');
  writeFiles(laravelRepo, {
    'package.json': JSON.stringify({ devDependencies: { vite: '^6' } }),
    'composer.json': JSON.stringify({
      require: { 'laravel/framework': '^11.0', 'stripe/stripe-php': '^16.0' },
      'require-dev': { 'tomorrow-ideas/plaid-sdk-php': '^1.0', 'dwolla/dwollaswagger': '^2.0' },
    }),
  });
  const laravelFacts = discover(laravelRepo, []);
  assert.equal(laravelFacts.language.value, 'PHP');
  assert.deepEqual(laravelFacts.language.evidence, ['composer.json']);
  assert.equal(laravelFacts.framework.value, 'Laravel');
  assert.deepEqual(laravelFacts.providers, ['dwolla', 'plaid', 'stripe']);

  const symfonyRepo = tempDir('php-symfony');
  writeFiles(symfonyRepo, {
    'composer.json': JSON.stringify({ require: { 'symfony/http-kernel': '^7.1' } }),
  });
  assert.equal(discover(symfonyRepo, []).framework.value, 'Symfony');

  const badComposer = tempDir('php-bad-composer');
  writeFiles(badComposer, { 'composer.json': '{ broken json' });
  const badFacts = discover(badComposer, []);
  assert.equal(badFacts.language.value, 'unknown');
  assert.deepEqual(badFacts.errors, ['composer.json is malformed JSON']);
});

test('detects Rust projects from Cargo.toml across dependency tables, subtables, and inline tables', () => {
  const axumRepo = tempDir('rust-axum');
  writeFiles(axumRepo, {
    'Cargo.toml': [
      '[package]',
      'name = "payments"',
      'version = "0.1.0"',
      '',
      '[dependencies]',
      '# actix-web = "4"',
      'axum = "0.7"',
      'async-stripe = {',
      '  version = "0.39",',
      '  features = ["runtime-tokio-hyper"]',
      '}',
      '',
      '[dev-dependencies.plaid]',
      'version = "2.0"',
    ].join('\n'),
  });
  const axumFacts = discover(axumRepo, []);
  assert.equal(axumFacts.language.value, 'Rust');
  assert.deepEqual(axumFacts.language.evidence, ['Cargo.toml']);
  assert.equal(axumFacts.framework.value, 'Axum');
  assert.deepEqual(axumFacts.providers, ['plaid', 'stripe']);

  const workspaceDepsRepo = tempDir('rust-workspace-deps');
  writeFiles(workspaceDepsRepo, {
    'Cargo.toml': [
      '[workspace.dependencies]',
      'actix_web = "4.9"',
      'my_stripe = { package = "stripe-rust", version = "0.12" }',
    ].join('\n'),
  });
  const wsFacts = discover(workspaceDepsRepo, []);
  assert.equal(wsFacts.language.value, 'Rust');
  assert.equal(wsFacts.framework.value, 'Actix Web');
  assert.deepEqual(wsFacts.providers, ['stripe']);

  const malformedCargo = tempDir('rust-malformed');
  writeFiles(malformedCargo, { 'Cargo.toml': '[dependencies\naxum = { unclosed = "0.7"' });
  assert.equal(discover(malformedCargo, []).language.value, 'Rust');
});

test('detects Go /v2+ module paths, pseudo-versions, and +incompatible versions while ignoring replace/exclude blocks', () => {
  const goRepo = tempDir('go-v2-modules');
  writeFiles(goRepo, {
    'go.mod': [
      'module example.com/payments',
      '',
      'require (',
      '\tgithub.com/go-chi/chi/v5 v5.1.0-20240101120000-abcdef123456',
      '\tgithub.com/straddle-build/straddle-go/v2 v2.1.0',
      '\tgithub.com/stripe/stripe-go/v79 v79.12.0+incompatible',
      '\tgithub.com/modern-treasury/modern-treasury-go/v2 v2.0.0 // indirect',
      '\t// github.com/plaid/plaid-go/v29 v29.0.0',
      ')',
      '',
      'replace (',
      '\tgithub.com/moovfinancial/moov-go/v2 v2.0.0 => ../local-moov',
      ')',
    ].join('\n'),
  });
  const goFacts = discover(goRepo, []);
  assert.equal(goFacts.language.value, 'Go');
  assert.equal(goFacts.framework.value, 'chi');
  assert.deepEqual(goFacts.straddleSdk, { package: 'github.com/straddle-build/straddle-go/v2', version: 'v2.1.0', manifest: 'go.mod' });
  assert.deepEqual(goFacts.providers, ['modern-treasury', 'stripe']);

  const echoRepo = tempDir('go-echo-v4');
  writeFiles(echoRepo, {
    'go.mod': 'module example.com/api\n\nrequire github.com/labstack/echo/v4 v4.12.0\nrequire github.com/straddleio/straddle-go/v2 v2.0.1\n',
  });
  const echoFacts = discover(echoRepo, []);
  assert.equal(echoFacts.framework.value, 'Echo');
  assert.deepEqual(echoFacts.straddleSdk, { package: 'github.com/straddleio/straddle-go/v2', version: 'v2.0.1', manifest: 'go.mod' });
});

test('detects C# payment packages across attribute order, quotes, child Version elements, casing, and multiple .csproj files', () => {
  const csharpRepo = tempDir('csharp-payments');
  writeFiles(csharpRepo, {
    'src/Api/Api.csproj': [
      "<Project Sdk='Microsoft.NET.Sdk.Web'>",
      '  <!-- <PackageReference Include="Going.Plaid" Version="5.0.0" /> -->',
      '  <ItemGroup>',
      '    <PackageReference Version="45.0.0" Include="stripe.net" />',
      '    <PackageReference Include="straddle">',
      '      <Version>1.2.0</Version>',
      '    </PackageReference>',
      '  </ItemGroup>',
      '</Project>',
    ].join('\n'),
    'src/Bank/Bank.csproj': [
      '<Project Sdk="Microsoft.NET.Sdk">',
      '  <ItemGroup>',
      "    <PackageReference Include='Going.Plaid' Version='6.1.0' />",
      '  </ItemGroup>',
      '</Project>',
    ].join('\n'),
  });
  const csFacts = discover(csharpRepo, []);
  assert.equal(csFacts.language.value, 'C#');
  assert.equal(csFacts.framework.value, 'ASP.NET Core');
  assert.deepEqual(csFacts.straddleSdk, { package: 'straddle', version: '1.2.0', manifest: 'src/Api/Api.csproj' });
  assert.deepEqual(csFacts.providers, ['plaid', 'stripe']);
});

test('discovers stacks in rootless monorepos under apps/*, services/*, and packages/* in deterministic order without polluting from nested non-workspace manifests', () => {
  const repo = tempDir('monorepo-rootless');
  writeFiles(repo, {
    'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    'apps/web/tsconfig.json': '{}',
    'services/billing/pyproject.toml': '[project]\ndependencies = ["fastapi>=0.115.0", "straddle>=1.0.4", "stripe>=11.0.0"]\n',
    'packages/shared/package.json': JSON.stringify({ dependencies: { moov: '1.0.0' } }),
    'examples/demo/package.json': JSON.stringify({ dependencies: { express: '4.21.0', dwolla: '1.0.0' } }),
    'apps/web/examples/sub/package.json': JSON.stringify({ dependencies: { 'modern-treasury': '1.0.0' } }),
  });

  const facts = discover(repo, []);
  assert.equal(facts.language.value, 'TypeScript');
  assert.deepEqual(facts.language.evidence, ['apps/web/package.json', 'apps/web/tsconfig.json']);
  assert.equal(facts.framework.value, 'Next.js');
  assert.deepEqual(facts.framework.evidence, ['apps/web/package.json']);
  assert.deepEqual(facts.straddleSdk, { package: 'straddle', version: '>=1.0.4', manifest: 'services/billing/pyproject.toml' });
  assert.deepEqual(facts.providers, ['moov', 'stripe']);

  // Services take precedence over packages, and lexicographic order holds within each group.
  const serviceFirst = tempDir('monorepo-order');
  writeFiles(serviceFirst, {
    'packages/aaa/package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'services/zeta/go.mod': 'module zeta\n\nrequire github.com/gofiber/fiber/v2 v2.52.5\n',
    'services/alpha/Cargo.toml': '[package]\nname = "alpha"\n[dependencies]\naxum = "0.7"\n',
  });
  const orderFacts = discover(serviceFirst, []);
  assert.equal(orderFacts.language.value, 'Rust');
  assert.deepEqual(orderFacts.language.evidence, ['services/alpha/Cargo.toml']);
  assert.equal(orderFacts.framework.value, 'Axum');
  assert.deepEqual(orderFacts.framework.evidence, ['services/alpha/Cargo.toml']);

  // Non-workspace nested manifests alone still report unknown.
  const nestedOnly = tempDir('monorepo-nested-only');
  writeFiles(nestedOnly, {
    'examples/demo/package.json': JSON.stringify({ dependencies: { express: '4.21.0', stripe: '17.0.0' } }),
    'apps/web/examples/sub/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
  });
  const nestedFacts = discover(nestedOnly, []);
  assert.equal(nestedFacts.language.value, 'unknown');
  assert.equal(nestedFacts.framework.value, 'unknown');
  assert.deepEqual(nestedFacts.providers, []);
});

test('surfaces workspace stacks for workspace-root monorepos while keeping standalone root-manifest repos isolated', () => {
  const npmWs = tempDir('monorepo-npm-ws');
  writeFiles(npmWs, {
    'package.json': JSON.stringify({ name: 'acme', private: true, workspaces: ['apps/*', 'packages/*'] }),
    'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.0.0', '@straddlecom/straddle': '^1.0.4' } }),
    'apps/web/tsconfig.json': '{}',
    'packages/payments/package.json': JSON.stringify({ dependencies: { stripe: '17.0.0' } }),
  });
  const npmFacts = discover(npmWs, []);
  assert.equal(npmFacts.language.value, 'TypeScript');
  assert.deepEqual(npmFacts.language.evidence, ['apps/web/package.json', 'apps/web/tsconfig.json']);
  assert.equal(npmFacts.framework.value, 'Next.js');
  assert.deepEqual(npmFacts.straddleSdk, { package: '@straddlecom/straddle', version: '^1.0.4', manifest: 'apps/web/package.json' });
  assert.deepEqual(npmFacts.providers, ['stripe']);

  const pnpmWs = tempDir('monorepo-pnpm-ws');
  writeFiles(pnpmWs, {
    'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n  - "services/*"\n',
    'package.json': JSON.stringify({ name: 'acme', private: true }),
    'services/api/src/Api/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include="Stripe.net" Version="45.0.0" /></ItemGroup></Project>',
  });
  const pnpmFacts = discover(pnpmWs, []);
  assert.equal(pnpmFacts.language.value, 'C#');
  assert.equal(pnpmFacts.framework.value, 'ASP.NET Core');
  assert.deepEqual(pnpmFacts.providers, ['stripe']);

  const cargoWs = tempDir('monorepo-cargo-ws');
  writeFiles(cargoWs, {
    'Cargo.toml': '[workspace]\nmembers = ["services/*"]\n[workspace.dependencies]\nasync-stripe = "0.39"\n',
    'services/payments/Cargo.toml': '[package]\nname = "payments"\n[dependencies]\naxum = "0.7"\nasync-stripe = { workspace = true }\n',
  });
  const cargoFacts = discover(cargoWs, []);
  assert.equal(cargoFacts.language.value, 'Rust');
  assert.equal(cargoFacts.framework.value, 'Axum');
  assert.deepEqual(cargoFacts.framework.evidence, ['services/payments/Cargo.toml']);
  assert.deepEqual(cargoFacts.providers, ['stripe']);

  writeFiles(cargoWs, {
    'Cargo.toml': '[package]\nname = "root"\nversion = "0.1.0"\n[workspace]\nmembers = ["services/*"]\n',
  });
  const mixedCargo = discover(cargoWs, []);
  assert.deepEqual(mixedCargo.language.evidence, ['Cargo.toml']);
  assert.deepEqual(mixedCargo.framework, { value: 'Axum', evidence: ['services/payments/Cargo.toml'] });

  const mavenWs = tempDir('monorepo-maven-ws');
  writeFiles(mavenWs, {
    'pom.xml': '<project><modules><module>services/api</module></modules></project>',
    'services/api/pom.xml': '<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId></parent></project>',
  });
  assert.deepEqual(discover(mavenWs, []).framework, { value: 'Spring Boot', evidence: ['services/api/pom.xml'] });

  // Standalone root-manifest repos do not pull dependencies from nested packages/* directories.
  const standalone = tempDir('standalone-with-packages');
  writeFiles(standalone, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'packages/example/package.json': JSON.stringify({ dependencies: { next: '15.0.0', stripe: '17.0.0' } }),
  });
  const standaloneFacts = discover(standalone, []);
  assert.equal(standaloneFacts.language.value, 'JavaScript');
  assert.equal(standaloneFacts.framework.value, 'Express');
  assert.deepEqual(standaloneFacts.providers, []);
});

test('never follows symlinked workspace manifests in monorepos', () => {
  const outside = tempDir('outside-ws-manifest');
  writeFiles(outside, { 'package.json': JSON.stringify({ dependencies: { next: '15.0.0', stripe: '17.0.0' } }) });
  const repo = tempDir('monorepo-symlink-manifest');
  mkdirSync(join(repo, 'apps/web'), { recursive: true });
  symlinkSync(join(outside, 'package.json'), join(repo, 'apps/web/package.json'));

  const facts = discover(repo, []);
  assert.equal(facts.language.value, 'unknown');
  assert.equal(facts.framework.value, 'unknown');
  assert.deepEqual(facts.providers, []);
  assert.deepEqual(facts.excluded, [{ path: 'apps/web/package.json', reason: 'symlink escapes the repository' }]);
});

test('detects provider manifests, SDK packages, and live integration-point files across all five providers', () => {
  const cases: Array<{
    provider: (typeof PROVIDER_NAMES)[number];
    label: string;
    files: Record<string, string>;
    expectedManifests: string[];
    expectedPackages: string[];
    expectedFiles: string[];
  }> = [
      {
        provider: 'stripe',
        label: 'Stripe',
        files: {
          'package.json': JSON.stringify({ dependencies: { '@stripe/stripe-js': '^4.0.0', stripe: '17.0.0' } }),
          'src/checkout.ts': "import Stripe from 'stripe';\nconst intent = await stripe.paymentIntents.create({ payment_method_types: ['us_bank_account'] });\n",
          'src/webhooks.ts': "const event = stripe.webhooks.constructEvent(body, sig, process.env.STRIPE_WEBHOOK_SECRET!);\n",
          'src/math.ts': 'export const add = (a: number, b: number) => a + b;\n',
        },
        expectedManifests: ['package.json'],
        expectedPackages: ['@stripe/stripe-js', 'stripe'],
        expectedFiles: ['src/checkout.ts', 'src/webhooks.ts'],
      },
      {
        provider: 'plaid',
        label: 'Plaid',
        files: {
          'requirements.txt': 'plaid-python==25.0.0\n',
          'app/transfers.py': 'from plaid.api import plaid_api\nclient.transfer_create(req)\n',
          'app/utils.py': 'def ok():\n    return True\n',
        },
        expectedManifests: ['requirements.txt'],
        expectedPackages: ['plaid-python'],
        expectedFiles: ['app/transfers.py'],
      },
      {
        provider: 'dwolla',
        label: 'Dwolla',
        files: {
          'composer.json': JSON.stringify({ require: { 'dwolla/dwolla-php': '^1.0' } }),
          'src/DwollaClient.php': "<?php\n$url = 'https://api-sandbox.dwolla.com/funding-sources';\n",
          'src/Health.php': "<?php\necho 'ok';\n",
        },
        expectedManifests: ['composer.json'],
        expectedPackages: ['dwolla/dwolla-php'],
        expectedFiles: ['src/DwollaClient.php'],
      },
      {
        provider: 'modern-treasury',
        label: 'Modern Treasury',
        files: {
          'package.json': JSON.stringify({ dependencies: { 'modern-treasury': '^2.0.0' } }),
          'src/payouts.ts': "import ModernTreasury from 'modern-treasury';\nconst client = new ModernTreasury();\nawait client.paymentOrders.create({ originating_account_id: 'a' });\n",
          'src/unrelated.ts': 'export const version = 1;\n',
        },
        expectedManifests: ['package.json'],
        expectedPackages: ['modern-treasury'],
        expectedFiles: ['src/payouts.ts'],
      },
      {
        provider: 'moov',
        label: 'Moov',
        files: {
          'requirements.txt': 'moovio_sdk==0.5.0\n',
          'app/moov_pay.py': "import moovio_sdk\nrail = 'ach-debit-collect'\n",
          'app/other.py': 'x = 42\n',
        },
        expectedManifests: ['requirements.txt'],
        expectedPackages: ['moovio_sdk'],
        expectedFiles: ['app/moov_pay.py'],
      },
    ];

  for (const c of cases) {
    assert.equal(PROVIDER_LABEL[c.provider], c.label);
    const repo = tempDir(`provider-${c.provider}`);
    writeFiles(repo, c.files);
    const facts = discover(repo, []);
    assert.deepEqual(facts.providers, [c.provider]);
    assert.deepEqual(facts.providerDetails, [{
      name: c.provider,
      manifests: c.expectedManifests,
      packages: c.expectedPackages,
      files: c.expectedFiles,
    }]);
  }

  // Additional SDK package names from straddle-migrate/references/providers/*.md across ecosystems.
  const extraSdkCases: Array<[string, Record<string, string>, string, string]> = [
    ['Dwolla.Client', { 'Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include="Dwolla.Client" Version="5.1.0" /></ItemGroup></Project>' }, 'dwolla', 'Dwolla.Client'],
    ['moovio-sdk', { 'pyproject.toml': '[project]\ndependencies = ["moovio-sdk>=0.4"]\n' }, 'moov', 'moovio-sdk'],
    ['moov_ruby', { Gemfile: "gem 'moov_ruby', '~> 0.2'\n" }, 'moov', 'moov_ruby'],
    ['Moov.Sdk', { 'Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include="Moov.Sdk" Version="1.0.0" /></ItemGroup></Project>' }, 'moov', 'Moov.Sdk'],
    ['moov/moov-php', { 'composer.json': JSON.stringify({ require: { 'moov/moov-php': '^0.3' } }) }, 'moov', 'moov/moov-php'],
  ];
  for (const [label, files, expectedProvider, expectedPackage] of extraSdkCases) {
    const repo = tempDir(`extra-sdk-${expectedProvider}`);
    writeFiles(repo, files);
    const facts = discover(repo, []);
    assert.deepEqual(facts.providers, [expectedProvider], label);
    assert.deepEqual(facts.providerDetails.map((d) => d.packages), [[expectedPackage]], label);
  }
});

test('keeps providerDetails synchronized with providers for Plaid Link-only and multi-provider repos, and respects privacy, comment, test-file, symlink, size, and count bounds', () => {
  // Plaid Link-only omits plaid from both providers and providerDetails.
  const linkOnly = tempDir('plaid-link-details');
  writeFiles(linkOnly, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0', plaid: '29.0.0' } }),
    'src/link.ts': 'await plaid.linkTokenCreate({ products: ["auth"] });\nawait plaid.itemPublicTokenExchange({ public_token });\n',
  });
  const linkFacts = discover(linkOnly, []);
  assert.deepEqual(linkFacts.providers, []);
  assert.deepEqual(linkFacts.providerDetails, []);
  assert.deepEqual(linkFacts.bankLink, { source: 'plaid', processorTokens: false });

  // Multi-provider repo separates evidence per provider and ignores comments, tests, .env, excluded paths, symlinks, and >5MB files.
  const outside = tempDir('provider-symlink-outside');
  writeFiles(outside, { 'leaked.ts': "import Stripe from 'stripe';\nstripe.paymentIntents.create({});\n" });
  const repo = tempDir('provider-boundaries');
  const oversized = `import Stripe from 'stripe';\n// ${'x'.repeat(5 * 1024 * 1024 + 64)}\n`;
  const manyStripeFiles: Record<string, string> = {};
  for (let i = 1; i <= MAX_PROVIDER_FILES + 5; i++) {
    manyStripeFiles[`src/stripe-${String(i).padStart(2, '0')}.ts`] = "const kind = 'us_bank_account';\n";
  }
  writeFiles(repo, {
    'package.json': JSON.stringify({ dependencies: { stripe: '17.0.0', '@moovio/sdk': '1.0.0' } }),
    ...manyStripeFiles,
    'src/moov.ts': "import { Moov } from '@moovio/sdk';\nconst rail = 'ach-debit-collect';\n",
    'src/commented-only.ts': "// import Stripe from 'stripe';\n/* stripe.paymentIntents.create({}) */\nexport const ok = true;\n",
    'src/payments.test.ts': "import Stripe from 'stripe';\nstripe.paymentIntents.create({});\n",
    'tests/moov.test.ts': "import { Moov } from '@moovio/sdk';\n",
    'src/private/secret-stripe.ts': "import Stripe from 'stripe';\n",
    '.env': 'STRIPE_SECRET_KEY=sk_test_123\n',
    'src/oversized.ts': oversized,
  });
  symlinkSync(join(outside, 'leaked.ts'), join(repo, 'src/a-symlinked.ts'));

  const facts = discover(repo, ['src/private/**']);
  assert.deepEqual(facts.providers, ['moov', 'stripe']);
  const moov = facts.providerDetails.find((d) => d.name === 'moov')!;
  const stripe = facts.providerDetails.find((d) => d.name === 'stripe')!;
  assert.deepEqual(moov.files, ['src/moov.ts']);
  assert.equal(stripe.files.length, MAX_PROVIDER_FILES);
  assert.equal(stripe.files[0], 'src/stripe-01.ts');
  assert.equal(stripe.files.at(-1), `src/stripe-${String(MAX_PROVIDER_FILES).padStart(2, '0')}.ts`);
  assert.ok(!stripe.files.includes('src/commented-only.ts'));
  assert.ok(!stripe.files.includes('src/payments.test.ts'));
  assert.ok(!stripe.files.includes('src/private/secret-stripe.ts'));
  assert.ok(!stripe.files.includes('src/a-symlinked.ts'));
  assert.ok(!stripe.files.includes('src/oversized.ts'));
  // Unreadable source file in a declared provider repo is skipped cleanly without failing discovery.
  const unreadableStripe = tempDir('stripe-unreadable-src');
  writeFiles(unreadableStripe, {
    'package.json': JSON.stringify({ dependencies: { stripe: '17.0.0' } }),
    'src/ok.ts': "import Stripe from 'stripe';\n",
    'src/locked.ts': "import Stripe from 'stripe';\n",
  });
  chmodSync(join(unreadableStripe, 'src/locked.ts'), 0o000);
  try {
    const unreadableFacts = discover(unreadableStripe, []);
    assert.deepEqual(unreadableFacts.providers, ['stripe']);
    assert.deepEqual(unreadableFacts.providerDetails[0]?.files, ['src/ok.ts']);
  } finally {
    chmodSync(join(unreadableStripe, 'src/locked.ts'), 0o644);
  }

  // Plaid keeps conservative comment classification for Migrate while excluding comment-only files from integration points.
  const plaidCommented = tempDir('plaid-commented-transfer');
  writeFiles(plaidCommented, {
    'package.json': JSON.stringify({ dependencies: { plaid: '29.0.0' } }),
    'src/link.ts': 'await plaid.linkTokenCreate({ products: ["auth"] });\n',
    'src/notes.ts': '// await plaid.transferCreate({ access_token, account_id })\nexport const ok = true;\n',
  });
  const plaidFacts = discover(plaidCommented, []);
  assert.deepEqual(plaidFacts.providers, ['plaid']);
  assert.deepEqual(plaidFacts.bankLink, { source: 'plaid', processorTokens: false });
  assert.deepEqual(plaidFacts.providerDetails, [{
    name: 'plaid',
    manifests: ['package.json'],
    packages: ['plaid'],
    files: ['src/link.ts'],
  }]);

  // No declared provider opens zero source files (an unreadable source file produces no error or provider).
  const noProvider = tempDir('no-provider-unreadable-src');
  writeFiles(noProvider, {
    'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    'src/secret.ts': "import Stripe from 'stripe';\n",
  });
  chmodSync(join(noProvider, 'src/secret.ts'), 0o000);
  try {
    const clean = discover(noProvider, []);
    assert.deepEqual(clean.providers, []);
    assert.deepEqual(clean.providerDetails, []);
    assert.deepEqual(clean.errors, []);
  } finally {
    chmodSync(join(noProvider, 'src/secret.ts'), 0o644);
  }
});

test('lists candidate workspaceApps in deterministic order for rootless and workspace-root monorepos', () => {
  // Rootless polyglot monorepo: apps/* sorted, then services/* sorted, then packages/* sorted.
  const polyglot = tempDir('workspace-apps-polyglot');
  writeFiles(polyglot, {
    'packages/sdk/go.mod': 'module acme/sdk\n',
    'services/billing/pyproject.toml': '[project]\ndependencies = ["fastapi>=0.115"]\n',
    'services/api/package.json': JSON.stringify({ devDependencies: { prettier: '3.0.0' } }),
    'services/api/requirements.txt': 'django==5.1.0\n',
    'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    'apps/web/tsconfig.json': '{}',
    'apps/admin/package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'examples/demo/package.json': JSON.stringify({ dependencies: { react: '19.0.0' } }),
  });
  const expectedPolyglot = [
    { path: 'apps/admin', language: 'JavaScript', framework: 'Express' },
    { path: 'apps/web', language: 'TypeScript', framework: 'Next.js' },
    { path: 'services/api', language: 'Python', framework: 'Django' },
    { path: 'services/billing', language: 'Python', framework: 'FastAPI' },
    { path: 'packages/sdk', language: 'Go', framework: 'unknown' },
  ];
  assert.deepEqual(discover(polyglot, []).workspaceApps, expectedPolyglot);
  assert.deepEqual(discoverWorkspaceApps(polyglot, []), expectedPolyglot);

  // npm / yarn workspaces (both array and { packages: [...] } forms).
  const npmWs = tempDir('workspace-apps-npm');
  writeFiles(npmWs, {
    'package.json': JSON.stringify({ name: 'acme', private: true, workspaces: ['apps/*', 'packages/*'] }),
    'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    'apps/web/tsconfig.json': '{}',
    'packages/payments/package.json': JSON.stringify({ dependencies: { stripe: '17.0.0' } }),
  });
  assert.deepEqual(discover(npmWs, []).workspaceApps, [
    { path: 'apps/web', language: 'TypeScript', framework: 'Next.js' },
    { path: 'packages/payments', language: 'JavaScript', framework: 'unknown' },
  ]);

  const yarnWs = tempDir('workspace-apps-yarn');
  writeFiles(yarnWs, {
    'package.json': JSON.stringify({ name: 'acme', private: true, workspaces: { packages: ['apps/*'] } }),
    'apps/a/package.json': JSON.stringify({ dependencies: { hono: '4.0.0' } }),
    'apps/b/package.json': JSON.stringify({ dependencies: { fastify: '5.0.0' } }),
  });
  assert.deepEqual(discover(yarnWs, []).workspaceApps, [
    { path: 'apps/a', language: 'JavaScript', framework: 'Hono' },
    { path: 'apps/b', language: 'JavaScript', framework: 'Fastify' },
  ]);

  // pnpm workspace.
  const pnpmWs = tempDir('workspace-apps-pnpm');
  writeFiles(pnpmWs, {
    'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n  - "services/*"\n',
    'package.json': JSON.stringify({ name: 'acme', private: true }),
    'apps/portal/package.json': JSON.stringify({ dependencies: { react: '19.0.0' } }),
    'services/api/src/Api/Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
  });
  assert.deepEqual(discover(pnpmWs, []).workspaceApps, [
    { path: 'apps/portal', language: 'JavaScript', framework: 'React' },
    { path: 'services/api', language: 'C#', framework: 'ASP.NET Core' },
  ]);

  // Cargo workspace.
  const cargoWs = tempDir('workspace-apps-cargo');
  writeFiles(cargoWs, {
    'Cargo.toml': '[workspace]\nmembers = ["services/*"]\n',
    'services/ledger/Cargo.toml': '[package]\nname = "ledger"\n[dependencies]\naxum = "0.7"\n',
    'services/worker/Cargo.toml': '[package]\nname = "worker"\n[dependencies]\ntokio = "1"\n',
  });
  assert.deepEqual(discover(cargoWs, []).workspaceApps, [
    { path: 'services/ledger', language: 'Rust', framework: 'Axum' },
    { path: 'services/worker', language: 'Rust', framework: 'unknown' },
  ]);

  // Maven multi-module workspace.
  const mavenWs = tempDir('workspace-apps-maven');
  writeFiles(mavenWs, {
    'pom.xml': '<project><modules><module>services/api</module><module>services/jobs</module></modules></project>',
    'services/api/pom.xml': '<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId></parent></project>',
    'services/jobs/pom.xml': '<project><artifactId>jobs</artifactId></project>',
  });
  assert.deepEqual(discover(mavenWs, []).workspaceApps, [
    { path: 'services/api', language: 'Java', framework: 'Spring Boot' },
    { path: 'services/jobs', language: 'Java', framework: 'unknown' },
  ]);
});

test('omits non-app, standalone, malformed, symlinked, and excluded directories from workspaceApps', () => {
  // Single-app workspace returns 1 entry.
  const singleWs = tempDir('workspace-apps-single');
  writeFiles(singleWs, {
    'pnpm-workspace.yaml': 'packages:\n  - "apps/*"\n',
    'apps/web/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
  });
  assert.deepEqual(discover(singleWs, []).workspaceApps, [
    { path: 'apps/web', language: 'JavaScript', framework: 'Next.js' },
  ]);

  // Standalone single-app repo with nested packages/* and examples/* returns [].
  const standalone = tempDir('workspace-apps-standalone');
  writeFiles(standalone, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'packages/example/package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    'examples/demo/package.json': JSON.stringify({ dependencies: { react: '19.0.0' } }),
  });
  assert.deepEqual(discover(standalone, []).workspaceApps, []);

  // Docs-only, malformed-only, symlinked directory, symlinked manifest, and excluded app dirs are omitted.
  const outside = tempDir('workspace-apps-outside');
  writeFiles(outside, {
    'package.json': JSON.stringify({ dependencies: { next: '15.0.0' } }),
    'linked-app/package.json': JSON.stringify({ dependencies: { fastify: '5.0.0' } }),
  });
  const filtered = tempDir('workspace-apps-filtered');
  writeFiles(filtered, {
    'apps/valid/package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'apps/docs/README.md': '# Docs only\n',
    'apps/broken/package.json': '{not json',
    'apps/excluded/package.json': JSON.stringify({ dependencies: { hono: '4.0.0' } }),
    'services/excluded-glob/package.json': JSON.stringify({ dependencies: { koa: '2.0.0' } }),
  });
  mkdirSync(join(filtered, 'apps/symlink-manifest'), { recursive: true });
  symlinkSync(join(outside, 'package.json'), join(filtered, 'apps/symlink-manifest/package.json'));
  symlinkSync(join(outside, 'linked-app'), join(filtered, 'apps/symlink-dir'));

  const facts = discover(filtered, ['apps/excluded', 'services/excluded-glob/**']);
  assert.deepEqual(facts.workspaceApps, [
    { path: 'apps/valid', language: 'JavaScript', framework: 'Express' },
  ]);
});

test('inventories active Straddle SDK capabilities, notifications, and files across TypeScript, Python, Ruby, Go, and C#', () => {
  const cases: Array<{
    name: string;
    files: Record<string, string>;
    expected: {
      capabilities: string[];
      notifications: string[];
      directApi: boolean;
      files: string[];
    };
  }> = [
      {
        name: 'TypeScript',
        files: {
          'package.json': JSON.stringify({ dependencies: { '@straddlecom/straddle': '^1.0.4', stripe: '17.0.0' }, devDependencies: { typescript: '5.6.0' } }),
          'src/straddle.ts': "import Straddle from '@straddlecom/straddle';\nexport const straddle = new Straddle({ apiKey: process.env.STRADDLE_API_KEY });\n",
          'src/billing.ts': "import { straddle } from './straddle';\nexport async function run(account: string) {\n  await straddle.charges.create({ amount: 1000, 'Straddle-Account-Id': account });\n  await straddle.bridge.initialize({ customer_id: 'c_1' });\n  await straddle.paykeys.get('pk_1');\n}\n",
          'src/webhooks.ts': "app.post('/webhooks/straddle', (req, res) => {\n  const sig = req.headers['straddle-signature'];\n  verifyWebhook(req.body, sig, process.env.STRADDLE_WEBHOOK_SECRET);\n});\n",
          'src/legacy-stripe.ts': "import Stripe from 'stripe';\nconst stripe = new Stripe('k');\nexport const old = () => stripe.payouts.create({ amount: 500, currency: 'usd' });\n",
        },
        expected: {
          capabilities: ['charges', 'paykeys', 'bridge'],
          notifications: ['webhook'],
          directApi: false,
          files: ['src/billing.ts', 'src/straddle.ts', 'src/webhooks.ts'],
        },
      },
      {
        name: 'Python',
        files: {
          'pyproject.toml': '[project]\ndependencies = ["fastapi>=0.115.0", "straddle>=1.0.4"]\n',
          'app/payouts.py': 'from straddle import Straddle\nclient = Straddle()\nclient.payouts.create(amount=2500)\nclient.embed.accounts.create(name="Acme")\n',
          'app/sync.py': 'import straddle\nasync def poll_events(client):\n    return client.events.list()\n',
        },
        expected: {
          capabilities: ['payouts', 'embed'],
          notifications: ['polling_endpoint'],
          directApi: false,
          files: ['app/payouts.py', 'app/sync.py'],
        },
      },
      {
        name: 'Ruby',
        files: {
          Gemfile: "source 'https://rubygems.org'\ngem 'straddle', '~> 1.0'\n",
          'app/services/straddle_service.rb': "require 'straddle'\nclient = Straddle::Client.new\nclient.charges.create(amount: 100)\nclient.paykeys.review('pk_1')\n",
        },
        expected: {
          capabilities: ['charges', 'paykeys'],
          notifications: [],
          directApi: false,
          files: ['app/services/straddle_service.rb'],
        },
      },
      {
        name: 'Go',
        files: {
          'go.mod': 'module shop\n\nrequire github.com/straddle-build/straddle-go/v2 v2.1.0\n',
          'payments/straddle.go': [
            'package payments',
            'import straddle "github.com/straddle-build/straddle-go/v2"',
            'func run(ctx context.Context) {',
            '  client := straddle.NewClient()',
            '  client.Charges.New(ctx, straddle.ChargeNewParams{})',
            '  client.Payouts.New(ctx, straddle.PayoutNewParams{})',
            '  client.Events.List(ctx, straddle.EventListParams{})',
            '}',
          ].join('\n'),
        },
        expected: {
          capabilities: ['charges', 'payouts'],
          notifications: ['polling_endpoint'],
          directApi: false,
          files: ['payments/straddle.go'],
        },
      },
      {
        name: 'C#',
        files: {
          'Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include="Straddle" Version="1.2.0" /></ItemGroup></Project>',
          'Services/Payments.cs': [
            'using Straddle;',
            'public class Payments {',
            '  public async Task Run() {',
            '    var client = new StraddleClient();',
            '    await client.Embed.Accounts.CreateAsync();',
            '    await client.Bridge.InitializeAsync();',
            '    await client.Webhooks.VerifyAsync();',
            '  }',
            '}',
          ].join('\n'),
        },
        expected: {
          capabilities: ['bridge', 'embed'],
          notifications: ['webhook'],
          directApi: false,
          files: ['Services/Payments.cs'],
        },
      },
    ];

  for (const c of cases) {
    const repo = tempDir(`straddle-sdk-${c.name.toLowerCase().replace(/[^a-z]/g, '')}`);
    writeFiles(repo, c.files);
    const facts = discover(repo, []);
    assert.ok(facts.straddleSdk !== null, `${c.name}: expected straddleSdk`);
    assert.deepEqual(facts.straddleUsage, c.expected, c.name);
  }
});

test('recognizes the versioned payment events a Straddle webhook consumes', () => {
  const repo = nextRepo();
  writeFiles(repo, {
    'events.ts': `app.post('/webhooks/straddle', ({ body }) => {
    switch (body.type) {
      case 'charge.event.v1': return updateCharge(body.data);
      case 'payout.event.v1': return updatePayout(body.data);
      case 'paykey.created.v1': return storePaykey(body.data);
    }
  });` });
  assert.deepEqual(discover(repo, []).straddleUsage, {
    capabilities: ['charges', 'payouts', 'paykeys'], notifications: ['webhook'], directApi: false, files: ['events.ts'],
  });
});

test('distinguishes Straddle event consumers from resource status loops and one-off reads', () => {
  const cases: [string, string[]][] = [
    ['setInterval(() => client.events.list(), 5000)', ['polling_endpoint']],
    ['pollStraddleEvents()', ['polling_endpoint']],
    ['poll_straddle_event_batch()', ['polling_endpoint']],
    ['fetch("/consumer/my-app/commit")', ['polling_endpoint']],
    ['fetch(url + "?starting_position=earliest")', ['polling_endpoint']],
    ['setInterval(() => client.charges.get(id), 5000)', ['status_polling']],
    ['setInterval(() => fetch(`/v1/charges/${id}`), 5000)', ['status_polling']],
    ['setInterval(() => fetch("/v1/charges/chg_123"), 5000)', ['status_polling']],
    ['setInterval(() => fetch("/v1/charges/" + id), 5000)', ['status_polling']],
    ['cron.schedule("0 0 * * *", () => fetch("/v1/charges", { method: "POST" }))', []],
    ['cron.schedule("0 0 * * *", () => fetch("/v1/charges/", { method: "POST" }))', []],
    ['setInterval(() => fetch(`/v1/charges/${id}/resubmit`, { method: "POST" }), 5000)', []],
    ['setInterval(() => fetch(`/v1/charges/${id}/refund`, { method: "POST" }), 5000)', []],
    ['poll_paykey_status()', ['status_polling']],
    ['poll_straddle_status()', ['status_polling']],
    ['pollStraddleCharge(id)', ['status_polling']],
    ['pollCharge(id)', ['status_polling']],
    ['client.charges.get(id)', []],
    ['pollStraddleNotifications(process.env.STRADDLE_POLLING_URL)', ['polling_endpoint']],
    ['pollStraddlePollingEndpoint(process.env.STRADDLE_POLLING_URL)', ['polling_endpoint']],
    ['setInterval(() => client.events.poll(), 5000); const charge = await client.charges.get(id)', ['polling_endpoint']],
    ['client.events.poll(); pollCharge(id)', ['polling_endpoint', 'status_polling']],
  ];
  for (const [code, expected] of cases) {
    const repo = tempDir('straddle-notifications');
    writeFiles(repo, { 'app.ts': `const client = new Straddle();\n${code}` });
    assert.deepEqual(discover(repo, []).straddleUsage?.notifications, expected, code);
  }

  const mixed = tempDir('straddle-notifications-mixed');
  writeFiles(mixed, {
    'consumer.ts': 'const client = new Straddle();\nsetInterval(() => client.events.poll(), 5000); await client.charges.get(id);',
    'status.ts': 'const client = new Straddle();\nschedule(() => client.paykeys.retrieve(id));',
  });
  assert.deepEqual(discover(mixed, []).straddleUsage?.notifications, ['polling_endpoint', 'status_polling']);
});

test('recognizes a standalone polling consumer without an API key or Straddle SDK', () => {
  const repo = tempDir('straddle-consumer');
  writeFiles(repo, {
    'consumer.py': `
import os, requests, time
url = os.environ["STRADDLE_POLLING_URL"] + "/consumer/my-app"
headers = {"Authorization": "Bearer " + os.environ["STRADDLE_POLLING_TOKEN"]}
while True:
    batch = requests.get(url, headers=headers).json()["data"]
    for item in batch:
        if item["eventType"] == "charge.event.v1":
            store(item["payload"])
    if batch:
        requests.post(url + "/commit", headers=headers, json={"offset": batch[-1]["offset"]})
    time.sleep(5)
` });
  assert.deepEqual(discover(repo, []).straddleUsage, {
    capabilities: ['charges'], notifications: ['polling_endpoint'], directApi: false, files: ['consumer.py'],
  });
});

test('detects Straddle FIFO endpoints without double-counting webhooks or false-positiving on SQS .fifo queues or generic svix', () => {
  const fifoRepo = tempDir('straddle-fifo');
  writeFiles(fifoRepo, {
    'src/fifo.ts': `
      import { Webhook } from 'svix';
      app.post('/webhooks/straddle/fifo', async (req, res) => {
        const wh = new Webhook(process.env.STRADDLE_WEBHOOK_SECRET!);
        const batch = wh.verify(req.rawBody, req.headers);
        for (const event of batch) await handleEvent(event);
        res.status(200).end();
      });
    `,
  });
  assert.deepEqual(discover(fifoRepo, []).straddleUsage?.notifications, ['fifo_endpoint']);

  const sqsRepo = tempDir('straddle-sqs-fifo');
  writeFiles(sqsRepo, {
    'src/charges.ts': `
      import Straddle from '@straddlecom/straddle';
      const queueUrl = 'https://sqs.us-east-1.amazonaws.com/123456/payments.fifo';
      const client = new Straddle();
      await client.charges.create({ amount: 1000 } as never);
    `,
  });
  assert.deepEqual(discover(sqsRepo, []).straddleUsage?.notifications, []);

  const genericSvix = tempDir('generic-svix');
  writeFiles(genericSvix, {
    'src/webhooks.ts': `
      import { Webhook } from 'svix';
      const wh = new Webhook(process.env.WEBHOOK_SECRET!);
      wh.verify(body, headers);
    `,
  });
  assert.equal(discover(genericSvix, []).straddleUsage, null);

  const mixedRepo = tempDir('straddle-mixed-fifo');
  writeFiles(mixedRepo, {
    'src/webhooks.ts': `app.post('/webhooks/straddle', (req) => req.headers['straddle-signature']);`,
    'src/fifo.ts': `const secret = process.env.STRADDLE_FIFO_WEBHOOK_SECRET;`,
  });
  assert.deepEqual(discover(mixedRepo, []).straddleUsage?.notifications, ['webhook', 'fifo_endpoint']);
});

test('FIFO detection ignores non-Straddle FIFO routes and SQS helpers, and detects same-file mixed webhook + FIFO handlers', () => {
  const nonStraddleFifo = tempDir('non-straddle-fifo');
  writeFiles(nonStraddleFifo, {
    'src/routes.ts': `
      app.post('/webhooks/fifo', handleFifo);
      app.post('/fifo-webhook', handleFifo);
      app.post('/fifowebhooks', handleFifo);
    `,
  });
  assert.equal(discover(nonStraddleFifo, []).straddleUsage, null);

  const sqsHelperInStraddleWebhook = tempDir('straddle-webhook-sqs-helper');
  writeFiles(sqsHelperInStraddleWebhook, {
    'src/webhooks.ts': `
      import Straddle from '@straddlecom/straddle';
      async function processFifoEvents(messages: unknown[]) { return messages.length; }
      app.post('/webhooks/straddle', async (req, res) => {
        const sig = req.headers['straddle-signature'];
        await processFifoEvents([sig]);
        res.sendStatus(200);
      });
    `,
  });
  assert.deepEqual(discover(sqsHelperInStraddleWebhook, []).straddleUsage?.notifications, ['webhook']);

  const sameFileMixed = tempDir('straddle-same-file-mixed');
  writeFiles(sameFileMixed, {
    'src/routes.ts': `
      import { Webhook } from 'svix';
      app.post('/webhooks/straddle', (req, res) => {
        const wh = new Webhook(process.env.STRADDLE_WEBHOOK_SECRET!);
        wh.verify(req.rawBody, req.headers);
        res.sendStatus(200);
      });
      app.post('/webhooks/straddle/fifo', (req, res) => {
        const wh = new Webhook(process.env.STRADDLE_FIFO_WEBHOOK_SECRET!);
        wh.verify(req.rawBody, req.headers);
        res.sendStatus(200);
      });
    `,
  });
  assert.deepEqual(discover(sameFileMixed, []).straddleUsage?.notifications, ['webhook', 'fifo_endpoint']);

  const svixBatchOnly = tempDir('straddle-svix-batch');
  writeFiles(svixBatchOnly, {
    'src/events.ts': `
      import { Webhook } from 'svix';
      app.post('/events', (req, res) => {
        const wh = new Webhook(process.env.STRADDLE_WEBHOOK_SECRET!);
        const { data } = wh.verify(req.rawBody, req.headers) as { data: Array<{ eventType: string; payload: unknown }> };
        res.json({ count: data.length });
      });
    `,
  });
  assert.deepEqual(discover(svixBatchOnly, []).straddleUsage?.notifications, ['fifo_endpoint']);
});

test('detects direct Straddle HTTP API usage without a declared SDK and leaves greenfield repos null', () => {
  const directRepo = tempDir('straddle-direct-http');
  writeFiles(directRepo, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'src/charges.ts': [
      "export async function createCharge(accountId: string) {",
      "  return fetch('https://sandbox.straddle.com/v1/charges', {",
      "    method: 'POST',",
      "    headers: { 'Straddle-Account-Id': accountId },",
      '  });',
      '}',
    ].join('\n'),
    'src/events.ts': "export const poll = () => fetch('https://production.straddle.com/v1/events');\n",
    'src/payouts.ts': "export const pay = () => fetch('https://api.straddle.com/v1/payouts');\n",
    'src/unrelated.ts': "export const health = () => ({ ok: true });\n",
  });
  const directFacts = discover(directRepo, []);
  assert.equal(directFacts.straddleSdk, null);
  assert.deepEqual(directFacts.straddleUsage, {
    capabilities: ['charges', 'payouts'],
    notifications: ['polling_endpoint'],
    directApi: true,
    files: ['src/charges.ts', 'src/events.ts', 'src/payouts.ts'],
  });

  // Greenfield repo with generic non-Straddle payment terms reports both straddleSdk and straddleUsage as null.
  const greenfield = tempDir('straddle-greenfield');
  writeFiles(greenfield, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'src/app.ts': "app.post('/webhooks', handler);\nconst charges = db.charges.list();\nconst payouts = ledger.payouts.get();\n",
  });
  const greenFacts = discover(greenfield, []);
  assert.equal(greenFacts.straddleSdk, null);
  assert.equal(greenFacts.straddleUsage, null);
});

test('Straddle source inventory ignores comments, tests, mocks, fixtures, symlinks, excluded paths, oversized files, and unreadable files, and bounds file count', () => {
  const outside = tempDir('straddle-symlink-outside');
  writeFiles(outside, { 'leaked.ts': "import Straddle from '@straddlecom/straddle';\nconst s = new Straddle();\ns.charges.create({});\n" });

  // Comments, tests, mocks, fixtures, excluded paths, symlinks, and >5MB files alone yield straddleUsage: null.
  const noiseRepo = tempDir('straddle-noise');
  const oversized = `import Straddle from '@straddlecom/straddle';\n// ${'x'.repeat(5 * 1024 * 1024 + 64)}\n`;
  writeFiles(noiseRepo, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'src/commented.ts': "// import Straddle from '@straddlecom/straddle';\n/* fetch('https://sandbox.straddle.com/v1/charges') */\nexport const ok = true;\n",
    'app/commented.py': '# from straddle import Straddle\n"""\nhttps://api.straddle.com/v1/payouts\n"""\nx = 1\n',
    'app/commented.rb': "=begin\nrequire 'straddle'\nStraddle::Client.new\n=end\n# https://sandbox.straddle.com/v1/paykeys\n",
    'src/charges.test.ts': "import Straddle from '@straddlecom/straddle';\nnew Straddle().charges.create({});\n",
    'tests/straddle.ts': "fetch('https://sandbox.straddle.com/v1/charges');\n",
    'fixtures/straddle.ts': "fetch('https://sandbox.straddle.com/v1/payouts');\n",
    '__mocks__/straddle.ts': "export default class Straddle {}\n",
    'src/private/secret.ts': "fetch('https://sandbox.straddle.com/v1/charges');\n",
    '.env': 'STRADDLE_API_KEY=sk_test_never\n',
    'src/oversized.ts': oversized,
    'src/locked.ts': "fetch('https://sandbox.straddle.com/v1/charges');\n",
  });
  symlinkSync(join(outside, 'leaked.ts'), join(noiseRepo, 'src/a-symlinked.ts'));
  chmodSync(join(noiseRepo, 'src/locked.ts'), 0o000);
  try {
    const noiseFacts = discover(noiseRepo, ['src/private/**']);
    assert.equal(noiseFacts.straddleSdk, null);
    assert.equal(noiseFacts.straddleUsage, null);
    assert.deepEqual(noiseFacts.errors, []);
  } finally {
    chmodSync(join(noiseRepo, 'src/locked.ts'), 0o644);
  }

  // File evidence list is sorted and capped at MAX_STRADDLE_FILES.
  const manyRepo = tempDir('straddle-many-files');
  const files: Record<string, string> = {
    'package.json': JSON.stringify({ dependencies: { '@straddlecom/straddle': '^1.0.4' } }),
  };
  for (let i = 1; i <= MAX_STRADDLE_FILES + 5; i++) {
    files[`src/straddle-${String(i).padStart(2, '0')}.ts`] = "import Straddle from '@straddlecom/straddle';\nnew Straddle().charges.create({});\n";
  }
  writeFiles(manyRepo, files);
  const manyFacts = discover(manyRepo, []);
  assert.ok(manyFacts.straddleUsage !== null);
  assert.equal(manyFacts.straddleUsage.files.length, MAX_STRADDLE_FILES);
  assert.equal(manyFacts.straddleUsage.files[0], 'src/straddle-01.ts');
  assert.equal(manyFacts.straddleUsage.files.at(-1), `src/straddle-${String(MAX_STRADDLE_FILES).padStart(2, '0')}.ts`);
});

test('detects Straddle returns and reversals capability strictly inside matched Straddle files with zero false positives', () => {
  const tsRepo = tempDir('straddle-returns-ts');
  writeFiles(tsRepo, {
    'package.json': JSON.stringify({ dependencies: { '@straddlecom/straddle': '^1.0.4' } }),
    'src/straddle.ts': "import Straddle from '@straddlecom/straddle';\nexport const straddle = new Straddle();\n",
    'src/returns.ts': [
      "import { straddle } from './straddle';",
      'export async function handleReturn(chargeId: string, paykeyId: string, code: string) {',
      "  if (code === 'R01') return straddle.charges.resubmit(chargeId, {});",
      "  if (code === 'R29') return straddle.paykeys.unblock(paykeyId);",
      '  return straddle.charges.refund(chargeId, { amount: 500 });',
      '}',
    ].join('\n'),
  });
  assert.deepEqual(discover(tsRepo, []).straddleUsage?.capabilities, ['charges', 'paykeys', 'returns']);

  const webhookRepo = tempDir('straddle-returns-webhook');
  writeFiles(webhookRepo, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'src/webhook.ts': [
      "app.post('/webhooks/straddle', (req, res) => {",
      "  const sig = req.headers['straddle-signature'];",
      "  if (req.body.data.status === 'reversed' && req.body.data.status_details.source === 'customer_dispute') {",
      '    clawBack(req.body.data.id);',
      '  }',
      '  res.sendStatus(200);',
      '});',
    ].join('\n'),
  });
  const webhookUsage = discover(webhookRepo, []).straddleUsage;
  assert.deepEqual(webhookUsage?.capabilities, ['returns']);
  assert.deepEqual(webhookUsage?.notifications, ['webhook']);

  const directHttpRepo = tempDir('straddle-returns-http');
  writeFiles(directHttpRepo, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'src/refund.ts': "export const refund = (id: string) => fetch(`https://sandbox.straddle.com/v1/charges/${id}/refund`, { method: 'POST' });\n",
  });
  assert.deepEqual(discover(directHttpRepo, []).straddleUsage?.capabilities, ['charges', 'returns']);

  // Ordinary `return` statements, commented return codes, test files, and non-Straddle return handlers must not trigger `returns`.
  const cleanRepo = tempDir('straddle-returns-negative');
  writeFiles(cleanRepo, {
    'package.json': JSON.stringify({ dependencies: { '@straddlecom/straddle': '^1.0.4' } }),
    'src/charges.ts': [
      "import Straddle from '@straddlecom/straddle';",
      'const straddle = new Straddle();',
      '// TODO: handle R01 reversed and bank_decline later',
      'export async function createCharge(amount: number) {',
      '  return straddle.charges.create({ amount });',
      '}',
    ].join('\n'),
    'src/unrelated-returns.ts': "export const handle = (code: string) => code === 'R01' || code === 'reversed' ? 'bank_decline' : 'ok';\n",
    'src/returns.test.ts': "import Straddle from '@straddlecom/straddle';\nnew Straddle().charges.refund('chg_1');\n",
  });
  const cleanUsage = discover(cleanRepo, []).straddleUsage;
  assert.deepEqual(cleanUsage?.capabilities, ['charges']);
  assert.deepEqual(cleanUsage?.files, ['src/charges.ts']);
});

test('derives envFile from manifest env-loader dependencies without reading .env files', () => {
  const cases: Array<{ name: string; files: Record<string, string>; expected: '.env.local' | '.env' | null; framework?: string }> = [
    { name: 'backend-with-vite', files: { 'requirements.txt': 'fastapi\npython-dotenv\n', 'package.json': JSON.stringify({ devDependencies: { vite: '^6' } }) }, expected: '.env', framework: 'FastAPI' },
    { name: 'next', files: { 'package.json': JSON.stringify({ dependencies: { next: '15.0.0', dotenv: '^16' } }) }, expected: '.env.local', framework: 'Next.js' },
    { name: 'vite', files: { 'package.json': JSON.stringify({ devDependencies: { vite: '^6.0.0' } }) }, expected: '.env.local', framework: 'Vite' },
    { name: 'sveltekit', files: { 'package.json': JSON.stringify({ devDependencies: { '@sveltejs/kit': '^2.0.0' } }) }, expected: '.env.local', framework: 'SvelteKit' },
    { name: 'nuxt', files: { 'package.json': JSON.stringify({ dependencies: { nuxt: '^3.14.0' } }) }, expected: '.env', framework: 'Nuxt' },
    { name: 'node-dotenv', files: { 'package.json': JSON.stringify({ dependencies: { express: '4.21.0', dotenv: '^16.4.0' } }) }, expected: '.env', framework: 'Express' },
    { name: 'python-dotenv', files: { 'requirements.txt': 'fastapi==0.115.0\npython-dotenv==1.0.1\n' }, expected: '.env', framework: 'FastAPI' },
    { name: 'ruby-dotenv-rails', files: { Gemfile: "source 'https://rubygems.org'\ngem 'rails'\ngem 'dotenv-rails'\n" }, expected: '.env', framework: 'Rails' },
    { name: 'go-godotenv', files: { 'go.mod': 'module app\n\nrequire github.com/joho/godotenv v1.5.1\n' }, expected: '.env' },
    { name: 'dotnet-env', files: { 'App.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"><ItemGroup><PackageReference Include="DotNetEnv" Version="3.1.1" /></ItemGroup></Project>' }, expected: '.env', framework: 'ASP.NET Core' },
    { name: 'none', files: { 'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }) }, expected: null, framework: 'Express' },
  ];
  for (const c of cases) {
    const dir = tempDir(`envfile-${c.name}`);
    writeFiles(dir, {
      ...c.files,
      '.env': 'STRADDLE_API_KEY=sk_test_must_not_be_opened\n',
      '.env.local': 'STRADDLE_API_KEY=sk_test_must_not_be_opened_local\n',
    });
    const facts = discover(dir, []);
    assert.equal(facts.envFile, c.expected, c.name);
    if (c.framework) assert.equal(facts.framework.value, c.framework, c.name);
    assert.ok(facts.excluded.some((e) => e.path === '.env' && e.reason === 'environment file'), c.name);
    assert.ok(facts.excluded.some((e) => e.path === '.env.local' && e.reason === 'environment file'), c.name);
  }
});

test('detects CSG Forte, iCG Pay (iCheckGateway), and PaymentsGateway from source and template files without an SDK dependency', () => {
  const positiveCases: Array<{ name: string; files: Record<string, string>; expectedFiles: string[]; expectedPackages?: string[] }> = [
    {
      name: 'REST API v3 in TypeScript',
      files: {
        'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
        'src/forte.ts': "const url = 'https://api.forte.net/v3/organizations/org_1/locations/loc_1/transactions';\nconst headers = { 'X-Forte-Auth-Organization-Id': 'org_1' };\n",
      },
      expectedFiles: ['src/forte.ts'],
    },
    {
      name: 'Forte.js tokenization in HTML template',
      files: {
        'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
        'views/pay.html': '<script src="https://api.forte.net/js/v1"></script><input forte-data="account_number" />\n',
      },
      expectedFiles: ['views/pay.html'],
    },
    {
      name: 'Forte Checkout v2 in Razor/HTML template',
      files: {
        'App.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
        'Views/Billing/Pay.cshtml': '<script src="https://checkout.forte.net/v2/js"></script><div id="fco_embedded"></div>\n',
      },
      expectedFiles: ['Views/Billing/Pay.cshtml'],
    },
    {
      name: 'Secure Web Pay hosted link in JSP',
      files: {
        'pom.xml': '<project><dependencies><dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId><version>3.3.0</version></dependency></dependencies></project>',
        'src/main/webapp/pay.jsp': '<form action="https://swp.paymentsgateway.net/swp/co/default.aspx"><input name="pg_api_login_id" /></form>\n',
      },
      expectedFiles: ['src/main/webapp/pay.jsp'],
    },
    {
      name: 'BillPay hosted link in ERB',
      files: {
        Gemfile: "source 'https://rubygems.org'\ngem 'rails'\n",
        'app/views/bills/pay.erb': '<a href="https://billpay.forte.net/acme">Pay Bill</a>\n',
      },
      expectedFiles: ['app/views/bills/pay.erb'],
    },
    {
      name: 'Forte Checkout embed in Blazor Razor component',
      files: {
        'App.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web"></Project>',
        'Components/Pay.razor': '<button api_access_id="key" method="sale" fco_embedded="true">Pay</button>\n',
      },
      expectedFiles: ['Components/Pay.razor'],
    },
    {
      name: 'Legacy AGI / SOAP PaymentsGateway in Python',
      files: {
        'requirements.txt': 'fastapi==0.115.0\n',
        'app/agi.py': "ENDPOINT = 'https://ws.paymentsgateway.net/pg/paymentsgateway.asmx'\npayload = {'pg_merchant_id': '111111', 'pg_transaction_type': '20'}\n",
      },
      expectedFiles: ['app/agi.py'],
    },
    {
      name: 'FTP/PGP batch upload host',
      files: {
        'requirements.txt': 'django==5.1.0\n',
        'billing/batch.py': "SFTP_HOST = 'ftp.paymentsgateway.net'\n",
      },
      expectedFiles: ['billing/batch.py'],
    },
    {
      name: 'iCG Pay / iCheckGateway SOAP and REST',
      files: {
        'Gemfile': "source 'https://rubygems.org'\ngem 'rails'\n",
        'app/services/icg.rb': "URL = 'https://api.icheckgateway.com/service.asmx'\nPARAMS = { APIMethod: 'ProcessCheck' }\n",
      },
      expectedFiles: ['app/services/icg.rb'],
    },
    {
      name: 'CSG Forte React Native SDK package',
      files: {
        'package.json': JSON.stringify({ dependencies: { react: '19.0.0', '@fortepayments/forte-react-native-sdk': '^1.0.0' } }),
        'src/mobilePay.ts': "import { Forte } from '@fortepayments/forte-react-native-sdk';\n",
      },
      expectedFiles: ['src/mobilePay.ts'],
      expectedPackages: ['@fortepayments/forte-react-native-sdk'],
    },
  ];

  for (const c of positiveCases) {
    const dir = tempDir(`forte-${c.name.replaceAll(/[^a-z0-9]+/gi, '-')}`);
    writeFiles(dir, c.files);
    const facts = discover(dir, []);
    assert.deepEqual(facts.providers, ['csg-forte'], c.name);
    assert.equal(PROVIDER_LABEL['csg-forte'], 'CSG Forte');
    assert.ok(PROVIDER_NAMES.includes('csg-forte'));
    assert.deepEqual(facts.providerDetails[0]?.files, c.expectedFiles, c.name);
    assert.deepEqual(facts.providerDetails[0]?.packages, c.expectedPackages ?? [], c.name);
    assert.ok(programSkills('integration', facts.providers).includes('straddle-migrate'), c.name);
  }
});

test('CSG Forte detection avoids false positives on unrelated forte npm packages, comments, and tests', () => {
  const decoyRepo = tempDir('forte-decoy');
  writeFiles(decoyRepo, {
    'package.json': JSON.stringify({
      dependencies: {
        react: '19.0.0',
        '@forte-ui/react': '^1.0.0',
        'forte-ui': '^1.0.0',
        '@forteplatforms/sdk': '^1.0.0',
      },
    }),
    'src/ui.tsx': [
      "import { Button } from '@forte-ui/react';",
      '// Migrated away from https://api.forte.net/v3 years ago',
      '/* https://checkout.forte.net/v2/js */',
      'export const schedule = "monthly forte billpay";',
    ].join('\n'),
    'views/Commented.vue': '<template><!-- https://checkout.forte.net/v2/js --></template>\n<script>\n// https://api.forte.net/v3\n/* forte.createToken(data) */\nexport default {};\n</script>\n',
    'views/pay.erb': '<%# https://swp.paymentsgateway.net/swp/co/default.aspx %>\n<p>Pay online</p>\n',
    'views/pay.hbs': '{{!-- https://billpay.forte.net/demo --}}{{! pg_api_login_id }}\n',
    'views/pay.twig': '{# https://api.icheckgateway.com/service.asmx #}\n',
    'views/pay.blade.php': '{{-- <script src="https://api.forte.net/js/v1"></script> --}}\n<!-- https://billpay.forte.net/demo -->\n<p>Plain Blade</p>\n',
    'Components/OldPay.razor': '@* <script src="https://api.forte.net/js/v1"></script> *@\n<p>No Forte</p>\n',
    'views/Pay.spec.vue': '<script src="https://api.forte.net/js/v1"></script>\n',
    'views/checkout.test.html': '<script src="https://api.forte.net/js/v1"></script>\n',
    'scripts/legacy.pl': "# https://ws.paymentsgateway.net/pg/paymentsgateway.asmx\nmy $x = 'ok';\n",
    'Legacy/Pay.vb': "' pg_merchant_id = 111111\nDim x As Integer = 1\n",
    'tests/forte.test.ts': "const url = 'https://api.forte.net/v3/organizations/org_1/locations/loc_1/transactions';\n",
  });
  const facts = discover(decoyRepo, []);
  assert.deepEqual(facts.providers, []);
});

test('detects co-installed Plaid Link or Quiltt alongside CSG Forte as bankLink without misclassifying Quiltt as a migration provider', () => {
  const plaidAndForte = tempDir('forte-with-plaid');
  writeFiles(plaidAndForte, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0', plaid: '30.0.0' } }),
    'src/link.ts': 'await plaid.linkTokenCreate({ products: [Products.Auth] });\nawait plaid.itemPublicTokenExchange({ public_token });\n',
    'src/forte.ts': "await fetch('https://api.forte.net/v3/organizations/org_1/locations/loc_1/transactions');\n",
  });
  const plaidFacts = discover(plaidAndForte, []);
  assert.deepEqual(plaidFacts.providers, ['csg-forte']);
  assert.deepEqual(plaidFacts.bankLink, { source: 'plaid', processorTokens: false });

  const quilttAndForte = tempDir('forte-with-quiltt');
  writeFiles(quilttAndForte, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0', '@quiltt/client': '^2.4.0' } }),
    'src/quiltt.ts': "await fetch('https://api.quiltt.io/v1/accounts/acc_1/processor_tokens', { method: 'POST' });\n",
    'src/icg.ts': "await fetch('https://portal.icheckgateway.com/pay');\n",
  });
  const quilttFacts = discover(quilttAndForte, []);
  assert.deepEqual(quilttFacts.providers, ['csg-forte']);
  assert.deepEqual(quilttFacts.bankLink, { source: 'quiltt', processorTokens: true });

  // Source-only direct HTTP Plaid Link + Quiltt inside a Vue template, plus coexistence keeping both connectors.
  const bothConnectors = tempDir('forte-plaid-and-quiltt');
  writeFiles(bothConnectors, {
    'package.json': JSON.stringify({ dependencies: { express: '4.21.0' } }),
    'src/forte.ts': "const params = { pg_transaction_type: '20', ecom_payment_check_trn: '021000021', pg_response_code: 'A01' };\n",
    'src/plaidHttp.ts': "await fetch('https://sandbox.plaid.com/link/token/create', { method: 'POST' });\n",
    'views/Connect.vue': "<script>\nawait fetch('https://api.quiltt.io/v1/accounts/acc_1/processor_tokens', { method: 'POST' });\n</script>\n",
  });
  const bothFacts = discover(bothConnectors, []);
  assert.deepEqual(bothFacts.providers, ['csg-forte']);
  assert.deepEqual(bothFacts.manifestProviders, []);
  assert.deepEqual(bothFacts.bankLink, { source: 'quiltt', processorTokens: true });
  assert.deepEqual(bothFacts.bankLinks, [
    { source: 'quiltt', processorTokens: true },
    { source: 'plaid', processorTokens: false },
  ]);

  // Svelte `{#if}` / `{#each}` blocks must NEVER be stripped by Twig `{# ... #}` comment rules,
  // while multiline Perl POD blocks (`=pod ... =cut`) must be stripped completely.
  const svelteAndPod = tempDir('forte-svelte-pod');
  writeFiles(svelteAndPod, {
    'package.json': JSON.stringify({ dependencies: { express: '^4.21.0' } }),
    'views/Pay.svelte': '{#if showCheckout}\n<script src="https://api.forte.net/js/v1"></script>\n{/if}\n',
    'scripts/legacy.pl': '=pod\nhttps://api.forte.net/v3/organizations/org_1/locations/loc_1/transactions\n=cut\nprint "ok";\n',
  });
  const sveltePodFacts = discover(svelteAndPod, []);
  assert.deepEqual(sveltePodFacts.providers, ['csg-forte']);
  assert.deepEqual(sveltePodFacts.providerDetails, [
    { name: 'csg-forte', manifests: [], packages: [], files: ['views/Pay.svelte'] },
  ]);

  // Manifest-declared Plaid with Link calls exclusively in a Vue template classifies as Link-only (not Transfer migration).
  const vuePlaid = tempDir('plaid-vue-template');
  writeFiles(vuePlaid, {
    'package.json': JSON.stringify({ dependencies: { plaid: '^30.0.0' } }),
    'views/LinkBank.vue': "<script>\nawait fetch('https://sandbox.plaid.com/link/token/create', { method: 'POST' });\n</script>\n",
  });
  const vuePlaidFacts = discover(vuePlaid, []);
  assert.deepEqual(vuePlaidFacts.providers, []);
  assert.deepEqual(vuePlaidFacts.manifestProviders, ['plaid']);
  assert.deepEqual(vuePlaidFacts.bankLink, { source: 'plaid', processorTokens: false });

  // Direct-HTTP Plaid Identity Verification (including split frontend CDN script + backend IDV token) must NOT register as a bankLink.
  const directIdv = tempDir('plaid-direct-idv');
  writeFiles(directIdv, {
    'package.json': JSON.stringify({ dependencies: { express: '^4.21.0' } }),
    'views/kyc.html': '<script src="https://cdn.plaid.com/link/v2/stable/link-initialize.js"></script>\n',
    'src/kyc.ts': "await fetch('https://sandbox.plaid.com/link/token/create', { body: JSON.stringify({ products: ['identity_verification'] }) });\n",
  });
  const directIdvFacts = discover(directIdv, []);
  assert.deepEqual(directIdvFacts.providers, []);
  assert.equal(directIdvFacts.bankLink, null);

  // Incomplete template scan (excluded .vue file) must keep manifest-declared Plaid in providers conservatively.
  const excludedTemplatePlaid = tempDir('plaid-excluded-template');
  writeFiles(excludedTemplatePlaid, {
    'package.json': JSON.stringify({ dependencies: { plaid: '^30.0.0' } }),
    'src/link.ts': "await plaid.linkTokenCreate({ products: ['auth'] });\n",
    'views/SecretTransfer.vue': "<script>\nawait plaid.transferCreate({ amount: '10.00' });\n</script>\n",
  });
  const excludedTemplateFacts = discover(excludedTemplatePlaid, ['views/SecretTransfer.vue']);
  assert.deepEqual(excludedTemplateFacts.providers, ['plaid']);

  // Bounded linear-time template comment stripping on large adversarial templates (unclosed Svelte, Perl POD, unclosed `<script `, and repeated complete `<script></script>` with no `<style>`).
  const perfDir = tempDir('forte-template-perf');
  writeFiles(perfDir, {
    'package.json': JSON.stringify({ dependencies: { express: '^4.21.0' } }),
    'views/Huge.svelte': '{#if a}\n'.repeat(8000) + '<script src="https://api.forte.net/js/v1"></script>\n',
    'views/UnclosedScript.html': '<script '.repeat(12000) + '\n',
    'views/ManyScripts.html': '<script></script>'.repeat(15000) + '\n',
    'scripts/Huge.pl': '=pod\ncomment line\n'.repeat(4000) + '=cut\n',
  });
  const t0 = performance.now();
  const perfFacts = discover(perfDir, []);
  const elapsedMs = performance.now() - t0;
  assert.deepEqual(perfFacts.providers, ['csg-forte']);
  assert.ok(elapsedMs < 2_000, `Expected bounded template scan (<2s), took ${elapsedMs.toFixed(1)}ms`);

  // Manifest-only Quiltt declaration (no Quiltt API calls in source) still registers Quiltt bankLink with quilttInManifest=true.
  const manifestQuiltt = tempDir('quiltt-manifest-only');
  writeFiles(manifestQuiltt, {
    'package.json': JSON.stringify({ dependencies: { express: '^4.21.0', '@quiltt/react': '^3.0.0' } }),
    'src/index.ts': 'export {};\n',
  });
  const mqFacts = discover(manifestQuiltt, []);
  assert.deepEqual(mqFacts.providers, []);
  assert.deepEqual(mqFacts.bankLink, { source: 'quiltt', processorTokens: false });
  assert.equal(mqFacts.quilttInManifest, true);

  // Declared non-Forte providers (e.g. Stripe) are also discovered when integration points live inside template files.
  const stripeTemplate = tempDir('stripe-in-vue');
  writeFiles(stripeTemplate, {
    'package.json': JSON.stringify({ dependencies: { stripe: '^17.0.0' } }),
    'views/Billing.vue': "<script>\nimport Stripe from 'stripe';\n</script>\n",
  });
  const stripeTemplateFacts = discover(stripeTemplate, []);
  assert.deepEqual(stripeTemplateFacts.providers, ['stripe']);
  assert.deepEqual(stripeTemplateFacts.providerDetails[0]?.files, ['views/Billing.vue']);
});
