// The state-file contract, read from the skills themselves (SKILLS_SOURCE): each step's header template, filled in the
// way the skill says, must mean to the Wizard what the skill means by it. The approval hash comes from the command in
// Integrate step 1, not a copy. A template or hash format the Wizard can't read fails here, before a real run loops.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { API_MCP_URL, DOCS_MCP_URL } from '../src/clients.ts';
import { WEBHOOK_GUIDE } from '../src/delivery.ts';
import { PROVIDER_NAMES, providerReference } from '../src/discovery.ts';
import { RECORDED_IDS, findBundle } from '../src/journey.ts';
import { section, tableRows } from '../src/markdown.ts';
import { DECISION_GROUPS, PLAN_LABELS, decisionKind, type DecisionKind } from '../src/plan-decisions.ts';
import type { SkillName } from '../src/programs.ts';
import { approvalHash, nextStep, progress, stepRecord } from '../src/progress.ts';
import {
  READINESS_ACCESS,
  READINESS_API_MCP_STATUSES,
  READINESS_APP_ENV_STATUSES,
  READINESS_CHECK_STATUSES,
  READINESS_CREDENTIALS,
  READINESS_DESTINATIONS,
  READINESS_ENVIRONMENTS,
  READINESS_HANDOFF_PREFIX,
  READINESS_SESSIONS,
  formatReadinessHandoff,
  type ReadinessSnapshot,
} from '../src/readiness.ts';
import { codeHash, ensureBaseline, parseReport, writeReviewScope } from '../src/review.ts';
import { cells, markdown, tableCells } from '../src/tui.ts';
import { SKILLS_SOURCE, nextRepo, tempDir } from './helpers.ts';

const skillFile = (path: string) => readFileSync(join(SKILLS_SOURCE, 'skills', path), 'utf8');

// The header block of the template that starts with heading `h1` in a skill file: the heading, then its label lines up
// to the first blank line after them.
function headerTemplate(path: string, h1: string): string[] {
  const lines = skillFile(path).split('\n');
  const start = lines.findIndex((l) => l.trim() === h1);
  assert.ok(start >= 0, `${path} has no "${h1}" template`);
  let i = start + 1;
  while (lines[i]?.trim() === '') i++;
  const block = [h1, ''];
  while (i < lines.length && lines[i]!.trim() !== '' && !lines[i]!.startsWith('```')) block.push(lines[i++]!);
  return block;
}

// `Label: a | b | c` with the alternative `pick` chooses (the first by default), and the hash placeholder filled.
function fill(block: readonly string[], hash: string, pick: Record<string, (alternatives: string[]) => string> = {}): string {
  return block.map((line) => {
    const m = /^((?:- )?([A-Za-z][A-Za-z ]*)): (.*)$/.exec(line);
    if (!m) return line;
    const alternatives = m[3]!.split(' | ');
    const value = (pick[m[2]!] ?? ((a) => a[0]!))(alternatives);
    return `${m[1]}: ${value.replace('<64 hex characters>', hash)}`;
  }).join('\n') + '\n';
}

const statusAlternatives = (block: readonly string[]) => /^Status: (.*)$/m.exec(block.join('\n'))![1]!.split(' | ');

// The approval hash exactly as Integrate step 1 tells the agent to compute it, run on `file` in `repo`.
function skillsHash(repo: string, file: string): string {
  const command = skillFile('straddle-integrate/steps/01-begin.md').split('\n').find((l) => l.startsWith("grep -v -e '^- Plan state:'"));
  assert.ok(command, 'Integrate step 1 has no approval hash command');
  return execFileSync('/bin/sh', ['-c', command.replaceAll('straddle-integration-plan.md', file)], { cwd: repo, encoding: 'utf8' }).trim();
}

// A plan from its template, approved the way the skills record an approval: the recorded line's format, with the hash
// the skills' command prints for the plan.
function approvedPlan(repo: string, file: string, template: string, approvalLine: string): string {
  const draft = template.replace(/^- Plan state: .*$/m, '- Plan state: Draft').replace(/^- Approval: .*$/m, '- Approval: none');
  writeFileSync(join(repo, file), draft);
  const hash = skillsHash(repo, file);
  assert.equal(hash, approvalHash(draft), `the Wizard's hash of ${file} is the skills' command's`);
  const plan = draft.replace('- Plan state: Draft', '- Plan state: Approved').replace('- Approval: none', approvalLine.replace(/<64 hex characters>|<hash>/, hash));
  writeFileSync(join(repo, file), plan);
  assert.equal(skillsHash(repo, file), hash, 'recording the approval leaves the hash as it was');
  return hash;
}

const PROGRAM: SkillName[] = ['straddle-setup', 'straddle-plan', 'straddle-migrate', 'straddle-integrate', 'straddle-test', 'straddle-go-live'];

test('state files written from the skills\' own templates carry the program through to the end, and only each step\'s finished status finishes it', {
  skip: process.platform === 'win32' && 'uses POSIX /bin/sh approval-hash command',
}, () => {
  const repo = nextRepo();

  // Plans, approved in the format the approving step tells the agent to write: Integrate step 1's Recorded approval for
  // the integration plan, Migrate step 5 for the migration plan.
  const recorded = skillFile('straddle-integrate/steps/01-begin.md').split('\n').find((l) => l.startsWith('- Approval: <YYYY-MM-DD>'));
  assert.ok(recorded, 'Integrate step 1 has no recorded Approval line');
  const planHash = approvedPlan(repo, 'straddle-integration-plan.md', skillFile('straddle-plan/references/plan-template.md'), recorded);
  const migrationApproval = /`(- Approval: [^`]*recorded by straddle-migrate[^`]*)`/.exec(skillFile('straddle-migrate/steps/05-approval.md'))?.[1];
  assert.ok(migrationApproval, 'Migrate step 5 has no recorded Approval line');
  const migrationHash = approvedPlan(repo, 'straddle-migration-plan.md', skillFile('straddle-migrate/references/plan-template.md'), migrationApproval);

  // Reports: each header template, and the Status alternative the Wizard counts as finished.
  // The header names the latest run, so the evidence also carries that run's section.
  const reports: Array<{ skill: SkillName; file: string; block: string[]; hash: string; finished: string; run?: string }> = [
    { skill: 'straddle-setup', file: 'straddle-setup.md', block: headerTemplate('straddle-setup/steps/05-report.md', '# Straddle Setup report'), hash: planHash, finished: 'complete' },
    { skill: 'straddle-migrate', file: 'straddle-migration-report.md', block: headerTemplate('straddle-migrate/steps/08-report.md', '# Straddle migration report'), hash: migrationHash, finished: 'migrated' },
    { skill: 'straddle-integrate', file: 'straddle-integration-report.md', block: headerTemplate('straddle-integrate/steps/07-handoff.md', '# Straddle integration report'), hash: planHash, finished: 'complete' },
    { skill: 'straddle-test', file: 'straddle-test-evidence.md', block: headerTemplate('straddle-test/steps/06-evidence.md', '# Straddle test evidence'), hash: planHash, finished: 'complete', run: '\n## Run <run ID>, 2026-12-17\n\n- Status: passed\n' },
    { skill: 'straddle-go-live', file: 'straddle-go-live-report.md', block: headerTemplate('straddle-go-live/steps/06-report.md', '# Straddle Go Live review'), hash: planHash, finished: 'ready' },
  ];
  for (const r of reports) {
    const finishing = statusAlternatives(r.block).filter((status) => {
      writeFileSync(join(repo, r.file), fill(r.block, r.hash, { Status: () => status }) + (r.run ?? ''));
      return stepRecord(repo, [], r.skill)!.done;
    });
    assert.deepEqual(finishing.map((s) => s.split(' (')[0]), [r.finished], `${r.file}: only Status: ${r.finished} finishes ${r.skill}`);
    writeFileSync(join(repo, r.file), fill(r.block, r.hash, { Status: (a) => a.find((s) => s.startsWith(r.finished))! }) + (r.run ?? ''));
  }

  const steps = PROGRAM.map((skill) => ({ skill, total: 0 }));
  const items = progress(repo, [], steps, [], true);
  assert.equal(nextStep(items), null, items.map((p) => `${p.skill}: ${p.record?.detail}`).join('\n'));
});

test('the approval hash command in Integrate step 1 and the Wizard agree on plans with or without a final newline and with Windows line endings', {
  skip: process.platform === 'win32' && 'uses POSIX /bin/sh approval-hash command',
}, () => {
  const repo = tempDir('hash');
  const plan = '# Straddle integration plan\n\n- Plan state: Approved\n- Approval: 2026-09-30, "yes", recorded by straddle-plan, sha256 x\n\n## File changes\n| a | b |\n';
  for (const variant of [plan, plan.trimEnd(), plan.replaceAll('\n', '\r\n')]) {
    writeFileSync(join(repo, 'straddle-integration-plan.md'), variant);
    assert.equal(approvalHash(variant), skillsHash(repo, 'straddle-integration-plan.md'), JSON.stringify(variant.slice(-6)));
  }
});

// Every report and plan template the skills give (each ```markdown block in a skill file) renders as a terminal
// report at 60, 80 and 100 columns, in color and without, with no line wider than the terminal.
test('every report and plan template in the skills renders within the terminal width', () => {
  const skills = join(SKILLS_SOURCE, 'skills');
  const templates = readdirSync(skills, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.md'))
    .flatMap((f) => [...readFileSync(join(skills, f), 'utf8').matchAll(/^```markdown\n([\s\S]*?)^```/gm)].map((m) => ({ file: f, text: m[1]! })));
  assert.ok(templates.some((t) => t.file.includes('straddle-integrate')), 'found the Integrate report template');
  for (const { file, text } of templates) {
    for (const width of [60, 80, 100]) {
      for (const color of [false, true]) {
        for (const line of markdown({ width, color }, text).split('\n')) assert.ok(cells(line) <= width, `${file} at ${width}: ${line}`);
      }
    }
  }
});

test('Wizard MCP URLs match mcp.json and .codex-plugin/plugin.json in the skills release', () => {
  for (const rel of ['mcp.json', join('.codex-plugin', 'plugin.json')]) {
    const manifest = JSON.parse(readFileSync(join(SKILLS_SOURCE, rel), 'utf8')) as {
      mcpServers?: Record<string, { url?: string }>;
    };
    assert.equal(manifest.mcpServers?.['straddle-api']?.url, API_MCP_URL, `${rel}: straddle-api URL`);
    assert.equal(manifest.mcpServers?.['straddle-docs']?.url, DOCS_MCP_URL, `${rel}: straddle-docs URL`);
  }
});

// Go Live recomputes the review's code hash with the bundle's own session-state script, so the Wizard's snapshot tree,
// hash and change lines must match that script byte for byte.
const scripts = join(SKILLS_SOURCE, 'skills/straddle-payment-review/scripts');
const nodeState = existsSync(join(scripts, 'session-state.mjs'));
const posix = process.platform !== 'win32';
const files = ['build', 'coverage', 'env/config.ts', 'venv/lib.py', 'python/env/pyvenv.cfg', 'python/env/x.py', 'vendor/pay/a',
  'dist/x.js', 'node_modules/m/i.js', '.venv/p.py', 'private/猫.txt', 'private/𐀀.txt', 'docs/notes', 'spaced name.ts', '\ue000.ts',
  '𐀀.ts', ...(posix ? ['a\tb '] : [])];

function matchSessionState(command: readonly string[], generatedDirs: boolean, expected: readonly string[]): void {
  const check = findBundle({ override: SKILLS_SOURCE, env: process.env });
  assert.ok(check.ok);
  const root = tempDir('session-contract');
  const repo = join(root, 'apps/shop');
  const env = {
    ...process.env, HOME: tempDir('session-home'), GIT_CONFIG_NOSYSTEM: '1', STRADDLE_NODE: process.execPath,
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  execFileSync('git', ['init', '-q'], { cwd: root, env });
  const run = (...args: string[]) => execFileSync(command[0]!, [...command.slice(1), ...args], { cwd: repo, env, encoding: 'utf8' });
  for (const file of files) {
    mkdirSync(join(repo, file, '..'), { recursive: true });
    writeFileSync(join(repo, file), `before ${file}\r\n`);
  }
  if (posix) symlinkSync('build', join(repo, 'link'));
  execFileSync('git', ['add', 'coverage'], { cwd: repo, env });
  const exclude = ['./private\\?.txt', 'docs/'];
  const start = ensureBaseline(repo, 'contract', check.bundle, env, exclude, true);
  assert.ok(start.ok, JSON.stringify(start));
  const { snapshot } = start.baseline;
  const skillSnapshot = run('snapshot').trim();
  const tree = (sha: string) => execFileSync('git', ['rev-parse', `${sha}^{tree}`], { cwd: repo, env, encoding: 'utf8' });
  assert.equal(tree(skillSnapshot), tree(snapshot));
  for (const file of files) writeFileSync(join(repo, file), 'changed\n');
  rmSync(join(repo, 'build'));
  if (generatedDirs) {
    rmSync(join(repo, 'coverage'));
    mkdirSync(join(repo, 'coverage'));
    writeFileSync(join(repo, 'coverage', 'lcov.info'), 'generated\n');
  }
  writeFileSync(join(repo, 'new file'), 'added');
  const dir = join(repo, '.straddle-wizard/scope');
  const scope = writeReviewScope(repo, check.bundle, skillSnapshot, 'none', env, exclude, dir);
  assert.ok(scope.ok, JSON.stringify(scope));
  assert.deepEqual(codeHash(repo, check.bundle, snapshot, env, exclude), scope);
  const changes = readFileSync(join(dir, 'changes.txt'), 'utf8');
  assert.equal(changes, `code-hash ${scope.hash}\n${expected.map((line) => `${line}\n`).join('')}`);
  assert.equal(run('compare', snapshot), changes);
}

test('Wizard and the Node payment-review skill produce identical snapshot trees, hashes and change lines', {
  skip: !nodeState && 'this skills release predates session-state.mjs',
}, () => {
  matchSessionState([process.execPath, join(scripts, 'session-state.mjs')], true, [
    ...(posix ? ['modified a\tb '] : []), 'deleted build', 'deleted coverage', 'modified env/config.ts', 'added new file',
    'modified private/𐀀.txt', 'modified spaced name.ts', 'modified \ue000.ts', 'modified 𐀀.ts',
  ]);
});

test('Wizard and the Bash session-state of a 0.1.x skills release produce identical snapshot trees, hashes and change lines', {
  skip: (nodeState && 'this skills release has session-state.mjs') || (!posix && 'the 0.1.x script needs Bash'),
}, () => {
  matchSessionState(['bash', join(scripts, 'session-state')], false, [
    'modified .venv/p.py', 'modified a\tb ', 'deleted build', 'modified coverage', 'modified dist/x.js', 'modified env/config.ts',
    'added new file', 'modified node_modules/m/i.js', 'modified private/𐀀.txt', 'modified python/env/pyvenv.cfg',
    'modified python/env/x.py', 'modified spaced name.ts', 'modified vendor/pay/a', 'modified venv/lib.py', 'modified \ue000.ts',
    'modified 𐀀.ts',
  ]);
});

test('parseReport accepts every status alternative of the straddle-payment-review report template and rejects mismatched handoffs', () => {
  const doc = skillFile('straddle-payment-review/steps/03-report.md');
  const begin = doc.split('\n').find((l) => l.startsWith('STRADDLE_REPORT_BEGIN '));
  const end = doc.split('\n').find((l) => l.startsWith('STRADDLE_REPORT_END '));
  const handoff = doc.split('\n').find((l) => l.startsWith('STRADDLE_HANDOFF '));
  const template = /^```markdown\n(# Straddle payment review\n[\s\S]*?)^```/m.exec(doc)?.[1];
  assert.ok(begin && end && handoff && template, 'payment review step 3 has BEGIN, END, HANDOFF, and report template');

  const hash = 'a'.repeat(64);
  const codeHash = 'b'.repeat(64);
  const statusLine = /^Status: (.*)$/m.exec(template)?.[1];
  assert.ok(statusLine, 'payment review template has Status line');
  const alternatives = statusLine.split(' | ');
  assert.deepEqual(alternatives.map((s) => s.split(' (')[0]), ['clean', 'findings', 'incomplete']);
  const hashes = (label: string, sample: string) => {
    const formats = template.split('\n').find((l) => l.startsWith(`${label}: `))?.slice(label.length + 2).split(' | ');
    assert.ok(formats, `payment review template has ${label}`);
    return formats.map((format) => format.replace('<64 hex characters>', sample));
  };
  const plans = hashes('Plan hash', hash);
  const codes = hashes('Code hash', codeHash);
  assert.deepEqual(new Set(plans), new Set([hash, 'none', 'unknown']));
  assert.deepEqual(new Set(codes), new Set([codeHash, 'none']));

  for (const alt of alternatives) {
    const word = alt.split(' (')[0]!;
    const statusValue = alt.replace('<reason>', 'scope unavailable');
    const code = word === 'incomplete' ? 'none' : codeHash;
    const handoffLine = handoff
      .replace('<clean|findings|incomplete>', word)
      .replace('<one-paragraph summary>', 'summary');
    for (const plan of plans) {
      const body = template
        .replace(/^Status: .*$/m, `Status: ${statusValue}`)
        .replace(/^Plan hash: .*$/m, `Plan hash: ${plan}`)
        .replace(/^Code hash: .*$/m, `Code hash: ${code}`)
        .trimEnd();
      const parsed = parseReport([begin, body, end, '', handoffLine].join('\n'));
      assert.equal(parsed.ok, true, `${word}: ${parsed.ok ? '' : parsed.reason}`);
      assert.equal(parsed.status, word);
      assert.equal(parsed.planHash, plan);
      assert.equal(parsed.codeHash, code === 'none' ? null : code);
      const spaced = parseReport([begin, '', body, end, '', handoffLine].join('\n'));
      assert.equal(spaced.ok && spaced.payload, `${body}\n`);
      assert.equal(parseReport([begin, body, handoffLine, end, handoffLine].join('\n')).ok, false);

      const wrongWord = word === 'clean' ? 'findings' : 'clean';
      const mismatched = parseReport([begin, body, end, '', handoffLine.replace(`"status":"${word}"`, `"status":"${wrongWord}"`)].join('\n'));
      assert.equal(mismatched.ok, false, `mismatched handoff for ${word} must be rejected`);
    }
  }
});

test('PLAN_LABELS match the Decisions table labels in straddle-plan/references/plan-template.md', () => {
  const lines = skillFile('straddle-plan/references/plan-template.md').split('\n');
  const start = lines.findIndex((l) => l.trim() === '## Decisions');
  assert.ok(start >= 0, 'plan-template.md has a ## Decisions section');
  const end = lines.findIndex((l, i) => i > start && /^#{1,2} /.test(l));
  const tableLines = lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.trim().startsWith('|'));
  assert.ok(tableLines.length >= 3, 'Decisions section contains a markdown table');

  const headers = tableCells(tableLines[0]!)!;
  const decisionIndex = headers.indexOf('Decision');
  const answerIndex = headers.indexOf('Answer');
  assert.ok(decisionIndex >= 0 && answerIndex >= 0, 'Decisions table has Decision and Answer columns');

  const decisions = new Set(
    tableLines.slice(1).map(tableCells).filter((row): row is string[] => row !== null)
      .map((row) => (row[decisionIndex] ?? '').toLowerCase()),
  );
  for (const label of Object.values(PLAN_LABELS)) {
    assert.ok(decisions.has(label.toLowerCase()), `plan-template.md Decisions table is missing "${label}"`);
  }
});

test('01-decisions.md canonical Recording answers table aligns with decisionKind and DECISION_GROUPS', (t) => {
  const rows = tableRows(section(skillFile('straddle-plan/steps/01-decisions.md'), 'Recording answers'));
  const hasShownAs = rows.length > 0 && Object.hasOwn(rows[0]!, 'Shown as');
  if (!hasShownAs) {
    t.skip('this skills release predates the canonical Shown as column');
    return;
  }
  const groupByTitle = new Map<string, readonly DecisionKind[]>(
    DECISION_GROUPS.map((group) => [group.title.toLowerCase(), group.kinds]),
  );
  groupByTitle.set('what needs a decision', ['open']);
  for (const row of rows) {
    const shownAs = (row['Shown as'] ?? '').replace(/`/g, '').replace(/\s*\([^)]*\)\s*$/, '').trim();
    const kinds = groupByTitle.get(shownAs.toLowerCase());
    assert.ok(kinds, `unexpected Shown as group "${shownAs}" in 01-decisions.md`);
    const recordCol = row['Answer / Source to record'] ?? row.Record ?? '';
    const tokens = [...recordCol.matchAll(/`([^`]+)`/g)].map((m) => m[1]!);
    for (const token of tokens) {
      const normalized = token.replace(/<file:line>/g, 'src/app.ts:12').replace(/<reference>\.md/g, 'charges.md');
      if (/^(?:open|unresolved)\b/i.test(normalized)) {
        assert.ok(kinds.includes(decisionKind(normalized, normalized)), `${token} -> ${shownAs}`);
      } else if (!kinds.includes('open') && /^(?:developer\b|assumption\b|default\b|inferred\b|recommended\b|recommendation\b|unverified\b|setup$|src\/|[a-z0-9-]+\.md$)/i.test(normalized)) {
        assert.ok(kinds.includes(decisionKind('charges', normalized)), `${token} -> ${shownAs}`);
      }
    }
  }
});

test('notifications.md references WEBHOOK_GUIDE and Advanced endpoints when ## Advanced is present', (t) => {
  const doc = skillFile('straddle-best-practices/references/notifications.md');
  if (!/^## +Advanced\b/m.test(doc)) {
    t.skip('this skills release predates the notifications Advanced section');
    return;
  }
  assert.ok(doc.includes(WEBHOOK_GUIDE), `notifications.md must reference ${WEBHOOK_GUIDE}`);
  const advanced = section(doc, 'Advanced').join('\n');
  assert.match(advanced, /FIFO endpoint/i);
  assert.match(advanced, /Polling endpoint/i);
});

test('RECORDED_IDS match the files, headings, and table columns in the Integrate and Test report templates', () => {
  const sources: Record<string, { step: string; h1: string }> = {
    'straddle-integration-report.md': { step: 'straddle-integrate/steps/07-handoff.md', h1: '# Straddle integration report' },
    'straddle-test-evidence.md': { step: 'straddle-test/steps/06-evidence.md', h1: '# Straddle test evidence' },
  };
  for (const [file, heading, nameCol, originCol] of RECORDED_IDS) {
    const source = sources[file];
    assert.ok(source, `no template source mapped for ${file}`);
    const doc = skillFile(source.step);
    assert.ok(doc.includes(file), `${source.step} names ${file}`);
    const template = [...doc.matchAll(/^```markdown\n([\s\S]*?)^```/gm)]
      .map((m) => m[1]!)
      .find((block) => block.startsWith(source.h1));
    assert.ok(template, `${source.step} has a ${source.h1} template`);

    const lines = template.split('\n');
    const start = lines.findIndex((l) => /^#{2,6} /.test(l.trim()) && l.trim().replace(/^#+ +/, '').toLowerCase().startsWith(heading.toLowerCase()));
    assert.ok(start >= 0, `${source.step} template has heading "${heading}"`);
    const level = /^#+/.exec(lines[start]!.trim())![0].length;
    const closeRe = new RegExp(`^#{1,${level}} `);
    const end = lines.findIndex((l, i) => i > start && closeRe.test(l));
    const headerLine = lines.slice(start + 1, end < 0 ? undefined : end).find((l) => l.trim().startsWith('|'));
    assert.ok(headerLine, `${source.step} "${heading}" has a table header row`);
    const cols = tableCells(headerLine)!;
    for (const expected of [nameCol, 'ID', originCol]) {
      assert.ok(cols.includes(expected), `${source.step} "${heading}" table is missing column "${expected}" (found: ${cols.join(', ')})`);
    }
  }
});

test('every provider in PROVIDER_NAMES maps to an existing straddle-migrate provider reference guide', () => {
  assert.ok(PROVIDER_NAMES.length > 0);
  for (const provider of PROVIDER_NAMES) {
    const rel = `straddle-migrate/${providerReference(provider)}`;
    const doc = skillFile(rel);
    assert.ok(doc.startsWith('# '), `${rel} should start with a markdown heading`);
    assert.ok(doc.includes('## Find it'), `${rel} should include a ## Find it section`);
  }
});

test('Straddle Wizard readiness handoff schema matches wizard-program.md and downstream Setup step files verbatim', () => {
  const programDoc = skillFile('straddle-best-practices/references/wizard-program.md');
  const templateLine = programDoc.split('\n').find((line) => line.startsWith(`${READINESS_HANDOFF_PREFIX} `));
  assert.ok(templateLine, 'wizard-program.md must define the Straddle Wizard readiness: schema line');

  const pairs = templateLine.slice(`${READINESS_HANDOFF_PREFIX} `.length).split('; ').map((segment) => {
    const eq = segment.indexOf('=');
    assert.ok(eq > 0, `invalid readiness segment: ${segment}`);
    return [segment.slice(0, eq), segment.slice(eq + 1)] as const;
  });
  assert.deepEqual(pairs.map(([key]) => key), [
    'session',
    'environment',
    'destination',
    'credentials',
    'account_scope',
    'access',
    'cli_reachability',
    'cli_auth',
    'api_mcp',
    'app_env',
  ]);

  const enumFor = (key: string): string[] => {
    const raw = pairs.find(([k]) => k === key)?.[1] ?? '';
    assert.ok(raw.startsWith('<') && raw.endsWith('>'), `${key} placeholder must be wrapped in angle brackets: ${raw}`);
    return raw.slice(1, -1).split('|');
  };
  assert.deepEqual(enumFor('session'), [...READINESS_SESSIONS]);
  assert.deepEqual(enumFor('environment'), [...READINESS_ENVIRONMENTS]);
  assert.deepEqual(enumFor('destination'), [...READINESS_DESTINATIONS]);
  assert.deepEqual(enumFor('credentials'), [...READINESS_CREDENTIALS]);
  assert.deepEqual(enumFor('access'), [...READINESS_ACCESS]);
  assert.deepEqual(enumFor('cli_reachability'), [...READINESS_CHECK_STATUSES]);
  assert.deepEqual(enumFor('cli_auth'), [...READINESS_CHECK_STATUSES]);
  assert.deepEqual(enumFor('api_mcp'), [...READINESS_API_MCP_STATUSES]);
  assert.deepEqual(enumFor('app_env'), [...READINESS_APP_ENV_STATUSES]);

  const sample: ReadinessSnapshot = {
    session: 'wizard-managed',
    environment: 'sandbox',
    destination: 'https://sandbox.straddle.com',
    credentials: 'saved-cli-sandbox',
    accountScope: 'plat_contract_123',
    access: 'embed',
    cliReachability: 'passed',
    cliAuth: 'passed',
    apiMcp: 'managed-stdio-verified',
    appEnv: 'written',
  };
  const formatted = formatReadinessHandoff(sample);
  assert.equal(
    formatted,
    'Straddle Wizard readiness: session=wizard-managed; environment=sandbox; destination=https://sandbox.straddle.com; credentials=saved-cli-sandbox; account_scope=plat_contract_123; access=embed; cli_reachability=passed; cli_auth=passed; api_mcp=managed-stdio-verified; app_env=written',
  );

  const cliStep = skillFile('straddle-setup/steps/03-cli-and-context.md');
  const mcpStep = skillFile('straddle-setup/steps/04-mcp.md');
  for (const token of [
    'session=wizard-managed',
    'session=existing-session',
    'cli_reachability=passed',
    'cli_auth=passed',
    'app_env=written',
    'app_env=already-set',
  ]) {
    assert.ok(cliStep.includes(token), `03-cli-and-context.md must reference ${token}`);
  }
  for (const token of [
    'api_mcp=managed-stdio-verified',
    'api_mcp=managed-stdio-configured',
    'api_mcp=oauth-default',
    'session=wizard-managed',
    'session=existing-session',
  ]) {
    assert.ok(mcpStep.includes(token), `04-mcp.md must reference ${token}`);
  }
});
