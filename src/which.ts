import type { buildAgentContext } from './agent-context.ts';
import { ASK_SKILL, QUICKSTART_SKILL } from './programs.ts';

type Catalog = ReturnType<typeof buildAgentContext>;
type Action = Catalog['actions'][number];
type Match = Omit<Action, 'argv'> & { argv: readonly string[] };

export function isWhichQuery(query: string | undefined): query is string {
  return query !== undefined && /^.{1,256}$/u.test(query) && !/[\p{Cc}\p{Cf}]/u.test(query) && query.trim() !== '';
}

function candidates(catalog: Catalog) {
  const actions = new Map<string, Match>(catalog.actions.map(action => [action.id, action]));
  const routes = new Map(catalog.skills.items.map(skill => [skill.name, skill.route]));
  for (const skill of catalog.skills.items) {
    // A skill with its own command is listed once, as that command.
    if ((skill.name === ASK_SKILL && actions.has('ask')) || (skill.name === QUICKSTART_SKILL && actions.has('quickstart'))) continue;
    const route = actions.get(skill.route);
    const id = skill.name.startsWith('straddle-') ? skill.name : `skill:${skill.name}`;
    actions.set(id, {
      ...(route ?? actions.get('skill.run')!), id, title: `Run skill ${skill.name}`,
      summary: route?.summary ?? 'Run this skill from the inspected plugin bundle.',
      argv: skill.argv, aliases: [], flags: skill.flags, inputs: skill.inputs, json_supported: false,
    });
  }
  for (const item of catalog.audit_areas.items) {
    const route = routes.get(item.skill);
    const target = actions.get(route === 'review' || route === 'audit' ? route : 'audit.area')!;
    const id = `audit:${item.area}`;
    actions.set(id, {
      ...target, id, title: `Audit ${item.area}`, summary: `Run the ${item.skill} skill for this audit area.`,
      argv: item.argv, aliases: [], flags: item.flags, inputs: item.inputs, json_supported: false,
    });
  }
  return actions;
}

const filler = new Set(['a', 'an', 'and', 'for', 'i', 'in', 'my', 'of', 'on', 'the', 'this', 'to', 'with', 'wizard', 'straddle']);

function words(text: string) {
  return (text.toLowerCase().match(/[a-z0-9_]+/g) ?? [])
    .filter(word => !filler.has(word))
    .map(word => word.replace(/(?<=[^su])s$/, ''));
}

function score(action: Match, terms: Set<string>, change: boolean, prefixLength: number) {
  const route = (argv: readonly string[]) => argv.slice(prefixLength).join(' ');
  const names = words(`${action.id} ${action.title} ${route(action.argv)} ${action.aliases.map(route).join(' ')}`);
  const summary = words(action.summary);
  let points = 0;
  for (const term of terms) {
    if (names.includes(term)) points += 3;
    else if (summary.includes(term)) points += 2;
  }
  if (terms.size === 1 && terms.has(action.id)) points++;
  if (change && action.argv.includes('add', prefixLength) && points > (terms.has('add') ? 3 : 0)) points += 3;
  return points;
}

export function findActions(query: string, catalog: Catalog, bundleFlag = false) {
  const actions = candidates(catalog);
  const command = actions.get('home')!.argv;
  // Skills and audit areas exist only in the plugin that --bundle selected, so their commands must select it again.
  // The placeholder keeps the local path out of the output.
  const bundle = bundleFlag ? ['--bundle', '<path>'] : [];
  const runnable = (action: Match): Match => bundle.length && !catalog.actions.some(item => item === action)
    ? { ...action, argv: [...action.argv, ...bundle] } : action;
  const ask = actions.get('ask') ?? actions.get('straddle-ask');
  const question = /\?|\b(ask|how|what|why|when|where|who|explain|understand|learn|tell me about|docs|documentation)\b/i.test(query)
    || /^\s*(is|are|do|does|did|can|could|will|would|should|which)\s/i.test(query);
  const change = /\b(add|install|implement|set up|configure|integrate|migrate|enable)\b/i.test(query);
  const result = { schema_version: catalog.schema_version, wizard_version: catalog.wizard_version, ok: true };
  const terms = new Set(words(query));
  if (question) terms.delete('which');
  const ranked = [];
  for (const action of actions.values()) {
    if (question && (action === ask || (!change && action.effects.length))) continue;
    const points = score(action, terms, change, command.length);
    // One summary word is too weak a match to answer a question, so Ask or the documentation answers it instead.
    if (points >= (question && !change ? 3 : 1)) ranked.push({ action, points });
  }
  ranked.sort((a, b) => b.points - a.points || a.action.argv.length - b.action.argv.length);
  const best = ranked[0]?.points ?? 0;
  const tied = best === ranked[1]?.points;
  if (question && ask && !change && (!best || tied)) {
    return { ...result, ambiguous: false, matches: [runnable(ask)], recovery: null };
  }
  const mixedIntent = question && change && ask !== undefined;
  const matches: Match[] = mixedIntent ? [ask] : [];
  for (const { action, points } of ranked) {
    if (matches.length === 5 || points < best - 1) break;
    if (matches.length === 4 && matches.every(match => match.output === action.output)) continue;
    matches.push(action);
  }
  const unrequested = !change && matches.length === 1 && matches[0]!.id.startsWith('add.');
  if (unrequested) matches.push(ask ?? actions.get('agent-context')!);
  const ambiguous = matches.length > 1 && (mixedIntent || unrequested || terms.size === 1 || tied);
  const recovery = !matches.length || ambiguous ? {
    argv: [...command, 'agent-context', '--json', ...bundle],
    note: question && !ask
      ? 'No Ask action is available locally. Visit docs.straddle.com for answers or browse the installed commands.'
      : 'Browse all installed actions or describe the task with a more specific verb.',
  } : null;
  return { ...result, ambiguous, matches: matches.map(runnable), recovery };
}

export function formatWhich(result: ReturnType<typeof findActions>, json: boolean): string {
  if (json) return JSON.stringify(result, null, 2);
  const heading = !result.matches.length ? 'No matching Wizard actions.' : result.ambiguous ? 'Several actions could fit.' : 'Matching Wizard actions.';
  const lines = [`${heading} Nothing ran.`];
  for (const [index, action] of result.matches.entries()) {
    const availability = action.availability === 'guide_only' ? 'guide only'
      : action.availability === 'unknown' ? 'requirements not checked' : 'available';
    lines.push('', `${index + 1}. ${action.argv.join(' ')} (${availability}${action.interactive_only ? ', interactive' : ''})`,
      `   ${action.title}. ${action.summary}`);
    if (action.prerequisites.length) lines.push(`   Requires: ${action.prerequisites.join('; ')}`);
    lines.push(`   Effects: ${action.effects.join(', ').replaceAll('_', ' ') || 'none'}`, `   Approval: ${action.approval}`);
  }
  if (result.recovery) lines.push('', result.recovery.note, result.recovery.argv.join(' '));
  return lines.join('\n');
}
