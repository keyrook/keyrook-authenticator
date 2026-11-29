/**
 * Keyrook's design tokens: the one place a colour, a line, a font or a
 * movement is decided for every Keyrook product — this extension, the site,
 * and whatever app comes next. `brand.css` is generated from this file by
 * `node scripts/render-brand.mjs`; edit here, never there.
 *
 * The look is drawn by hand: ink on paper, four crayons, lines that wobble a
 * little. What a person must read exactly — a code, an address, a recovery
 * key — is never hand-drawn and never moves.
 */

/** Ink and paper: warm charcoal ink on archival paper. */
export const INK = '#1E1C19';
export const PAPER = '#FAF7F0';

/**
 * Warm neutrals between archival paper and deep charcoal ink.
 * Dark mode reads the same warm palette from the espresso end.
 */
export const NEUTRAL = {
  0: '#FFFFFF',
  50: '#FAF7F0',
  100: '#F2EDE3',
  200: '#E5DFD3',
  300: '#CFC8B9',
  400: '#A59E91',
  500: '#7B746A',
  600: '#5A554C',
  700: '#3D3933',
  800: '#2A2723',
  900: '#1F1D1A',
  950: '#161513',
} as const;

/**
 * Keyrook's four crayons — blue acts, red warns, yellow asks for care, green
 * confirms. Kept warm and distinct from Google's hues, tuned to sit naturally
 * on both archival paper and warm charcoal dark surfaces.
 */
export const CRAYON = {
  blue: {
    50: '#EFF3FC', 100: '#DFE8F8', 200: '#BCCEF2', 300: '#99B7F2', 400: '#6B94E6',
    500: '#3465CE', 600: '#2A54AF', 700: '#234590', 800: '#1E3872', 900: '#1A2D58',
  },
  red: {
    50: '#FDF1EF', 100: '#FAE2DF', 200: '#F4C2BC', 300: '#F1A097', 400: '#E77468',
    500: '#DD4839', 600: '#BD3B2E', 700: '#9D3328', 800: '#7D2A22', 900: '#5B221C',
  },
  yellow: {
    50: '#FEF9EC', 100: '#FDF2D6', 200: '#FBE3A9', 300: '#F7D681', 400: '#F3C14C',
    500: '#ECAE1A', 600: '#C89215', 700: '#A67814', 800: '#856012', 900: '#5F4510',
  },
  green: {
    50: '#EEF7F1', 100: '#DCEFE3', 200: '#B6DEC5', 300: '#8BD1A4', 400: '#5DB87E',
    500: '#2E9D57', 600: '#278449', 700: '#237140', 800: '#1E5B35', 900: '#19452A',
  },
} as const;

export type CrayonName = keyof typeof CRAYON;
export type Stop = keyof (typeof CRAYON)['blue'];

/**
 * Each crayon has one job, in every product. Text in a role colour uses the
 * stop listed, which holds 4.5:1 against its own page — 500 does not for red,
 * yellow or green on white, so they are fills and marks, never text.
 */
export const ROLES = {
  action: { crayon: 'blue', light: 600, dark: 300 },
  danger: { crayon: 'red', light: 600, dark: 300 },
  warning: { crayon: 'yellow', light: 800, dark: 300 },
  success: { crayon: 'green', light: 700, dark: 300 },
} as const satisfies Record<string, { crayon: CrayonName; light: Stop; dark: Stop }>;

/**
 * Type. Keyrook has no handwriting font: the hand shows in what is drawn —
 * the mark, the wordmark, lines and boxes — and words stay in the system's
 * own faces, so all fifty languages look like the same product and none falls
 * back to a stranger's font halfway through a sentence.
 */
export const FONT = {
  sans: "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, 'Helvetica Neue', sans-serif",
  mono: "'SF Mono', ui-monospace, 'JetBrains Mono', 'Cascadia Code', Menlo, Consolas, monospace",
} as const;

/** Line weights for drawn things, in px at a 24 px icon. */
export const LINE = {
  hair: 1.5,
  pen: 2,
  marker: 3,
} as const;

/**
 * Quiet, natural radii for cards, controls and buttons.
 * Hand-drawn character lives in the crow, marks, lettering and rules — not crooked boxes.
 */
export const SKETCH_RADIUS = '12px';
export const SKETCH_RADIUS_SMALL = '8px';
export const SKETCH_RADIUS_ALT = '12px';
export const SKETCH_RADIUS_SMALL_ALT = '8px';

/**
 * Spacing on a 4 px beat, in px.
 */
export const SPACE = { 1: 4, 2: 8, 3: 12, 4: 16, 5: 20, 6: 24, 8: 32, 10: 40, 12: 48, 16: 64, 24: 96 } as const;

/**
 * Type scale: calm, legible editorial proportions on the 4 px beat.
 */
export const TYPE = {
  display: { size: 58, line: 64, weight: 600, tracking: -0.025, mono: false },
  h1: { size: 40, line: 48, weight: 600, tracking: -0.02, mono: false },
  h2: { size: 28, line: 36, weight: 600, tracking: -0.015, mono: false },
  h3: { size: 22, line: 28, weight: 600, tracking: -0.01, mono: false },
  h4: { size: 17, line: 24, weight: 600, tracking: -0.005, mono: false },
  'body-lg': { size: 18, line: 28, weight: 400, tracking: 0, mono: false },
  body: { size: 15, line: 24, weight: 400, tracking: 0, mono: false },
  small: { size: 14, line: 20, weight: 400, tracking: 0, mono: false },
  caption: { size: 12, line: 18, weight: 500, tracking: 0.01, mono: false },
  'code-xl': { size: 40, line: 48, weight: 600, tracking: 0.08, mono: true },
  code: { size: 28, line: 36, weight: 600, tracking: 0.06, mono: true },
  'code-sm': { size: 15, line: 24, weight: 500, tracking: 0.02, mono: true },
} as const;

/**
 * Quiet, tactile paper elevation — warm ink shadows in light, calm matte depth in dark.
 */
export const ELEVATION = {
  raised: {
    x: 0,
    y: 4,
    light: '0 1px 2px rgba(30, 28, 25, 0.05), 0 8px 20px -10px rgba(30, 28, 25, 0.09)',
    dark: '0 2px 6px rgba(0, 0, 0, 0.28), 0 12px 28px -12px rgba(0, 0, 0, 0.5)',
  },
  floating: {
    x: 0,
    y: 14,
    light: '0 2px 6px rgba(30, 28, 25, 0.06), 0 20px 44px -16px rgba(30, 28, 25, 0.14)',
    dark: '0 4px 12px rgba(0, 0, 0, 0.36), 0 24px 52px -16px rgba(0, 0, 0, 0.68)',
  },
} as const;

/**
 * Motion. Two hand-drawn movements and the plain ones under them.
 *
 * - boil: a drawing redrawn three times a second, a hair out of place each
 *   time, the way animated pencil lines shimmer. Brief, on arrival, on
 *   drawings only.
 * - draw: a line drawn in by the pen, once.
 *
 * Under them: things arrive (easeOut), leave in about two thirds of the time
 * (easeIn), move between two places on screen (easeInOut), and small drawn
 * things land like a stamp (easeSettle, which overshoots — never on a block
 * of text). A list arrives `stagger` apart; nothing says it is waiting until
 * `wait` has passed, since an indicator that flashes and vanishes is worse
 * than none. Countdowns alone are linear: time is.
 *
 * Everything stops for prefers-reduced-motion.
 */
export const MOTION = {
  fast: 120,
  base: 200,
  slow: 400,
  draw: 700,
  boilStep: 150,
  boilRounds: 4,
  stagger: 40,
  wait: 300,
  hold: 1500,
  toast: 4000,
  easeOut: 'cubic-bezier(0.16, 1, 0.3, 1)',
  easeIn: 'cubic-bezier(0.7, 0, 0.84, 0)',
  easeInOut: 'cubic-bezier(0.65, 0, 0.35, 1)',
  easeSettle: 'cubic-bezier(0.34, 1.4, 0.64, 1)',
} as const;
