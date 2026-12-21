import { createCanvas, drawCanvas, text, widthOf, type Color, type Frame, type Rect } from 'tui';
import { DOT_MATRIX_PRODUCTS, isMonoColor, isMonoFrame, PALETTE } from './tui-theme.ts';

// Architectural 4-row silver-gradient wordmark ("STRADDLE").
const STRADDLE_WORD = [
  '▄█████ ██████ █████▄  ▄████▄ █████▄ █████▄ ██     ██████',
  '▀████▄   ██   ██▄▄██  ██▄▄██ ██  ██ ██  ██ ██     ██▄▄  ',
  '▄▄▄▄██   ██   ██▀██▄  ██▀▀██ ██  ██ ██  ██ ██     ██▀▀  ',
  '█████▀   ██   ██  ▀██ ██  ██ █████▀ █████▀ ██████ ██████',
] as const;

const WORD_GRADIENT: readonly Color[] = ['#f3f5f8', '#e4e8ed', '#c4cbd4', '#9ca3ab'];

// 1:1 20-subpixel-tall (10 terminal rows) Noir Obsidian Wizard.
// Monochrome obsidian/silver robe, #a191f1 hatband & staff crystal, #799cff eyes.
const NOIR_WIZARD_PX = [
  '         .W.              ',
  '        .WSS.         v   ',
  '       .WSSss        VPV  ',
  '      .WSSsss         v   ',
  '      WSSssdd         w   ',
  '     .WSSsddd         s   ',
  '    .WSSsdddd         w   ',
  '   vVVVVVVVVVVv       s   ',
  ' .WWWWWWWWWWWWss.     w   ',
  '.ssssssddddddddss.    s   ',
  '   dWWw......wWd      w   ',
  '   dWw..I..I..wd      s   ',
  '   dWWw......wWd      w   ',
  '  .sWWWWwwwwWWWs.     s   ',
  ' .WssWwwWWWWwwWssw..  w   ',
  '.WsssdWwwwwwwWssdddswsw   ',
  'WssdddsWwwWWwwWdddd   s   ',
  ' ssddddWwwwwwwWddd    w   ',
  '  ssdddWWwwwwWWdd     s   ',
  '   sddddWWWWdddd      w   ',
] as const;

// Compact 12-subpixel-tall (6 terminal rows) Noir portrait for narrow rails.
const NOIR_PORTRAIT_PX = [
  '       .WS        ',
  '      .WSs    v   ',
  '     .WSsd   VPV  ',
  '    .WSsdd    v   ',
  '   vVVVVVVv   w   ',
  ' .WWWWWWWWss  s   ',
  '   dW....Wd   w   ',
  '   dW.I.IWd   s   ',
  '  .sWWwwWWs.  w   ',
  ' .WsWwWWwWsw  s   ',
  ' WssWwwwwWsd  w   ',
  '  sddWWWWdd   s   ',
] as const;

const NOIR_PALETTE: Record<string, number> = {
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

// Quiet ambient dots blended into obsidian canvas (#0a1016) in exact DOT_MATRIX_PRODUCTS order.
const DOT_MATRIX_SOFT: readonly Color[] = [
  '#07492d',
  '#074647',
  '#223f5c',
  '#39385b',
  '#49334f',
  '#552f30',
];

const productColors: readonly Color[] = DOT_MATRIX_PRODUCTS.map(product => product.color);
const wizardCanvas = createCanvas();
let cachedKey = '';

function renderSprite(sprite: readonly string[], rows: number, bg: `#${string}`) {
  const width = sprite[0]!.length;
  const maxSubRows = Math.min(sprite.length, rows * 2);
  const key = `${sprite.length}:${width}:${rows}:${bg}`;
  if (cachedKey !== key) {
    cachedKey = key;
    const bgInt = Number.parseInt(bg.slice(1), 16);
    wizardCanvas.resize(width, rows);
    wizardCanvas.clear(bgInt);
    for (let py = 0; py < maxSubRows; py++) {
      const rowStr = sprite[py]!;
      for (let px = 0; px < rowStr.length; px++) {
        const color = NOIR_PALETTE[rowStr[px]!];
        if (color !== undefined) wizardCanvas.set(px, py, color);
      }
    }
  }
  return { width, rows };
}

function drawMonoHero(frame: Frame, rect: Rect) {
  const { x, y, columns, rows } = rect;
  if (columns < 18 || rows < 2) return;
  const wordW = widthOf(STRADDLE_WORD[0]!);
  if (columns >= wordW && rows >= 6) {
    const wx = x + Math.floor((columns - wordW) / 2);
    const wy = y + Math.floor((rows - 6) / 2);
    STRADDLE_WORD.forEach((line, i) => {
      text(frame, wx, wy + i, line, i < 2 ? { bold: true } : {}, rect);
    });
    const subY = wy + 5;
    text(frame, wx, subY, 'W I Z A R D', { bold: true }, rect);
    const dotStart = wx + 14;
    DOT_MATRIX_PRODUCTS.forEach((_, idx) => {
      text(frame, dotStart + idx * 2, subY, '●', {}, rect);
    });
    return;
  }
  const title = '◆ STRADDLE WIZARD';
  const tx = x + Math.max(0, Math.floor((columns - widthOf(title)) / 2));
  const ty = y + Math.floor(rows / 2);
  text(frame, tx, ty, title, { bold: true }, rect);
}

export function drawNoirWizardHero(
  frame: Frame,
  rect: Rect,
  bg: `#${string}` = PALETTE.canvas,
  mono: boolean = isMonoFrame(frame) || isMonoColor(),
): void {
  const { x, y, columns, rows } = rect;
  if (columns < 18 || rows < 6) return;

  if (mono) {
    drawMonoHero(frame, rect);
    return;
  }

  const wizW = NOIR_WIZARD_PX[0]!.length;
  const wordW = widthOf(STRADDLE_WORD[0]!);
  const fullLockupW = wizW + 4 + wordW;

  if (columns < 44 || rows < 8) {
    const useLarge = columns >= wizW && rows >= 10;
    const sprite = useLarge ? NOIR_WIZARD_PX : NOIR_PORTRAIT_PX;
    const spriteRows = Math.min(sprite.length / 2, rows);
    const { width } = renderSprite(sprite, spriteRows, bg);
    const sx = x + Math.max(0, Math.floor((columns - width) / 2));
    const sy = y + Math.max(0, Math.floor((rows - spriteRows) / 2));
    drawCanvas(frame, { x: sx, y: sy, columns: width, rows: spriteRows }, wizardCanvas);
    return;
  }

  const showSprite = columns >= fullLockupW;
  const wizRows = Math.min(NOIR_WIZARD_PX.length / 2, rows);
  const lockupW = showSprite ? fullLockupW : Math.min(wordW, columns);
  const lx = x + Math.max(0, Math.floor((columns - lockupW) / 2));
  const ly = y + Math.max(0, Math.floor((rows - wizRows) / 2));
  const wx = showSprite ? lx + wizW + 4 : lx;
  const wy = Math.min(y + Math.max(0, rows - 6), ly + (rows >= 10 ? 1 : 0));

  // Quiet DotMatrix double-helix ribbon across the outer obsidian flanks.
  const tau = Math.PI * 2;
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col += 2) {
      const gx = x + col;
      const gy = y + row;
      const inWizard = showSprite && gx >= lx - 2 && gx < lx + wizW + 2;
      const inWord = gx >= wx - 2 && gx < wx + wordW + 2 && gy >= wy - 1 && gy <= wy + 5;
      if (inWizard || inWord) continue;

      const u = (col + 0.5) / columns;
      const v = (row + 0.5) / rows;
      const phase = u * tau + 0.4;
      const front = (1 + Math.cos(phase)) / 2;
      const a = 0.5 + Math.sin(phase) * 0.28;
      const b = 0.5 - Math.sin(phase) * 0.21;
      const kA = Math.exp(-(((v - a) / 0.16) ** 2)) * (0.55 + 0.45 * front);
      const kB = Math.exp(-(((v - b) / 0.13) ** 2)) * (0.55 + 0.45 * (1 - front));
      const strength = Math.max(kA, kB) * Math.sin(Math.PI * v) ** 0.85 * Math.sin(Math.PI * u) ** 0.55;
      if (strength < 0.14) continue;

      const pIdx = Math.min(productColors.length - 1, Math.floor(u * productColors.length));
      const glyph = strength > 0.34 ? '•' : '·';
      const fg: Color = strength > 0.62
        ? productColors[pIdx]!
        : strength > 0.34
          ? DOT_MATRIX_SOFT[pIdx]!
          : '#252c35';
      text(frame, gx, gy, glyph, { fg, bg }, rect);
    }
  }

  if (showSprite) {
    renderSprite(NOIR_WIZARD_PX, wizRows, bg);
    drawCanvas(frame, { x: lx, y: ly, columns: wizW, rows: wizRows }, wizardCanvas);
  }

  if (columns >= wordW) {
    STRADDLE_WORD.forEach((line, i) => {
      text(frame, wx, wy + i, line, { fg: WORD_GRADIENT[i]!, bg }, rect);
    });

    const subY = wy + 5;
    if (subY < y + rows) {
      text(frame, wx, subY, 'W I Z A R D', { fg: PALETTE.muted, bg }, rect);
      const dotStart = wx + 14;
      productColors.forEach((color, idx) => {
        text(frame, dotStart + idx * 2, subY, '●', { fg: color, bg }, rect);
      });
    }

    if (wy + 7 < y + rows) {
      for (let c = 0; c < wordW; c += 2) {
        const u = c / Math.max(1, wordW - 1);
        const pIdx = Math.min(productColors.length - 1, Math.floor(u * productColors.length));
        const fg: Color = Math.sin(Math.PI * u) > 0.72 ? DOT_MATRIX_SOFT[pIdx]! : '#1d242c';
        text(frame, wx + c, wy + 7, '·', { fg, bg }, rect);
      }
    }
  } else {
    const title = '◆ STRADDLE WIZARD';
    const tx = x + Math.max(0, Math.floor((columns - widthOf(title)) / 2));
    text(frame, tx, wy + 2, title, { fg: PALETTE.paper, bg, bold: true }, rect);
    const dotStart = x + Math.max(0, Math.floor((columns - productColors.length * 2) / 2));
    productColors.forEach((color, idx) => {
      text(frame, dotStart + idx * 2, wy + 4, '●', { fg: color, bg }, rect);
    });
  }
}

export function landscape(
  frame: Frame,
  rect: Rect,
  bg: `#${string}` = PALETTE.canvas,
  mono: boolean = isMonoFrame(frame) || isMonoColor(),
): void {
  drawNoirWizardHero(frame, rect, bg, mono);
}
