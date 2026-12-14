/*
 * LMIB landing animation: one tissue, many measurements, then its cell types.
 *
 * One tissue section measured four ways (single RNA molecules, a nuclear stain, a
 * mass-spectrometry lipid image, histology) as slides in an exploded view. They slide into
 * register and merge into one composite. Then the computation, always drawn in the site's
 * computation blue: a scan traces every cell (segmentation), the cells take their type
 * colours, lift off into a latent space that is learned in front of the viewer (the clusters
 * form out of a cloud), and each cluster is mapped back onto the tissue it came from.
 *
 * Contract: factory → { name, period, chapters, extent, startT, stillT, layout(env),
 * draw(ctx, t, env) }. draw() is a pure function of t; textures are rendered once per size
 * and theme, and cached.
 *
 * Theme = microscope mode: the dark theme renders like fluorescence, the light theme like a
 * stained specimen printed on paper.
 */
const LMIB = (() => {
  'use strict';

  /* ── maths ─────────────────────────────────────────────── */
  const TAU = Math.PI * 2;
  const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
  const lerp = (a, b, t) => a + (b - a) * t;
  const smooth = (a, b, x) => {
    const t = clamp((x - a) / (b - a), 0, 1);
    return t * t * (3 - 2 * t);
  };
  const ease = (t) => {
    t = clamp(t, 0, 1);
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  };
  const angDiff = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));
  const mod = (x, m) => ((x % m) + m) % m;

  /** Small deterministic PRNG (mulberry32): the same specimen on every load. */
  function rng(seed) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const gauss = (r) => {
    let u = r();
    while (u <= 1e-12) u = r();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * r());
  };
  function hash2(x, y, s) {
    let h = Math.imul(x | 0, 374761393) ^ Math.imul(y | 0, 668265263) ^ Math.imul(s | 0, 1442695041);
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  }
  /** Smooth value noise in [0, 1]. */
  function noise2(x, y, s) {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const fx = x - xi;
    const fy = y - yi;
    const u = fx * fx * (3 - 2 * fx);
    const v = fy * fy * (3 - 2 * fy);
    const a = hash2(xi, yi, s);
    const b = hash2(xi + 1, yi, s);
    const c = hash2(xi, yi + 1, s);
    const d = hash2(xi + 1, yi + 1, s);
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  }
  const fbm = (x, y, s) =>
    (0.5 * noise2(x, y, s) + 0.25 * noise2(2 * x, 2 * y, s + 7) + 0.125 * noise2(4 * x, 4 * y, s + 13) + 0.0625 * noise2(8 * x, 8 * y, s + 19)) /
    0.9375;

  /* ── colour ────────────────────────────────────────────── */
  function parseColor(v, fb) {
    const s = String(v || '').trim();
    let m = s.match(/^#([0-9a-f]{6})$/i);
    if (m) {
      const n = parseInt(m[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    }
    m = s.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i);
    if (m) return [+m[1], +m[2], +m[3]];
    return fb;
  }
  const rgba = (c, a = 1) => `rgba(${Math.round(c[0])},${Math.round(c[1])},${Math.round(c[2])},${a})`;
  const mix = (p, q, t) => [lerp(p[0], q[0], t), lerp(p[1], q[1], t), lerp(p[2], q[2], t)];

  /** The figure only uses the site's tokens, so it follows the light/dark theme. */
  function readPalette(root = document.documentElement) {
    const cs = getComputedStyle(root);
    const g = (n, fb) => parseColor(cs.getPropertyValue(n), fb);
    const paper = g('--paper', [250, 248, 245]);
    const lum = (0.2126 * paper[0] + 0.7152 * paper[1] + 0.0722 * paper[2]) / 255;
    return {
      paper,
      paper2: g('--paper-2', [244, 242, 237]),
      ink: g('--ink', [26, 33, 48]),
      bio: g('--bio', [196, 87, 42]),
      comp: g('--comp', [35, 71, 122]),
      dark: lum < 0.4,
    };
  }
  const palKey = (p) => `${p.dark}|${p.paper}|${p.ink}|${p.bio}|${p.comp}`;

  /* ── drawing helpers ───────────────────────────────────── */
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.ceil(w));
    c.height = Math.max(1, Math.ceil(h));
    return c;
  }
  /** Closed smooth curve through points (Catmull–Rom as cubic Béziers). */
  function closedCurve(path, pts) {
    const n = pts.length;
    path.moveTo(pts[0][0], pts[0][1]);
    for (let i = 0; i < n; i += 1) {
      const p0 = pts[(i - 1 + n) % n];
      const p1 = pts[i];
      const p2 = pts[(i + 1) % n];
      const p3 = pts[(i + 2) % n];
      path.bezierCurveTo(
        p1[0] + (p2[0] - p0[0]) / 6,
        p1[1] + (p2[1] - p0[1]) / 6,
        p2[0] - (p3[0] - p1[0]) / 6,
        p2[1] - (p3[1] - p1[1]) / 6,
        p2[0],
        p2[1],
      );
    }
    path.closePath();
    return path;
  }
  function inPoly(x, y, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i, i += 1) {
      const xi = pts[i][0];
      const yi = pts[i][1];
      const xj = pts[j][0];
      const yj = pts[j][1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  /** A soft round spot (a point of fluorescence), pre-rendered once per colour and size. */
  function makeStamp(col, radiusPx, core) {
    const n = Math.ceil(radiusPx * 2) + 2;
    const cv = makeCanvas(n, n);
    const g = cv.getContext('2d');
    const c = n / 2;
    const gr = g.createRadialGradient(c, c, 0, c, c, radiusPx);
    gr.addColorStop(0, rgba(col, 1));
    gr.addColorStop(core, rgba(col, 0.55));
    gr.addColorStop(1, rgba(col, 0));
    g.fillStyle = gr;
    g.fillRect(0, 0, n, n);
    return { cv, h: n / 2 };
  }

  /* ═════════════════════════════════════════════════════════
     4 (revised) · One tissue, many measurements → cell types
     One section measured four ways (RNA molecules, nuclear stain, a lipid image, histology) as
     slides in an exploded view. They register and merge into one composite; the composite then
     dissolves into its cells, each coloured by its type, and the cells gather into a UMAP-like
     map of cell types. Then everything returns.
     ═════════════════════════════════════════════════════════ */

  /** Cell types, in a fixed order. Colours were validated with the data-viz checks (lightness
      band, chroma, contrast on the page, and colour-blind and normal-vision separation of every
      pair of clusters that are neighbours in the map), in both themes. */
  const TYPES = ['luminal epithelium', 'basal epithelium', 'tumour', 'fibroblasts', 'smooth muscle', 'endothelium', 'lymphocytes', 'macrophages'];
  const TYPE_COL = {
    light: ['#c4572a', '#9d63be', '#932d69', '#375eb5', '#768b05', '#017558', '#0a8fa8', '#875806'],
    dark: ['#dc7d50', '#aa72cb', '#b84f8a', '#4f76cd', '#839923', '#07906d', '#119eb9', '#a76c01'],
  };
  const KIND_TYPE = { epi: 0, bas: 1, tum: 2, str: 3, smc: 4, end: 5, lym: 6, mac: 7 };

  function makeStack() {
    const r = rng(57);
    // the section (sheet coordinates, ±1)
    const tR = (th) => 0.84 * (1 + 0.05 * Math.sin(2 * th + 0.4) + 0.035 * Math.sin(3 * th - 1.0) + 0.02 * Math.sin(5 * th + 2.2) + 0.012 * Math.sin(7 * th + 0.3));
    const inTissue = (x, y, m = 0) => Math.hypot(x, y) < tR(Math.atan2(y, x)) - m;
    const tissuePts = [];
    for (let i = 0; i < 120; i += 1) {
      const a = (i / 120) * TAU;
      tissuePts.push([Math.cos(a) * tR(a), Math.sin(a) * tR(a)]);
    }
    // a tumour region and an immune aggregate
    const TC = [0.3, 0.2];
    const tumR = (ph) => 0.36 * (1 + 0.1 * Math.sin(3 * ph + 0.5) + 0.06 * Math.sin(5 * ph - 1.2) + 0.04 * Math.sin(2 * ph + 2));
    const tumour = (x, y) => 1 - smooth(0.85, 1.12, Math.hypot(x - TC[0], y - TC[1]) / tumR(Math.atan2(y - TC[1], x - TC[0])));
    const LC = [-0.46, 0.38];
    const lymR = (ph) => 0.12 * (1 + 0.12 * Math.sin(3 * ph + 1) + 0.08 * Math.sin(4 * ph - 0.4));
    const inLym = (x, y, m = 0) => Math.hypot(x - LC[0], y - LC[1]) < lymR(Math.atan2(y - LC[1], x - LC[0])) + m;
    const flow = (x, y) => TAU * fbm(x * 1.2 + 4, y * 1.2 - 3, 11);
    // smooth-muscle bundles: bands of the stroma
    const muscle = (x, y) => fbm(x * 2.6 + 7, y * 2.6 - 3, 31) > 0.6;

    // glands: large normal ones, small crowded ones in the tumour
    const glands = [];
    const clear = (x, y, rad, gap) => glands.every((g) => Math.hypot(g.x - x, g.y - y) > g.r + rad + gap);
    const harmonics = (big) =>
      [2, 3, 5, 9].map((k) => ({ k, a: (k === 9 ? (big && r() < 0.5 ? 0.07 : 0) : 0.12 / Math.sqrt(k)) * r(), p: r() * TAU }));
    for (let tries = 0; tries < 6000 && glands.length < 12; tries += 1) {
      const x = r() * 2 - 1;
      const y = r() * 2 - 1;
      const rad = 0.075 + 0.05 * r();
      if (!inTissue(x, y, rad + 0.07) || tumour(x, y) > 0.05 || inLym(x, y, rad + 0.06)) continue;
      if (!clear(x, y, rad, 0.07)) continue;
      glands.push({ x, y, r: rad, tum: false, h: harmonics(true) });
    }
    for (let tries = 0, n = 0; tries < 9000 && n < 34; tries += 1) {
      const x = TC[0] + (r() * 2 - 1) * 0.45;
      const y = TC[1] + (r() * 2 - 1) * 0.45;
      const rad = 0.022 + 0.022 * r();
      if (tumour(x, y) < 0.7 || !inTissue(x, y, rad + 0.04)) continue;
      if (!clear(x, y, rad, 0.028)) continue;
      glands.push({ x, y, r: rad, tum: true, h: harmonics(false) });
      n += 1;
    }
    const gR = (g, ph) => {
      let w = 1;
      for (const h of g.h) w += h.a * Math.sin(h.k * ph + h.p);
      return g.r * w;
    };
    const glandPts = (g, extra) => {
      const pts = [];
      for (let i = 0; i < 40; i += 1) {
        const a = (i / 40) * TAU;
        const rr = gR(g, a) + extra;
        pts.push([g.x + Math.cos(a) * rr, g.y + Math.sin(a) * rr]);
      }
      return pts;
    };
    const inGland = (x, y, m) => glands.some((g) => Math.hypot(g.x - x, g.y - y) < g.r + m);

    // small vessels in the stroma (lumen, endothelial lining, a few red blood cells)
    const vessels = [];
    for (let tries = 0; tries < 5000 && vessels.length < 16; tries += 1) {
      const x = r() * 2 - 1;
      const y = r() * 2 - 1;
      if (!inTissue(x, y, 0.05) || inGland(x, y, 0.055) || inLym(x, y, 0.03)) continue;
      if (vessels.some((v) => Math.hypot(v.x - x, v.y - y) < 0.09)) continue;
      vessels.push({ x, y, rx: 0.008 + 0.009 * r(), ry: 0.006 + 0.004 * r(), a: flow(x, y) });
    }
    const inVessel = (x, y, m) => vessels.some((v) => Math.hypot(v.x - x, v.y - y) < v.rx + m);

    // nuclei, by cell type
    const nuclei = [];
    for (const g of glands) {
      const n = Math.max(7, Math.floor((TAU * (g.r + (g.tum ? 0.012 : 0.016))) / (g.tum ? 0.0135 : 0.0165)));
      for (let k = 0; k < n; k += 1) {
        const ph = (k / n) * TAU + gauss(r) * 0.04;
        const rr = gR(g, ph) + (g.tum ? 0.012 : 0.016) + gauss(r) * 0.0025;
        nuclei.push({
          x: g.x + Math.cos(ph) * rr,
          y: g.y + Math.sin(ph) * rr,
          rx: g.tum ? 0.0078 * (0.85 + 0.3 * r()) : 0.0072,
          ry: g.tum ? 0.0062 * (0.85 + 0.35 * r()) : 0.0042,
          a: ph,
          kind: g.tum ? 'tum' : 'epi',
        });
      }
      // a flattened basal layer around the normal glands only (it is lost around tumour glands)
      if (!g.tum) {
        const nb = Math.floor((TAU * (g.r + 0.029)) / 0.026);
        for (let k = 0; k < nb; k += 1) {
          const ph = (k / nb) * TAU + gauss(r) * 0.05;
          const rr = gR(g, ph) + 0.028 + gauss(r) * 0.0015;
          nuclei.push({ x: g.x + Math.cos(ph) * rr, y: g.y + Math.sin(ph) * rr, rx: 0.0026, ry: 0.0066, a: ph, kind: 'bas' });
        }
      }
    }
    for (const v of vessels) {
      const n = 3 + Math.floor(r() * 3);
      for (let k = 0; k < n; k += 1) {
        const ph = (k / n) * TAU + gauss(r) * 0.25;
        const c = Math.cos(ph);
        const s = Math.sin(ph);
        const ca = Math.cos(v.a);
        const sa = Math.sin(v.a);
        const lx = c * (v.rx + 0.0035);
        const ly = s * (v.ry + 0.0035);
        nuclei.push({ x: v.x + lx * ca - ly * sa, y: v.y + lx * sa + ly * ca, rx: 0.0022, ry: 0.0062, a: Math.atan2(ly * ca + lx * sa, lx * ca - ly * sa), kind: 'end' });
      }
    }
    for (let k = 0, tries = 0; k < 300 && tries < 20000; tries += 1) {
      const x = r() * 2 - 1;
      const y = r() * 2 - 1;
      if (!inTissue(x, y, 0.015) || inLym(x, y) || inGland(x, y, 0.04) || inVessel(x, y, 0.012)) continue;
      const smc = muscle(x, y);
      nuclei.push({ x, y, rx: (smc ? 0.0128 : 0.0105) * (0.8 + 0.4 * r()), ry: smc ? 0.0034 : 0.0026, a: flow(x, y), kind: smc ? 'smc' : 'str' });
      k += 1;
    }
    for (let k = 0; k < 130; k += 1) {
      const ph = r() * TAU;
      const d = Math.sqrt(r()) * 0.95;
      nuclei.push({ x: LC[0] + Math.cos(ph) * lymR(ph) * d, y: LC[1] + Math.sin(ph) * lymR(ph) * d, rx: 0.0046, ry: 0.0042, a: r() * TAU, kind: 'lym' });
    }
    for (let k = 0, tries = 0; k < 40 && tries < 4000; tries += 1) {
      const x = r() * 2 - 1;
      const y = r() * 2 - 1;
      if (!inTissue(x, y, 0.02) || inGland(x, y, 0.03)) continue;
      nuclei.push({ x, y, rx: 0.0045, ry: 0.0041, a: r() * TAU, kind: 'lym' });
      k += 1;
    }
    // macrophages: scattered, more of them around the tumour
    for (let k = 0, tries = 0; k < 46 && tries < 8000; tries += 1) {
      const x = r() * 2 - 1;
      const y = r() * 2 - 1;
      if (!inTissue(x, y, 0.02) || inGland(x, y, 0.03) || inVessel(x, y, 0.015)) continue;
      const t = tumour(x, y);
      if (r() > 0.25 + 0.75 * smooth(0.05, 0.6, t) * (1 - smooth(0.85, 1, t))) continue;
      nuclei.push({ x, y, rx: 0.0062, ry: 0.0048, a: r() * TAU, kind: 'mac' });
      k += 1;
    }

    // stroma fibres along the tissue grain, denser in the smooth-muscle bundles
    const fibres = [];
    for (let k = 0, tries = 0; k < 2200 && tries < 40000; tries += 1) {
      let x = r() * 2 - 1;
      let y = r() * 2 - 1;
      if (!inTissue(x, y, 0.01) || inGland(x, y, 0.01) || inVessel(x, y, 0.004)) continue;
      const m = muscle(x, y);
      if (k >= 1700 && !m) continue;
      const pts = [[x, y]];
      const steps = 3 + Math.floor(r() * 4);
      for (let s = 0; s < steps; s += 1) {
        const a = flow(x, y);
        x += Math.cos(a) * 0.012;
        y += Math.sin(a) * 0.012;
        pts.push([x, y]);
      }
      fibres.push({ pts, w: 0.0018 + 0.0018 * r(), tone: m ? r() * 0.5 : r() });
      k += 1;
    }
    // single RNA molecules: a tumour marker, a stroma/immune marker, an epithelial marker, others
    const rna = [];
    for (const n of nuclei) {
      const cnt = n.kind === 'tum' ? 6 + Math.floor(r() * 5) : n.kind === 'epi' || n.kind === 'bas' ? 3 + Math.floor(r() * 3) : 2 + Math.floor(r() * 2);
      const gene = n.kind === 'tum' ? 0 : n.kind === 'epi' || n.kind === 'bas' ? 2 : 1;
      for (let k = 0; k < cnt; k += 1) {
        const ph = r() * TAU;
        const d = 0.006 + 0.012 * Math.sqrt(r());
        rna.push({ x: n.x + Math.cos(ph) * d, y: n.y + Math.sin(ph) * d, gene: r() < 0.88 ? gene : 3 });
      }
    }
    for (let k = 0, tries = 0; k < 1300 && tries < 8000; tries += 1) {
      const x = r() * 2 - 1;
      const y = r() * 2 - 1;
      if (!inTissue(x, y)) continue;
      rna.push({ x, y, gene: 3 });
      k += 1;
    }
    // mass-spectrometry image: one lipid, coarse pixels
    const MS = 30;
    const msi = [];
    for (let j = 0; j < MS; j += 1) {
      for (let i = 0; i < MS; i += 1) {
        const x = -1 + ((i + 0.5) * 2) / MS;
        const y = -1 + ((j + 0.5) * 2) / MS;
        if (!inTissue(x, y, -0.012)) continue;
        const near = glands.some((g) => !g.tum && Math.hypot(g.x - x, g.y - y) < g.r + 0.05) ? 1 : 0;
        const a = clamp(0.2 + 0.68 * tumour(x, y) + 0.34 * (fbm(x * 2.3 + 5, y * 2.3 - 2, 23) - 0.47) - (inLym(x, y, 0.02) ? 0.28 : 0) + 0.12 * near, 0, 1);
        msi.push({ x, y, a });
      }
    }

    /* ── the map of cell types (screen units of R, centred on the figure) ──
       Related types sit next to each other: epithelium (luminal, basal, tumour) at the top,
       stroma (fibroblasts, smooth muscle, endothelium) on the right, immune cells at the bottom. */
    const CL = [
      { c: [-0.42, -0.62], s: [0.2, 0.11], a: -0.35, bend: 0.25, lobes: 2 },
      { c: [-0.98, -0.42], s: [0.1, 0.075], a: 0.7, bend: 0, lobes: 1 },
      { c: [0.22, -0.92], s: [0.22, 0.085], a: 0.12, bend: -0.5, lobes: 2 },
      { c: [0.62, 0.02], s: [0.2, 0.15], a: 1.0, bend: 0.3, lobes: 3 },
      { c: [1.0, -0.5], s: [0.1, 0.07], a: -0.6, bend: 0, lobes: 1 },
      { c: [0.5, 0.72], s: [0.09, 0.07], a: 0.4, bend: 0, lobes: 1 },
      { c: [-0.62, 0.62], s: [0.13, 0.1], a: -0.2, bend: 0.2, lobes: 2 },
      { c: [-0.05, 0.3], s: [0.08, 0.06], a: 0.9, bend: 0, lobes: 1 },
    ];
    const SPEED = [1.25, 1.1, 1.35, 1.15, 1.05, 1.0, 1.3, 1.08];
    const cells = nuclei.map((n) => {
      const type = KIND_TYPE[n.kind];
      const cl = CL[type];
      let ux;
      let uy;
      let bridge = false;
      if (type === 2 && r() < 0.04) {
        bridge = true;
        // a few transitional cells bridge the luminal and the tumour clusters
        const f = r();
        ux = lerp(CL[0].c[0], cl.c[0], f) + gauss(r) * 0.03;
        uy = lerp(CL[0].c[1], cl.c[1], f) + gauss(r) * 0.03;
      } else {
        const lobe = Math.floor(r() * cl.lobes);
        const lx = (lobe - (cl.lobes - 1) / 2) * cl.s[0] * 0.95 + gauss(r) * cl.s[0] * 0.5;
        let ly = gauss(r) * cl.s[1];
        ly += cl.bend * cl.s[1] * (lx / cl.s[0]) ** 2;
        const ca = Math.cos(cl.a);
        const sa = Math.sin(cl.a);
        ux = cl.c[0] + lx * ca - ly * sa;
        uy = cl.c[1] + lx * sa + ly * ca;
      }
      return {
        x: n.x,
        y: n.y,
        type,
        ux,
        uy,
        bridge,
        // where the cell first lands in the latent space (before the optimisation) and how fast its type settles
        ...(() => {
          // a round, soft cloud: the embedding before any training
          const a = r() * TAU;
          const d = 0.95 * Math.sqrt(-2 * Math.log(1 - 0.86 * r())) / 2;
          return { ix: Math.cos(a) * d, iy: Math.sin(a) * d * 0.8 };
        })(),
        speed: SPEED[type] * (0.96 + 0.08 * r()),
        bulge: 0.22 * Math.sin(2.1 * n.x - 1.7 * n.y + 0.4),
        ph: r() * TAU,
      };
    });
    // draw in a shuffled order so that types interleave, as they do in the tissue
    for (let i = cells.length - 1; i > 0; i -= 1) {
      const j = Math.floor(r() * (i + 1));
      [cells[i], cells[j]] = [cells[j], cells[i]];
    }

    const RING = TYPES.map((_, ti) => {
      const pts = cells.filter((c) => c.type === ti && !c.bridge);
      const mx = pts.reduce((a, c) => a + c.ux, 0) / pts.length;
      const my = pts.reduce((a, c) => a + c.uy, 0) / pts.length;
      let sxx = 0;
      let syy = 0;
      let sxy = 0;
      for (const c of pts) {
        sxx += (c.ux - mx) ** 2;
        syy += (c.uy - my) ** 2;
        sxy += (c.ux - mx) * (c.uy - my);
      }
      sxx /= pts.length;
      syy /= pts.length;
      sxy /= pts.length;
      const h = Math.sqrt(((sxx - syy) / 2) ** 2 + sxy * sxy);
      return { x: mx, y: my, rx: 2.3 * Math.sqrt((sxx + syy) / 2 + h) + 0.035, ry: 2.3 * Math.sqrt(Math.max(1e-6, (sxx + syy) / 2 - h)) + 0.035, a: 0.5 * Math.atan2(2 * sxy, sxx - syy) };
    });

    /* the four layers, their composite and a blurred composite: rendered once per size and theme */
    let layers = null;
    let key = '';
    function render(PX, pal) {
      const N = Math.ceil(2 * PX);
      const mk = () => {
        const cv = makeCanvas(N, N);
        const g = cv.getContext('2d');
        g.setTransform(PX, 0, 0, PX, PX, PX);
        g.lineCap = 'round';
        g.lineJoin = 'round';
        return { cv, g };
      };
      const tissue = closedCurve(new Path2D(), tissuePts);
      const dark = pal.dark;
      const px = 1 / PX;
      const q = rng(991);

      // histology (H&E); in the dark theme an eosin/nuclear fluorescence analogue
      const he = mk();
      {
        const g = he.g;
        const EOS = dark ? [226, 122, 152] : [236, 178, 197];
        const EOS_D = dark ? [236, 140, 170] : [214, 128, 160];
        const EOS_L = dark ? [250, 190, 205] : [248, 214, 224];
        const EPI = dark ? [214, 140, 198] : [221, 168, 205];
        const HEM = dark ? mix(pal.comp, pal.ink, 0.25) : [84, 60, 140];
        const RBC = dark ? [240, 110, 120] : [214, 60, 82];
        g.fillStyle = rgba(EOS, dark ? 0.26 : 1);
        g.fill(tissue);
        g.save();
        g.clip(tissue);
        for (let k = 0; k < 90; k += 1) {
          const x = q() * 2 - 1;
          const y = q() * 2 - 1;
          const rad = 0.05 + 0.11 * q();
          const gr = g.createRadialGradient(x, y, 0, x, y, rad);
          const col = q() < 0.5 ? EOS_D : EOS_L;
          gr.addColorStop(0, rgba(col, dark ? 0.05 : 0.18));
          gr.addColorStop(1, rgba(col, 0));
          g.fillStyle = gr;
          g.fillRect(x - rad, y - rad, 2 * rad, 2 * rad);
        }
        for (const f of fibres) {
          g.strokeStyle = f.tone < 0.55 ? rgba(EOS_D, dark ? 0.22 : 0.3) : rgba(EOS_L, dark ? 0.14 : 0.4);
          g.lineWidth = f.w;
          g.beginPath();
          g.moveTo(f.pts[0][0], f.pts[0][1]);
          for (let i = 1; i < f.pts.length; i += 1) g.lineTo(f.pts[i][0], f.pts[i][1]);
          g.stroke();
        }
        g.fillStyle = rgba(HEM, dark ? 0.04 : 0.06);
        g.fill(closedCurve(new Path2D(), Array.from({ length: 80 }, (_, i) => {
          const a = (i / 80) * TAU;
          return [TC[0] + Math.cos(a) * tumR(a) * 0.98, TC[1] + Math.sin(a) * tumR(a) * 0.98];
        })));
        for (const gl of glands) {
          g.fillStyle = rgba(EPI, dark ? 0.34 : 1);
          g.fill(closedCurve(new Path2D(), glandPts(gl, gl.tum ? 0.022 : 0.032)));
          const lumen = closedCurve(new Path2D(), glandPts(gl, 0));
          if (dark) {
            g.save();
            g.globalCompositeOperation = 'destination-out';
            g.fillStyle = 'rgba(0,0,0,1)';
            g.fill(lumen);
            g.restore();
          } else {
            g.fillStyle = 'rgb(252,249,250)';
            g.fill(lumen);
            g.fillStyle = rgba(EOS_L, 0.5);
            g.fill(closedCurve(new Path2D(), glandPts({ ...gl, r: gl.r * 0.45 }, 0)));
          }
        }
        // vessels: a pale lumen with a few red blood cells
        for (const v of vessels) {
          g.save();
          g.translate(v.x, v.y);
          g.rotate(v.a);
          g.beginPath();
          g.ellipse(0, 0, v.rx, v.ry, 0, 0, TAU);
          if (dark) {
            g.globalCompositeOperation = 'destination-out';
            g.fillStyle = 'rgba(0,0,0,1)';
            g.fill();
            g.globalCompositeOperation = 'source-over';
          } else {
            g.fillStyle = 'rgb(251,240,242)';
            g.fill();
          }
          g.fillStyle = rgba(RBC, dark ? 0.55 : 0.85);
          const nr = 2 + Math.floor(q() * 4);
          for (let k = 0; k < nr; k += 1) {
            g.beginPath();
            g.arc((q() - 0.5) * v.rx * 1.1, (q() - 0.5) * v.ry * 0.9, 0.0027, 0, TAU);
            g.fill();
          }
          g.restore();
        }
        // macrophages: a pale, foamy cytoplasm around the nucleus
        for (const n of nuclei) {
          if (n.kind !== 'mac') continue;
          g.fillStyle = rgba(EOS_L, dark ? 0.2 : 0.75);
          g.beginPath();
          g.arc(n.x, n.y, 0.012, 0, TAU);
          g.fill();
        }
        for (const n of nuclei) {
          g.fillStyle = rgba(HEM, n.kind === 'lym' ? 0.92 : n.kind === 'tum' ? 0.88 : n.kind === 'mac' ? 0.6 : 0.78);
          g.beginPath();
          g.ellipse(n.x, n.y, n.rx, n.ry, n.a, 0, TAU);
          g.fill();
          if (n.kind === 'tum') {
            g.fillStyle = rgba(dark ? pal.ink : [40, 24, 80], 0.75);
            g.beginPath();
            g.arc(n.x, n.y, Math.max(px, 0.0015), 0, TAU);
            g.fill();
          }
        }
        g.restore();
        g.lineWidth = 0.004;
        g.strokeStyle = rgba(EOS_D, dark ? 0.3 : 0.45);
        g.stroke(tissue);
      }

      // nuclear stain (DAPI)
      const dapi = mk();
      {
        const g = dapi.g;
        if (dark) {
          const st = makeStamp(pal.comp, 0.016 * PX, 0.35);
          g.save();
          g.setTransform(1, 0, 0, 1, 0, 0);
          g.globalCompositeOperation = 'lighter';
          for (const n of nuclei) g.drawImage(st.cv, (n.x + 1) * PX - st.h, (n.y + 1) * PX - st.h);
          g.restore();
        } else {
          g.fillStyle = rgba(mix(pal.paper, pal.comp, 0.06), 1);
          g.fill(tissue);
          for (const n of nuclei) {
            g.fillStyle = rgba(pal.comp, 0.14);
            g.beginPath();
            g.ellipse(n.x, n.y, n.rx * 1.9, n.ry * 1.9 + 0.003, n.a, 0, TAU);
            g.fill();
            g.fillStyle = rgba(pal.comp, 0.85);
            g.beginPath();
            g.ellipse(n.x, n.y, n.rx, n.ry, n.a, 0, TAU);
            g.fill();
          }
        }
      }

      // single RNA molecules
      const GENE = [pal.bio, pal.comp, pal.ink, pal.ink];
      const rnaL = mk();
      {
        const g = rnaL.g;
        if (dark) {
          const stamps = GENE.map((c, i) => makeStamp(i === 3 ? mix(pal.ink, pal.paper, 0.4) : c, (i === 3 ? 0.006 : 0.0085) * PX, 0.3));
          g.save();
          g.setTransform(1, 0, 0, 1, 0, 0);
          g.globalCompositeOperation = 'lighter';
          for (const p of rna) {
            const st = stamps[p.gene];
            g.globalAlpha = p.gene === 3 ? 0.35 : 1;
            g.drawImage(st.cv, (p.x + 1) * PX - st.h, (p.y + 1) * PX - st.h);
          }
          g.restore();
        } else {
          g.fillStyle = rgba(mix(pal.paper, pal.ink, 0.03), 1);
          g.fill(tissue);
          for (const p of rna) {
            g.fillStyle = rgba(GENE[p.gene], p.gene === 3 ? 0.2 : 0.95);
            g.beginPath();
            g.arc(p.x, p.y, p.gene === 3 ? 0.0026 : 0.0036, 0, TAU);
            g.fill();
          }
        }
      }

      // mass-spectrometry image of one lipid
      const ms = mk();
      {
        const g = ms.g;
        const cell = 2 / MS;
        const lo = dark ? mix(pal.paper, pal.bio, 0.12) : mix(pal.paper, pal.bio, 0.07);
        const hi = dark ? mix(pal.bio, pal.ink, 0.55) : mix(pal.bio, pal.ink, 0.45);
        for (const p of msi) {
          const col = p.a < 0.6 ? mix(lo, pal.bio, p.a / 0.6) : mix(pal.bio, hi, (p.a - 0.6) / 0.4);
          g.fillStyle = rgba(col, 1);
          g.fillRect(p.x - cell * 0.45, p.y - cell * 0.45, cell * 0.9, cell * 0.9);
        }
      }

      // composite: histology, with the lipid image and the RNA molecules registered on top
      const comp = mk();
      {
        const g = comp.g;
        g.save();
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.drawImage(he.cv, 0, 0);
        g.globalAlpha = dark ? 0.3 : 0.42;
        g.globalCompositeOperation = dark ? 'screen' : 'multiply';
        g.drawImage(ms.cv, 0, 0);
        g.globalAlpha = 1;
        g.globalCompositeOperation = dark ? 'lighter' : 'source-over';
        if (!dark) {
          g.setTransform(PX, 0, 0, PX, PX, PX);
          for (const p of rna) {
            if (p.gene === 3) continue;
            g.fillStyle = rgba(GENE[p.gene], 0.9);
            g.beginPath();
            g.arc(p.x, p.y, 0.0034, 0, TAU);
            g.fill();
          }
        } else {
          g.globalAlpha = 0.7;
          g.drawImage(rnaL.cv, 0, 0);
        }
        g.restore();
      }
      // the composite, softened: drawn small and scaled back up (works in every browser)
      const s1 = makeCanvas(N / 4, N / 4);
      s1.getContext('2d').drawImage(comp.cv, 0, 0, s1.width, s1.height);
      const blur = makeCanvas(N / 14, N / 14);
      blur.getContext('2d').drawImage(s1, 0, 0, blur.width, blur.height);

      // segmentation: an outline around every cell, in the computation ink
      const seg = mk();
      {
        const g = seg.g;
        g.strokeStyle = rgba(pal.comp, dark ? 0.7 : 0.62);
        g.lineWidth = 1.15 / PX;
        for (const n of nuclei) {
          g.beginPath();
          g.ellipse(n.x, n.y, Math.max(n.rx * 1.9, 0.0068), Math.max(n.ry * 1.9, 0.0068), n.a, 0, TAU);
          g.stroke();
        }
      }

      // one soft dot per cell type (the cells as they leave the section)
      const colours = (dark ? TYPE_COL.dark : TYPE_COL.light).map((h) => parseColor(h, [128, 128, 128]));
      return { N, sheets: [rnaL.cv, dapi.cv, ms.cv, he.cv], comp: comp.cv, blur, seg: seg.cv, colours };
    }
    let dots = [];
    function ensure(env) {
      const PX = Math.round(env.R * env.dpr);
      const k = `${palKey(env.pal)}|${PX}`;
      if (k === key) return;
      key = k;
      layers = render(PX, env.pal);
      layers.PX = PX;
      // a cell is never smaller than about 2 CSS px, so small renders still read as points
      dots = layers.colours.map((c) => makeStamp(c, Math.max(0.0125 * env.R, 2) * env.dpr, 0.42));
    }

    // projection of a sheet: rotate in its plane, then tilt (oblique view)
    const AL = -0.5;
    const K = 0.46;
    const CA = Math.cos(AL);
    const SA = Math.sin(AL);
    const GAP = 0.66;
    const matrix = (env, yOff, du, dv, ps, zoom = 1) => {
      const R = env.R * zoom;
      const cp = Math.cos(ps);
      const sp = Math.sin(ps);
      return [
        R * (CA * cp - SA * sp),
        R * K * (SA * cp + CA * sp),
        R * (-CA * sp - SA * cp),
        R * K * (CA * cp - SA * sp),
        env.cx + R * (CA * du - SA * dv),
        env.cy + yOff + R * K * (SA * du + CA * dv),
      ];
    };
    const apply = (M, u, v) => [M[0] * u + M[2] * v + M[4], M[1] * u + M[3] * v + M[5]];
    const FRAME = (() => {
      const pts = [];
      const h = 0.98;
      const cr = 0.07;
      for (const [x, y, a0] of [
        [h - cr, h - cr, 0],
        [-h + cr, h - cr, Math.PI / 2],
        [-h + cr, -h + cr, Math.PI],
        [h - cr, -h + cr, Math.PI * 1.5],
      ]) {
        for (let i = 0; i <= 6; i += 1) {
          const a = a0 + (i / 6) * (Math.PI / 2);
          pts.push([x + Math.cos(a) * cr, y + Math.sin(a) * cr]);
        }
      }
      return pts;
    })();
    const framePath = (M) => {
      const p = new Path2D();
      FRAME.forEach(([u, v], i) => {
        const [x, y] = apply(M, u, v);
        if (i) p.lineTo(x, y);
        else p.moveTo(x, y);
      });
      p.closePath();
      return p;
    };
    const memo = new Map();
    const misreg = (k) => {
      let m = memo.get(k);
      if (m) return m;
      const q = rng(4001 + k * 97);
      // a clear shift and turn for each measurement, never close to zero
      const off = () => (q() < 0.5 ? -1 : 1) * (0.09 + 0.12 * q());
      m = [0, 1, 2].map(() => ({ du: off(), dv: off(), ps: (q() < 0.5 ? -1 : 1) * (0.24 + 0.2 * q()) }));
      m.push({ du: 0, dv: 0, ps: 0 }); // the histology is the reference: it never moves
      if (memo.size > 64) memo.clear();
      memo.set(k, m);
      return m;
    };

    /* one cycle (58 s):
         0–3 s       four slides, clearly out of register
         3–8.3 s     the lipid, nuclear and RNA slides register onto the histology, one after another
         9–12.2 s    they merge into one composite slide
         12.5–15.5 s a scan traces every cell (segmentation, in the computation ink)
         15.5–18 s   the cells take their type colours: the section turns into a blur of cells
         19–24 s     the cells lift off into the latent space and land scattered; the slide
                     recedes below the map as a faded reference
         24–31 s     the latent space is learned: the clusters form out of the cloud
         31.5–39.5 s one cluster at a time is mapped back onto the tissue
         40.5–48 s   the cells fly home and the slide sharpens; 51–56.5 s the slides lift apart */
    const P = 58;
    const MAPY = -0.45; // the latent space sits above the figure's centre, the reference slide below
    const HL = [2, 6, 3, 0]; // clusters mapped back: tumour, lymphocytes, fibroblasts, luminal epithelium
    /** ease in and out with a slight anticipation and settle, so each slide visibly locks in */
    const settle = (x) => {
      x = clamp(x, 0, 1);
      const c = 0.8 * 1.525;
      return x < 0.5 ? ((2 * x) ** 2 * ((c + 1) * 2 * x - c)) / 2 : ((2 * x - 2) ** 2 * ((c + 1) * (2 * x - 2) + c) + 2) / 2;
    };
    // when each slide registers onto the histology: lipids first, then nuclei, then RNA
    const ALIGN = [
      [5.8, 8.3],
      [4.4, 6.9],
      [3, 5.5],
    ];
    const state = (t) => {
      const k = Math.floor(t / P);
      const tau = t - k * P;
      let mi = ALIGN.map(([a, b]) => 1 - settle((tau - a) / (b - a)));
      let gf = 0;
      let mk = k;
      if (tau < 9) gf = 1;
      else if (tau < 12.2) gf = 1 - ease((tau - 9) / 3.2);
      if (tau >= 51) {
        gf = ease((tau - 51) / 4.5);
        const m = ease((tau - 53) / 3.5);
        mi = [m, m, m];
        mk = k + 1;
      }
      mi.push(0);
      let hl = null;
      if (tau >= 31.5 && tau < 39.5) {
        const i = Math.floor((tau - 31.5) / 2);
        const f = tau - 31.5 - i * 2;
        hl = { type: HL[i], a: smooth(0, 0.35, f) * (1 - smooth(1.65, 2, f)) };
      }
      return {
        tau,
        mi,
        gf,
        mis: misreg(mk),
        alignA: smooth(2.4, 3, tau) * (1 - smooth(8.6, 9.4, tau)),
        sweep: (tau - 12.5) / 3,
        segA: smooth(12.4, 12.8, tau) * (1 - smooth(17.8, 19.2, tau)),
        cellA: smooth(15.5, 17.8, tau) * (1 - smooth(46.5, 48.2, tau)),
        blurA: Math.max(smooth(15.4, 17.6, tau) * (1 - smooth(19.5, 22, tau)), smooth(42.8, 45, tau) * (1 - smooth(45.8, 48, tau))),
        slideA: 1 - 0.68 * smooth(17.8, 19.4, tau) * (1 - smooth(45.2, 47.2, tau)),
        ref: smooth(19.5, 23.5, tau) * (1 - smooth(40.5, 44.5, tau)),
        opt: clamp((tau - 24) / 7, 0, 1),
        hl,
      };
    };
    // stagger of the flights: a wave across the slide on the way out, across the map on the way back
    {
      const q = rng(77);
      const sx = cells.map((c) => CA * c.x - SA * c.y); // screen x on the slide, up to scale
      let lo = Infinity;
      let hi = -Infinity;
      for (const v of sx) {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      }
      cells.forEach((c, i) => {
        c.d1 = 1.8 * 0.85 * ((sx[i] - lo) / (hi - lo || 1)) + q() * 1.8 * 0.15;
        c.d2 = 1.6 * 0.85 * clamp((c.ux + 1.2) / 2.4, 0, 1) + q() * 1.6 * 0.15;
      });
    }
    const curve = (x0, y0, x1, y1, e, bulge, lift) => {
      const qx = (x0 + x1) / 2 - (y1 - y0) * bulge;
      const qy = (y0 + y1) / 2 + (x1 - x0) * bulge - lift;
      const u = 1 - e;
      return [u * u * x0 + 2 * u * e * qx + e * e * x1, u * u * y0 + 2 * u * e * qy + e * e * y1];
    };

    return {
      name: 'One tissue, many measurements',
      period: P,
      chapters: [
        { t: 1.5, label: 'Four measurements' },
        { t: 8.8, label: 'In register' },
        { t: 14.6, label: 'The cells, found' },
        { t: 18.4, label: 'Cells by type' },
        { t: 27.5, label: 'A latent space, learned' },
        { t: 32.5, label: 'Back to the tissue' },
      ],
      extent: { hw: 1.66, hh: 1.76 },
      startT: 0.5,
      stillT: 32.5,
      layout() {},
      draw(ctx, t, env) {
        ensure(env);
        const { pal, dpr, R, cx, cy } = env;
        const st = state(t);
        const tau = st.tau;
        const N = layers.N;
        const PX = layers.PX;
        const blue = pal.comp; // the computation ink
        const sheetFill = pal.dark ? rgba(mix(pal.paper2, pal.ink, 0.04), 0.93) : 'rgba(255,255,255,0.9)';
        const edge = rgba(pal.ink, 0.2);
        const shadow = pal.dark ? 'rgba(0,0,0,0.32)' : rgba(pal.ink, 0.07);
        const zoom = 1 + 0.12 * (1 - st.gf);
        const mats = [];
        for (let i = 0; i < 4; i += 1) {
          const ms = st.mis[i];
          const bob = 0.012 * R * Math.sin(0.9 * t + i * 1.7) * st.gf;
          const m = st.mi[i];
          mats.push(matrix(env, (i - 1.5) * GAP * R * st.gf + bob, ms.du * m, ms.dv * m, ms.ps * m, zoom));
        }
        const compA = smooth(0.3, 0.03, st.gf);
        const imageTransform = (M) => [(dpr * M[0]) / PX, (dpr * M[1]) / PX, (dpr * M[2]) / PX, (dpr * M[3]) / PX, dpr * (M[4] - M[0] - M[2]), dpr * (M[5] - M[1] - M[3])];
        ctx.save();
        if (st.gf > 0.02) {
          ctx.setLineDash([2, 4]);
          ctx.lineWidth = 1;
          ctx.strokeStyle = rgba(mix(pal.ink, blue, st.alignA), (0.14 + 0.34 * st.alignA) * st.gf);
          const guides = new Path2D();
          for (let i = 0; i < 3; i += 1) {
            for (const [u, v] of [
              [0.98, 0.98],
              [-0.98, 0.98],
              [0.98, -0.98],
              [-0.98, -0.98],
            ]) {
              const a = apply(mats[i], u, v);
              const b = apply(mats[i + 1], u, v);
              guides.moveTo(a[0], a[1]);
              guides.lineTo(b[0], b[1]);
            }
          }
          ctx.stroke(guides);
          ctx.setLineDash([]);
        }
        const drawSheet = (M, img, alpha, overlay, overlayA) => {
          if (alpha <= 0.002) return;
          const frame = framePath(M);
          ctx.globalAlpha = alpha;
          ctx.save();
          ctx.translate(0, 0.03 * R);
          ctx.fillStyle = shadow;
          ctx.fill(frame);
          ctx.restore();
          ctx.fillStyle = sheetFill;
          ctx.fill(frame);
          ctx.save();
          ctx.setTransform(...imageTransform(M));
          ctx.drawImage(img, 0, 0, N, N);
          if (overlay && overlayA > 0.002) {
            ctx.globalAlpha = alpha * overlayA;
            ctx.imageSmoothingEnabled = true;
            ctx.drawImage(overlay, 0, 0, N, N);
          }
          ctx.restore();
          ctx.globalAlpha = alpha;
          ctx.lineWidth = 1;
          ctx.strokeStyle = edge;
          ctx.stroke(frame);
          ctx.globalAlpha = 1;
        };
        if (compA < 1) for (let i = 3; i >= 0; i -= 1) drawSheet(mats[i], layers.sheets[i], 1);
        // the composite slide: full size, then receding below the map as a faded reference
        const MS = matrix(env, lerp(0, 1.2 * R, st.ref), 0, 0, 0, lerp(zoom, 0.5, st.ref));
        if (compA > 0) drawSheet(MS, layers.comp, compA * st.slideA, layers.blur, st.blurA);

        // 1 · segmentation: a scan front crosses the slide and leaves an outline around every cell
        if (st.segA > 0.002 && compA > 0.99) {
          const sw = clamp(st.sweep, 0, 1);
          const u = lerp(-1, 1, sw);
          if (sw > 0) {
            ctx.save();
            const clip = new Path2D();
            [
              [-1, -1],
              [u, -1],
              [u, 1],
              [-1, 1],
            ].forEach(([a, b], i) => {
              const [x, y] = apply(MS, a, b);
              if (i) clip.lineTo(x, y);
              else clip.moveTo(x, y);
            });
            clip.closePath();
            ctx.clip(clip);
            ctx.globalAlpha = st.segA;
            ctx.setTransform(...imageTransform(MS));
            ctx.drawImage(layers.seg, 0, 0, N, N);
            ctx.restore();
          }
          if (sw > 0 && sw < 1) {
            const a = apply(MS, u, -0.98);
            const b = apply(MS, u, 0.98);
            ctx.strokeStyle = rgba(blue, 0.85 * st.segA);
            ctx.lineWidth = 1.5;
            ctx.beginPath();
            ctx.moveTo(a[0], a[1]);
            ctx.lineTo(b[0], b[1]);
            ctx.stroke();
          }
        }

        // 4 · back to the tissue: the cells of the highlighted cluster light up in the section
        if (st.hl && st.hl.a > 0.002) {
          ctx.save();
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          ctx.globalAlpha = st.hl.a;
          const d = dots[st.hl.type];
          for (const c of cells) {
            if (c.type !== st.hl.type) continue;
            const [x, y] = apply(MS, c.x, c.y);
            ctx.drawImage(d.cv, x * dpr - d.h * 1.15, y * dpr - d.h * 1.15, 2.3 * d.h, 2.3 * d.h);
          }
          ctx.restore();
        }

        // the cells: on the slide, in flight, and in the latent space
        if (st.cellA > 0.002) {
          ctx.save();
          ctx.setTransform(1, 0, 0, 1, 0, 0);
          const lift = 0.12 * R;
          const base = st.cellA * 0.92;
          for (const c of cells) {
            const [sx, sy] = apply(MS, c.x, c.y);
            // in the latent space: from a scattered start to its cluster, as the optimisation runs
            const o = 1 - Math.pow(1 - clamp(st.opt * c.speed, 0, 1), 3);
            const jit = 0.045 * R * (1 - o);
            const mx = cx + lerp(c.ix, c.ux, o) * R + jit * Math.sin(2.3 * t + c.ph) + 0.004 * R * Math.sin(0.6 * t + c.ph);
            const my = cy + (MAPY + lerp(c.iy, c.uy, o)) * R + jit * Math.cos(1.9 * t + 1.3 * c.ph) + 0.004 * R * Math.cos(0.5 * t + c.ph);
            let x;
            let y;
            let sz;
            if (tau < 40.5) {
              const e = ease((tau - 19 - c.d1) / 3.2);
              [x, y] = e <= 0 ? [sx, sy] : e >= 1 ? [mx, my] : curve(sx, sy, mx, my, e, c.bulge, lift);
              sz = lerp(1.75, 1, smooth(0, 0.75, e));
            } else {
              const e = ease((tau - 40.5 - c.d2) / 3.4);
              [x, y] = e <= 0 ? [mx, my] : e >= 1 ? [sx, sy] : curve(mx, my, sx, sy, e, c.bulge, lift);
              sz = lerp(1, 1.75, smooth(0.25, 1, e));
            }
            // while a cluster is mapped back, the others step back
            ctx.globalAlpha = base * (st.hl && c.type !== st.hl.type ? 1 - 0.6 * st.hl.a : 1);
            const d = dots[c.type];
            ctx.drawImage(d.cv, x * dpr - d.h * sz, y * dpr - d.h * sz, 2 * d.h * sz, 2 * d.h * sz);
          }
          ctx.restore();
        }

        // the highlighted cluster, ringed in the latent space
        if (st.hl && st.hl.a > 0.002) {
          const rg = RING[st.hl.type];
          ctx.lineWidth = 1.4;
          ctx.strokeStyle = rgba(blue, 0.9 * st.hl.a);
          ctx.beginPath();
          ctx.ellipse(cx + rg.x * R, cy + (MAPY + rg.y) * R, rg.rx * R, rg.ry * R, rg.a, 0, TAU);
          ctx.stroke();
        }
        ctx.restore();
      },
    };
  }

  return {
    sketches: [makeStack],
    readPalette,
    clamp,
    TYPES,
    TYPE_COL,
  };
})();

export default LMIB;
