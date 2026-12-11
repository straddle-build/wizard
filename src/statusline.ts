#!/usr/bin/env node
// Claude Code status line command the Wizard sets per session: the Straddle program as a one-line checklist, from
// the recorded events and the skills' contract files. It reads nothing else and writes nothing.
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isAddCapability } from './add.ts';
import { readObservedEvents } from './events.ts';
import { PROGRAMS, isSkillId, type ProgramName } from './programs.ts';
import { progress, statusLine } from './progress.ts';
import { WIZARD_DIR } from './receipt.ts';

const { values } = parseArgs({ options: { repo: { type: 'string' }, steps: { type: 'string' }, start: { type: 'string' }, program: { type: 'string' }, capability: { type: 'string' }, exclude: { type: 'string', multiple: true } } });
const repo = values.repo ?? '';
// `straddle-setup:5,straddle-plan:6`: each program step and how many step files it has.
const steps = (values.steps ?? '').split(',').map((s) => s.split(':')).flatMap(([skill, total]) => (skill && isSkillId(skill) ? [{ skill, total: Number(total) }] : []));
const start = values.start && isSkillId(values.start) ? values.start : undefined;
const program: ProgramName | undefined = values.program && (Object.hasOwn(PROGRAMS, values.program) || (values.program.startsWith('skill:') && isSkillId(values.program.slice(6))))
  ? (values.program as ProgramName)
  : undefined;
const capability = isAddCapability(values.capability) ? values.capability : undefined;
process.stdout.write(`Straddle: ${statusLine(progress(repo, values.exclude ?? [], steps, readObservedEvents(join(repo, WIZARD_DIR, 'events.jsonl')).events, true, program, capability), start)}\n`);
