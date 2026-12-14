<script setup lang="ts">
/**
 * Hero animation: one tissue, many measurements, then its cell types.
 *
 * One tissue section measured four ways (single RNA molecules, a nuclear stain, a
 * mass-spectrometry lipid image, histology) appears as four slides in an exploded view. The
 * slides lock onto the histology one after another and merge into one composite. Every
 * computational step is then drawn in the computation ink (--comp): a scan outlines every cell,
 * the cells take their type colours and lift off into a latent space where the clusters form,
 * and one cluster at a time is mapped back onto the tissue. Biology keeps its own colours.
 *
 * The drawing lives in ../lib/tissue-sketch.js; this component sizes it, runs the clock and
 * follows the theme. Decorative only (aria-hidden). Pauses off-screen, in background tabs and
 * when the parent says so; draws a single still frame for users who prefer reduced motion.
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import LMIB from '../lib/tissue-sketch.js';
import type { SketchEnv, SketchPalette } from '../lib/tissue-sketch.js';

const props = defineProps<{
  /** the field is hidden by its parent (e.g. another slide is showing): stop animating */
  paused?: boolean;
}>();

/** playback speed relative to the sketch's own timeline (one cycle ≈ 45 s) */
const SPEED = 1.3;

const root = ref<HTMLDivElement>();
const canvas = ref<HTMLCanvasElement>();
let cleanup: (() => void) | undefined;
onBeforeUnmount(() => cleanup?.());

/** Right edge of the hero's text (its widest line), relative to the hero. */
function textRight(hero: HTMLElement): number {
  const box = hero.querySelector('.hero__text');
  if (!box) return 0;
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let right = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.textContent?.trim()) continue;
    range.selectNodeContents(n);
    for (const r of range.getClientRects()) right = Math.max(right, r.right);
  }
  return right - hero.getBoundingClientRect().left;
}

/** Where the figure may sit: right of the text on desktop, in the band above it on phones. */
function region(el: HTMLElement, W: number, H: number): { x0: number; x1: number; y0: number; y1: number } {
  const hero = el.parentElement ?? el;
  if (W < 960) {
    const text = hero.querySelector('.hero__text');
    const top = text ? text.getBoundingClientRect().top - hero.getBoundingClientRect().top : H * 0.4;
    return { x0: W * 0.16, x1: W * 0.97, y0: 14, y1: Math.max(120, top - 16) };
  }
  const x0 = Math.min(Math.max(W * 0.585, textRight(hero) + 40), W * 0.675);
  return { x0, x1: W * 0.975, y0: H * 0.08, y1: H * 0.92 };
}

onMounted(() => {
  const el = root.value;
  const cv = canvas.value;
  if (!el || !cv) return;
  const ctx = cv.getContext('2d');
  if (!ctx) return;

  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  const sketch = LMIB.sketches[0]!();
  let palette: SketchPalette = LMIB.readPalette();
  let env: SketchEnv | null = null;
  let t = reduced.matches ? sketch.stillT : sketch.startT;
  let raf = 0;
  let last = 0;
  let visible = true;

  function measure(): void {
    const W = el!.clientWidth;
    const H = el!.clientHeight;
    if (!W || !H) {
      env = null;
      return;
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(W * dpr);
    const h = Math.round(H * dpr);
    if (cv!.width !== w || cv!.height !== h) {
      cv!.width = w;
      cv!.height = h;
    }
    const reg = region(el!, W, H);
    const ex = sketch.extent;
    const R = Math.min((reg.x1 - reg.x0) / (2 * ex.hw), (reg.y1 - reg.y0) / (2 * ex.hh));
    const cx = (reg.x0 + reg.x1) / 2;
    const cy = (reg.y0 + reg.y1) / 2;
    const pad = 8;
    const x0 = Math.max(0, Math.floor(cx - ex.hw * R - pad));
    const y0 = Math.max(0, Math.floor(cy - ex.hh * R - pad));
    const x1 = Math.min(W, Math.ceil(cx + ex.hw * R + pad));
    const y1 = Math.min(H, Math.ceil(cy + ex.hh * R + pad));
    env = {
      W,
      H,
      dpr,
      cx,
      cy,
      R,
      box: {
        x0,
        y0,
        w: x1 - x0,
        h: y1 - y0,
        dx: Math.round(x0 * dpr),
        dy: Math.round(y0 * dpr),
        dw: Math.max(1, Math.round((x1 - x0) * dpr)),
        dh: Math.max(1, Math.round((y1 - y0) * dpr)),
      },
      pal: palette,
    };
    sketch.layout(env);
  }

  function draw(): void {
    if (!env) return;
    env.pal = palette;
    ctx!.setTransform(1, 0, 0, 1, 0, 0);
    ctx!.globalAlpha = 1;
    ctx!.globalCompositeOperation = 'source-over';
    ctx!.clearRect(0, 0, cv!.width, cv!.height);
    ctx!.setTransform(env.dpr, 0, 0, env.dpr, 0, 0);
    sketch.draw(ctx!, t, env);
  }

  function frame(now: number): void {
    const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    t += dt * SPEED;
    draw();
    raf = requestAnimationFrame(frame);
  }
  function start(): void {
    if (raf || reduced.matches || !visible || document.hidden || props.paused) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  function stop(): void {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  /** The colour tokens can read as empty before layout: read them again when it matters. */
  function syncPalette(): boolean {
    const next = LMIB.readPalette();
    const changed = JSON.stringify(next) !== JSON.stringify(palette);
    palette = next;
    return changed;
  }

  measure();
  draw();
  cv.classList.add('is-ready');
  start();

  let resizeTimer = 0;
  const ro = new ResizeObserver(() => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      syncPalette();
      measure();
      draw();
    }, 100);
  });
  ro.observe(el);

  const io = new IntersectionObserver(([entry]) => {
    visible = Boolean(entry?.isIntersecting);
    if (visible) start();
    else stop();
  });
  io.observe(el);

  const stopWatch = watch(
    () => props.paused,
    (paused) => (paused ? stop() : start()),
  );

  const onVisibility = (): void => (document.hidden ? stop() : start());
  document.addEventListener('visibilitychange', onVisibility);

  // fonts change where the text ends, and so where the figure may sit
  const onFonts = (): void => {
    measure();
    draw();
  };
  void document.fonts?.ready.then(onFonts);
  const onLoad = (): void => {
    if (syncPalette()) draw();
  };
  window.addEventListener('load', onLoad);

  // theme change: recolour only; the animation keeps its place
  const onTheme = (): void => {
    syncPalette();
    if (!raf) draw();
  };
  const mo = new MutationObserver(onTheme);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  scheme.addEventListener('change', onTheme);

  const onMotion = (): void => {
    if (reduced.matches) {
      stop();
      t = sketch.stillT;
      draw();
    } else {
      start();
    }
  };
  reduced.addEventListener('change', onMotion);

  cleanup = () => {
    stop();
    stopWatch();
    window.clearTimeout(resizeTimer);
    ro.disconnect();
    io.disconnect();
    mo.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('load', onLoad);
    scheme.removeEventListener('change', onTheme);
    reduced.removeEventListener('change', onMotion);
  };
});
</script>

<template>
  <div ref="root" class="tissue" aria-hidden="true">
    <canvas ref="canvas" class="tissue__canvas"></canvas>
  </div>
</template>

<style scoped>
.tissue {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.tissue__canvas {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  opacity: 0;
}

.tissue__canvas.is-ready {
  opacity: 1;
  transition: opacity 0.6s var(--ease);
}
</style>
