import { inset, text, truncate, wrap, type Frame, type Key, type Rect, type StyleInput } from 'tui';
import { formatPlaybook, PLAYBOOKS, type PlaybookGuide } from '../playbooks.ts';
import type { WizardEnvironment } from '../programs.ts';
import { StraddleButton, StraddleScrollArea, StraddleTable, StraddleTabs } from '../tui-shell.ts';
import { createStraddleStyles, PALETTE } from '../tui-theme.ts';
import { sanitizeOneLine } from '../tui.ts';
import type { InvestigateSubTab } from './types.ts';

export interface InvestigateViewContext {
  readonly environment: WizardEnvironment;
  readonly mono: boolean;
  readonly onLaunchLiveLookup: () => void;
  readonly onLaunchOutcomes: () => void;
}

export interface InvestigateViewController {
  subTab(): InvestigateSubTab;
  setSubTab(next: InvestigateSubTab): void;
  selectPlaybook(id: string): void;
  focusTarget(): string;
  render(frame: Frame, rect: Rect, ctx: InvestigateViewContext): void;
  renderInspector(frame: Frame, rect: Rect, ctx: InvestigateViewContext): void;
  handleKey(key: Key, ctx: InvestigateViewContext): boolean;
}

const SUB_TABS: readonly { readonly value: InvestigateSubTab; readonly label: string }[] = [
  { value: 'playbooks', label: `Playbooks (${PLAYBOOKS.length})` },
  { value: 'live', label: 'Live Lookup' },
  { value: 'outcomes', label: 'Outcomes' },
];

export function createInvestigateViewController(): InvestigateViewController {
  let sub: InvestigateSubTab = 'playbooks';
  let selectedPlaybookId: string = PLAYBOOKS[0]!.id;

  const currentGuide = (): PlaybookGuide =>
    PLAYBOOKS.find(guide => guide.id === selectedPlaybookId) ?? PLAYBOOKS[0]!;

  const cycleSubTab = () => {
    const idx = SUB_TABS.findIndex(item => item.value === sub);
    sub = SUB_TABS[(idx + 1) % SUB_TABS.length]!.value;
  };

  return {
    subTab: () => sub,
    setSubTab(next) { sub = next; },
    selectPlaybook(id) {
      if (PLAYBOOKS.some(guide => guide.id === id)) {
        selectedPlaybookId = id;
        sub = 'playbooks';
      }
    },
    focusTarget() {
      if (sub === 'playbooks') return 'investigate-playbooks-table';
      if (sub === 'live') return 'investigate-launch-live';
      return 'investigate-launch-outcomes';
    },

    render(frame, rect, ctx) {
      if (rect.columns < 16 || rect.rows < 4) return;
      const styles = createStraddleStyles(ctx.mono);
      const inner = inset(rect, [0, rect.columns >= 60 ? 2 : 1]);
      let y = inner.y;

      StraddleTabs(frame, { x: inner.x, y, columns: inner.columns, rows: 1 }, {
        id: 'investigate-sub-tabs',
        items: SUB_TABS,
        value: sub,
        onValueChange: value => { sub = value as InvestigateSubTab; },
      });
      y += inner.rows >= 10 ? 2 : 1;

      const bodyRect: Rect = { x: inner.x, y, columns: inner.columns, rows: Math.max(1, inner.y + inner.rows - y) };

      if (sub === 'playbooks') {
        const showInlineGuide = bodyRect.rows >= 12;
        const tableRows = showInlineGuide ? Math.min(PLAYBOOKS.length + 2, Math.floor(bodyRect.rows * 0.48)) : bodyRect.rows;
        const titleW = bodyRect.columns >= 64 ? 26 : Math.max(14, Math.floor(bodyRect.columns * 0.45));
        StraddleTable(frame, { ...bodyRect, rows: tableRows }, {
          id: 'investigate-playbooks-table',
          label: 'Offline payment playbooks',
          columns: [
            { label: 'Playbook', width: titleW },
            ...(bodyRect.columns >= 44 ? [{ label: 'Question answered', width: Math.max(12, bodyRect.columns - titleW - 4) }] : []),
          ],
          rows: PLAYBOOKS.map(guide => ({
            value: guide.id,
            cells: [
              guide.title,
              ...(bodyRect.columns >= 44 ? [guide.answers] : []),
            ],
          })),
          value: '',
          highlighted: selectedPlaybookId,
          autoFocus: true,
          onHighlight: value => { selectedPlaybookId = value; },
          onValueChange: value => { selectedPlaybookId = value; },
        });

        if (showInlineGuide) {
          const viewerY = bodyRect.y + tableRows + 1;
          const viewerRows = Math.max(1, bodyRect.y + bodyRect.rows - viewerY);
          const guideLines = formatPlaybook(currentGuide(), false)
            .split('\n')
            .flatMap(line => (line ? wrap(sanitizeOneLine(line), Math.max(12, bodyRect.columns - 2)) : ['']));
          StraddleScrollArea(frame, { x: bodyRect.x, y: viewerY, columns: bodyRect.columns, rows: viewerRows }, {
            id: 'investigate-playbook-viewer',
            label: currentGuide().title,
            lines: guideLines,
          });
        }
        return;
      }

      if (sub === 'live') {
        const envLabel = ctx.environment === 'production' ? 'PRODUCTION (read-only)' : 'SANDBOX';
        const copy = [
          `Guided live payment lookup  ·  ${envLabel}`,
          'Runs canonical `wizard investigate` in this terminal.',
          'Environment, account scope, and charge or payout target are chosen inside the guided lookup with an explicit preview before any read.',
          'Cancel is selected by default before any CLI request runs.',
        ];
        let row = bodyRect.y;
        for (const paragraph of copy) {
          for (const wrapped of wrap(paragraph, bodyRect.columns)) {
            if (row >= bodyRect.y + bodyRect.rows - 2) break;
            text(frame, bodyRect.x, row, wrapped, row === bodyRect.y ? styles.heading : styles.muted, bodyRect);
            row += 1;
          }
        }
        const btnY = Math.min(bodyRect.y + bodyRect.rows - 1, row + 1);
        StraddleButton(frame, { x: bodyRect.x, y: btnY, columns: Math.min(34, bodyRect.columns), rows: 1 }, {
          id: 'investigate-launch-live',
          label: 'L Launch Live Lookup',
          primary: true,
          autoFocus: true,
          mono: ctx.mono,
          onPress: () => ctx.onLaunchLiveLookup(),
        });
        return;
      }

      const prodNote = ctx.environment === 'production'
        ? 'Production is active. Launching asks to switch this session to Sandbox first.'
        : 'Runs in Sandbox against your approved integration or migration plan.';
      const copy = [
        'Sandbox verification & payment outcomes',
        'Runs canonical `wizard test` in this terminal.',
        'Executes required verification or optional payment outcomes from your approved plan without modifying required verification evidence.',
        prodNote,
      ];
      let row = bodyRect.y;
      for (const paragraph of copy) {
        for (const wrapped of wrap(paragraph, bodyRect.columns)) {
          if (row >= bodyRect.y + bodyRect.rows - 2) break;
          const style: StyleInput = row === bodyRect.y
            ? styles.heading
            : paragraph === prodNote && ctx.environment === 'production'
              ? styles.badge('warning', PALETTE.canvas)
              : styles.muted;
          text(frame, bodyRect.x, row, wrapped, style, bodyRect);
          row += 1;
        }
      }
      const btnY = Math.min(bodyRect.y + bodyRect.rows - 1, row + 1);
      StraddleButton(frame, { x: bodyRect.x, y: btnY, columns: Math.min(34, bodyRect.columns), rows: 1 }, {
        id: 'investigate-launch-outcomes',
        label: 'L Launch Sandbox Test',
        primary: true,
        autoFocus: true,
        mono: ctx.mono,
        onPress: () => ctx.onLaunchOutcomes(),
      });
    },

    renderInspector(frame, rect, ctx) {
      if (rect.columns < 8 || rect.rows < 1) return;
      const styles = createStraddleStyles(ctx.mono);
      const rawLines = sub === 'playbooks'
        ? formatPlaybook(currentGuide(), false).split('\n')
        : sub === 'live'
          ? [
            'LIVE LOOKUP',
            'Guided read-only lookup (`wizard investigate`).',
            'Scope, environment, and payment ID or list filters are chosen during the guided lookup.',
            'No live account data is read until you confirm the preview.',
          ]
          : [
            'SANDBOX OUTCOMES',
            'Guided verification and optional outcomes (`wizard test`).',
            'Sandbox-only: switches from Production only after explicit consent.',
            'Requires an approved integration or migration plan in the inspected project.',
          ];
      const wrapped = rawLines.flatMap(line => (line ? wrap(sanitizeOneLine(line), rect.columns) : ['']));
      for (let i = 0; i < Math.min(rect.rows, wrapped.length); i++) {
        const line = wrapped[i]!;
        if (!line) continue;
        text(frame, rect.x, rect.y + i, truncate(line, rect.columns), i === 0 ? styles.heading : styles.panelMuted, rect);
      }
    },

    handleKey(key, ctx) {
      if (key.event !== 'press' || key.ctrl || key.alt || key.name !== 'char') return false;
      const ch = key.text.toLowerCase();
      if (ch === 's') { cycleSubTab(); return true; }
      if (ch === 'l') {
        if (sub === 'live') { ctx.onLaunchLiveLookup(); return true; }
        if (sub === 'outcomes') { ctx.onLaunchOutcomes(); return true; }
      }
      return false;
    },
  };
}
