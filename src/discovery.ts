import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { field, parseJson } from './json.ts';
import { sanitize } from './tui.ts';

// Bounds keep discovery predictable in large repositories.
const MAX_FILES = 5000;
const MAX_DEPTH = 12;
const MAX_HASH_BYTES = 5 * 1024 * 1024;

// Generated or dependency trees: skipped silently, never secrets by themselves.
export const SKIPPED_DIRS: Record<string, true> = {
  '.git': true, node_modules: true, '.straddle-wizard': true, dist: true, build: true, '.next': true, vendor: true, target: true,
  '.venv': true, venv: true, __pycache__: true, bin: true, obj: true, coverage: true, '.turbo': true, '.cache': true,
  '.direnv': true, '.pnpm-store': true, '.yarn': true,
};

export type ExclusionReason =
  | 'environment file'
  | 'private key or certificate'
  | 'credential or CLI configuration'
  | 'configured sensitive path'
  | 'symlink escapes the repository'
  | 'symlink not followed'
  | 'unreadable';

export interface Exclusion { path: string; reason: ExclusionReason }

export function sensitiveReason(name: string): ExclusionReason | null {
  if (name.startsWith('.env')) return 'environment file';
  if (/\.(pem|key|p12|pfx|jks|keystore|crt|cer|der)$/i.test(name) || /^id_(rsa|dsa|ecdsa|ed25519)/.test(name)) return 'private key or certificate';
  if (/^\.(npmrc|pypirc|netrc|git-credentials|aws|ssh|gnupg|docker|kube|config|straddle.*)$/.test(name) || /secret|credential|\.tfvars$/i.test(name)) {
    return 'credential or CLI configuration';
  }
  return null;
}

// The regular expression pattern discovery and the payment review's session-state script (`writeExcludes` in review.ts)
// use to match the same `--exclude` globs.
export function globPattern(glob: string): string {
  const normalized = glob
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
  const body = normalized
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000')
    .replace(/\*\*/g, '\u0001')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '(.*/)?')
    .replace(/\u0001/g, '.*');
  return `^${body}$`;
}

function globToRegExp(glob: string): RegExp {
  return new RegExp(globPattern(glob));
}

// `hidden`: excluded directories, and symlinks that may lead to one or to source, whose contents the walk never saw.
interface Walk { files: string[]; excluded: Exclusion[]; hidden: string[]; truncated: boolean; rootError?: string }

export function isPythonVenvDir(abs: string): boolean {
  try {
    return lstatSync(join(abs, 'pyvenv.cfg')).isFile();
  } catch {
    return false;
  }
}

function rootAccessError(repo: string, err: unknown): string {
  const code = err !== null && typeof err === 'object' && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  if (code === 'ENOENT') return `I couldn't read ${repo}: path does not exist`;
  if (code === 'EACCES' || code === 'EPERM') return `I couldn't read ${repo}: permission denied`;
  if (code === 'ENOTDIR') return `I couldn't read ${repo}: not a directory`;
  return `I couldn't read ${repo}`;
}

function walk(repo: string, exclude: readonly string[]): Walk {
  const result: Walk = { files: [], excluded: [], hidden: [], truncated: false };
  let root: string;
  try {
    root = realpathSync(repo);
  } catch (err) {
    result.excluded.push({ path: '.', reason: 'unreadable' });
    result.rootError = rootAccessError(repo, err);
    return result;
  }
  const configured = exclude.map(globToRegExp);
  const visit = (dir: string, depth: number) => {
    let names: string[];
    // A directory that cannot be listed, or an entry that disappears while it is walked, is skipped and named.
    try {
      names = readdirSync(dir).sort();
    } catch (err) {
      const rel = relative(root, dir).split(sep).join('/') || '.';
      result.excluded.push({ path: rel, reason: 'unreadable' });
      if (depth === 0) result.rootError = rootAccessError(repo, err);
      return;
    }
    const subdirs: string[] = [];
    for (const name of names) {
      if (result.files.length >= MAX_FILES) { result.truncated = true; return; }
      const abs = join(dir, name);
      const rel = relative(root, abs).split(sep).join('/');
      let info;
      try { info = lstatSync(abs); } catch { result.excluded.push({ path: rel, reason: 'unreadable' }); continue; }
      if (info.isDirectory() && (Object.hasOwn(SKIPPED_DIRS, name) || (name === 'env' && isPythonVenvDir(abs)))) continue;
      if (info.isSymbolicLink()) {
        let target: string | null = null;
        try { target = realpathSync(abs); } catch { target = null; }
        const inside = target !== null && (target === root || target.startsWith(root + sep));
        result.excluded.push({ path: rel, reason: inside ? 'symlink not followed' : 'symlink escapes the repository' });
        // Whether the unfollowed link could hide app source, from its target's metadata only (stat opens no file): a
        // directory or a source file could, a document can't, and a target that can't be inspected could. A dependency
        // tree's name never counts, as for a real directory.
        if (!Object.hasOwn(SKIPPED_DIRS, name)) {
          let hides = true;
          try {
            const linked = statSync(abs);
            hides = linked.isDirectory() || (linked.isFile() && (SOURCE.test(name) || SOURCE.test(target ?? '')));
          } catch { /* dangling or unreadable: hides = true */ }
          if (hides) result.hidden.push(rel);
        }
        continue;
      }
      const reason = sensitiveReason(name) ?? (configured.some((re) => re.test(rel)) ? 'configured sensitive path' : null);
      if (reason) {
        result.excluded.push({ path: rel, reason });
        if (info.isDirectory()) result.hidden.push(rel);
        continue;
      }
      if (info.isDirectory()) {
        if (depth >= MAX_DEPTH) { result.truncated = true; continue; }
        subdirs.push(abs);
      } else if (info.isFile()) {
        result.files.push(rel);
      }
    }
    for (const sub of subdirs) {
      if (result.files.length >= MAX_FILES) { result.truncated = true; return; }
      visit(sub, depth + 1);
    }
  };
  visit(root, 0);
  return result;
}

// Opens a regular file without following a symlink, even one swapped in after the walk, and without blocking on a
// FIFO. Null when it cannot be opened that way.
export function openRegular(abs: string): { fd: number; size: number; mtimeMs: number } | null {
  let fd: number;
  try { fd = openSync(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return null; }
  const info = fstatSync(fd);
  if (info.isFile()) return { fd, size: info.size, mtimeMs: info.mtimeMs };
  closeSync(fd);
  return null;
}

export type RepoFile = { kind: 'absent' } | { kind: 'skipped'; reason: string } | { kind: 'read'; text: string; sha256: string };

// Reads one top-level repository file under the same boundary as discovery: never a symlink, a sensitive file or
// a configured sensitive path.
export function readRepoFile(root: string, name: string, exclude: readonly string[]): RepoFile {
  const abs = join(root, name);
  let info;
  try { info = lstatSync(abs); } catch { return { kind: 'absent' }; }
  const reason = info.isSymbolicLink() ? "it's a symlink, and I never follow symlinks"
    : sensitiveReason(name) ?? (exclude.map(globToRegExp).some((re) => re.test(name)) ? "it's a configured sensitive path" : null);
  if (reason) return { kind: 'skipped', reason };
  const file = openRegular(abs);
  if (!file) return { kind: 'skipped', reason: "it isn't a regular file I can open" };
  try {
    const bytes = readFileSync(file.fd);
    return { kind: 'read', text: bytes.toString('utf8'), sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    closeSync(file.fd);
  }
}

export interface Detected { value: string; evidence: string[] }
export interface StraddleSdk { package: string; version: string; manifest: string }

// Dependency declarations can contain authenticated URLs or local paths instead of a version.
export function isStraddleSdkVersion(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && /^[A-Za-z0-9.*+~^<>=!|,()[\] _-]*$/.test(value);
}

export const PROVIDER_NAMES = ['stripe', 'plaid', 'moov', 'dwolla', 'modern-treasury', 'csg-forte'] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export const MAX_PROVIDER_MANIFESTS = 20;
export const MAX_PROVIDER_PACKAGES = 20;
export const MAX_PROVIDER_FILES = 20;
export const MAX_STRADDLE_FILES = MAX_PROVIDER_FILES;
export const STRADDLE_CAPABILITIES = ['charges', 'payouts', 'paykeys', 'bridge', 'embed', 'returns'] as const;
export type StraddleCapability = (typeof STRADDLE_CAPABILITIES)[number];
export const STRADDLE_CAPABILITY_LABEL: Record<StraddleCapability, string> = {
  charges: 'Charges',
  payouts: 'Payouts',
  paykeys: 'Paykeys',
  bridge: 'Bridge',
  embed: 'Embed',
  returns: 'Returns & reversals',
};
export const STRADDLE_NOTIFICATIONS = ['webhook', 'fifo_endpoint', 'polling_endpoint', 'status_polling'] as const;
export type StraddleNotification = (typeof STRADDLE_NOTIFICATIONS)[number];
export const STRADDLE_NOTIFICATION_LABEL: Record<StraddleNotification, string> = {
  webhook: 'Webhooks',
  fifo_endpoint: 'FIFO endpoint',
  polling_endpoint: 'Polling endpoint',
  status_polling: 'Status polling',
};

export function isStraddleCapability(value: unknown): value is StraddleCapability {
  return typeof value === 'string' && Object.hasOwn(STRADDLE_CAPABILITY_LABEL, value);
}

export function isStraddleNotification(value: unknown): value is StraddleNotification {
  return typeof value === 'string' && Object.hasOwn(STRADDLE_NOTIFICATION_LABEL, value);
}

export interface StraddleUsage {
  capabilities: StraddleCapability[];
  notifications: StraddleNotification[];
  directApi: boolean;
  files: string[];
}
const MAX_PROVIDER_PATH_LENGTH = 260;
const MAX_PROVIDER_PACKAGE_LENGTH = 160;
const CONTROL_CHARS = /[\x00-\x1f\x7f-\x9f]/;
const SAFE_PACKAGE_NAME = /^[A-Za-z0-9@._:/-]+$/;

export function isProviderPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_PROVIDER_PATH_LENGTH) return false;
  if (CONTROL_CHARS.test(value) || value.startsWith('/') || value.includes('\\') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

export function isProviderPackage(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_PROVIDER_PACKAGE_LENGTH
    && value === value.trim()
    && !CONTROL_CHARS.test(value)
    && !value.includes('..')
    && SAFE_PACKAGE_NAME.test(value);
}

export interface ProviderDetection {
  name: ProviderName;
  manifests: string[];
  packages: string[];
  files: string[];
}

export interface WorkspaceApp {
  path: string;
  language: string;
  framework: string;
}

export type EnvFile = '.env.local' | '.env';

export interface RepoFacts {
  root: string;
  language: Detected;
  framework: Detected;
  // Env file matched to the project's detected env loader from manifests (never reads .env* files).
  envFile: EnvFile | null;
  straddleSdk: StraddleSdk | null;
  // Active Straddle SDK and direct API usage found in non-test application source files. Null when none was found.
  straddleUsage: StraddleUsage | null;
  // Providers to migrate from. A declared Plaid leaves only when the whole scan shows Link calls and no Transfer or
  // Identity Verification call.
  providers: ProviderName[];
  // Manifest-declared providers before Link-only Plaid filtering or source-only gateway detection.
  manifestProviders?: ProviderName[];
  // True when a manifest declares a Quiltt package (distinguishes manifest provenance from source/template detection).
  quilttInManifest?: boolean;
  // Evidence for each provider in `providers`: manifests, SDK packages, and bounded source integration points.
  providerDetails: ProviderDetection[];
  // Primary bank connection the code already uses (Plaid Link or Quiltt): a Plan decision, not a migration.
  bankLink: BankLink | null;
  // All detected bank connections (e.g., when both Plaid Link and Quiltt coexist in the same repository).
  bankLinks?: BankLink[];
  // Detected candidate app directories under apps/*, services/*, or packages/* in a monorepo.
  workspaceApps: WorkspaceApp[];
  files: number;
  excluded: Exclusion[];
  truncated: boolean;
  errors: string[];
}

type Ecosystem = 'node' | 'python' | 'ruby' | 'go' | 'csharp' | 'java' | 'php' | 'rust';

const FRAMEWORKS: Record<Ecosystem, Array<[string | RegExp, string]>> = {
  node: [['next', 'Next.js'], ['@nestjs/core', 'NestJS'], ['@remix-run/node', 'Remix'], ['@sveltejs/kit', 'SvelteKit'], ['nuxt', 'Nuxt'], ['express', 'Express'], ['fastify', 'Fastify'], ['hono', 'Hono'], ['koa', 'Koa'], ['react', 'React'], ['vue', 'Vue'], ['vite', 'Vite']],
  python: [['django', 'Django'], ['fastapi', 'FastAPI'], ['flask', 'Flask']],
  ruby: [['rails', 'Rails'], ['sinatra', 'Sinatra']],
  go: [['github.com/gin-gonic/gin', 'Gin'], ['github.com/labstack/echo', 'Echo'], ['github.com/go-chi/chi', 'chi'], ['github.com/gofiber/fiber', 'Fiber']],
  csharp: [['Microsoft.NET.Sdk.Web', 'ASP.NET Core']],
  java: [
    [/^org\.springframework\.boot(?::spring-boot-starter.*)?$/, 'Spring Boot'],
    [/^io\.quarkus(?::quarkus-.*)?$/, 'Quarkus'],
    [/^io\.micronaut(?:\.[^:]+)?(?::micronaut-.*)?$/, 'Micronaut'],
    [/^io\.dropwizard:dropwizard-/, 'Dropwizard'],
    [/^io\.ktor(?:\.plugin|:ktor-)/, 'Ktor'],
  ],
  php: [
    ['laravel/framework', 'Laravel'],
    ['symfony/framework-bundle', 'Symfony'],
    ['symfony/http-kernel', 'Symfony'],
    ['slim/slim', 'Slim'],
    ['cakephp/cakephp', 'CakePHP'],
    ['codeigniter4/framework', 'CodeIgniter'],
  ],
  rust: [
    ['axum', 'Axum'],
    ['actix-web', 'Actix Web'],
    ['rocket', 'Rocket'],
    ['warp', 'Warp'],
    ['poem', 'Poem'],
  ],
};

const ENV_LOCAL_DEPS: Partial<Record<Ecosystem, readonly string[]>> = {
  node: ['next', 'vite', '@sveltejs/kit'],
};

const DOTENV_DEPS: Partial<Record<Ecosystem, readonly (string | RegExp)[]>> = {
  node: ['nuxt', 'dotenv'],
  python: [/^python[-_]dotenv$/],
  ruby: ['dotenv', 'dotenv-rails'],
  go: ['github.com/joho/godotenv'],
  csharp: ['DotNetEnv'],
};

interface ProviderSpec {
  name: ProviderName;
  label: string;
  packagePattern: RegExp;
  sourcePattern: RegExp;
  // Providers without standard backend SDK packages are also detected directly from live app source and templates.
  sourceDetect?: boolean;
}

const PROVIDER_SPECS: readonly ProviderSpec[] = [
  {
    name: 'stripe',
    label: 'Stripe',
    packagePattern: /^(?:stripe|@stripe\/stripe-js|stripe\.net|com\.stripe:stripe-java|stripe\/stripe-php|async-stripe|stripe-rust|github\.com\/stripe\/stripe-go(?:\/.*)?)$/i,
    sourcePattern: new RegExp([
      String.raw`from\s+['"](?:stripe|@stripe\/stripe-js)['"]`,
      String.raw`require\s*\(\s*['"](?:stripe|@stripe\/stripe-js)['"]\s*\)`,
      String.raw`\b(?:import|from)\s+stripe\b`,
      String.raw`\brequire\s+['"]stripe['"]`,
      String.raw`\bnew\s+Stripe\s*\(`,
      String.raw`\bStripe::`,
      String.raw`\busing\s+Stripe\b`,
      String.raw`\bimport\s+com\.stripe\b`,
      String.raw`\buse\s+Stripe\\`,
      String.raw`\\Stripe\\`,
      String.raw`\buse\s+(?:async_)?stripe\b`,
      String.raw`github\.com\/stripe\/stripe-go\b`,
      String.raw`api\.stripe\.com\b`,
      String.raw`\b(?:us_bank_account|payment_intents|paymentIntents|setup_intents|setupIntents|financial_connections|financialConnections|mandate_data|verify_with_microdeposits|verifyMicrodeposits|collectBankAccountForPayment|confirmUsBankAccountPayment|transfer_group|ach_debit|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)\b`,
      String.raw`transfer_data\[destination\]`,
      String.raw`\.constructEvent\s*\(`,
      String.raw`\bStripe-(?:Signature|Account)\b`,
    ].join('|'), 'i'),
  },
  {
    name: 'plaid',
    label: 'Plaid',
    packagePattern: /^(?:plaid|plaid-python|going\.plaid|com\.plaid:plaid-java|tomorrow-ideas\/plaid-sdk-php|github\.com\/plaid\/plaid-go(?:\/.*)?)$/i,
    sourcePattern: new RegExp([
      String.raw`from\s+['"](?:plaid|react-plaid-link)['"]`,
      String.raw`require\s*\(\s*['"](?:plaid|react-plaid-link)['"]\s*\)`,
      String.raw`\b(?:import|from)\s+plaid\b`,
      String.raw`\brequire\s+['"]plaid['"]`,
      String.raw`\bnew\s+PlaidApi\s*\(`,
      String.raw`\bPlaid::`,
      String.raw`\busing\s+Going\.Plaid\b`,
      String.raw`\bimport\s+com\.plaid\b`,
      String.raw`\buse\s+TomorrowIdeas\\Plaid\b`,
      String.raw`github\.com\/plaid\/plaid-go\b`,
      String.raw`(?:cdn|sandbox|development|production)\.plaid\.com\b`,
      String.raw`\.(?:transfer_?event_?sync|auth_?get)\s*\(`,
      String.raw`['"\x60}](?:https:\/\/[a-z]+\.plaid\.com)?\/(?:transfer\/event\/sync|auth\/get)\b`,
      String.raw`\b(?:TRANSFER_EVENTS_UPDATE|Plaid-Verification|PLAID_CLIENT_ID|PLAID_SECRET|PLAID_ENV)\b`,
    ].join('|'), 'i'),
  },
  {
    name: 'moov',
    label: 'Moov',
    packagePattern: /^(?:@moovio\/.*|moov|moovio[-_]sdk|moov_ruby|moov\.sdk|moov\/moov-php|io\.moov:.*|github\.com\/moovfinancial\/.*)$/i,
    sourcePattern: new RegExp([
      String.raw`from\s+['"]@moovio\/[^'"]+['"]`,
      String.raw`require\s*\(\s*['"]@moovio\/[^'"]+['"]\s*\)`,
      String.raw`\b(?:import|from)\s+moovio_sdk\b`,
      String.raw`\brequire\s+['"]moov_ruby['"]`,
      String.raw`\bnew\s+Moov\s*\(`,
      String.raw`\bMoov::`,
      String.raw`\busing\s+Moov\.Sdk\b`,
      String.raw`\bimport\s+io\.moov\b`,
      String.raw`\buse\s+Moov\\`,
      String.raw`github\.com\/moovfinancial\/moov-go\b`,
      String.raw`api\.moov\.io\b`,
      String.raw`\b(?:X-Moov-Version|ach-debit-collect|ach-credit-standard|ach-credit-same-day|achDetails|paymentMethodID|MOOV_PUBLIC_KEY|MOOV_SECRET_KEY|MOOV_ACCOUNT_ID)\b`,
      String.raw`\/accounts\/[^'"\s]+\/transfers\b`,
    ].join('|'), 'i'),
  },
  {
    name: 'dwolla',
    label: 'Dwolla',
    packagePattern: /^(?:dwolla-v2|dwollav2|dwolla_v2|dwolla|dwolla\.client|com\.dwolla:.*|dwolla\/dwolla-php|dwolla\/dwollaswagger)$/i,
    sourcePattern: new RegExp([
      String.raw`from\s+['"](?:dwolla-v2|dwolla)['"]`,
      String.raw`require\s*\(\s*['"](?:dwolla-v2|dwolla)['"]\s*\)`,
      String.raw`\b(?:import|from)\s+dwollav2\b`,
      String.raw`\brequire\s+['"]dwolla_v2['"]`,
      String.raw`\bDwollaV2::`,
      String.raw`\busing\s+Dwolla\.Client\b`,
      String.raw`\bimport\s+com\.dwolla\b`,
      String.raw`\buse\s+Dwolla(?:Swagger)?\\`,
      String.raw`api(?:-sandbox)?\.dwolla\.com\b`,
      String.raw`application\/vnd\.dwolla\.v1\.hal\+json`,
      String.raw`['"\x60}]\/(?:funding-sources|mass-payments|on-demand-authorizations)\b`,
      String.raw`\b(?:X-Request-Signature-SHA-256|X-Dwolla-Topic|DWOLLA_KEY|DWOLLA_SECRET|DWOLLA_WEBHOOK_SECRET)\b`,
      String.raw`dwolla-web\.js\b`,
      String.raw`\bdwolla\.(?:Client|post|get|auth)\b`,
    ].join('|'), 'i'),
  },
  {
    name: 'modern-treasury',
    label: 'Modern Treasury',
    packagePattern: /^(?:modern-treasury|modern_treasury|com\.moderntreasury:.*|github\.com\/modern-treasury\/.*)$/i,
    sourcePattern: new RegExp([
      String.raw`from\s+['"]modern-treasury['"]`,
      String.raw`require\s*\(\s*['"]modern-treasury['"]\s*\)`,
      String.raw`\b(?:import|from)\s+modern_treasury\b`,
      String.raw`\brequire\s+['"]modern_treasury['"]`,
      String.raw`\bnew\s+ModernTreasury\s*\(`,
      String.raw`\bModernTreasury::`,
      String.raw`github\.com\/modern-treasury\/modern-treasury-go\b`,
      String.raw`\bimport\s+com\.moderntreasury\b`,
      String.raw`app\.moderntreasury\.com\/api\b`,
      String.raw`\bpayment_?[Oo]rders\.(?:create|update|retrieve|list)\s*\(`,
      String.raw`['"\x60}]\/api\/(?:payment_orders|counterparties|external_accounts)\b`,
      String.raw`\b(?:originating_account_id|receiving_account_id|plaid_processor_token|MODERN_TREASURY_API_KEY|MODERN_TREASURY_ORGANIZATION_ID|MODERN_TREASURY_WEBHOOK_KEY)\b`,
    ].join('|'), 'i'),
  },
  {
    name: 'csg-forte',
    label: 'CSG Forte',
    sourceDetect: true,
    packagePattern: /^(?:@fortepayments\/.*|forte-payments(?:[-_].*)?|forte\.payments(?:\..*)?)$/i,
    sourcePattern: new RegExp([
      String.raw`from\s+['"]@fortepayments\/[^'"]+['"]`,
      String.raw`require\s*\(\s*['"]@fortepayments\/[^'"]+['"]\s*\)`,
      String.raw`\b(?:api|sandbox|checkout|billpay|console|login|restdocs)\.forte\.net\b`,
      String.raw`\b(?:api|rest|portal|portals|ot|partnerzone|ach|process)\.icheckgateway\.com\b`,
      String.raw`\b(?:swp|ws|sandbox|ftp|vt)\.paymentsgateway\.net\b`,
      String.raw`\bX-Forte-(?:Auth-Organization-Id|Signature|Utc-Time?)\b`,
      String.raw`\bforte-api-login-id\b`,
      String.raw`\bforte-data\s*=`,
      String.raw`\bforte\.createToken\s*\(`,
      String.raw`\bfco[-_]embedded\b`,
      String.raw`\bpg_(?:api_login_id|merchant_id|transaction_type|ts_hash|onetime_token|response_type|response_code)\b`,
      String.raw`\becom_payment_check_(?:account(?:_trn|_type)?|trn)\b`,
      String.raw`\bICheckGateway\b`,
      String.raw`['"]?APIMethod['"]?\s*[:=]\s*['"]ProcessCheck['"]`,
      String.raw`\bFORTE_(?:API_ACCESS_ID|API_SECURE_KEY|API_LOGIN_ID|ORGANIZATION_ID|ORG_ID|LOCATION_ID|WEBHOOK_KEY|SECURE_TRANSACTION_KEY)\b`,
      String.raw`\b(?:ICG|ICHECKGATEWAY)_(?:API_TOKEN|GATEWAY_KEY|MERCHANT_ID)\b`,
    ].join('|'), 'i'),
  },
];

const SOURCE_DETECT_PROVIDERS: readonly ProviderName[] = PROVIDER_SPECS
  .filter((spec) => spec.sourceDetect)
  .map((spec) => spec.name);

const PROVIDER_BY_NAME: Record<ProviderName, ProviderSpec> = Object.fromEntries(
  PROVIDER_SPECS.map((spec) => [spec.name, spec]),
) as Record<ProviderName, ProviderSpec>;

export const PROVIDER_LABEL: Record<ProviderName, string> = Object.fromEntries(
  PROVIDER_SPECS.map((spec) => [spec.name, spec.label]),
) as Record<ProviderName, string>;

export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === 'string' && Object.hasOwn(PROVIDER_BY_NAME, value);
}

export function providerReference(provider: ProviderName): string {
  return `references/providers/${provider}.md`;
}

// `processorTokens`: the code requests processor tokens (Plaid `/processor/token/create` or Quiltt `/processor_tokens`).
export interface BankLink { source: 'plaid' | 'quiltt'; processorTokens: boolean }

const QUILTT_PACKAGE = /^(?:@quiltt\/.*|quiltt)$/i;
const QUILTT_SOURCE = new RegExp([
  String.raw`from\s+['"]@quiltt\/[^'"]+['"]`,
  String.raw`require\s*\(\s*['"]@quiltt\/[^'"]+['"]\s*\)`,
  String.raw`\bapi\.quiltt\.io\b`,
  String.raw`\bQUILTT_(?:API_KEY|CONNECTOR_ID)\b`,
].join('|'), 'i');
const QUILTT_PROCESSOR = /\/processor_tokens\b|\bprocessorTokens\b/i;
const DIRECT_PLAID_LINK = /\b(?:sandbox|development|production)\.plaid\.com\/(?:link\/token\/create|item\/public_token\/exchange)\b/i;
const DIRECT_PLAID_PROCESSOR = /\b(?:sandbox|development|production)\.plaid\.com\/processor\/token\/create\b/i;

// Plaid is a competitor for payments (Transfer, Transfer UI, recurring and legacy Bank Transfers) and KYC (Identity
// Verification, also started from a Link token whose products include identity_verification), and a bank connection
// (Link, processor tokens) Straddle accepts. A method matches called on a receiver as plaid-node, plaid-python,
// plaid-go and plaid-ruby spell it (Ruby needs no parentheses) or destructured, and an endpoint as a quoted path,
// a full Plaid URL or a template literal's path after `${base}`.
function plaidPattern(methods: string, paths: string): RegExp {
  return new RegExp(String.raw`\.(?:${methods})(?:\s*\(|[ \t]+[\w@:])|[{,]\s*(?:${methods})\s*[,}]|['"\x60}](?:https:\/\/[a-z]+\.plaid\.com)?\/(?:${paths})\b`, 'i');
}
const PLAID_MIGRATE = plaidPattern(
  String.raw`(?:bank_?)?transfer_?(?:authorization_?|intent_?|recurring_?)?create|identity_?verification_?(?:create|get|list|retry)`,
  String.raw`(?:bank_)?transfer\/(?:authorization\/|intent\/|recurring\/)?create|identity_verification\/(?:create|get|list|retry)`,
);
const PLAID_LINK_TOKEN = plaidPattern(String.raw`link_?token_?create`, String.raw`link\/token\/create`);
const PLAID_IDV_PRODUCT = /['"]identity_verification['"]|Products\.IdentityVerification\b|PRODUCTS_IDENTITY_VERIFICATION\b/;
const PLAID_EXCHANGE = plaidPattern(String.raw`item_?public_?token_?exchange`, String.raw`item\/public_token\/exchange`);
const PLAID_PROCESSOR = plaidPattern(String.raw`processor_?token_?create`, String.raw`processor\/token\/create`);
const SOURCE = /\.(?:[cm]?[jt]sx?|py|go|rb|cs|java|kt|php|rs)$/;
// Hosted payment embeds (Forte.js, Forte Checkout v2, BillPay, Secure Web Pay) often live in server or HTML templates.
const TEMPLATE_SOURCE = /\.(?:html?|aspx?|cshtml|vbhtml|razor|jsp|jspx|erb|vue|svelte|twig|hbs|handlebars|njk|ejs|vb|pl|pm)$/i;
// Tests, mocks, fixtures and installed packages name provider calls without the app making them.
const NOT_APP_CODE = /(?:^|\/)(?:tests?|__tests__|__mocks__|mocks?|fixtures?|specs?|site-packages|[^/]+\.Tests)\/|\.(?:test|spec)\.(?:[cm]?[jt]sx?|html?|aspx?|cshtml|vbhtml|razor|jsp|jspx|erb|vue|svelte|twig|hbs|handlebars|njk|ejs|vb|pl|pm)$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go)$|Tests?\.(?:cs|java|kt|php)$/;
// Comment spans, for the Link matchers only: Python docstrings, Ruby =begin blocks and `#` comments in .py/.rb files,
// and string-aware `/* */` and `//` comment stripping elsewhere so URLs (`https://...`) and `"/*"` literals stay intact.
// Each comment span becomes a space, so the text around it can't join into a call.
const HASH_BLOCKS = /"""[\s\S]*?(?:"""|$(?![\s\S]))|'''[\s\S]*?(?:'''|$(?![\s\S]))|^=begin[\s\S]*?(?:^=end|$(?![\s\S]))/my;

function stripLineCommentQuotes(code: string, marker: '#' | "'"): string {
  let out = '';
  let copied = 0;
  let i = 0;
  while (i < code.length) {
    const c = code[i]!;
    if (c === '"' || (marker === '#' && c === "'")) {
      i++;
      while (i < code.length && code[i] !== c && code[i] !== '\n') {
        if (marker === '#' && code[i] === '\\') i++;
        i++;
      }
      if (i < code.length && code[i] === c) i++;
      continue;
    }
    if (c === marker) {
      out += code.slice(copied, i) + ' ';
      const end = code.indexOf('\n', i + 1);
      i = end < 0 ? code.length : end;
      copied = i;
      continue;
    }
    i++;
  }
  return copied === 0 ? code : out + code.slice(copied);
}

function stripTemplateComments(code: string, rel: string): string {
  const lower = rel.toLowerCase();
  if (lower.endsWith('.pl') || lower.endsWith('.pm')) {
    // Match Perl POD blocks across lines through `=cut` or true EOF (`$(?![\s\S])` avoids stopping at the first newline under `/m`).
    const noPod = code.replace(/^=(?:pod|head[1-4]|over|item|back|begin|for|encoding)\b[\s\S]*?(?:^=cut\b[^\n]*|$(?![\s\S]))/gm, ' ');
    return stripLineCommentQuotes(noPod, '#');
  }
  if (lower.endsWith('.vb')) {
    return stripLineCommentQuotes(code, "'");
  }
  // Scope template comment syntax to each template language so Svelte `{#if}` / `{#each}` blocks are never stripped.
  let stripped = code.replace(/<!--[\s\S]*?(?:-->|$(?![\s\S]))/g, ' ');
  if (lower.endsWith('.cshtml') || lower.endsWith('.vbhtml') || lower.endsWith('.razor')) {
    stripped = stripped.replace(/@\*[\s\S]*?(?:\*@|$(?![\s\S]))/g, ' ');
  }
  if (lower.endsWith('.jsp') || lower.endsWith('.jspx') || lower.endsWith('.asp') || lower.endsWith('.aspx') || lower.endsWith('.vbhtml')) {
    stripped = stripped.replace(/<%--[\s\S]*?(?:--%>|$(?![\s\S]))/g, ' ');
  }
  if (lower.endsWith('.erb') || lower.endsWith('.ejs')) {
    stripped = stripped.replace(/<%#[\s\S]*?(?:%>|$(?![\s\S]))/g, ' ');
  }
  if (lower.endsWith('.twig') || lower.endsWith('.njk')) {
    stripped = stripped.replace(/\{#[\s\S]*?(?:#\}|$(?![\s\S]))/g, ' ');
  }
  if (lower.endsWith('.hbs') || lower.endsWith('.handlebars')) {
    stripped = stripped
      .replace(/\{\{!--[\s\S]*?(?:--\}\}|$(?![\s\S]))/g, ' ')
      .replace(/\{\{![\s\S]*?(?:\}\}|$(?![\s\S]))/g, ' ');
  }
  if (lower.endsWith('.blade.php')) {
    stripped = stripped.replace(/\{\{--[\s\S]*?(?:--\}\}|$(?![\s\S]))/g, ' ');
  }
  return stripInlineScriptStyleComments(stripped);
}

function stripInlineScriptStyleComments(code: string): string {
  const lower = code.toLowerCase();
  let out = '';
  let pos = 0;
  let nextScript = lower.indexOf('<script', 0);
  let nextStyle = lower.indexOf('<style', 0);
  while (pos < code.length) {
    if (nextScript >= 0 && nextScript < pos) nextScript = lower.indexOf('<script', pos);
    if (nextStyle >= 0 && nextStyle < pos) nextStyle = lower.indexOf('<style', pos);
    let start = -1;
    let tag: 'script' | 'style' = 'script';
    if (nextScript >= 0 && (nextStyle < 0 || nextScript < nextStyle)) {
      start = nextScript;
      tag = 'script';
    } else if (nextStyle >= 0) {
      start = nextStyle;
      tag = 'style';
    }
    if (start < 0) break;
    const afterName = start + 1 + tag.length;
    const boundary = code[afterName];
    if (boundary !== undefined && boundary !== '>' && !/\s|\//.test(boundary)) {
      out += code.slice(pos, afterName);
      pos = afterName;
      continue;
    }
    const openEnd = code.indexOf('>', afterName);
    if (openEnd < 0) break;
    out += code.slice(pos, openEnd + 1);
    const closeTag = `</${tag}>`;
    const closeIdx = lower.indexOf(closeTag, openEnd + 1);
    const innerEnd = closeIdx < 0 ? code.length : closeIdx;
    out += stripComments(code.slice(openEnd + 1, innerEnd), 'inline.js');
    if (closeIdx < 0) {
      pos = code.length;
      break;
    }
    out += code.slice(closeIdx, closeIdx + closeTag.length);
    pos = closeIdx + closeTag.length;
  }
  return pos === 0 ? code : out + code.slice(pos);
}

function classifyPlaidCode(
  live: string,
  raw: string,
  hasPlaid: boolean,
  rel: string,
  plaid: { link: boolean; processorTokens: boolean; migrate: boolean },
  files: Map<ProviderName, Set<string>>,
): void {
  if (hasPlaid) {
    const hasLinkToken = PLAID_LINK_TOKEN.test(live) || DIRECT_PLAID_LINK.test(live);
    const idvLink = hasLinkToken && PLAID_IDV_PRODUCT.test(live);
    const processor = PLAID_PROCESSOR.test(live) || DIRECT_PLAID_PROCESSOR.test(live);
    const liveLink = (!idvLink && hasLinkToken) || processor || PLAID_EXCHANGE.test(live);
    plaid.migrate ||= idvLink || PLAID_MIGRATE.test(raw);
    plaid.link ||= liveLink;
    plaid.processorTokens ||= processor;
    if ((idvLink || liveLink || PLAID_MIGRATE.test(live) || PROVIDER_BY_NAME.plaid.sourcePattern.test(live)) && isProviderPath(rel)) {
      files.get('plaid')!.add(rel);
    }
    return;
  }
  const directLink = DIRECT_PLAID_LINK.test(live);
  const directProc = DIRECT_PLAID_PROCESSOR.test(live);
  const directIdv = directLink && PLAID_IDV_PRODUCT.test(live);
  if ((!directIdv && directLink) || directProc) {
    plaid.link = true;
    if (directProc) plaid.processorTokens = true;
  }
}

function stripComments(code: string, rel: string): string {
  const hash = /\.(?:py|rb)$/.test(rel);
  const isGo = rel.endsWith('.go');
  let out = '';
  let copied = 0;
  let i = 0;
  while (i < code.length) {
    const c = code[i]!;
    if (hash && (c === '"' || c === "'" || c === '=')) {
      HASH_BLOCKS.lastIndex = i;
      if (HASH_BLOCKS.test(code)) {
        out += code.slice(copied, i) + ' ';
        copied = i = HASH_BLOCKS.lastIndex;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      i++;
      while (i < code.length && code[i] !== c && code[i] !== '\n') {
        if (code[i] === '\\') i++;
        i++;
      }
      if (i < code.length && code[i] === c) i++;
      continue;
    }
    if (c === '`') {
      i++;
      while (i < code.length && code[i] !== '`') {
        if (!isGo && code[i] === '\\') i++;
        i++;
      }
      if (i < code.length && code[i] === '`') i++;
      continue;
    }
    if (!hash && c === '/' && code[i + 1] === '*') {
      out += code.slice(copied, i) + ' ';
      const end = code.indexOf('*/', i + 2);
      i = end < 0 ? code.length : end + 2;
      copied = i;
      continue;
    }
    if (hash ? c === '#' : c === '/' && code[i + 1] === '/') {
      out += code.slice(copied, i) + ' ';
      const end = code.indexOf('\n', i + 2);
      i = end < 0 ? code.length : end;
      copied = i;
      continue;
    }
    i++;
  }
  return copied === 0 ? code : out + code.slice(copied);
}

const STRADDLE_API_HOST = /\b(?:sandbox|production|api|bridge|embed)\.straddle\.com\b/i;
const STRADDLE_API_HEADER = /\bStraddle-(?:Account-Id|Request-Id|Correlation-Id)\b/i;

const STRADDLE_POLLING_CONFIG = String.raw`\bSTRADDLE_POLLING_(?:URL|TOKEN|ENDPOINT|CONSUMER(?:_ID)?)\b`;
const STRADDLE_FIFO_CONFIG = String.raw`\bSTRADDLE_FIFO_(?:WEBHOOK_)?(?:SECRET|ENDPOINT|URL)\b`;
const STRADDLE_FIFO_ROUTE = String.raw`\/(?:webhooks?\/straddle\/fifo|straddle\/(?:webhooks?\/)?fifo|straddle[-_]fifo[-_]webhooks?)\b`;
const FIFO_WEBHOOK_ROUTE = String.raw`\/(?:webhooks?\/fifo|fifo[-_]?webhooks?)\b`;
const STRADDLE_SDK_SOURCE_PATTERN = new RegExp([
  String.raw`from\s+['"]@straddlecom\/straddle(?:\/[^'"]*)?['"]`,
  String.raw`require\s*\(\s*['"]@straddlecom\/straddle(?:\/[^'"]*)?['"]\s*\)`,
  String.raw`\bnew\s+Straddle(?:Client)?\s*\(`,
  String.raw`\b(?:import|from)\s+straddle(?:\.[A-Za-z0-9_]+)?\b`,
  String.raw`\bAsyncStraddle\s*\(`,
  String.raw`\brequire\s+['"]straddle['"]`,
  String.raw`\bStraddle::`,
  String.raw`github\.com\/(?:straddle-build|straddleio)\/straddle-go\b`,
  String.raw`\bstraddle\.New(?:Client)?\s*\(`,
  String.raw`\busing\s+Straddle(?:\.[A-Za-z0-9_]+)?\s*;`,
  String.raw`\bSTRADDLE_(?:API_KEY|WEBHOOK_SECRET|ENVIRONMENT|BASE_URL|ACCOUNT_ID)\b`,
  STRADDLE_POLLING_CONFIG,
  STRADDLE_FIFO_CONFIG,
  STRADDLE_FIFO_ROUTE,
  String.raw`\bStraddle-(?:Webhook-)?Signature\b`,
  String.raw`\b[A-Za-z0-9_]*straddle[A-Za-z0-9_]*\.(?:charges|payouts|paykeys|bridge|embed|customers|funding_?events|reports|webhooks|events)\b`,
  String.raw`\/webhooks?\/straddle\b`,
  String.raw`\/straddle\/webhooks?\b`,
].join('|'), 'i');

// Used only when a Straddle SDK is declared in a manifest, to catch sibling modules importing a local Straddle client.
const STRADDLE_LOCAL_IMPORT_PATTERN = new RegExp([
  String.raw`from\s+['"][^'"]*straddle[^'"]*['"]`,
  String.raw`require\s*\(\s*['"][^'"]*straddle[^'"]*['"]\s*\)`,
  String.raw`\bfrom\s+[A-Za-z0-9_.]*straddle[A-Za-z0-9_.]*\s+import\b`,
  String.raw`\brequire_relative\s+['"][^'"]*straddle[^'"]*['"]`,
].join('|'), 'i');

const STRADDLE_CAPABILITY_PATTERNS: ReadonlyArray<readonly [StraddleCapability, RegExp]> = [
  ['charges', new RegExp([
    String.raw`\b(?!stripe\b)[A-Za-z0-9_$]+\.charges\b`,
    String.raw`\/v1\/charges\b`,
    String.raw`\bstraddle\.Charge(?:New|Get|Update|Cancel|Hold|Release|Unmask)Params\b`,
    String.raw`['"]charge\.(?:created|event)\.v1['"]`,
  ].join('|'), 'i')],
  ['payouts', new RegExp([
    String.raw`\b(?!stripe\b)[A-Za-z0-9_$]+\.payouts\b`,
    String.raw`\/v1\/payouts\b`,
    String.raw`\bstraddle\.Payout(?:New|Get|Update|Cancel|Hold|Release|Unmask)Params\b`,
    String.raw`['"]payout\.(?:created|event)\.v1['"]`,
  ].join('|'), 'i')],
  ['paykeys', new RegExp([
    String.raw`\.paykeys\b`,
    String.raw`\/v1\/paykeys\b`,
    String.raw`\bstraddle\.Paykey(?:Get|List|Cancel|Review|UpdateBalance|Reveal)Params\b`,
    String.raw`['"]paykey\.(?:created|event)\.v1['"]`,
  ].join('|'), 'i')],
  ['bridge', new RegExp([
    String.raw`\.bridge\b`,
    String.raw`\/v1\/bridge(?:\/|\b)`,
    String.raw`bridge\.straddle\.com\b`,
    String.raw`\bstraddle\.Bridge(?:Initialize|Link)`,
    String.raw`\bbridge_token\b`,
  ].join('|'), 'i')],
  ['embed', new RegExp([
    String.raw`\.embed\b`,
    String.raw`\/v1\/embed(?:\/|\b)`,
    String.raw`embed\.straddle\.com\b`,
  ].join('|'), 'i')],
  ['returns', new RegExp([
    String.raw`\.(?:refund|resubmit|unblock)(?:Async)?\s*\(`,
    String.raw`\b(?:refund|resubmit)(?:Charge|Payout|Payment)\b`,
    String.raw`\b(?:refund|resubmit)_(?:charge|payout|payment)\b`,
    String.raw`\bupload(?:Charge|Payout)AuthorizationProof\b`,
    String.raw`\bupload_(?:charge|payout)_authorization_proof\b`,
    String.raw`\bunblock(?:Paykey|_paykey)\b`,
    String.raw`\bstraddle\.(?:(?:Charge|Payout)(?:Refund|Resubmit)|PaykeyUnblock)Params\b`,
    String.raw`\/v1\/(?:charges|payouts)\/[^'"\s\x60]+\/(?:refund|resubmit|authorization_proof)\b`,
    String.raw`\/v1\/paykeys\/[^'"\s\x60]+\/unblock\b`,
    String.raw`\b(?:charge_reversal|payout_reversal|bank_decline|customer_dispute|other_network_return)\b`,
    String.raw`\b(?:insufficient_funds|closed_bank_account|invalid_bank_account|frozen_bank_account|payout_refused|payment_stopped)\b`,
    String.raw`\b(?:unblock_eligible|is_resubmit|has_resubmit|is_refund|has_refund)\b`,
    String.raw`\b(?:failed|reversed)_(?:insufficient_funds|closed_bank_account|customer_dispute|not_authorized)\b`,
    String.raw`['"](?:reversed|disputed)['"]`,
    String.raw`['"]R(?:0[1-9]|1[0-7]|2[0-9]|3[0-9]|5[0-3])['"]`,
    String.raw`\b(?:ach_?return|return_?code|returnCode|(?:handle|process)_?(?:ach_?)?(?:return|reversal)s?)\b`,
  ].join('|'), 'i')],
];

const STRADDLE_WEBHOOK_PATTERN = new RegExp([
  String.raw`\bStraddle-(?:Webhook-)?Signature\b`,
  String.raw`\bSTRADDLE_WEBHOOK_SECRET\b`,
  String.raw`\.webhooks\b`,
  String.raw`\b(?:svix|standardwebhooks|standard-webhooks|verify_?webhook|webhook_?signature)\b`,
  String.raw`\b(?:svix|webhook)-(?:id|timestamp|signature)\b`,
  String.raw`['"\x60](?:\/[A-Za-z0-9_.-]*)*\/webhooks?(?:\/[A-Za-z0-9_.:/-]*)?['"\x60]`,
].join('|'), 'i');

const WEBHOOK_ROUTE_LITERAL = /['"`](?:\/[A-Za-z0-9_.-]*)*\/webhooks?(?:\/[A-Za-z0-9_.:/-]*)?['"`]/gi;
const STANDARD_WEBHOOK_ONLY_PATTERN = /\bStraddle-(?:Webhook-)?Signature\b|\.webhooks\.(?:unwrap|parsed)\b|\b(?:standardwebhooks|standard-webhooks)\b/i;

const STRADDLE_FIFO_ENDPOINT = new RegExp([
  STRADDLE_FIFO_CONFIG,
  STRADDLE_FIFO_ROUTE,
  FIFO_WEBHOOK_ROUTE,
  String.raw`\bfifo_?endpoint\b`,
  String.raw`\bfifo_?webhooks?\b`,
  String.raw`\bwebhooks?_?fifo\b`,
  String.raw`\bstraddle_?fifo\b`,
  String.raw`\b(?:handle|process|verify|receive)_?(?:straddle_?fifo(?:_?(?:batch|events?|webhooks?))?|fifo_?webhooks?)\b`,
].join('|'), 'i');

const SVIX_VERIFIER = /\bsvix(?:\b|-(?:id|timestamp|signature)\b)/i;
const SVIX_FIFO_BATCH = /\b(?:input\.events\b|(?:fifo|svix)[_-]?batch\b|batch[_-]?(?:fifo|svix)\b)/i;
const SVIX_BATCH_ENVELOPE = /\beventType\b[\s\S]{0,200}\bpayload\b|\bpayload\b[\s\S]{0,200}\beventType\b/;

function hasSeparateWebhookHandler(live: string): boolean {
  if (STANDARD_WEBHOOK_ONLY_PATTERN.test(live)) return true;
  for (const match of live.matchAll(WEBHOOK_ROUTE_LITERAL)) {
    if (!/(?:^|[/_-])fifo(?:$|[/_'"`-])/i.test(match[0])) return true;
  }
  return false;
}
const STRADDLE_POLLING_ENDPOINT = new RegExp([
  STRADDLE_POLLING_CONFIG,
  String.raw`\/consumer\/[A-Za-z0-9._-]+(?:\/commit)?(?:\b|[/?#'"\x60])`,
  String.raw`\bstarting_position=(?:earliest|latest)\b`,
  String.raw`\.events\.(?:list|get|poll)\b`,
  String.raw`\/v1\/events\b`,
  String.raw`\bpolling_?endpoint\b`,
  String.raw`\bpoll(?:ing)?(?:Straddle)?Events?[A-Za-z0-9_]*\b`,
  String.raw`\bpoll_(?:straddle_)?events?[A-Za-z0-9_]*\b`,
].join('|'), 'i');

const STRADDLE_STATUS_POLLER = new RegExp([
  String.raw`\bpoll(?:ing)?(?:Straddle)?(?:Charge|Payout|Paykey|Payment|Status)[A-Za-z0-9_]*\b`,
  String.raw`\bpoll_(?:straddle_)?(?:charge|payout|paykey|payment|status)[A-Za-z0-9_]*\b`,
].join('|'), 'i');

const STRADDLE_SCHEDULED_STATUS_CHECK = /\b(?:setInterval|cron|schedule|while\s*\(?\s*true|time\.sleep|asyncio\.sleep)\b/i;
// A single resource read: an SDK get/list, or a /v1/<resource>/<id> path (including "/v1/charges/" + id) that is not a write action.
const STRADDLE_STATUS_GET = new RegExp([
  String.raw`\.(?:charges|payouts|paykeys)\.(?:get|retrieve|list)\b`,
  String.raw`\/v1\/(?:charges|payouts|paykeys)\/(?![^\n;]*\/(?:refund|resubmit|unblock|cancel|hold|release|authorization_proof)\b)(?:[^'"\s\x60?]|['"\x60]\s*\+)`,
].join('|'), 'i');

interface PlaidUsage { migrate: boolean; link: boolean; processorTokens: boolean; complete: boolean }
interface QuilttUsage { detected: boolean; processorTokens: boolean }
interface StraddleSourceScan {
  matched: boolean;
  capabilities: Set<StraddleCapability>;
  notifications: Set<StraddleNotification>;
  directApi: boolean;
  files: Set<string>;
}
interface AppSourceScan { plaid: PlaidUsage; quiltt: QuilttUsage; files: Map<ProviderName, Set<string>>; straddle: StraddleSourceScan }

// Inspects regular non-test app source files once for Straddle usage, declared providers, and source-detected providers
// under the same boundary as hashing: walked files only, no symlinks, bounded by MAX_HASH_BYTES. Plaid Transfer and
// Identity Verification classification counts comments conservatively, while Link, Quiltt, provider files, and Straddle
// usage inspect live code.
function scanAppSource(root: string, scan: Walk, declared: ReadonlySet<ProviderName>, hasStraddleSdk: boolean): AppSourceScan {
  const hasPlaid = declared.has('plaid');
  const plaid: PlaidUsage = { migrate: false, link: false, processorTokens: false, complete: !scan.truncated };
  const quiltt: QuilttUsage = { detected: false, processorTokens: false };
  const inspectedProviders = new Set<ProviderName>([...declared, ...SOURCE_DETECT_PROVIDERS]);
  const files = new Map<ProviderName, Set<string>>([...inspectedProviders].map((name) => [name, new Set()]));
  const straddle: StraddleSourceScan = { matched: false, capabilities: new Set(), notifications: new Set(), directApi: false, files: new Set() };
  if (hasPlaid && (scan.hidden.some((p) => !NOT_APP_CODE.test(`${p}/`)) || scan.excluded.some((e) => e.reason === 'unreadable' || ((SOURCE.test(e.path) || TEMPLATE_SOURCE.test(e.path)) && !NOT_APP_CODE.test(e.path))))) {
    plaid.complete = false;
  }
  for (const rel of scan.files) {
    if (NOT_APP_CODE.test(rel)) continue;
    const isBlade = rel.toLowerCase().endsWith('.blade.php');
    const isTemplate = isBlade || (!SOURCE.test(rel) && TEMPLATE_SOURCE.test(rel));
    const isSource = !isTemplate && SOURCE.test(rel);
    if (!isSource && !isTemplate) continue;
    const file = openRegular(join(root, rel));
    if (!file) { if (hasPlaid) plaid.complete = false; continue; }
    try {
      if (file.size > MAX_HASH_BYTES) { if (hasPlaid) plaid.complete = false; continue; }
      const code = readFileSync(file.fd, 'utf8');
      if (isTemplate) {
        const liveTemplate = stripTemplateComments(code, rel);
        for (const name of inspectedProviders) {
          if (name === 'plaid') continue;
          if (PROVIDER_BY_NAME[name].sourcePattern.test(liveTemplate) && isProviderPath(rel)) files.get(name)!.add(rel);
        }
        if (QUILTT_SOURCE.test(liveTemplate)) {
          quiltt.detected = true;
          if (QUILTT_PROCESSOR.test(liveTemplate)) quiltt.processorTokens = true;
        }
        classifyPlaidCode(liveTemplate, code, hasPlaid, rel, plaid, files);
        continue;
      }
      const live = stripComments(code, rel);
      classifyPlaidCode(live, code, hasPlaid, rel, plaid, files);
      if (QUILTT_SOURCE.test(live)) {
        quiltt.detected = true;
        if (QUILTT_PROCESSOR.test(live)) quiltt.processorTokens = true;
      }
      for (const name of inspectedProviders) {
        if (name === 'plaid') continue;
        if (PROVIDER_BY_NAME[name].sourcePattern.test(live) && isProviderPath(rel)) files.get(name)!.add(rel);
      }
      const hasHeader = STRADDLE_API_HEADER.test(live);
      const isDirectApi = STRADDLE_API_HOST.test(live) || (hasHeader && /\/v1\//.test(live));
      const isStraddleFile = isDirectApi || hasHeader
        || STRADDLE_SDK_SOURCE_PATTERN.test(live)
        || (hasStraddleSdk && STRADDLE_LOCAL_IMPORT_PATTERN.test(live));
      if (isStraddleFile) {
        straddle.matched = true;
        if (isDirectApi) straddle.directApi = true;
        if (isProviderPath(rel)) straddle.files.add(rel);
        for (const [capability, pattern] of STRADDLE_CAPABILITY_PATTERNS) {
          if (pattern.test(live)) straddle.capabilities.add(capability);
        }
        // A Polling Endpoint consumer's own timer loop is not status polling, so only an explicit poller counts there.
        const endpoint = STRADDLE_POLLING_ENDPOINT.test(live);
        if (endpoint) straddle.notifications.add('polling_endpoint');
        const fifo = STRADDLE_FIFO_ENDPOINT.test(live)
          || (SVIX_VERIFIER.test(live) && (SVIX_FIFO_BATCH.test(live) || (!endpoint && SVIX_BATCH_ENVELOPE.test(live))));
        if (fifo) {
          straddle.notifications.add('fifo_endpoint');
          if (hasSeparateWebhookHandler(live)) straddle.notifications.add('webhook');
        } else if (STRADDLE_WEBHOOK_PATTERN.test(live)) {
          straddle.notifications.add('webhook');
        }
        const timedRead = !endpoint && STRADDLE_SCHEDULED_STATUS_CHECK.test(live) && STRADDLE_STATUS_GET.test(live);
        if (timedRead || STRADDLE_STATUS_POLLER.test(live)) straddle.notifications.add('status_polling');
      }
    } catch { if (hasPlaid) plaid.complete = false; } finally {
      closeSync(file.fd);
    }
  }
  return { plaid, quiltt, files, straddle };
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quote) {
      if (quote === '"' && c === '\\') { i++; continue; }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function findClosing(text: string, openAt: number, open: string, close: string): number {
  let quote: '"' | "'" | null = null;
  let depth = 0;
  for (let i = openAt; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (quote === '"' && c === '\\') { i++; continue; }
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === open) {
      depth++;
    } else if (c === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

function parsePep508(spec: string, deps: Map<string, string>): void {
  const m = /^\s*([A-Za-z0-9_.-]+)\s*(?:\[[^\]]*\])?\s*([^;]*)/.exec(spec);
  if (m) deps.set(m[1]!.toLowerCase(), (m[2] ?? '').trim());
}

const TOML_DEP_TABLES = /^(?:tool\.poetry\.(?:(?:dev-)?dependencies|group\.[^.]+\.dependencies)|(?:dev-)?packages)$/;
const TOML_POETRY_SUBTABLE = /^tool\.poetry\.(?:(?:dev-)?dependencies|group\.[^.]+\.dependencies)\.([a-z0-9_.-]+)$/;
const TOML_ARRAY_TABLES = /^(?:project\.optional-dependencies|dependency-groups)$/;
const TOML_METADATA_KEYS: Record<string, true> = {
  name: true, version: true, description: true, readme: true, license: true, 'requires-python': true, 'build-backend': true, requires: true,
};

function parsePythonDeps(file: string, content: string): Map<string, string> {
  const deps = new Map<string, string>();
  if (file === 'requirements.txt') {
    for (const raw of content.split('\n')) {
      const line = raw.replace(/#.*$/, '').trim();
      if (!line || line.startsWith('-')) continue;
      parsePep508(line, deps);
    }
    return deps;
  }

  const lines = content.split('\n').map(stripTomlComment);
  let section = '';
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const header = /^\[([^\[\]]+)\]$/.exec(trimmed);
    if (header) {
      section = header[1]!.trim().toLowerCase();
      const sub = TOML_POETRY_SUBTABLE.exec(section);
      if (sub && !deps.has(sub[1]!)) deps.set(sub[1]!, '');
      continue;
    }

    const sub = TOML_POETRY_SUBTABLE.exec(section);
    if (sub) {
      const ver = /^version\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(trimmed);
      if (ver) deps.set(sub[1]!, ver[1] ?? ver[2] ?? '');
      continue;
    }

    const kv = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const key = kv[1]!.replace(/^["']|["']$/g, '').toLowerCase();
    const rhs = kv[2]!.trim();

    if (rhs.startsWith('[') && (((section === 'project' || section === '') && key === 'dependencies') || TOML_ARRAY_TABLES.test(section))) {
      const rest = [rhs, ...lines.slice(i + 1)].join('\n');
      const close = findClosing(rest, 0, '[', ']');
      const arrayBody = rest.slice(1, close);
      for (const item of arrayBody.matchAll(/\{(?:[^}"']|"[^"]*"|'[^']*')*\}|"((?:\\.|[^"\\])*)"|'([^']*)'/g)) {
        if (item[1] !== undefined || item[2] !== undefined) parsePep508(item[1] ?? item[2]!, deps);
      }
      i += rest.slice(0, close).split('\n').length - 1;
      continue;
    }

    if (TOML_DEP_TABLES.test(section) || (section === '' && !Object.hasOwn(TOML_METADATA_KEYS, key))) {
      const str = /^(?:"([^"]*)"|'([^']*)')/.exec(rhs);
      if (str) {
        deps.set(key, str[1] ?? str[2] ?? '');
      } else if (rhs.startsWith('{')) {
        const ver = /\bversion\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(rhs);
        deps.set(key, ver ? (ver[1] ?? ver[2] ?? '') : '');
      }
    }
  }
  return deps;
}

function parseGoMod(content: string): Map<string, string> {
  const deps = new Map<string, string>();
  let block: string | null = null;
  for (const raw of content.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (block) {
      if (line === ')') { block = null; continue; }
      if (block === 'require') {
        const m = /^([A-Za-z0-9._-]+\.[A-Za-z0-9._-]+\/[^\s]+)\s+(v[^\s]+)/.exec(line);
        if (m) deps.set(m[1]!, m[2]!);
      }
      continue;
    }
    const inline = /^require\s*\(\s*([A-Za-z0-9._-]+\.[A-Za-z0-9._-]+\/[^\s]+)\s+(v[^\s]+)\s*\)$/.exec(line);
    if (inline) { deps.set(inline[1]!, inline[2]!); continue; }
    const open = /^(require|replace|exclude|retract)\s*\($/.exec(line);
    if (open) { block = open[1]!; continue; }
    const single = /^require\s+([A-Za-z0-9._-]+\.[A-Za-z0-9._-]+\/[^\s]+)\s+(v[^\s]+)/.exec(line);
    if (single) deps.set(single[1]!, single[2]!);
  }
  return deps;
}

function xmlAttr(attrs: string, name: string): string | undefined {
  const m = new RegExp(String.raw`(?:^|\s)${name}\s*=\s*(?:"([^"]*)"|'([^']*)')`, 'i').exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}

function parseCsproj(content: string): Map<string, string> {
  const deps = new Map<string, string>();
  const clean = content.replace(/<!--[\s\S]*?-->/g, '');
  for (const m of clean.matchAll(/<PackageReference\b([^>]*?)(?:\/>|>([\s\S]*?)<\/PackageReference>)/gi)) {
    const include = xmlAttr(m[1]!, 'Include')?.trim();
    if (!include) continue;
    const body = m[2] ?? '';
    const version = xmlAttr(m[1]!, 'Version')?.trim() ?? /<Version>\s*([^<\s][^<]*?)\s*<\/Version>/i.exec(body)?.[1]?.trim() ?? '';
    deps.set(include, version);
  }
  const project = /<Project\b([^>]*)>/i.exec(clean);
  const sdk = project ? xmlAttr(project[1]!, 'Sdk')?.trim() : undefined;
  if (sdk) deps.set(sdk, '');
  for (const m of clean.matchAll(/<Sdk\b([^>]*)\/?>/gi)) {
    const name = xmlAttr(m[1]!, 'Name')?.trim();
    if (name) deps.set(name, '');
  }
  return deps;
}

function parsePomXml(content: string): { deps: Map<string, string>; valid: boolean; hasModules: boolean } {
  const deps = new Map<string, string>();
  const clean = content.replace(/<!--[\s\S]*?-->/g, '');
  const valid = /<project\b/i.test(clean);
  const hasModules = /<modules\b/i.test(clean);
  if (!valid) return { deps, valid, hasModules };
  for (const m of clean.matchAll(/<(?:dependency|parent)\b[^>]*>([\s\S]*?)<\/(?:dependency|parent)>/gi)) {
    const body = m[1]!.replace(/<exclusions\b[^>]*>[\s\S]*?<\/exclusions>/gi, '');
    const groupId = /<groupId>\s*([^<\s][^<]*?)\s*<\/groupId>/i.exec(body)?.[1]?.trim();
    const artifactId = /<artifactId>\s*([^<\s][^<]*?)\s*<\/artifactId>/i.exec(body)?.[1]?.trim();
    if (!groupId || !artifactId) continue;
    const version = /<version>\s*([^<\s][^<]*?)\s*<\/version>/i.exec(body)?.[1]?.trim() ?? '';
    deps.set(`${groupId}:${artifactId}`, version);
  }
  return { deps, valid, hasModules };
}

function parseGradle(content: string): Map<string, string> {
  const deps = new Map<string, string>();
  const clean = stripComments(content, 'build.gradle');
  for (const m of clean.matchAll(/['"]([A-Za-z0-9_-]+\.[A-Za-z0-9._-]+:[A-Za-z0-9._-]+)(?::([^'"\s:]+))?['"]/g)) {
    deps.set(m[1]!, m[2] ?? '');
  }
  for (const m of clean.matchAll(/\bgroup\s*:\s*['"]([A-Za-z0-9._-]+)['"]\s*,\s*name\s*:\s*['"]([A-Za-z0-9._-]+)['"](?:\s*,\s*version\s*:\s*['"]([^'"]+)['"])?/g)) {
    deps.set(`${m[1]}:${m[2]}`, m[3] ?? '');
  }
  for (const m of clean.matchAll(/\bid\s*(?:\(\s*|\s+)['"]([A-Za-z0-9_-]+\.[A-Za-z0-9._-]+)['"]\s*\)?(?:\s+version\s+['"]([^'"]+)['"])?/g)) {
    deps.set(m[1]!, m[2] ?? '');
  }
  return deps;
}

const CARGO_DEP_TABLES = /^(?:(?:dev-|workspace\.)?dependencies|target\.(?:'[^']*'|"[^"]*"|[^.]+)\.(?:dev-)?dependencies)$/;
const CARGO_DEP_SUBTABLE = /^(?:(?:dev-|workspace\.)?dependencies|target\.(?:'[^']*'|"[^"]*"|[^.]+)\.(?:dev-)?dependencies)\.("[^"]+"|'[^']+'|[A-Za-z0-9_-]+)$/;

function normalizeCrate(name: string): string {
  return name.replace(/^["']|["']$/g, '').toLowerCase().replaceAll('_', '-');
}

function parseCargoToml(content: string): { deps: Map<string, string>; hasWorkspace: boolean; hasPackage: boolean } {
  const deps = new Map<string, string>();
  const lines = content.split('\n').map(stripTomlComment);
  let section = '';
  let hasWorkspace = false;
  let hasPackage = false;
  let subTarget: string | null = null;
  let subVersion = '';

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    const header = /^\[+([^\[\]]+)\]+$/.exec(trimmed);
    if (header) {
      section = header[1]!.trim().toLowerCase();
      if (section === 'workspace' || section.startsWith('workspace.')) hasWorkspace = true;
      if (section === 'package') hasPackage = true;
      const sub = CARGO_DEP_SUBTABLE.exec(section);
      if (sub) {
        subTarget = normalizeCrate(sub[1]!);
        subVersion = deps.get(subTarget) ?? '';
        if (!deps.has(subTarget)) deps.set(subTarget, '');
      } else {
        subTarget = null;
        subVersion = '';
      }
      continue;
    }

    if (subTarget) {
      const pkg = /^package\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(trimmed);
      if (pkg) {
        subTarget = normalizeCrate(pkg[1] ?? pkg[2] ?? subTarget);
        deps.set(subTarget, subVersion);
        continue;
      }
      const ver = /^version\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(trimmed);
      if (ver) {
        subVersion = ver[1] ?? ver[2] ?? '';
        deps.set(subTarget, subVersion);
      }
      continue;
    }

    if (!CARGO_DEP_TABLES.test(section)) continue;
    const kv = /^("[^"]+"|'[^']+'|[A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const rawKey = kv[1]!;
    const rhs = kv[2]!.trim();

    if (!rawKey.startsWith('"') && !rawKey.startsWith("'") && rawKey.includes('.')) {
      const [head, fieldName] = rawKey.split('.', 2);
      const crate = normalizeCrate(head!);
      if (!deps.has(crate)) deps.set(crate, '');
      if (fieldName === 'version') {
        const str = /^(?:"([^"]*)"|'([^']*)')/.exec(rhs);
        if (str) deps.set(crate, str[1] ?? str[2] ?? '');
      } else if (fieldName === 'package') {
        const str = /^(?:"([^"]*)"|'([^']*)')/.exec(rhs);
        if (str) deps.set(normalizeCrate(str[1] ?? str[2] ?? ''), deps.get(crate) ?? '');
      }
      continue;
    }

    const crate = normalizeCrate(rawKey);
    const str = /^(?:"([^"]*)"|'([^']*)')/.exec(rhs);
    if (str) {
      deps.set(crate, str[1] ?? str[2] ?? '');
    } else if (rhs.startsWith('{')) {
      const rest = [rhs, ...lines.slice(i + 1)].join('\n');
      const close = findClosing(rest, 0, '{', '}');
      const body = rest.slice(1, close);
      const ver = /\bversion\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(body);
      const pkg = /\bpackage\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(body);
      const target = pkg ? normalizeCrate(pkg[1] ?? pkg[2] ?? crate) : crate;
      deps.set(target, ver ? (ver[1] ?? ver[2] ?? '') : '');
      i += rest.slice(0, close).split('\n').length - 1;
    }
  }
  return { deps, hasWorkspace, hasPackage };
}

interface Manifest { ecosystem: Ecosystem; language: string; evidence: string[]; deps: Map<string, string>; file: string }

const WORKSPACE_GROUPS = ['apps', 'services', 'packages'] as const;
const WORKSPACE_PREFIX = /^(?:apps|services|packages)\//;

function workspacePackageDirs(files: readonly string[]): string[] {
  const byGroup = new Map<string, Set<string>>(WORKSPACE_GROUPS.map((g) => [g, new Set()]));
  for (const rel of files) {
    const parts = rel.split('/');
    if (parts.length < 3) continue;
    byGroup.get(parts[0]!)?.add(`${parts[0]}/${parts[1]}/`);
  }
  const dirs: string[] = [];
  for (const group of WORKSPACE_GROUPS) dirs.push(...[...byGroup.get(group)!].sort());
  return dirs;
}

function readManifests(root: string, files: readonly string[]): { manifests: Manifest[]; workspaceApps: WorkspaceApp[]; errors: string[] } {
  const has = new Set(files);
  const errors: string[] = [];
  const read = (rel: string): string | null => {
    const file = openRegular(join(root, rel));
    try {
      if (file) return readFileSync(file.fd, 'utf8');
    } catch { /* reported below */ } finally {
      if (file) closeSync(file.fd);
    }
    errors.push(`I couldn't read ${rel}`);
    return null;
  };

  let isWorkspaceRoot = has.has('pnpm-workspace.yaml');
  let coordinatorRoot = false;

  const readDir = (prefix: string): Manifest[] => {
    const manifests: Manifest[] = [];
    const at = (name: string) => `${prefix}${name}`;
    const isRoot = prefix === '';

    const pkgPath = at('package.json');
    const raw = has.has(pkgPath) ? read(pkgPath) : null;
    if (raw !== null) {
      const pkg = parseJson(raw);
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
        errors.push(`${pkgPath} is malformed JSON`);
      } else {
        const deps = new Map<string, string>();
        for (const key of ['dependencies', 'devDependencies']) {
          const block = field(pkg, key);
          if (block && typeof block === 'object' && !Array.isArray(block)) {
            for (const [name, version] of Object.entries(block)) deps.set(name, String(version));
          }
        }
        const tsconfig = at('tsconfig.json');
        const ts = has.has(tsconfig) || deps.has('typescript');
        const manifest: Manifest = {
          ecosystem: 'node',
          language: ts ? 'TypeScript' : 'JavaScript',
          evidence: has.has(tsconfig) ? [pkgPath, tsconfig] : [pkgPath],
          deps,
          file: pkgPath,
        };
        manifests.push(manifest);
        if (isRoot) {
          const workspaces = field(pkg, 'workspaces');
          const hasWorkspaces = Array.isArray(workspaces)
            || (workspaces !== null && typeof workspaces === 'object' && Array.isArray(field(workspaces, 'packages')));
          if (hasWorkspaces) isWorkspaceRoot = true;
          if (isWorkspaceRoot && !ts && !FRAMEWORKS.node.some(([dep]) => matchDep(manifest, dep) !== undefined)) {
            coordinatorRoot = true;
          }
        }
      }
    }

    const pythonName = ['pyproject.toml', 'requirements.txt', 'Pipfile'].find((f) => has.has(at(f)));
    const pythonPath = pythonName ? at(pythonName) : null;
    const pythonText = pythonPath ? read(pythonPath) : null;
    if (pythonName && pythonPath && pythonText !== null) {
      manifests.push({ ecosystem: 'python', language: 'Python', evidence: [pythonPath], deps: parsePythonDeps(pythonName, pythonText), file: pythonPath });
    }

    const gemPath = at('Gemfile');
    const gemfile = has.has(gemPath) ? read(gemPath) : null;
    if (gemfile !== null) {
      const deps = new Map<string, string>();
      for (const m of gemfile.matchAll(/^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/gm)) deps.set(m[1]!, m[2] ?? '');
      manifests.push({ ecosystem: 'ruby', language: 'Ruby', evidence: [gemPath], deps, file: gemPath });
    }

    const goPath = at('go.mod');
    const goMod = has.has(goPath) ? read(goPath) : null;
    if (goMod !== null) {
      manifests.push({ ecosystem: 'go', language: 'Go', evidence: [goPath], deps: parseGoMod(goMod), file: goPath });
    }

    const csprojs = isRoot
      ? files.filter((f) => f.endsWith('.csproj') && f.split('/').length <= 3 && !(WORKSPACE_PREFIX.test(f) && f.split('/').length >= 3))
      : files.filter((f) => f.startsWith(prefix) && f.endsWith('.csproj') && f.slice(prefix.length).split('/').length <= 3);
    for (const csproj of csprojs) {
      const text = read(csproj);
      if (text !== null) {
        manifests.push({ ecosystem: 'csharp', language: 'C#', evidence: [csproj], deps: parseCsproj(text), file: csproj });
      }
    }

    const pomPath = at('pom.xml');
    const pom = has.has(pomPath) ? read(pomPath) : null;
    if (pom !== null) {
      const parsed = parsePomXml(pom);
      if (!parsed.valid) {
        errors.push(`${pomPath} is malformed XML`);
      } else {
        if (isRoot && parsed.hasModules) isWorkspaceRoot = true;
        manifests.push({ ecosystem: 'java', language: 'Java', evidence: [pomPath], deps: parsed.deps, file: pomPath });
      }
    }

    const gradleName = ['build.gradle.kts', 'build.gradle'].find((f) => has.has(at(f)));
    const gradlePath = gradleName ? at(gradleName) : null;
    const gradleText = gradlePath ? read(gradlePath) : null;
    if (gradlePath && gradleText !== null) {
      manifests.push({ ecosystem: 'java', language: 'Java', evidence: [gradlePath], deps: parseGradle(gradleText), file: gradlePath });
    }

    const composerPath = at('composer.json');
    const composer = has.has(composerPath) ? read(composerPath) : null;
    if (composer !== null) {
      const pkg = parseJson(composer);
      if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
        errors.push(`${composerPath} is malformed JSON`);
      } else {
        const deps = new Map<string, string>();
        for (const key of ['require', 'require-dev']) {
          const block = field(pkg, key);
          if (block && typeof block === 'object' && !Array.isArray(block)) {
            for (const [name, version] of Object.entries(block)) deps.set(name.toLowerCase(), String(version));
          }
        }
        manifests.push({ ecosystem: 'php', language: 'PHP', evidence: [composerPath], deps, file: composerPath });
      }
    }

    const cargoPath = at('Cargo.toml');
    const cargo = has.has(cargoPath) ? read(cargoPath) : null;
    if (cargo !== null) {
      const parsed = parseCargoToml(cargo);
      if (isRoot && parsed.hasWorkspace) {
        isWorkspaceRoot = true;
        if (!parsed.hasPackage) coordinatorRoot = true;
      }
      manifests.push({ ecosystem: 'rust', language: 'Rust', evidence: [cargoPath], deps: parsed.deps, file: cargoPath });
    }

    const first = manifests[0];
    if (manifests.length > 1 && first?.ecosystem === 'node' && !FRAMEWORKS.node.some(([dep]) => dep !== 'vite' && matchDep(first, dep))) {
      // Frontend build tooling beside a recognized backend is not the primary app.
      const backend = manifests.findIndex((m) => m !== first && FRAMEWORKS[m.ecosystem].some(([dep]) => matchDep(m, dep)));
      if (backend > 0) manifests.unshift(...manifests.splice(backend, 1));
    }
    return manifests;
  };

  const rootManifests = readDir('');
  const inspectWorkspaces = isWorkspaceRoot || (rootManifests.length === 0 && errors.length === 0);
  if (!inspectWorkspaces) return { manifests: rootManifests, workspaceApps: [], errors };

  const workspaceManifests: Manifest[] = [];
  const workspaceApps: WorkspaceApp[] = [];
  for (const dir of workspacePackageDirs(files)) {
    const dirManifests = readDir(dir);
    if (!dirManifests.length) continue;
    workspaceManifests.push(...dirManifests);
    const primary = dirManifests[0]!;
    let framework = 'unknown';
    for (const m of dirManifests) {
      const hit = FRAMEWORKS[m.ecosystem].find(([dep]) => matchDep(m, dep) !== undefined);
      if (hit) { framework = hit[1]; break; }
    }
    workspaceApps.push({ path: dir.slice(0, -1), language: primary.language, framework });
  }
  const manifests = coordinatorRoot && rootManifests.length === 1 && workspaceManifests.length > 0
    ? [...workspaceManifests, ...rootManifests]
    : [...rootManifests, ...workspaceManifests];
  return { manifests, workspaceApps, errors };
}

const SDK_PACKAGES: Record<Ecosystem, string[]> = {
  node: ['@straddlecom/straddle'],
  python: ['straddle'],
  ruby: ['straddle'],
  go: ['github.com/straddle-build/straddle-go', 'github.com/straddleio/straddle-go'],
  csharp: ['Straddle'],
  java: [],
  php: [],
  rust: [],
};

function matchDep(m: Manifest, matcher: string | RegExp): [string, string] | undefined {
  if (matcher instanceof RegExp) {
    for (const entry of m.deps) if (matcher.test(entry[0])) return entry;
    return undefined;
  }
  if (m.ecosystem === 'go') {
    for (const entry of m.deps) if (entry[0].replace(/\/v(?:[2-9]|[1-9]\d+)$/, '') === matcher) return entry;
    return undefined;
  }
  if (m.ecosystem === 'csharp') {
    const lower = matcher.toLowerCase();
    for (const entry of m.deps) if (entry[0].toLowerCase() === lower) return entry;
    return undefined;
  }
  const ver = m.deps.get(matcher);
  return ver !== undefined ? [matcher, ver] : undefined;
}

export function discoverWorkspaceApps(root: string, exclude: readonly string[]): WorkspaceApp[] {
  const scan = walk(root, exclude);
  return readManifests(root, scan.files).workspaceApps;
}

export function discover(root: string, exclude: readonly string[]): RepoFacts {
  const scan = walk(root, exclude);
  const { manifests, workspaceApps, errors } = readManifests(root, scan.files);
  if (scan.rootError) errors.unshift(scan.rootError);
  const primary = manifests[0];
  const unknown: Detected = { value: 'unknown', evidence: [] };

  let framework = unknown;
  let envFile: EnvFile | null = null;
  let straddleSdk: StraddleSdk | null = null;
  const declared = new Map<ProviderName, { manifests: Set<string>; packages: Set<string> }>();
  let hasQuilttManifest = false;
  for (const m of manifests) {
    const hit = FRAMEWORKS[m.ecosystem].find(([dep]) => matchDep(m, dep) !== undefined);
    if (hit && framework === unknown) framework = { value: hit[1], evidence: [m.file] };
    if (m === primary) {
      const localDeps = ENV_LOCAL_DEPS[m.ecosystem];
      if (localDeps?.some((dep) => matchDep(m, dep) !== undefined)) {
        envFile = '.env.local';
      } else {
        const dotenvDeps = DOTENV_DEPS[m.ecosystem];
        if (dotenvDeps?.some((dep) => matchDep(m, dep) !== undefined)) envFile = '.env';
      }
    }
    if (!straddleSdk) {
      for (const p of SDK_PACKAGES[m.ecosystem]) {
        const found = matchDep(m, p);
        if (found) {
          const version = sanitize(found[1]).trim();
          straddleSdk = { package: found[0], version: isStraddleSdkVersion(version) ? version : '', manifest: m.file };
          break;
        }
      }
    }
    for (const dep of m.deps.keys()) {
      if (QUILTT_PACKAGE.test(dep)) hasQuilttManifest = true;
      const spec = PROVIDER_SPECS.find((p) => p.packagePattern.test(dep));
      if (!spec) continue;
      let entry = declared.get(spec.name);
      if (!entry) {
        entry = { manifests: new Set(), packages: new Set() };
        declared.set(spec.name, entry);
      }
      if (isProviderPath(m.file)) entry.manifests.add(m.file);
      if (isProviderPackage(dep)) entry.packages.add(dep);
    }
  }
  // Non-test app source files are inspected once locally for Straddle SDK/API usage and any declared providers.
  // Plaid leaves providers only on evidence: Link calls found, no Transfer or Identity Verification call, and a scan
  // that read every source file.
  const manifestProviders = [...declared.keys()].sort();
  let bankLink: BankLink | null = null;
  const sourceScan = scanAppSource(root, scan, new Set(declared.keys()), straddleSdk !== null);
  const sourceFiles = sourceScan.files;
  for (const name of SOURCE_DETECT_PROVIDERS) {
    if (!declared.has(name) && (sourceFiles.get(name)?.size ?? 0) > 0) {
      declared.set(name, { manifests: new Set(), packages: new Set() });
    }
  }
  const bankLinks: BankLink[] = [];
  if (sourceScan.plaid.link) {
    bankLinks.push({ source: 'plaid', processorTokens: sourceScan.plaid.processorTokens });
  }
  if (declared.has('plaid') && sourceScan.plaid.link && !sourceScan.plaid.migrate && sourceScan.plaid.complete) {
    declared.delete('plaid');
  }
  if (hasQuilttManifest || sourceScan.quiltt.detected) {
    bankLinks.push({ source: 'quiltt', processorTokens: sourceScan.quiltt.processorTokens });
  }
  bankLinks.sort((a, b) => Number(b.processorTokens) - Number(a.processorTokens) || a.source.localeCompare(b.source));
  bankLink = bankLinks[0] ?? null;
  const straddleUsage: StraddleUsage | null = sourceScan.straddle.matched
    ? {
      capabilities: STRADDLE_CAPABILITIES.filter((cap) => sourceScan.straddle.capabilities.has(cap)),
      notifications: STRADDLE_NOTIFICATIONS.filter((n) => sourceScan.straddle.notifications.has(n)),
      directApi: sourceScan.straddle.directApi,
      files: [...sourceScan.straddle.files].sort().slice(0, MAX_STRADDLE_FILES),
    }
    : null;
  const providers = [...declared.keys()].sort();
  const providerDetails: ProviderDetection[] = providers.map((name) => {
    const entry = declared.get(name)!;
    return {
      name,
      manifests: [...entry.manifests].sort().slice(0, MAX_PROVIDER_MANIFESTS),
      packages: [...entry.packages].sort().slice(0, MAX_PROVIDER_PACKAGES),
      files: [...(sourceFiles.get(name) ?? [])].sort().slice(0, MAX_PROVIDER_FILES),
    };
  });

  return {
    root,
    language: primary ? { value: primary.language, evidence: primary.evidence } : unknown,
    framework,
    envFile,
    straddleSdk,
    straddleUsage,
    providers,
    manifestProviders,
    quilttInManifest: hasQuilttManifest,
    providerDetails,
    bankLink,
    ...(bankLinks.length ? { bankLinks } : {}),
    workspaceApps,
    files: scan.files.length,
    excluded: scan.excluded,
    truncated: scan.truncated,
    errors,
  };
}

// Hashes only files discovery may open, to report what changed during an agent session. `limits` names what the
// comparison could not cover, so a changed-file list is never presented as exhaustive when it is not.
export interface Snapshot { hashes: Record<string, string>; limits: string[] }

export function snapshot(root: string, exclude: readonly string[]): Snapshot {
  const scan = walk(root, exclude);
  const hashes: Record<string, string> = {};
  const unreadable = scan.excluded.filter((e) => e.reason === 'unreadable').map((e) => e.path);
  for (const rel of scan.files) {
    const file = openRegular(join(root, rel));
    if (!file) { unreadable.push(rel); continue; }
    try {
      hashes[rel] = file.size > MAX_HASH_BYTES ? `size:${file.size}:mtime:${file.mtimeMs}` : createHash('sha256').update(readFileSync(file.fd)).digest('hex');
    } catch {
      unreadable.push(rel);
    } finally {
      closeSync(file.fd);
    }
  }
  const limits: string[] = [];
  if (scan.truncated) limits.push(`the file limit (${MAX_FILES} files, ${MAX_DEPTH} directory levels) was reached; files beyond it were not compared`);
  if (unreadable.length) limits.push(`not readable, so not compared: ${unreadable.sort().join(', ')}`);
  return { hashes, limits };
}

export function changedFiles(before: Snapshot, after: Snapshot): string[] {
  const paths = new Set([...Object.keys(before.hashes), ...Object.keys(after.hashes)]);
  return [...paths].filter((p) => before.hashes[p] !== after.hashes[p]).sort();
}
