import { createCanvas, drawCanvas, paint, text, truncate, widthOf, type Color, type Frame, type Rect } from 'tui';
import { DOT_MATRIX_PRODUCTS, isMonoColor, isMonoFrame, PALETTE } from './tui-theme.ts';
import { sanitizeOneLine } from './tui.ts';

// 4-row silver-gradient architectural wordmark ("STRADDLE") in 56-col and compact 52-col widths.
const STRADDLE_WORD_WIDE = [
  '▄█████ ██████ █████▄  ▄████▄ █████▄ █████▄ ██     ██████',
  '▀████▄   ██   ██▄▄██  ██▄▄██ ██  ██ ██  ██ ██     ██▄▄  ',
  '▄▄▄▄██   ██   ██▀██▄  ██▀▀██ ██  ██ ██  ██ ██     ██▀▀  ',
  '█████▀   ██   ██  ▀██ ██  ██ █████▀ █████▀ ██████ ██████',
] as const;

const STRADDLE_WORD_COMPACT = [
  '▄████ ██████ █████▄ ▄████▄ █████▄ █████▄ ██    █████',
  '▀███▄   ██   ██▄▄██ ██▄▄██ ██  ██ ██  ██ ██    ██▄▄ ',
  '▄▄▄██   ██   ██▀██▄ ██▀▀██ ██  ██ ██  ██ ██    ██▀▀ ',
  '████▀   ██   ██  ██ ██  ██ █████▀ █████▀ █████ █████',
] as const;

const WORDMARK_SILVER: readonly Color[] = ['#f3f5f8', '#e4e8ed', '#c4cbd4', '#9ca3ab'];

// 20-subpixel-tall (10 terminal rows) Noir Obsidian Wizard sprite: monochrome obsidian/silver robe,
// #a191f1 hatband & staff crystal, #799cff eyes.
export const NOIR_WIZARD_PX = [
  '         .W.            ',
  '        .WSS.         v ',
  '       .WSSss        VPV',
  '      .WSSsss         v ',
  '      WSSssdd         w ',
  '     .WSSsddd         s ',
  '    .WSSsdddd         w ',
  '   vVVVVVVVVVVv       s ',
  ' .WWWWWWWWWWWWss.     w ',
  '.ssssssddddddddss.    s ',
  '   dWWw......wWd      w ',
  '   dWw..I..I..wd      s ',
  '   dWWw......wWd      w ',
  '  .sWWWWwwwwWWWs.     s ',
  ' .WssWwwWWWWwwWssw..  w ',
  '.WsssdWwwwwwwWssdddswsw ',
  'WssdddsWwwWWwwWdddd   s ',
  ' ssddddWwwwwwwWddd    w ',
  '  ssdddWWwwwwWWdd     s ',
  '   sddddWWWWdddd      w ',
] as const;

const NOIR_PORTRAIT_PX = [
  '       .WS      ',
  '      .WSS   v  ',
  '     .WSsd  VPV ',
  '    .WSsdd   v  ',
  '   vVVVVVVv  w  ',
  ' .WWWWWWWWss s  ',
  '   dW....Wd  w  ',
  '   dW.I.I.d  s  ',
  '  .sWWwwWWs. w  ',
  ' .WssWWWWssw.s  ',
  'WssddWwwWdddsw  ',
  ' ssddWWWWddd s  ',
] as const;

const NOIR_PALETTE: Readonly<Record<string, number>> = {
  '.': 0x1d242c,
  W: 0xf3f5f8,
  w: 0xc4c4c4,
  S: 0x9ca3ab,
  s: 0x5c646e,
  d: 0x262d36,
  v: 0x3b3563,
  V: 0xa191f1,
  I: 0x799cff,
  P: 0xf3f5f8,
};

const PRODUCT_COLORS: readonly Color[] = DOT_MATRIX_PRODUCTS.map(p => p.color);
const PRODUCT_SOFT: readonly Color[] = ['#07492d', '#074647', '#223f5c', '#39385b', '#49334f', '#552f30'];

const spriteCanvas = createCanvas();

const parseHex = (color: Color) =>
  typeof color === 'string' && /^#[0-9a-f]{6}$/i.test(color) ? Number.parseInt(color.slice(1), 16) : 0x0a1016;

function drawSprite(frame: Frame, pxRows: readonly string[], x: number, y: number, bgInt: number) {
  const width = pxRows[0]!.length;
  const rows = pxRows.length / 2;
  spriteCanvas.resize(width, rows);
  spriteCanvas.clear(bgInt);
  for (let py = 0; py < pxRows.length; py++) {
    const line = pxRows[py]!;
    for (let px = 0; px < width; px++) {
      const hex = NOIR_PALETTE[line[px]!];
      if (hex !== undefined) spriteCanvas.set(px, py, hex);
    }
  }
  drawCanvas(frame, { x, y, columns: width, rows }, spriteCanvas);
}

function drawDotMatrixWave(frame: Frame, rect: Rect, bg: Color, clearZones: readonly Rect[]) {
  const { x, y, columns, rows } = rect;
  const tau = Math.PI * 2;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col += 2) {
      const gx = x + col;
      const gy = y + row;
      if (clearZones.some(z => gx >= z.x && gx < z.x + z.columns && gy >= z.y && gy < z.y + z.rows)) continue;

      const u = (col + 0.5) / columns;
      const v = (row + 0.5) / rows;
      const phase = u * tau + 0.4;
      const front = (1 + Math.cos(phase)) / 2;
      const a = 0.5 + Math.sin(phase) * 0.28;
      const b = 0.5 - Math.sin(phase) * 0.21;
      const kA = Math.exp(-(((v - a) / 0.16) ** 2)) * (0.55 + 0.45 * front);
      const kB = Math.exp(-(((v - b) / 0.13) ** 2)) * (0.55 + 0.45 * (1 - front));
      const strength = Math.max(kA, kB) * (Math.sin(Math.PI * v) ** 0.85) * (Math.sin(Math.PI * u) ** 0.55);
      if (strength < 0.14) continue;

      const pIdx = Math.min(PRODUCT_COLORS.length - 1, Math.floor(u * PRODUCT_COLORS.length));
      const glyph = strength > 0.34 ? '•' : '·';
      const fg: Color = strength > 0.62 ? PRODUCT_COLORS[pIdx]! : strength > 0.34 ? PRODUCT_SOFT[pIdx]! : '#252c35';
      text(frame, gx, gy, glyph, { fg, bg }, rect);
    }
  }
}

export interface NoirHeroOptions {
  readonly bg?: Color;
  readonly mono?: boolean;
  readonly subtitle?: string;
}

export function drawNoirHero(frame: Frame, rect: Rect, opts?: NoirHeroOptions): void {
  const { x, y, columns, rows } = rect;
  if (columns < 16 || rows < 2) return;
  const mono = opts?.mono ?? (isMonoFrame(frame) || isMonoColor());
  if (mono) {
    const title = truncate('STRADDLE WIZARD', columns);
    const ty = y + Math.floor((rows - (opts?.subtitle && rows >= 3 ? 2 : 1)) / 2);
    text(frame, x + Math.max(0, Math.floor((columns - widthOf(title)) / 2)), ty, title, { bold: true }, rect);
    if (opts?.subtitle && ty + 1 < y + rows) {
      const sub = truncate(sanitizeOneLine(opts.subtitle), columns);
      text(frame, x + Math.max(0, Math.floor((columns - widthOf(sub)) / 2)), ty + 1, sub, { dim: true }, rect);
    }
    return;
  }

  const bg: Color = opts?.bg ?? PALETTE.canvas;
  const bgInt = parseHex(bg);
  paint(frame, rect, { bg });

  const wizW = NOIR_WIZARD_PX[0].length;
  const wizRows = NOIR_WIZARD_PX.length / 2;

  if (columns >= 78 && rows >= 10) {
    const wordmark = columns >= 82 ? STRADDLE_WORD_WIDE : STRADDLE_WORD_COMPACT;
    const wordW = widthOf(wordmark[0]);
    const gap = columns >= 86 ? 4 : 2;
    const lockupW = wizW + gap + wordW;
    const lx = x + Math.max(0, Math.floor((columns - lockupW) / 2));
    const ly = y + Math.max(0, Math.floor((rows - wizRows) / 2));
    const wx = lx + wizW + gap;
    const wy = ly + 1;

    drawDotMatrixWave(frame, rect, bg, [
      { x: lx - 2, y: ly - 1, columns: wizW + 4, rows: wizRows + 2 },
      { x: wx - 2, y: wy - 1, columns: wordW + 4, rows: 7 },
    ]);
    drawSprite(frame, NOIR_WIZARD_PX, lx, ly, bgInt);

    wordmark.forEach((rowText, idx) => {
      text(frame, wx, wy + idx, rowText, { fg: WORDMARK_SILVER[idx]!, bg }, rect);
    });

    const subY = wy + 5;
    if (subY < y + rows) {
      text(frame, wx, subY, 'W I Z A R D', { fg: PALETTE.muted, bg }, rect);
      const dotStart = wx + 14;
      PRODUCT_COLORS.forEach((color, idx) => {
        text(frame, dotStart + idx * 2, subY, '●', { fg: color, bg }, rect);
      });
    }

    const baseY = wy + 7;
    if (baseY < y + rows) {
      if (opts?.subtitle) {
        text(frame, wx, baseY, truncate(sanitizeOneLine(opts.subtitle), wordW), { fg: PALETTE.label, bg }, rect);
      } else {
        for (let c = 0; c < wordW; c += 2) {
          const u = c / Math.max(1, wordW - 1);
          const pIdx = Math.min(PRODUCT_COLORS.length - 1, Math.floor(u * PRODUCT_COLORS.length));
          const fg: Color = Math.sin(Math.PI * u) > 0.72 ? PRODUCT_SOFT[pIdx]! : '#1d242c';
          text(frame, wx + c, baseY, '·', { fg, bg }, rect);
        }
      }
    }
    return;
  }

  if (rows < 6 || columns < 18) return;
  const sprite = rows >= wizRows && columns >= wizW ? NOIR_WIZARD_PX : NOIR_PORTRAIT_PX;
  const sw = sprite[0]!.length;
  const sh = sprite.length / 2;
  const showDots = rows >= sh + 2 && columns >= 14;
  const lx = x + Math.max(0, Math.floor((columns - sw) / 2));
  const ly = y + Math.max(0, Math.floor((rows - (sh + (showDots ? 2 : 0))) / 2));

  if (columns >= sw + 10) {
    drawDotMatrixWave(frame, rect, bg, [{ x: lx - 1, y: ly, columns: sw + 2, rows: sh + (showDots ? 2 : 0) }]);
  }
  drawSprite(frame, sprite, lx, ly, bgInt);

  if (showDots) {
    const dotW = PRODUCT_COLORS.length * 2 - 1;
    const dx = x + Math.max(0, Math.floor((columns - dotW) / 2));
    PRODUCT_COLORS.forEach((color, idx) => {
      text(frame, dx + idx * 2, ly + sh + 1, '●', { fg: color, bg }, rect);
    });
  }
}

export function landscape(frame: Frame, rect: Rect, bg: `#${string}`): void {
  drawNoirHero(frame, rect, { bg });
}
