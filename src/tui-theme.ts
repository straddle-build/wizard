import type { Color, Frame, StyleInput, Theme } from 'tui';
import type { WizardEnvironment } from './programs.ts';

// Straddle Design System v6.14.1 + website-redesign DotMatrix obsidian dark palette.
// Zero Spark Green (#0ded62); every foreground/surface pair verified >= 4.92:1 WCAG 2.1 AA.
export const PALETTE = {
  well: '#060a0f',
  canvas: '#0a1016',
  card: '#131b24',
  elevated: '#1b2631',
  chosen: '#272f38',
  hairline: '#272d32',
  borderStrong: '#363b40',
  wire: '#4b525a',
  paper: '#f3f5f8',
  body: '#e8e8e8',
  muted: '#c4c4c4',
  label: '#9ca3ab',
  wizard: '#a191f1',
  aiWizard: '#799cff',
  violetSoft: '#bcb3fa',
  success: '#00c661',
  string: '#7bee98',
  warning: '#deb870',
  danger: '#f57567',
  diffDelFg: '#f97770',
  diffAddBg: '#0d241b',
  diffDelBg: '#291619',
  diffHunkBg: '#1a1929',
} as const satisfies Record<string, Color>;

export interface DotMatrixProduct {
  readonly slug: 'pay-by-bank' | 'bridge' | 'bedrock' | 'embed' | 'watchtower' | 'identity';
  readonly label: string;
  readonly color: Color;
}

// Exact 6-product order from @straddleio/design-system DotMatrix.
export const DOT_MATRIX_PRODUCTS: readonly DotMatrixProduct[] = [
  { slug: 'pay-by-bank', label: 'Pay by Bank', color: '#00c661' },
  { slug: 'bridge', label: 'Bridge', color: '#00bcb1' },
  { slug: 'bedrock', label: 'Bedrock', color: '#54a7f2' },
  { slug: 'embed', label: 'Embed', color: '#a191f1' },
  { slug: 'watchtower', label: 'Watchtower', color: '#d180ca' },
  { slug: 'identity', label: 'Identity', color: '#f57567' },
] as const;

export type BadgeTone = 'paper' | 'wizard' | 'violet' | 'success' | 'warning' | 'danger' | 'muted';

// One mark for one meaning on every screen and in every report, so a state never rests on its color.
export const TONE_MARKS: Record<BadgeTone, string> = {
  success: '✓', warning: '!', danger: '×', muted: '○', paper: '•', wizard: '•', violet: '•',
};

export interface StraddleThemeOptions {
  readonly mono?: boolean;
}

export interface EnvironmentCue {
  readonly label: string;
  readonly shortLabel: string;
  readonly glyph: string;
  readonly style: StyleInput;
}

export function isMonoColor(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.NO_COLOR);
}

// Derives mono mode from the frame's theme so widgets stay NO_COLOR-safe without manual mono plumbing.
export function isMonoFrame(frame: Pick<Frame, 'theme'>): boolean {
  return frame.theme.primary.fg === undefined && frame.theme.primary.bg === undefined;
}

export function createStraddleTheme(options: StraddleThemeOptions = {}): Theme {
  if (options.mono) {
    return {
      primary: { bold: true },
      success: { bold: true },
      destructive: { bold: true, underline: true },
      muted: { dim: true },
      highlight: { inverse: true, bold: true },
      selected: { inverse: true, bold: true },
      code: { bold: true },
      link: { underline: true },
      heading: { bold: true },
      border: {},
      match: { inverse: true, bold: true },
      disabled: { dim: true },
      hover: { underline: true },
      active: { inverse: true, bold: true },
      warning: { bold: true, underline: true },
      info: { bold: true },
      selection: { inverse: true },
      focusBorder: { bold: true },
    };
  }

  return {
    primary: { fg: PALETTE.paper, bg: PALETTE.canvas, bold: true },
    success: { fg: PALETTE.success, bg: PALETTE.canvas, bold: true },
    destructive: { fg: PALETTE.danger, bg: PALETTE.canvas, bold: true },
    muted: { fg: PALETTE.muted, bg: PALETTE.canvas },
    highlight: { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true },
    selected: { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true },
    code: { fg: PALETTE.violetSoft, bg: PALETTE.card },
    link: { fg: PALETTE.paper, bg: PALETTE.canvas, underline: true },
    heading: { fg: PALETTE.paper, bg: PALETTE.canvas, bold: true },
    border: { fg: PALETTE.hairline, bg: PALETTE.canvas },
    match: { fg: PALETTE.canvas, bg: PALETTE.paper, bold: true },
    disabled: { fg: PALETTE.label, bg: PALETTE.canvas },
    hover: { fg: PALETTE.paper, bg: PALETTE.elevated },
    active: { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true },
    warning: { fg: PALETTE.warning, bg: PALETTE.canvas, bold: true },
    info: { fg: PALETTE.aiWizard, bg: PALETTE.canvas, bold: true },
    selection: { fg: PALETTE.paper, bg: PALETTE.chosen },
    focusBorder: { fg: PALETTE.paper, bg: PALETTE.canvas, bold: true },
    surface: { fg: PALETTE.body, bg: PALETTE.card },
  };
}

export interface StraddleStyles {
  readonly mono: boolean;
  readonly base: StyleInput;
  readonly chrome: StyleInput;
  readonly chromeMuted: StyleInput;
  readonly chromeStrong: StyleInput;
  readonly panel: StyleInput;
  readonly panelMuted: StyleInput;
  readonly muted: StyleInput;
  readonly label: StyleInput;
  readonly heading: StyleInput;
  readonly focusPill: StyleInput;
  readonly primaryRestPill: StyleInput;
  readonly secondaryPill: StyleInput;
  readonly disabledPill: StyleInput;
  readonly rowSelected: StyleInput;
  readonly cardBorder: StyleInput;
  readonly cardFocusBorder: StyleInput;
  readonly hairline: StyleInput;
  readonly badge: (tone: BadgeTone, bg?: Color) => StyleInput;
  readonly environmentCue: (environment: WizardEnvironment, bg?: Color) => EnvironmentCue;
}

const TONE_COLORS: Record<BadgeTone, Color> = {
  paper: PALETTE.paper,
  wizard: PALETTE.wizard,
  violet: PALETTE.violetSoft,
  success: PALETTE.success,
  warning: PALETTE.warning,
  danger: PALETTE.danger,
  muted: PALETTE.muted,
};

function buildStraddleStyles(mono: boolean): StraddleStyles {
  return {
    mono,
    base: mono ? {} : { fg: PALETTE.body, bg: PALETTE.canvas },
    chrome: mono ? {} : { fg: PALETTE.paper, bg: PALETTE.well },
    chromeMuted: mono ? { dim: true } : { fg: PALETTE.muted, bg: PALETTE.well },
    chromeStrong: mono ? { bold: true } : { fg: PALETTE.paper, bg: PALETTE.well, bold: true },
    panel: mono ? {} : { fg: PALETTE.body, bg: PALETTE.card },
    panelMuted: mono ? { dim: true } : { fg: PALETTE.muted, bg: PALETTE.card },
    muted: mono ? { dim: true } : { fg: PALETTE.muted, bg: PALETTE.canvas },
    label: mono ? { dim: true } : { fg: PALETTE.label, bg: PALETTE.canvas },
    heading: mono ? { bold: true } : { fg: PALETTE.paper, bg: PALETTE.canvas, bold: true },
    focusPill: mono ? { inverse: true, bold: true } : { fg: PALETTE.canvas, bg: PALETTE.paper, bold: true },
    primaryRestPill: mono ? { bold: true } : { fg: PALETTE.paper, bg: PALETTE.elevated, bold: true },
    secondaryPill: mono ? {} : { fg: PALETTE.muted, bg: PALETTE.chosen },
    disabledPill: mono ? { dim: true } : { fg: PALETTE.label, bg: PALETTE.well },
    rowSelected: mono ? { inverse: true, bold: true } : { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true },
    cardBorder: mono ? {} : { fg: PALETTE.borderStrong, bg: PALETTE.card },
    cardFocusBorder: mono ? { bold: true } : { fg: PALETTE.paper, bg: PALETTE.chosen, bold: true },
    hairline: mono ? {} : { fg: PALETTE.hairline, bg: PALETTE.well },
    badge(tone: BadgeTone, bg: Color = PALETTE.canvas): StyleInput {
      if (mono) return tone === 'muted' ? { dim: true } : { bold: true };
      return { fg: TONE_COLORS[tone], bg, bold: tone !== 'muted' };
    },
    environmentCue(environment: WizardEnvironment, bg: Color = PALETTE.card): EnvironmentCue {
      if (environment === 'production') {
        return {
          glyph: '▲',
          label: '▲ PRODUCTION · read-only',
          shortLabel: '▲ PROD (read-only)',
          style: mono ? { bold: true, underline: true } : { fg: PALETTE.warning, bg, bold: true },
        };
      }
      return {
        glyph: '◆',
        label: '◆ SANDBOX',
        shortLabel: '◆ SANDBOX',
        style: mono ? {} : { fg: PALETTE.muted, bg },
      };
    },
  };
}

const COLOR_STYLES = buildStraddleStyles(false);
const MONO_STYLES = buildStraddleStyles(true);

export function createStraddleStyles(mono = false): StraddleStyles {
  return mono ? MONO_STYLES : COLOR_STYLES;
}
