/** Types for tissue-sketch.js (the landing-page animation, drawn on a 2D canvas). */

export type RGB = [number, number, number];

export interface SketchPalette {
  paper: RGB;
  paper2: RGB;
  ink: RGB;
  bio: RGB;
  comp: RGB;
  dark: boolean;
}

export interface SketchEnv {
  /** canvas size in CSS px */
  W: number;
  H: number;
  dpr: number;
  /** centre and scale of the figure, CSS px */
  cx: number;
  cy: number;
  R: number;
  /** the part of the canvas the figure uses (CSS px, and device px for d*) */
  box: { x0: number; y0: number; w: number; h: number; dx: number; dy: number; dw: number; dh: number };
  pal: SketchPalette;
}

export interface Sketch {
  name: string;
  /** length of one cycle, s */
  period: number;
  /** half width / half height of the figure, in units of R */
  extent: { hw: number; hh: number };
  startT: number;
  /** the frame shown to people who prefer reduced motion */
  stillT: number;
  layout(env: SketchEnv): void;
  /** a pure function of the time t (s) */
  draw(ctx: CanvasRenderingContext2D, t: number, env: SketchEnv): void;
}

declare const LMIB: {
  sketches: Array<() => Sketch>;
  readPalette(root?: Element): SketchPalette;
  TYPES: string[];
  TYPE_COL: { light: string[]; dark: string[] };
};
export default LMIB;
