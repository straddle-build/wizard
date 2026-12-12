import { createCanvas, drawCanvas, text, type Frame, type Rect } from 'tui';
import { splash } from './tui.ts';

// Two pixels per terminal row. The smaller portrait fits the Workbench rail.
const figure = [
  '            ==',
  '          =TTT=',
  '         =Tt=           +',
  '        =Tttb          +*+',
  '       =Ttttb         +*W*+',
  '       Tttbtb          +*+',
  '      =Tt+ttbb          +',
  '     =Tt+*+tbb          g',
  '     Tttt+ttbbb         G',
  '    =Tttbbbtbbbd        g',
  '   =TTtttttttbbbd       G',
  '  gGGggggggggggggg      g',
  ' =TTTTTTTTTTTTTTTttt=   G',
  '=tttttttttbbbbbbbbbbb=  g',
  '    BWWw.........wWB    G',
  '    BWw..**...**..wB    g',
  '    BWw..**...**..wB    G',
  '    BWWw....g....wWB    g',
  '   =tBWWWWwwwwWWWwBttt=ggG',
  '  =TttBwwWWWWWWwwBtttbbggG',
  ' =TttbtBwwwwwwwwBttbbb  g',
  ' TtttbbtBwwWWwwBbtb     G',
  ' GgggbbbtBwwwwBbbtb     g',
  '  ggTTttttBwwBbbbtbb    G',
  '   TtttbtgtBBtgtbtbb    g',
  '  =Tttbbbtggggtbbbtbb   G',
  '  Tttbbbbbbgtbbbbbbtb   g',
  ' =Tttttttttgttttttttbb  G',
];
const portrait = [
  '       =Tt',
  '      =Tt     +',
  '     =Ttb    +*+',
  '    =T*ttb    +',
  '   =Ttttbbb   g',
  '  gggggggggg  G',
  ' TTTTttttttbb g',
  '   W.......w  G',
  '   W.*...*.w  g',
  '  tWWwwwwwWWttGg',
  ' TttBWWWWWwbt g',
  'TtttbBwwwBbbbtG',
];
const palette: Record<string, number> = {
  '=': 0x327f9c, T: 0x8bffed, t: 0x3bbebe, b: 0x1e7396, B: 0x3d7293,
  d: 0x1b4562, '.': 0x0b1428, W: 0xf3ffff, w: 0xb2d8e6,
  '+': 0xf3a555, '*': 0xffeb9d, g: 0xffca71, G: 0xbb7049,
};
const ridges = [
  [0x293d69, 0x415a86, 0x6695af],
  [0x174463, 0x236081, 0x38899c],
  [0x10273f, 0x183451, 0x214562],
] as const;
const lettering = splash({ width: 100, color: false }).slice(2, 9).map(line => line.slice(23));
const ink = ['#e2fbff', '#c7f4f7', '#94d7e9', undefined, '#9fffea', '#55e3d3', '#39bbc9'] as const;
const sky = createCanvas();
let lastBackground = '';

export function landscape(frame: Frame, rect: Rect, bg: `#${string}`) {
  const { x, y, columns, rows } = rect;
  if (process.env.NO_COLOR || columns < 18 || rows < 6) return;
  const wide = columns >= 80 && rows >= 14;
  const large = rows >= 14 && columns >= 28;
  const left = Math.floor((columns - (wide ? 76 : large ? 26 : 16)) / 2);
  const top = Math.floor((rows - (large ? 14 : 6)) / 2);
  if (sky.width !== columns || sky.height !== rows * 2 || lastBackground !== bg) {
    lastBackground = bg;
    sky.resize(columns, rows);
    const ground = parseInt(bg.slice(1), 16);
    sky.clear(ground);
    const middle = (columns - 1) / 2;
    for (let col = 0; col < columns; col++) {
      const edge = Math.abs(col - middle) / middle;
      const depth = Math.max(0, (edge - 0.36) / 0.64);
      const foot = sky.height - Math.round((wide ? 6 : 1) + depth * Math.min(12, sky.height * 0.33));
      // Let the ridge descend beneath the wordmark, even when it nearly fills the sky.
      const distance = Math.max(0, left + 28 - col, col - left - 76);
      const ridge = wide ? Math.max(foot - 4, top * 2 + 22 - distance) : foot - 2;
      if ((col * 31) % 11 < 4) {
        const row = (col * col * 73 + 7) % Math.max(2, sky.height - 9);
        sky.set(col, row, col % 3 ? 0x456382 : 0x91ccdf);
      }
      for (const [layer, colors] of ridges.entries()) {
        const k = col + layer * 49;
        const crest = Math.abs(k % 23 - 11) * 0.67 + Math.abs(k % 9 - 4) * 0.45;
        const peak = Math.min(sky.height - 2, Math.floor(ridge + layer * 3 + crest));
        const light = (k % 23 < 11) !== (col < middle);
        for (let row = peak; row < sky.height; row++) {
          const cap = layer === 0 && row - peak < 3 - crest / 2;
          sky.set(col, row, colors[cap ? 2 : light ? 1 : 0]);
        }
      }
    }
    if (wide) {
      for (let col = 1; col < columns; col += 4 + col % 3) {
        const edge = Math.abs(col - middle) / middle;
        if (edge < 0.53) continue;
        const size = Math.floor(edge * (5 + (col * 19) % 8));
        for (let i = 0; i < size; i++) {
          const d = Math.floor(i * 0.36);
          sky.rect(col - d, sky.height - size + i, d * 2 + 1, 1, ground);
        }
      }
      sky.rect(left + 28, top * 2 + 5, 48, 16, ground);
      if (columns >= 110) {
        sky.circle(columns - 12, 7, 3.7, 0xffdd9e);
        sky.circle(columns - 10.5, 5.5, 3.3, ground);
      }
    }
    (large ? figure : portrait).forEach((row, i) => {
      for (let col = 0; col < row.length; col++) {
        const color = palette[row[col]!];
        if (color !== undefined) sky.set(left + col, top * 2 + i, color);
      }
    });
  }
  drawCanvas(frame, rect, sky);
  if (wide) lettering.forEach((row, i) => text(frame, x + left + 31, y + top + 3 + i, row, { fg: ink[i], bg }, rect));
}
