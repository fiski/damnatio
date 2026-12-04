// Animated threshold pixel sorter.
//
// Pixels whose sort key (brightness / hue / saturation) falls inside a
// [lo, hi] band form contiguous "spans" along straight lines at the chosen
// angle (90 is columns, 0 is rows); each span gets sorted by key. Moving the
// band over time makes the sort breathe. "Bake" keeps the current result as
// the new source so further passes stack on top of it.
//
// Drawn areas (brush, lasso, rectangle, ellipse) form a mask: when any area
// exists, only pixels inside it (or outside it, when inverted) can join a span.
//
// Lines can also follow a p5 noise() flow field instead of running straight, or
// squiggle: a layered sine wave (plus noise) bends every line the same way, so the
// lines stay parallel and still never overlap. The wave drifts while playing.
// and spans can be broken up further at edges (Sobel) or at random lengths.
// The source can be a live camera (p5 createCapture), and saveGif() records the drift.
//
// Keyframes snapshot most settings. With two or more, playback eases from key to key
// in a loop instead of the sine drift: numbers glide, switches flip halfway between keys.
//
// Spans can be ordered by a different key than the one that picks them (Order by),
// flipped per span (alternate or random), and each colour channel can sort along
// its own angle (Split). An area can carry its own angle, overriding the global one.
//
// A gradient (like a graduated filter) shifts every sort key by Shift on the side where
// it starts, fading to nothing where it ends, so the sort thins out or grows across the
// picture instead of stopping at a hard edge. A radial gradient does the same inside a
// circle with a soft edge. Both can be on at once and add up; their position, Shift and
// fade can be keyframed.

const MAX_W = 1000, MAX_H = 800;      // downscale big images to keep it realtime
const MODES = ['brightness', 'hue', 'saturation', 'red', 'green', 'blue'];
const GIF_FPS = 15, GIF_SECONDS = 4;
// Canvas area colors. Defaults match the stylesheet; applyPalette() retints them per image.
const AREA = {
  color: '#eaa45e', faint: 'rgba(234, 164, 94, .55)',
  light: '#f0e7db', lightFaint: 'rgba(240, 231, 219, .9)',
  tint: 0x305ea4ea, edge: 0xff5ea4ea,                // color as little-endian ABGR
};
const UNDO_LIMIT = 30;
const TOOL_HINTS = {
  band: 'Click on the picture and move your mouse. Sideways is low. Up and down is high. Take your time.',
  move: 'Grab a shape and move it. The little squares on the corners make it bigger or smaller. The Delete key makes it go away. Bye bye shape.',
  brush: 'Paint like in kindergarten. Only the painted part gets sorted. If you paint nothing, everything gets sorted. Simple.',
  lasso: 'Draw around something, like tracing your hand. Let go and it closes by itself. Magic! Hold Alt to cut a hole instead. Alt is a key. Look for it.',
  rect: 'Drag to make a rectangle. A rectangle is a box shape. Pull the edges to change it. Hold Shift for a square, which is a box with equal sides. Alt cuts a hole. Delete makes it go away.',
  ellipse: 'Drag to make an ellipse. That is a fancy word for a squished circle. Hold Shift for a real circle. Alt cuts a hole. Delete makes it go away.',
  erase: 'This is the eraser. It erases. That is what erasers do.',
  grad: 'Drag across the picture. Where you start, every pixel gets pushed up or down by Shift. Where you let go, nothing happens. In between it fades, like a sunset. Drag the dots to change it, or the middle to move it. Shift key keeps it straight.',
  radial: 'Drag out from the middle, like a ripple in a puddle. Inside the circle every pixel gets pushed up or down by Shift. Outside, nothing. Fade says how soft the edge is. Drag the middle to move it, or the ring to make it bigger. Invert turns it inside out, like a sock.',
};

let W, H;
let srcImg;
let srcPx;          // Uint32Array: pixels being sorted (RGBA packed); baked passes land here
let origPx;         // Uint32Array: the image as loaded, for compare and reset
let baked = 0;      // how many passes have been baked into srcPx
let paths = null;   // pixel indices along each sort line at the current angle
let outPx;          // Uint32Array: working buffer for the sorted frame
let keys;           // Uint8Array: sort key (0-255) per pixel; picks which pixels join a span
let okeys;          // Uint8Array: order key per pixel; spans are sorted by it (same array as keys unless Order by differs)
let pathCache = new Map();   // path key -> lines, for every angle in use (split channels, area angles)
let chanPx;         // Uint32Array: one channel's sort while splitting
let groups = [{ angle: null, gate: null }];   // sort groups: pixels that share an angle (null = global)
let imageVersion = 0;
let lastSignature = '';
let lastSortMs = 0;
const counts = new Uint32Array(256);

// Areas: a list of shapes, drawn onto maskCanvas; its alpha becomes `mask`.
let shapes = [], selected = null, hoverHit = null;
let maskCanvas, maskCtx;
let mask;           // Uint8Array: 1 where an area is drawn
let gate = null;    // Uint8Array: 1 where sorting is allowed, or null for everywhere
let maskCount = 0, maskVersion = 0, maskDirty = false;
let overlay, overlayCtx, overlayImg, overlayDirty = false;
let drag = null;    // in-progress gesture
let hover = null;   // pointer position in image pixels, for the brush ring
let undoStack = [];

// Span breaks: 1 where a new span must start (edges or random lengths), or null for none.
let brk = null, brkKey = '';
let edgeMag = null, edgeVersion = -1;   // Uint8Array: Sobel edge strength per pixel

// Gradients: Int16Array added to the sort key per pixel, or null when there is no gradient.
let shift = null, shiftSig = '';

let cam = null, camReady = false, camTime = -1, camTimer = 0;
let recording = false;

// Keyframes: snapshots of the settings below, played in a loop.
const KEY_NUM = ['lo', 'hi', 'angle', 'curl', 'scale', 'edge', 'length', 'amp', 'waves', 'wnoise', 'speed', 'split', 'gamt', 'gx1', 'gy1', 'gx2', 'gy2', 'ramt', 'rx1', 'ry1', 'rx2', 'ry2', 'rfeather'];   // eased between keys
const KEY_SET = ['mode', 'reverse', 'path', 'breaks', 'seed', 'sortBy', 'spanDir', 'rinvert'];       // switch halfway
const MAX_KEYS = 16;
const KEY_STORE = 'pixel-sorter-keys';
let keyframes = [], curKey = -1;
let destroying = false, decayT = 0, hitAcc = 0;   // Destroy: automated decay baked into the source
let repenting = false, healT = 0, healTarget = null;   // Repentance: heal back toward the original, scarred

const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const state = {
  angle: 90, reverse: false, mode: 0,
  sortBy: -1, spanDir: 'same', split: 0,           // order key (-1 = same as mode), per span flips, channel split in degrees
  paused: !!reducedMotion, auto: true, showOriginal: false,
  t: 0, lo: 60, hi: 160,
  path: 'straight', curl: 40, scale: 160, seed: 1,
  amp: 40, waves: 3, wnoise: 20, speed: 20, phase: 0,   // wave lines; phase drifts at speed while playing
  breaks: 'none', edge: 50, length: 60,
  tool: 'band', brush: 40, invert: false, showMask: true,
  step: 2,                                           // seconds from one key to the next
  rate: 30,                                          // Destroy and Repentance speed; 30 is the base pace
  grad: false, gamt: 80,                             // gradient on, and how far it shifts keys at its start
  gx1: 500, gy1: 200, gx2: 500, gy2: 600,            // gradient start (full shift) and end (none), in thousandths of the image
  rgrad: false, ramt: 80, rfeather: 50,              // radial gradient on, its shift, and how much of it fades (percent)
  rinvert: false,                                    // radial shifts outside the circle instead of inside
  rx1: 500, ry1: 500, rx2: 700, ry2: 500,            // radial centre and a point on its outer ring, in thousandths
  ascii: false, cell: 8, strokes: 50,                // draw the frame as text cells; cell width in pixels; how readily edges become strokes
};

const $ = id => document.getElementById(id);

function setup() {
  pixelDensity(1);
  const c = createCanvas(10, 10);
  c.parent('stage');
  overlay = document.createElement('canvas');
  overlay.id = 'overlay';
  overlay.setAttribute('aria-hidden', 'true');
  $('stage').appendChild(overlay);
  overlayCtx = overlay.getContext('2d');
  buildSamplePicker();
  bindUI();
  loadKeys();
  syncUI();
  document.fonts?.ready.then(() => { lastSignature = ''; if (srcPx) redraw(); });   // text cells drawn before the font arrived
  noLoop();                                          // start the loop once an image is in
  loadSample(0);
}

// ---------- image loading ----------

// Load with a plain <img> instead of p5's loadImage: p5 fetch()es the URL, which
// browsers refuse for file:// pages. Data and blob URLs never taint the canvas.
// Only the most recent request wins, so a slow load can't replace a newer pick.
let loadToken = 0;
function loadNative(url, onOk, onErr) {
  const el = new Image(), token = ++loadToken;
  el.onload = () => { if (token === loadToken) onOk(el); };
  el.onerror = () => { if (token === loadToken) onErr(); };
  el.src = url;
}

// Throws (before changing anything) if the browser won't let us read the pixels.
function useImage(el) {
  const s = Math.min(1, MAX_W / el.naturalWidth, MAX_H / el.naturalHeight);
  const w = Math.round(el.naturalWidth * s), h = Math.round(el.naturalHeight * s);
  const img = createImage(w, h);
  img.drawingContext.drawImage(el, 0, 0, w, h);
  img.loadPixels();
  stopCamera();
  adoptImage(img);
}

// Make a loaded p5.Image the source: size the canvas and buffers to it and start over.
function adoptImage(img) {
  W = img.width; H = img.height;
  resizeCanvas(W, H, true);                         // true: no synchronous redraw with the old buffers
  srcPx = new Uint32Array(img.pixels.slice().buffer);
  origPx = srcPx.slice();
  baked = 0; decayT = 0;
  repenting = false; healTarget = null;
  outPx = new Uint32Array(W * H);
  srcImg = img;
  imageVersion++;
  computeKeys();
  initMask();
  applyPalette();
  syncUI();
  loop();
}

// ---------- camera ----------

// Draw a video frame into img, mirrored like a selfie view, and read its pixels.
function grabFrame(img, video) {
  const ctx = img.drawingContext;
  ctx.save();
  ctx.setTransform(-1, 0, 0, 1, img.width, 0);
  ctx.drawImage(video, 0, 0, img.width, img.height);
  ctx.restore();
  img.loadPixels();
}

function startCamera() {
  let c;
  try {
    c = createCapture({ video: { width: { ideal: 960 }, height: { ideal: 720 } }, audio: false }, () => {
      const v = c.elt;
      if (cam !== c) { v.srcObject?.getTracks().forEach(t => t.stop()); return; }   // stopped while starting
      clearTimeout(camTimer);
      const s = Math.min(1, MAX_W / v.videoWidth, MAX_H / v.videoHeight);
      const img = createImage(Math.round(v.videoWidth * s), Math.round(v.videoHeight * s));
      grabFrame(img, v);
      camReady = true; camTime = v.currentTime;
      adoptImage(img);
      $('source').textContent = 'Camera';
      markSample(-1);
    });
  } catch {
    $('source').textContent = "This browser can't open a camera here. The page needs https or localhost.";
    return;
  }
  c.hide();
  loadToken++;                                       // a pending image load must not replace the camera
  cam = c; camReady = false;
  $('source').textContent = 'Starting the camera. Allow access if the browser asks.';
  camTimer = setTimeout(() => {
    if (cam === c && !camReady) $('source').textContent = "Still waiting for the camera. Check this site's camera permission, or stop the camera.";
  }, 8000);
  syncUI();
}

// Stop the camera; the last frame stays as the image.
function stopCamera() {
  if (!cam) return;
  clearTimeout(camTimer);
  cam.elt.srcObject?.getTracks().forEach(t => t.stop());
  cam.remove();
  const wasLive = camReady;
  cam = null; camReady = false;
  if (wasLive) $('source').textContent = 'Camera still';
  syncUI();
}

// Pull the newest camera frame into the source buffers, if there is one.
function updateCamera() {
  const v = cam.elt;
  if (v.readyState < 2 || v.currentTime === camTime) return;
  camTime = v.currentTime;
  grabFrame(srcImg, v);
  srcPx.set(new Uint32Array(srcImg.pixels.buffer));
  origPx.set(srcPx);
  computeKeys();
  imageVersion++;
}

// Retint the control panels from the image: the panels takes the average color
// (kept dark for legibility), the accent takes the saturation-weighted mean hue.
function applyPalette() {
  const step = Math.max(1, Math.floor(srcPx.length / 40000));
  let r = 0, g = 0, b = 0, n = 0, hx = 0, hy = 0, sw = 0;
  for (let i = 0; i < srcPx.length; i += step) {
    const p = srcPx[i];
    const pr = p & 255, pg = (p >>> 8) & 255, pb = (p >>> 16) & 255;
    r += pr; g += pg; b += pb; n++;
    const [h, sat, l] = rgbToHsl(pr, pg, pb);
    const w = sat * (1 - Math.abs(2 * l - 1));         // chroma: vivid pixels count most
    hx += Math.cos(h * 2 * Math.PI) * w; hy += Math.sin(h * 2 * Math.PI) * w; sw += w;
  }
  const [h, s, l] = rgbToHsl(r / n, g / n, b / n);
  const vivid = sw / n > 0.02;
  const ah = vivid ? ((Math.atan2(hy, hx) / (2 * Math.PI)) + 1) % 1 : h;
  const as = vivid ? Math.min(0.85, Math.max(0.5, Math.hypot(hx, hy) / sw + 0.25)) : Math.min(s, 0.15);
  const deg = x => (x * 360).toFixed(0), pct = x => (x * 100).toFixed(0) + '%';
  const tint = Math.min(s, 0.45);
  const vars = {
    '--panel': `hsl(${deg(h)} ${pct(tint)} ${pct(0.08 + l * 0.08)})`,
    '--line': `hsl(${deg(h)} ${pct(tint * 0.8)} ${pct(0.2 + l * 0.08)})`,
    '--muted': `hsl(${deg(h)} ${pct(Math.min(s, 0.25))} 66%)`,
    '--fg': `hsl(${deg(h)} ${pct(Math.min(s, 0.3))} 92%)`,
    '--accent': `hsl(${deg(ah)} ${pct(as)} 64%)`,
    '--accent-ink': `hsl(${deg(ah)} ${pct(as * 0.6)} 10%)`,
  };
  const panel = document.querySelector('.panels');
  for (const k in vars) panel.style.setProperty(k, vars[k]);

  const [ar, ag, ab] = hslToRgb(ah, as, 0.64);
  const [lr, lg, lb] = hslToRgb(h, Math.min(s, 0.3), 0.92);
  const abgr = a => ((a << 24) | (ab << 16) | (ag << 8) | ar) >>> 0;
  Object.assign(AREA, {
    color: `rgb(${ar}, ${ag}, ${ab})`, faint: `rgba(${ar}, ${ag}, ${ab}, .55)`,
    light: `rgb(${lr}, ${lg}, ${lb})`, lightFaint: `rgba(${lr}, ${lg}, ${lb}, .9)`,
    tint: abgr(0x30), edge: abgr(0xff),
  });
  maskDirty = true; overlayDirty = true;
}

function hslToRgb(h, s, l) {
  const f = n => {
    const k = (n + h * 12) % 12, a = s * Math.min(l, 1 - l);
    return Math.round(255 * (l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  };
  return [f(0), f(8), f(4)];
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function loadSample(i) {
  const list = window.SAMPLES || [];
  const sample = list[i];
  if (!sample) return;
  // the first sample is embedded so it loads from file:// too
  const url = i === 0 && window.SAMPLE_IMAGE ? window.SAMPLE_IMAGE : sample.file;
  loadNative(url, el => {
    try { useImage(el); }
    catch {
      $('source').textContent = "This sample can't be read when the page is opened from disk. Use the live site or a local server.";
      return;
    }
    $('source').innerHTML = 'Sample: ' + sample.title;
    markSample(i);
  }, () => {
    $('source').textContent = `Couldn't load ${sample.file}. Check the file name in samples/list.js.`;
  });
}

function markSample(i) {
  document.querySelectorAll('#samples button').forEach((b, k) => b.setAttribute('aria-pressed', k === i));
}

function buildSamplePicker() {
  const list = window.SAMPLES || [];
  const box = $('samples');
  box.hidden = list.length < 2;
  list.forEach((sample, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.setAttribute('aria-pressed', 'false');
    const label = document.createElement('span');
    label.innerHTML = sample.title;
    b.title = b.ariaLabel = label.textContent;
    const img = document.createElement('img');
    img.src = sample.file; img.alt = ''; img.loading = 'lazy';
    b.appendChild(img);
    b.addEventListener('click', () => loadSample(i));
    box.appendChild(b);
  });
}

function loadFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  const url = URL.createObjectURL(file);
  loadNative(url, el => {
    useImage(el);
    URL.revokeObjectURL(url);
    $('source').textContent = file.name;
    markSample(-1);
  }, () => {
    URL.revokeObjectURL(url);
    $('source').textContent = `Couldn't read ${file.name}. Try a PNG, JPEG or WebP.`;
  });
}

function computeKeys() {
  const N = W * H;
  if (!keys || keys.length !== N) keys = new Uint8Array(N);
  fillKeys(keys, MODES[state.mode]);
  if (state.sortBy < 0 || state.sortBy === state.mode) okeys = keys;
  else {
    if (!okeys || okeys === keys || okeys.length !== N) okeys = new Uint8Array(N);
    fillKeys(okeys, MODES[state.sortBy]);
  }
  lastSignature = '';
}

function fillKeys(keys, mode) {
  const p = srcImg.pixels;
  for (let i = 0, j = 0; i < keys.length; i++, j += 4) {
    const r = p[j], g = p[j + 1], b = p[j + 2];
    if (mode === 'brightness') {
      keys[i] = (r * 299 + g * 587 + b * 114) / 1000;
    } else if (mode === 'red') {
      keys[i] = r;
    } else if (mode === 'green') {
      keys[i] = g;
    } else if (mode === 'blue') {
      keys[i] = b;
    } else {
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
      if (mode === 'saturation') {
        keys[i] = mx === 0 ? 0 : (d * 255) / mx;
      } else { // hue
        let h = 0;
        if (d) {
          if (mx === r) h = ((g - b) / d + 6) % 6;
          else if (mx === g) h = (b - r) / d + 2;
          else h = (r - g) / d + 4;
        }
        keys[i] = (h / 6) * 255;
      }
    }
  }
}

// ---------- areas (mask) ----------
//
// Areas are kept as an ordered list of shapes so rectangles and ellipses stay
// editable. The list is redrawn into maskCanvas whenever it changes, and the
// canvas alpha becomes `mask`. Erase strokes and Alt shapes cut (destination-out).
//   { type: 'rect' | 'ellipse', x1, y1, x2, y2, sub }
//   { type: 'lasso', pts, sub }
//   { type: 'stroke', pts, size, sub }

function initMask() {
  maskCanvas = document.createElement('canvas');
  maskCanvas.width = W; maskCanvas.height = H;
  maskCtx = maskCanvas.getContext('2d', { willReadFrequently: true });
  overlay.width = W; overlay.height = H;
  overlayImg = overlayCtx.createImageData(W, H);
  mask = new Uint8Array(W * H);
  gate = null; maskCount = 0; groups = [{ angle: null, gate: null }];
  shapes = []; undoStack = []; drag = null; selected = null; hoverHit = null;
  maskDirty = true;
}

const isBox = s => s.type === 'rect' || s.type === 'ellipse';
const norm = s => ({ x1: Math.min(s.x1, s.x2), y1: Math.min(s.y1, s.y2), x2: Math.max(s.x1, s.x2), y2: Math.max(s.y1, s.y2) });

function tracePath(ctx, s) {
  ctx.beginPath();
  if (isBox(s)) {
    const b = norm(s), w = b.x2 - b.x1, h = b.y2 - b.y1;
    if (s.type === 'rect') ctx.rect(b.x1, b.y1, w, h);
    else ctx.ellipse(b.x1 + w / 2, b.y1 + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
  } else {
    s.pts.forEach((p, k) => (k ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
    if (s.type === 'lasso') ctx.closePath();
  }
}

function paintShape(ctx, s) {
  ctx.globalCompositeOperation = s.sub ? 'destination-out' : 'source-over';
  if (s.type === 'stroke' && s.pts.length === 1) {
    ctx.beginPath(); ctx.arc(s.pts[0].x, s.pts[0].y, s.size / 2, 0, Math.PI * 2); ctx.fill();
  } else if (s.type === 'stroke') {
    ctx.lineWidth = s.size;
    tracePath(ctx, s); ctx.stroke();
  } else {
    tracePath(ctx, s); ctx.fill();
  }
}

function renderMask() {
  maskCtx.save();
  maskCtx.clearRect(0, 0, W, H);
  maskCtx.fillStyle = maskCtx.strokeStyle = '#000';  // only alpha is read back
  maskCtx.lineCap = maskCtx.lineJoin = 'round';
  for (const s of shapes) paintShape(maskCtx, s);
  maskCtx.restore();
}

// Read the drawn shapes back into the mask, then refresh the sort gate and overlay.
function rebuildMask() {
  renderMask();
  const d = maskCtx.getImageData(0, 0, W, H).data;
  let n = 0;
  for (let i = 0, j = 3; i < mask.length; i++, j += 4) {
    const m = d[j] >= 128 ? 1 : 0;
    mask[i] = m; n += m;
  }
  maskCount = n;
  rebuildGate();
}

function rebuildGate() {
  if (!maskCount) gate = null;
  else {
    if (!gate || gate.length !== mask.length) gate = new Uint8Array(mask.length);
    const inv = state.invert ? 1 : 0;
    for (let i = 0; i < mask.length; i++) gate[i] = mask[i] ^ inv;
  }
  buildGroups();
  buildOverlayBase();
  maskVersion++;
  overlayDirty = true;
}

// Split the sorting region by angle. Areas with their own angle take the pixels they
// cover; where areas overlap the topmost one wins, and an area without its own angle
// hands its pixels back to the global angle. Inverted areas sort outside, so they
// ignore area angles.
function buildGroups() {
  const first = shapes.findIndex(s => !s.sub && s.angle != null);
  if (!gate || state.invert || first < 0) { groups = [{ angle: null, gate }]; return; }
  const N = W * H, label = new Int16Array(N).fill(-1), angles = [];
  maskCtx.save();
  maskCtx.fillStyle = maskCtx.strokeStyle = '#000';
  maskCtx.lineCap = maskCtx.lineJoin = 'round';
  for (let k = first; k < shapes.length; k++) {
    const s = shapes[k];
    if (s.sub) continue;
    maskCtx.clearRect(0, 0, W, H);
    paintShape(maskCtx, s);
    const d = maskCtx.getImageData(0, 0, W, H).data;
    let g = -1;
    if (s.angle != null) { g = angles.indexOf(s.angle); if (g < 0) g = angles.push(s.angle) - 1; }
    for (let i = 0, j = 3; i < N; i++, j += 4) if (d[j] >= 128) label[i] = g;
  }
  maskCtx.restore();
  const gates = [null, ...angles].map(() => new Uint8Array(N)), used = gates.map(() => false);
  for (let i = 0; i < N; i++) if (gate[i]) { const g = label[i] + 1; gates[g][i] = 1; used[g] = true; }
  groups = [null, ...angles].map((angle, g) => ({ angle, gate: gates[g] })).filter((_, g) => used[g]);
}

// Overlay: a faint tint over the region that sorts, plus a solid outline on area edges.
function buildOverlayBase() {
  const o = new Uint32Array(overlayImg.data.buffer);
  o.fill(0);
  if (!maskCount) return;
  const TINT = AREA.tint, EDGE = AREA.edge;
  for (let y = 0, i = 0; y < H; y++) {
    for (let x = 0; x < W; x++, i++) {
      const m = mask[i];
      const edge =
        (x > 0 && mask[i - 1] !== m) || (x < W - 1 && mask[i + 1] !== m) ||
        (y > 0 && mask[i - W] !== m) || (y < H - 1 && mask[i + W] !== m);
      if (edge) o[i] = EDGE;
      else if (gate[i]) o[i] = TINT;
    }
  }
}

// Screen pixels to image pixels, so handles and lines keep a steady on-screen size.
function screenScale() {
  const shown = overlay.getBoundingClientRect().width;
  return shown ? W / shown : 1;
}

// Tools where existing areas can be selected, moved and resized.
const editTool = () => state.tool === 'move' || state.tool === 'lasso' || state.tool === 'rect' || state.tool === 'ellipse';

// Bounding box of any shape. Brush strokes are padded by half their width.
function bbox(s) {
  if (isBox(s)) return norm(s);
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const p of s.pts) {
    if (p.x < x1) x1 = p.x; if (p.x > x2) x2 = p.x;
    if (p.y < y1) y1 = p.y; if (p.y > y2) y2 = p.y;
  }
  const pad = s.type === 'stroke' ? s.size / 2 : 0;
  return { x1: x1 - pad, y1: y1 - pad, x2: x2 + pad, y2: y2 + pad };
}

// The 8 resize handles around a shape: corners and edge midpoints of its bounding box.
function handlesOf(s) {
  const b = bbox(s), cx = (b.x1 + b.x2) / 2, cy = (b.y1 + b.y2) / 2;
  return [
    { x: b.x1, y: b.y1, e: 'lt' }, { x: cx, y: b.y1, e: 't' }, { x: b.x2, y: b.y1, e: 'rt' },
    { x: b.x2, y: cy, e: 'r' }, { x: b.x2, y: b.y2, e: 'rb' }, { x: cx, y: b.y2, e: 'b' },
    { x: b.x1, y: b.y2, e: 'lb' }, { x: b.x1, y: cy, e: 'l' },
  ];
}

// Grab distance per axis; shrinks on small shapes so their middle can still be grabbed to move.
function grabTol(s, tol) {
  const b = bbox(s);
  return { tx: Math.max(2, Math.min(tol, (b.x2 - b.x1) / 4)), ty: Math.max(2, Math.min(tol, (b.y2 - b.y1) / 4)) };
}

// Which edges of a rectangle or ellipse the point is on, as a string of l/r/t/b, or ''.
function edgeHit(s, p, tol) {
  const b = norm(s), { tx, ty } = grabTol(s, tol);
  if (s.type === 'rect') {
    if (p.x < b.x1 - tx || p.x > b.x2 + tx || p.y < b.y1 - ty || p.y > b.y2 + ty) return '';
    const dl = Math.abs(p.x - b.x1), dr = Math.abs(p.x - b.x2), dt = Math.abs(p.y - b.y1), db = Math.abs(p.y - b.y2);
    let e = '';
    if (Math.min(dl, dr) < tx) e += dl <= dr ? 'l' : 'r';
    if (Math.min(dt, db) < ty) e += dt <= db ? 't' : 'b';
    return e;
  }
  tol = Math.min(tx, ty);
  const rx = (b.x2 - b.x1) / 2, ry = (b.y2 - b.y1) / 2;
  if (rx < 1 || ry < 1) return '';
  const dx = p.x - (b.x1 + rx), dy = p.y - (b.y1 + ry);
  const d = Math.hypot(dx / rx, dy / ry);
  if (!d || Math.abs(1 - 1 / d) * Math.hypot(dx, dy) > tol) return '';
  // grab the side(s) of the bounding box the pointer faces
  const ux = dx / rx / d, uy = dy / ry / d;
  return (ux < -0.38 ? 'l' : ux > 0.38 ? 'r' : '') + (uy < -0.38 ? 't' : uy > 0.38 ? 'b' : '');
}

function distToSegment(p, a, b) {
  const vx = b.x - a.x, vy = b.y - a.y, len2 = vx * vx + vy * vy;
  const t = len2 ? Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.y - a.y) * vy) / len2)) : 0;
  return Math.hypot(p.x - a.x - t * vx, p.y - a.y - t * vy);
}

function insideShape(s, p) {
  if (s.type === 'stroke') {
    const r = s.size / 2, pts = s.pts;
    if (pts.length === 1) return Math.hypot(p.x - pts[0].x, p.y - pts[0].y) <= r;
    for (let k = 1; k < pts.length; k++) if (distToSegment(p, pts[k - 1], pts[k]) <= r) return true;
    return false;
  }
  if (s.type === 'lasso') {                          // even-odd ray cast, like the canvas fill
    let inside = false;
    for (let k = 0, j = s.pts.length - 1; k < s.pts.length; j = k++) {
      const a = s.pts[k], b = s.pts[j];
      if ((a.y > p.y) !== (b.y > p.y) && p.x < ((b.x - a.x) * (p.y - a.y)) / (b.y - a.y) + a.x) inside = !inside;
    }
    return inside;
  }
  const b = norm(s);
  if (s.type === 'rect') return p.x >= b.x1 && p.x <= b.x2 && p.y >= b.y1 && p.y <= b.y2;
  const rx = (b.x2 - b.x1) / 2, ry = (b.y2 - b.y1) / 2;
  return rx > 0 && ry > 0 && ((p.x - b.x1 - rx) / rx) ** 2 + ((p.y - b.y1 - ry) / ry) ** 2 <= 1;
}

// Topmost area under p. Areas that add come before cut-outs, since a cut-out shows as empty.
function topShapeAt(p) {
  for (const cut of [false, true]) {
    for (let k = shapes.length - 1; k >= 0; k--) if (shapes[k].sub === cut && insideShape(shapes[k], p)) return shapes[k];
  }
  return null;
}

// What a press at p would grab: a handle or edge (resize), or a body (move).
// In the Move tool any area's body can be grabbed; in the drawing tools only the selected one,
// so dragging elsewhere still draws.
function hitTest(p) {
  const tol = 8 * screenScale();
  if (selected) {
    const { tx, ty } = grabTol(selected, tol);
    for (const h of handlesOf(selected)) if (Math.abs(p.x - h.x) < tx && Math.abs(p.y - h.y) < ty) return { s: selected, edges: h.e };
  }
  const boxes = shapes.filter(isBox);
  if (selected && isBox(selected)) { boxes.splice(boxes.indexOf(selected), 1); boxes.push(selected); }
  for (let k = boxes.length - 1; k >= 0; k--) {
    const e = edgeHit(boxes[k], p, tol);
    if (e) return { s: boxes[k], edges: e };
  }
  if (selected) {
    const b = bbox(selected);
    const inSel = isBox(selected) ? insideShape(selected, p) : p.x >= b.x1 && p.x <= b.x2 && p.y >= b.y1 && p.y <= b.y2;
    if (inSel) return { s: selected, edges: 'move' };
  }
  if (state.tool === 'move') {
    const s = topShapeAt(p);
    if (s) return { s, edges: 'move' };
  }
  return null;
}

const CURSORS = { l: 'ew-resize', r: 'ew-resize', t: 'ns-resize', b: 'ns-resize', lt: 'nwse-resize', rb: 'nwse-resize', rt: 'nesw-resize', lb: 'nesw-resize', move: 'move', p1: 'grab', p2: 'grab', ring: 'grab' };

function updateCursor() {
  const canvas = document.querySelector('#stage canvas');
  if (!canvas) return;
  let c = state.tool === 'move' ? 'default' : 'crosshair';
  if (state.tool === 'brush' || state.tool === 'erase') c = 'none';
  else if (drag?.kind === 'edit') c = CURSORS[drag.edges];
  else if (drag?.kind === 'grad') c = drag.edges === 'move' ? 'move' : 'grabbing';
  else if (hoverHit) c = CURSORS[hoverHit.edges];
  canvas.style.cursor = c;
}

function renderOverlay() {
  overlayCtx.clearRect(0, 0, W, H);
  if (state.showOriginal) return;
  // hidden areas still show while a drag is in progress, so you can see what you draw
  const show = state.showMask || !!drag;
  if (maskCount && show) overlayCtx.putImageData(overlayImg, 0, 0);

  const px = screenScale();
  const ctx = overlayCtx;
  ctx.save();
  ctx.lineCap = ctx.lineJoin = 'round';

  // in the edit tools, outline every rectangle, ellipse and lasso so they can be found
  if (show && editTool()) {
    for (const s of shapes) {
      if (s.type === 'stroke') continue;
      const hot = s === selected || s === hoverHit?.s || s === drag?.s;
      ctx.setLineDash(s.sub ? [4 * px, 3 * px] : []);
      ctx.lineWidth = (hot ? 2 : 1) * px;
      ctx.strokeStyle = s.sub ? AREA.lightFaint : hot ? AREA.color : AREA.faint;
      tracePath(ctx, s); ctx.stroke();
    }
    // brush strokes and lassos show their bounding box while hovered or selected
    for (const s of [hoverHit?.s, selected]) {
      if (!s || isBox(s)) continue;
      const b = bbox(s);
      ctx.setLineDash([4 * px, 3 * px]);
      ctx.lineWidth = 1 * px; ctx.strokeStyle = AREA.light;
      ctx.strokeRect(b.x1, b.y1, b.x2 - b.x1, b.y2 - b.y1);
    }
    ctx.setLineDash([]);
    // areas with their own angle show it as a short line through their middle
    for (const s of shapes) {
      if (s.sub || s.angle == null) continue;
      const b = bbox(s), cx = (b.x1 + b.x2) / 2, cy = (b.y1 + b.y2) / 2, a = s.angle * Math.PI / 180, l = 14 * px;
      const dx = Math.cos(a) * l, dy = Math.sin(a) * l;
      ctx.lineWidth = 4 * px; ctx.strokeStyle = 'rgba(13, 10, 8, .7)';
      ctx.beginPath(); ctx.moveTo(cx - dx, cy - dy); ctx.lineTo(cx + dx, cy + dy); ctx.stroke();
      ctx.lineWidth = 2 * px; ctx.strokeStyle = s === selected ? AREA.color : AREA.light;
      ctx.stroke();
    }
    if (selected) {
      const r = 4 * px;
      for (const h of handlesOf(selected)) {
        ctx.fillStyle = hoverHit?.s === selected && hoverHit.edges === h.e ? AREA.color : AREA.light;
        ctx.strokeStyle = 'rgba(13, 10, 8, .85)'; ctx.lineWidth = 1.5 * px;
        ctx.fillRect(h.x - r, h.y - r, 2 * r, 2 * r); ctx.strokeRect(h.x - r, h.y - r, 2 * r, 2 * r);
      }
    }
  }

  if (show && isGradTool(state.tool) && state[GRADS[state.tool].on]) drawGrad(ctx, px, state.tool);

  // lasso in progress: dashed outline that previews the closing edge
  if (drag?.kind === 'new' && drag.s.type === 'lasso' && drag.s.pts.length > 1) {
    ctx.lineWidth = 1.5 * px;
    ctx.setLineDash([5 * px, 4 * px]);
    ctx.strokeStyle = drag.s.sub ? AREA.light : AREA.color;
    tracePath(ctx, drag.s); ctx.stroke();
    ctx.setLineDash([]);
  }

  if (hover && (state.tool === 'brush' || state.tool === 'erase')) {
    const r = state.brush / 2;
    ctx.beginPath(); ctx.arc(hover.x, hover.y, r, 0, Math.PI * 2);
    ctx.lineWidth = 3 * px; ctx.strokeStyle = 'rgba(13, 10, 8, .7)'; ctx.stroke();
    ctx.lineWidth = 1.5 * px; ctx.strokeStyle = state.tool === 'erase' ? AREA.light : AREA.color; ctx.stroke();
  }
  ctx.restore();
  syncAreaUI();
}

// Draw the gradient of `kind` with the dots that change it and its Shift.
// Linear: start, middle and end lines. Radial: inner ring (full shift) and outer ring (none).
function drawGrad(ctx, px, kind) {
  const g = gradPx(kind), f = GRADS[kind];
  const hot = e => (drag?.kind === 'grad' && drag.grad === kind ? drag.edges : hoverHit?.edges) === e;
  const under = (w, dash, color) => {
    ctx.setLineDash([]); ctx.lineWidth = (w + 2) * px; ctx.strokeStyle = 'rgba(13, 10, 8, .55)'; ctx.stroke();
    ctx.setLineDash(dash.map(d => d * px)); ctx.lineWidth = w * px; ctx.strokeStyle = color; ctx.stroke();
  };
  const dot = (x, y, r, fill) => {
    ctx.setLineDash([]);
    ctx.beginPath(); ctx.arc(x, y, r * px, 0, Math.PI * 2);
    ctx.fillStyle = fill; ctx.fill();
    ctx.lineWidth = 1.5 * px; ctx.strokeStyle = 'rgba(13, 10, 8, .85)'; ctx.stroke();
  };
  let lx, ly;
  if (kind === 'radial') {
    const r = Math.hypot(g.x2 - g.x1, g.y2 - g.y1), inner = r * (1 - state[f.feather] / 100);
    const ring = (rad, w, dash, color) => { ctx.beginPath(); ctx.arc(g.x1, g.y1, Math.max(0, rad), 0, Math.PI * 2); under(w, dash, color); };
    // the solid ring marks where the whole Shift starts, the dashed one where it runs out
    const inv = kind === 'radial' && state.rinvert;
    if (inv) {
      if (inner > 0.5) ring(inner, 1.5, [6, 4], AREA.light);
      ring(r, hot('ring') ? 3 : 2, [], AREA.color);
    } else {
      ring(r, hot('ring') ? 2.5 : 1.5, [6, 4], AREA.light);
      if (inner > 0.5) ring(inner, 2, [], AREA.color);
    }
    ctx.beginPath(); ctx.moveTo(g.x1, g.y1); ctx.lineTo(g.x2, g.y2); under(1, [2, 4], AREA.faint);
    dot(g.x1, g.y1, hot('move') ? 6 : 5, AREA.color);
    dot(g.x2, g.y2, hot('p2') ? 6 : 5, AREA.light);
    lx = g.x1; ly = g.y1;
  } else {
    const dx = g.x2 - g.x1, dy = g.y2 - g.y1, len = Math.hypot(dx, dy);
    const ux = len ? -dy / len : 1, uy = len ? dx / len : 0, L = W + H;
    const mx = (g.x1 + g.x2) / 2, my = (g.y1 + g.y2) / 2;
    const line = (x, y, w, color, dash) => {
      ctx.beginPath(); ctx.moveTo(x - ux * L, y - uy * L); ctx.lineTo(x + ux * L, y + uy * L); under(w, dash, color);
    };
    line(g.x1, g.y1, 2, AREA.color, []);
    line(mx, my, 1, AREA.faint, [2, 4]);
    line(g.x2, g.y2, 1.5, AREA.light, [6, 4]);
    dot(g.x1, g.y1, hot('p1') ? 6 : 5, AREA.color);
    dot(g.x2, g.y2, hot('p2') ? 6 : 5, AREA.light);
    dot(mx, my, hot('move') ? 4.5 : 3.5, hot('move') ? AREA.color : AREA.light);
    lx = g.x1; ly = g.y1;
  }
  ctx.setLineDash([]);
  const label = signed(state[f.amt]) + (kind === 'radial' && state.rinvert ? ' outside' : '');
  ctx.font = `600 ${12 * px}px system-ui, sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 3 * px; ctx.strokeStyle = 'rgba(13, 10, 8, .8)';
  ctx.strokeText(label, lx + 10 * px, ly - 10 * px);
  ctx.fillStyle = AREA.color; ctx.fillText(label, lx + 10 * px, ly - 10 * px);
}

// The selected area's own angle, shown while it can be edited.
function syncAreaUI() {
  const s = selected && !selected.sub && editTool() && !state.invert ? selected : null;
  $('areaRow').hidden = !s;
  if (!s) return;
  const own = s.angle != null, a = own ? s.angle : state.angle;
  $('areaOwn').checked = own;
  $('areaAngle').disabled = !own;
  $('areaAngle').value = a; $('areaAngleOut').textContent = a + '°';
}

let areaAngleEdit = false;   // one undo step per slider drag
function setAreaAngle(a) {
  if (!selected) return;
  if (!areaAngleEdit) { snapshot(); areaAngleEdit = true; }
  selected.angle = a == null ? undefined : ((Math.round(a) % 180) + 180) % 180;
  if (a == null) delete selected.angle;
  maskDirty = true; overlayDirty = true;
}

// Undo snapshots the whole shape list; shapes are small (points and boxes).
const gradState = () => Object.fromEntries(GRAD_FIELDS.map(k => [k, state[k]]));

function snapshot() {
  undoStack.push({ shapes: JSON.parse(JSON.stringify(shapes)), sel: selected ? shapes.indexOf(selected) : -1, grad: gradState() });
  if (undoStack.length > UNDO_LIMIT) undoStack.shift();
}

function undo() {
  if (!maskCtx || drag) return;
  const snap = undoStack.pop();
  if (!snap) return;
  shapes = snap.shapes;
  selected = shapes[snap.sel] || null;
  Object.assign(state, snap.grad);
  syncUI();
  hoverHit = null;
  maskDirty = true; overlayDirty = true;
}

function clearAreas() {
  if (!maskCtx || (!shapes.length && !state.grad && !state.rgrad)) return;
  snapshot();
  shapes = []; selected = null; hoverHit = null;
  state.grad = state.rgrad = false;
  maskDirty = true;
  syncUI();
}

function deleteSelected() {
  if (!selected) return;
  snapshot();
  shapes.splice(shapes.indexOf(selected), 1);
  selected = null; hoverHit = null;
  maskDirty = true;
}

function setBoxFromDrag(g) {
  let dx = g.cur.x - g.start.x, dy = g.cur.y - g.start.y;
  if (g.shift) {
    const m = Math.max(Math.abs(dx), Math.abs(dy));
    dx = Math.sign(dx || 1) * m; dy = Math.sign(dy || 1) * m;
  }
  Object.assign(g.s, { x1: g.start.x, y1: g.start.y, x2: g.start.x + dx, y2: g.start.y + dy });
}

// Fit a shape whose original state was `o` (box `ob`) into the new box `nb`.
// Points are scaled inside the box; brush width stays the same.
function fitShape(s, o, ob, nb) {
  if (isBox(s)) { Object.assign(s, nb); return; }
  const n = norm(nb), pad = s.type === 'stroke' ? s.size / 2 : 0;
  const axis = (a1, a2, b1, b2) => {
    const ow = a2 - a1 - 2 * pad, nw = Math.max(0, b2 - b1 - 2 * pad);
    return ow > 0 ? v => b1 + pad + (v - a1 - pad) * (nw / ow) : v => v + (b1 + b2 - a1 - a2) / 2;
  };
  const fx = axis(ob.x1, ob.x2, n.x1, n.x2), fy = axis(ob.y1, ob.y2, n.y1, n.y2);
  s.pts = o.pts.map(p => ({ x: fx(p.x), y: fy(p.y) }));
}

// ---------- gradients ----------
//
// Two kinds, which can both be on and add up:
// Linear runs from its start point (full Shift) to its end point (no shift). Past the start
// the whole Shift applies, past the end nothing does.
// Radial is a circle around point 1 reaching out to point 2: the whole Shift inside its
// inner ring, none outside its outer ring, fading in between. Fade sets how far in the
// inner ring sits (0 is a hard edge, 100 fades all the way from the centre). Inverted, it
// turns inside out: the whole Shift outside its outer ring and none inside its inner ring.
// Points are kept in thousandths of the image, so they survive a new picture.

const GRADS = {
  grad: { on: 'grad', amt: 'gamt', x1: 'gx1', y1: 'gy1', x2: 'gx2', y2: 'gy2' },
  radial: { on: 'rgrad', amt: 'ramt', x1: 'rx1', y1: 'ry1', x2: 'rx2', y2: 'ry2', feather: 'rfeather', invert: 'rinvert' },
};
const GRAD_FIELDS = Object.values(GRADS).flatMap(f => Object.values(f));
const isGradTool = t => Object.hasOwn(GRADS, t);
const signed = n => (n > 0 ? '+' : '') + n;

function gradPx(kind) {
  const f = GRADS[kind];
  return { x1: state[f.x1] * W / 1000, y1: state[f.y1] * H / 1000, x2: state[f.x2] * W / 1000, y2: state[f.y2] * H / 1000 };
}

function setGradPx(kind, a, b) {
  const f = GRADS[kind];
  state[f.x1] = a.x / W * 1000; state[f.y1] = a.y / H * 1000;
  state[f.x2] = b.x / W * 1000; state[f.y2] = b.y / H * 1000;
}

// What a press at p grabs: an end dot, the ring of a radial (to resize), or the middle (to move it all).
function gradHit(kind, p) {
  if (!state[GRADS[kind].on]) return null;
  const g = gradPx(kind), tol = 9 * screenScale();
  if (Math.hypot(p.x - g.x2, p.y - g.y2) < tol) return { edges: 'p2' };
  if (kind === 'radial') {
    const d = Math.hypot(p.x - g.x1, p.y - g.y1), r = Math.hypot(g.x2 - g.x1, g.y2 - g.y1);
    if (d < tol * 1.5) return { edges: 'move' };
    if (Math.abs(d - r) < tol * 0.6) return { edges: 'ring' };
    return null;
  }
  if (Math.hypot(p.x - g.x1, p.y - g.y1) < tol) return { edges: 'p1' };
  const mx = (g.x1 + g.x2) / 2, my = (g.y1 + g.y2) / 2, dx = g.x2 - g.x1, dy = g.y2 - g.y1, len = Math.hypot(dx, dy);
  if (Math.hypot(p.x - mx, p.y - my) < tol * 1.5) return { edges: 'move' };
  if (len && Math.abs((p.x - mx) * dx + (p.y - my) * dy) / len < tol / 2) return { edges: 'move' };
  return null;
}

function removeGrad(kind) {
  const on = GRADS[kind].on;
  if (!state[on]) return;
  snapshot();
  state[on] = false;
  hoverHit = null; overlayDirty = true;
  syncUI();
}

function startGrad(kind, e, p) {
  holdKeys();
  const hit = gradHit(kind, p);
  snapshot();
  if (!hit) { state[GRADS[kind].on] = true; setGradPx(kind, p, p); }
  drag = { kind: 'grad', grad: kind, edges: hit ? hit.edges : 'p2', isNew: !hit, start: p, orig: gradPx(kind), moved: false };
  overlayDirty = true;
  syncUI();
}

function moveGrad(e, p) {
  const g = drag, dx = p.x - g.start.x, dy = p.y - g.start.y, o = g.orig;
  const a = { x: o.x1, y: o.y1 }, b = { x: o.x2, y: o.y2 };
  if (g.edges === 'ring') { b.x = p.x; b.y = p.y; }  // the ring follows the pointer
  else {
    if (g.edges !== 'p2') { a.x += dx; a.y += dy; }
    if (g.edges !== 'p1') { b.x += dx; b.y += dy; }
  }
  if (e.shiftKey && g.edges !== 'move') {           // snap the dragged dot to 45 degree steps
    const [m, f] = g.edges === 'p1' ? [a, b] : [b, a];
    const len = Math.hypot(m.x - f.x, m.y - f.y), q = Math.PI / 4;
    const ang = Math.round(Math.atan2(m.y - f.y, m.x - f.x) / q) * q;
    m.x = f.x + Math.cos(ang) * len; m.y = f.y + Math.sin(ang) * len;
  }
  setGradPx(g.grad, a, b);
  g.moved = g.moved || dx !== 0 || dy !== 0;
  overlayDirty = true;
}

function endGrad() {
  const g = drag;
  drag = null;
  if (!g.moved) {
    const snap = undoStack.pop();
    if (g.isNew) Object.assign(state, snap.grad);   // a click without a drag places nothing
  }
  overlayDirty = true;
  syncUI();
}

// Rebuild the per pixel key shift when a gradient changes. The linear one is Shift at its
// start fading to 0 at its end; the radial one is Shift inside its inner ring fading to 0
// at its outer ring. Where both reach, they add up.
function ensureShift() {
  const lin = state.grad && state.gamt, rad = state.rgrad && state.ramt;
  const sig = lin || rad ? [lin, rad, ...GRAD_FIELDS.map(k => state[k]), W, H].join() : '';
  if (sig === shiftSig) return;
  shiftSig = sig;
  overlayDirty = true;
  if (!sig) { shift = null; return; }
  if (!shift || shift.length !== W * H) shift = new Int16Array(W * H);
  shift.fill(0);
  if (lin) {
    const g = gradPx('grad'), dx = g.x2 - g.x1, dy = g.y2 - g.y1, len2 = dx * dx + dy * dy || 1;
    const ux = dx / len2, uy = dy / len2, amt = state.gamt;
    for (let y = 0, i = 0; y < H; y++) {
      let t = -g.x1 * ux + (y - g.y1) * uy;         // 0 at the start line, 1 at the end line
      for (let x = 0; x < W; x++, i++, t += ux) shift[i] += t <= 0 ? amt : t >= 1 ? 0 : Math.round(amt * (1 - t));
    }
  }
  if (rad) {
    const g = gradPx('radial'), r = Math.hypot(g.x2 - g.x1, g.y2 - g.y1);
    const inner = r * (1 - state.rfeather / 100), amt = state.ramt, span = r - inner;
    // inverted: Shift everywhere, then take the circle's own shift back out of it
    const sign = state.rinvert ? -1 : 1;
    if (state.rinvert) for (let i = 0; i < shift.length; i++) shift[i] += amt;
    const x0 = Math.max(0, Math.floor(g.x1 - r)), x1 = Math.min(W - 1, Math.ceil(g.x1 + r));
    const y0 = Math.max(0, Math.floor(g.y1 - r)), y1 = Math.min(H - 1, Math.ceil(g.y1 + r));
    for (let y = y0; y <= y1; y++) {
      const dy = y - g.y1;
      for (let x = x0, i = y * W + x0; x <= x1; x++, i++) {
        const d = Math.hypot(x - g.x1, dy);
        if (d >= r) continue;
        shift[i] += sign * (d <= inner ? amt : Math.round(amt * (r - d) / span));
      }
    }
  }
}

function startGesture(e, p) {
  if (isGradTool(state.tool)) return startGrad(state.tool, e, p);
  const hit = editTool() ? hitTest(p) : null;
  if (!hit && state.tool === 'move') { selected = null; overlayDirty = true; return; }
  snapshot();
  if (hit) {
    selected = hit.s;
    const ob = bbox(hit.s);
    drag = { kind: 'edit', s: hit.s, edges: hit.edges, start: p, orig: JSON.parse(JSON.stringify(hit.s)), ob, moved: false };
    return;
  }
  const sub = state.tool === 'erase' || e.altKey;
  const s = isBox({ type: state.tool })
    ? { type: state.tool, x1: p.x, y1: p.y, x2: p.x, y2: p.y, sub }
    : state.tool === 'lasso'
      ? { type: 'lasso', pts: [p], sub }
      : { type: 'stroke', pts: [p], size: state.brush, sub };
  shapes.push(s);
  drag = { kind: 'new', s, start: p, cur: p, shift: e.shiftKey };
  if (s.type === 'stroke') maskDirty = true;
}

function moveGesture(e, p) {
  const g = drag;
  if (g.kind === 'grad') return moveGrad(e, p);
  if (g.kind === 'edit') {
    const dx = p.x - g.start.x, dy = p.y - g.start.y, ob = g.ob, nb = { ...ob };
    if (g.edges === 'move') Object.assign(nb, { x1: ob.x1 + dx, y1: ob.y1 + dy, x2: ob.x2 + dx, y2: ob.y2 + dy });
    else {
      if (g.edges.includes('l')) nb.x1 = ob.x1 + dx;
      if (g.edges.includes('r')) nb.x2 = ob.x2 + dx;
      if (g.edges.includes('t')) nb.y1 = ob.y1 + dy;
      if (g.edges.includes('b')) nb.y2 = ob.y2 + dy;
    }
    fitShape(g.s, g.orig, ob, nb);
    g.moved = g.moved || dx !== 0 || dy !== 0;
    maskDirty = true;
    return;
  }
  g.cur = p; g.shift = e.shiftKey;
  if (isBox(g.s)) setBoxFromDrag(g);
  else g.s.pts.push(p);
  maskDirty = true;
}

function endGesture() {
  if (drag.kind === 'grad') { endGrad(); updateCursor(); return; }
  const g = drag;
  drag = null;
  let changed = true;
  if (g.kind === 'edit') {
    if (isBox(g.s)) Object.assign(g.s, norm(g.s));   // edges may have been dragged past each other
    changed = g.moved;
  } else if (g.s.type !== 'stroke') {
    const b = bbox(g.s);
    changed = b.x2 - b.x1 >= 2 && b.y2 - b.y1 >= 2 && (isBox(g.s) || g.s.pts.length >= 3);
    if (changed) { if (isBox(g.s)) Object.assign(g.s, b); selected = g.s; }
    else {
      // a click without a drag: select the area under it instead of drawing
      shapes.pop();
      selected = topShapeAt(g.start);
    }
  }
  if (!changed) undoStack.pop();
  maskDirty = true; overlayDirty = true;
  updateCursor();
}

// ---------- sorting ----------

// Counting sort of one span of a line: keys are 0-255 so this is O(n), fast enough for realtime.
// `P` holds pixel indices in line order; the span is P[from..to). Sorted by the order key.
function sortSpan(dst, P, from, to, rev) {
  if (to - from < 2) return;
  const K = okeys;
  counts.fill(0);
  for (let i = from; i < to; i++) counts[K[P[i]]]++;
  let acc = 0;
  if (rev) {
    for (let k = 255; k >= 0; k--) { const c = counts[k]; counts[k] = acc; acc += c; }
  } else {
    for (let k = 0; k < 256; k++) { const c = counts[k]; counts[k] = acc; acc += c; }
  }
  for (let i = from; i < to; i++) {
    const idx = P[i];
    dst[P[from + counts[K[idx]]++]] = srcPx[idx];
  }
}

// Split the image into parallel lines at `angle` degrees (0 = rows left to right,
// 90 = columns top to bottom). Each pixel lands on exactly one line: along the
// dominant axis every step moves one pixel, and the other coordinate is a rounded
// offset that is the same for every line, so lines never overlap. With `wave` the
// offset also follows waveOffset(), which bends the lines but keeps that property.
function buildPaths(angle, key, wave = false) {
  const rad = angle * Math.PI / 180, c = Math.cos(rad), sn = Math.sin(rad);
  const horiz = Math.abs(c) >= Math.abs(sn);
  const len = horiz ? W : H, across = horiz ? H : W;
  const slope = horiz ? sn / c : c / sn;
  const off = new Int32Array(len);
  const bend = wave ? waveOffsets(len) : null;
  let omin = 0, omax = 0;
  for (let t = 0; t < len; t++) {
    off[t] = Math.round(t * slope + (bend ? bend[t] : 0));
    if (off[t] < omin) omin = off[t];
    if (off[t] > omax) omax = off[t];
  }
  const idx = new Int32Array(W * H), starts = [];
  let n = 0;
  for (let o = -omax; o <= across - 1 - omin; o++) {
    const from = n;
    for (let t = 0; t < len; t++) {
      const v = o + off[t];
      if (v < 0 || v >= across) continue;
      idx[n++] = horiz ? v * W + t : t * W + v;
    }
    if (n === from) continue;
    if (horiz && c < 0) idx.subarray(from, n).reverse();   // keep lines running along the angle
    starts.push(from);
  }
  starts.push(n);
  return { key, idx, starts: Int32Array.from(starts) };
}

// Curved lines that follow a p5 noise() flow field turned by up to `curl` around the angle.
// Each line is traced from an unvisited pixel: first back upstream as far as it can go,
// then forward along the flow, claiming pixels until it leaves the image or runs into
// a claimed one. Every pixel ends up on exactly one line, like the straight version.
function buildFlowPaths(angle, key) {
  const N = W * H, G = 4;                            // field sampled every G pixels, interpolated between
  const gw = Math.ceil(W / G) + 1, gh = Math.ceil(H / G) + 1;
  const fx = new Float32Array(gw * gh), fy = new Float32Array(gw * gh);
  const base = angle * Math.PI / 180, swirl = (state.curl / 100) * 4 * Math.PI, sc = 1 / state.scale;
  noiseSeed(state.seed);
  noiseDetail(3, 0.5);
  for (let j = 0, k = 0; j < gh; j++) {
    for (let i = 0; i < gw; i++, k++) {
      const a = base + (noise(i * G * sc, j * G * sc) - 0.5) * swirl;
      fx[k] = Math.cos(a); fy[k] = Math.sin(a);
    }
  }
  noiseDetail(4, 0.5);                               // p5 default

  let ux = 0, uy = 0, x = 0, y = 0;
  const sample = (px, py) => {
    const gx = px / G, gy = py / G;
    const i0 = Math.min(gw - 2, gx | 0), j0 = Math.min(gh - 2, gy | 0);
    const tx = Math.min(1, gx - i0), ty = Math.min(1, gy - j0), k = j0 * gw + i0;
    const vx = (fx[k] * (1 - tx) + fx[k + 1] * tx) * (1 - ty) + (fx[k + gw] * (1 - tx) + fx[k + gw + 1] * tx) * ty;
    const vy = (fy[k] * (1 - tx) + fy[k + 1] * tx) * (1 - ty) + (fy[k + gw] * (1 - tx) + fy[k + gw + 1] * tx) * ty;
    const len = Math.hypot(vx, vy) || 1;
    ux = vx / len; uy = vy / len;
  };
  // Step along the field (sign 1) or against it (-1) until a different pixel is reached; -1 if off the image.
  const advance = (sign, cur) => {
    for (let t = 0; t < 4; t++) {
      sample(x, y);
      x += sign * ux * 0.7; y += sign * uy * 0.7;    // under one pixel per axis, so lines stay connected
      if (x < 0 || y < 0 || x >= W || y >= H) return -1;
      const p = (y | 0) * W + (x | 0);
      if (p !== cur) return p;
    }
    return -1;
  };

  const visited = new Uint8Array(N), stamp = new Int32Array(N), idx = new Int32Array(N), starts = [];
  const maxBack = 2 * (W + H);
  let n = 0, token = 0;
  for (let s = 0; s < N; s++) {
    while (!visited[s]) {                            // the forward trace may miss s; try again from it
      token++;
      let cur = s;
      x = s % W + 0.5; y = (s / W | 0) + 0.5;
      stamp[s] = token;
      for (let b = 0; b < maxBack; b++) {
        const p = advance(-1, cur);
        if (p < 0 || visited[p] || stamp[p] === token) break;
        stamp[p] = token; cur = p;
      }
      x = cur % W + 0.5; y = (cur / W | 0) + 0.5;
      starts.push(n);
      visited[cur] = 1; idx[n++] = cur;
      for (;;) {
        const p = advance(1, cur);
        if (p < 0 || visited[p]) break;
        visited[p] = 1; idx[n++] = p; cur = p;
      }
    }
  }
  starts.push(n);
  return { key, idx, starts: Int32Array.from(starts) };
}

// Sideways offset in pixels at each step along a line, after the squiggle in
// codepen.io/luis-lessrain/pen/raVvPPv: a main wave, a slower counter wave and a
// fast curl, each drifting with the phase at its own rate, plus p5 noise().
function waveOffsets(len) {
  const out = new Float32Array(len), ph = state.phase;
  const amp = state.amp, nz = state.wnoise / 100 * 2;
  noiseSeed(state.seed);
  for (let t = 0; t < len; t++) {
    const u = t / len, a = 2 * Math.PI * state.waves * u;
    let raw = 0.4 * (Math.sin(a + ph) + 0.5 * Math.cos(1.75 * a - 1.2 * ph)) + 0.2 * Math.sin(8 * a - 2 * ph);
    if (nz) raw += nz * (noise(u * state.waves * 1.5, ph * 0.15) - 0.5);
    out[t] = amp * raw;
  }
  return out;
}

const pathKey = angle =>
  state.path === 'flow' ? `${W}x${H}@${angle}~${state.curl},${state.scale},${state.seed}` :
  state.path === 'wave' ? `${W}x${H}@${angle}w${state.amp},${state.waves},${state.wnoise},${state.seed},${state.phase.toFixed(2)}` :
  `${W}x${H}@${angle}`;

// Lines at an angle, built once and kept while that angle stays in use.
function getPaths(angle) {
  angle = ((Math.round(angle) % 180) + 180) % 180;
  const key = pathKey(angle);
  let p = pathCache.get(key);
  if (!p) {
    p = state.path === 'flow' ? buildFlowPaths(angle, key) : buildPaths(angle, key, state.path === 'wave');
    pathCache.set(key, p);
  }
  return p;
}

// Sobel edge strength of the source brightness, 0 to 255.
function computeEdges() {
  const N = W * H, L = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const p = srcPx[i];
    L[i] = ((p & 255) * 77 + ((p >>> 8) & 255) * 150 + ((p >>> 16) & 255) * 29) >> 8;
  }
  if (!edgeMag || edgeMag.length !== N) edgeMag = new Uint8Array(N);
  else edgeMag.fill(0);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1, i = y * W + 1; x < W - 1; x++, i++) {
      const gx = L[i - W + 1] + 2 * L[i + 1] + L[i + W + 1] - L[i - W - 1] - 2 * L[i - 1] - L[i + W - 1];
      const gy = L[i + W - 1] + 2 * L[i + W] + L[i + W + 1] - L[i - W - 1] - 2 * L[i - W] - L[i - W + 1];
      const m = (Math.abs(gx) + Math.abs(gy)) >> 2;
      edgeMag[i] = m > 255 ? 255 : m;
    }
  }
  edgeVersion = imageVersion;
}

// Mark where spans must break: on strong edges, or every random number of pixels along each line.
function ensureBreaks() {
  if (state.breaks === 'none') { brk = null; brkKey = ''; return; }
  const key = state.breaks === 'edges'
    ? `e${W}x${H}:${imageVersion}:${state.edge}`
    : `r${paths.key}:${state.length}:${state.seed}`;
  if (brk && key === brkKey) return;
  brkKey = key;
  if (!brk || brk.length !== W * H) brk = new Uint8Array(W * H);
  if (state.breaks === 'edges') {
    if (edgeVersion !== imageVersion || !edgeMag || edgeMag.length !== W * H) computeEdges();
    const thr = Math.round(255 - state.edge * 2.4);
    for (let i = 0; i < brk.length; i++) brk[i] = edgeMag[i] >= thr ? 1 : 0;
  } else {
    brk.fill(0);
    randomSeed(state.seed);
    const L = state.length, P = paths.idx, starts = paths.starts;
    for (let l = 0; l < starts.length - 1; l++) {
      const end = starts[l + 1];
      for (let k = starts[l] + Math.floor(random(L)); k < end; k += Math.max(2, Math.round(random(L * 0.4, L * 1.6)))) brk[P[k]] = 1;
    }
  }
}

// Sort every span along the lines `pth` into `dst`, only where gate `g` allows (null: anywhere).
// Each span runs low to high or high to low, flipped per span when Each span asks for it:
// Alternate flips every other span (offset per line, so it weaves); Random flips by a hash
// of the line and the span's rough position, so it stays put while the band drifts.
function sortLines(dst, pth, g, lo, hi) {
  const B = brk, P = pth.idx, starts = pth.starts, rev0 = state.reverse, dir = state.spanDir;
  const seed = Math.imul(state.seed, 0x9e3779b1);
  const S = shift;
  const inSpan = S
    ? idx => { const k = keys[idx] + S[idx]; return k >= lo && k <= hi && (!g || g[idx] === 1); }
    : idx => { const k = keys[idx]; return k >= lo && k <= hi && (!g || g[idx] === 1); };
  for (let l = 0; l < starts.length - 1; l++) {
    const s0 = starts[l], end = starts[l + 1];
    let i = s0, n = 0;
    while (i < end) {
      if (!inSpan(P[i])) { i++; continue; }
      let j = i + 1;
      while (j < end && inSpan(P[j]) && !(B && B[P[j]])) j++;
      let rev = rev0;
      if (dir === 'alternate') rev = rev0 !== (((l + n) & 1) === 1);
      else if (dir === 'random') rev = rev0 !== ((Math.imul(Math.imul(l, 0x85ebca6b) ^ ((i - s0) >> 5) ^ seed, 0xc2b2ae35) >>> 15 & 1) === 1);
      sortSpan(dst, P, i, j, rev);
      n++;
      i = j;
    }
  }
}

function pixelSort(lo, hi) {
  outPx.set(srcPx);
  paths = getPaths(state.angle);
  ensureBreaks();
  ensureShift();
  const used = new Set([paths.key]);
  const at = a => { const p = getPaths(a); used.add(p.key); return p; };
  if (!state.split) {
    for (const g of groups) sortLines(outPx, at(g.angle ?? state.angle), g.gate, lo, hi);
  } else {
    // each channel sorts on its own: red turned one way, green at the angle, blue the other way
    if (!chanPx || chanPx.length !== outPx.length) chanPx = new Uint32Array(outPx.length);
    const offs = [-state.split, 0, state.split];
    for (let c = 0; c < 3; c++) {
      chanPx.set(srcPx);
      for (const g of groups) sortLines(chanPx, at((g.angle ?? state.angle) + offs[c]), g.gate, lo, hi);
      const m = 0xff << (8 * c), keep = ~m;
      for (let i = 0; i < outPx.length; i++) outPx[i] = (outPx[i] & keep) | (chanPx[i] & m);
    }
  }
  for (const k of pathCache.keys()) if (!used.has(k)) pathCache.delete(k);
}

// ---------- passes and export ----------

// Keep the current result as the new source, so the next sort stacks on top of it.
function bake() {
  if (!srcPx || state.showOriginal || recording) return;
  stopCamera();                                      // baking freezes the camera on this frame
  pixelSort(state.lo, state.hi);                     // make sure outPx matches the current settings
  setSource(outPx);
  baked++;
}

// ---------- destroy ----------
// Destroy runs on its own once started: it keeps hitting the source image with small
// glitches (torn rows, shifted channels, smears, copied blocks, mosaics, stray colour),
// melts it with sweeping sort passes, and bakes every change in. It starts gentle and
// grows heavier the longer it runs, until the picture is obscure. Drawn areas confine it.

const rnd = n => Math.floor(Math.random() * n);
const DAMAGE = ['tear', 'shift', 'smear', 'block', 'mosaic', 'crush', 'invert', 'speckle', 'bars'];

// Decay level from 0 (untouched) towards 1 (gone), from how long Destroy has run.
const decayLevel = () => 1 - Math.exp(-decayT / 45);

function damage(level) {
  const px = srcPx, g = gate;
  const put = (i, v) => { if (!g || g[i] === 1) px[i] = v; };
  const size = 0.06 + 0.4 * level;
  const bw = Math.min(W, Math.max(4, Math.round(W * size * (0.4 + Math.random() * 1.2))));
  const bh = Math.min(H, Math.max(2, Math.round(H * size * (0.1 + Math.random() * 0.8))));
  const x0 = rnd(W - bw + 1), y0 = rnd(H - bh + 1);
  const copy = px.slice();                           // read from the unchanged pixels
  const at = (x, y) => copy[((y + H) % H) * W + ((x + W) % W)];

  switch (DAMAGE[rnd(DAMAGE.length)]) {
    case 'tear': {                                   // slide a strip of rows sideways
      const dx = Math.round((Math.random() - 0.5) * W * (0.05 + 0.5 * level));
      for (let y = y0; y < y0 + bh; y++) for (let x = 0; x < W; x++) put(y * W + x, at(x - dx, y));
      break;
    }
    case 'shift': {                                  // pull one colour channel out of register
      const sh = 8 * rnd(3), m = 0xff << sh;
      const dx = Math.round((Math.random() - 0.5) * (10 + 80 * level));
      const dy = Math.round((Math.random() - 0.5) * (4 + 30 * level));
      for (let y = y0; y < y0 + bh; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x;
        put(i, (copy[i] & ~m) | (at(x - dx, y - dy) & m));
      }
      break;
    }
    case 'smear': {                                  // stretch one column of pixels across the block
      const sx = x0 + rnd(bw);
      for (let y = y0; y < y0 + bh * 3 && y < H; y++) for (let x = x0; x < x0 + bw; x++) put(y * W + x, copy[y * W + sx]);
      break;
    }
    case 'block': {                                  // paste a block from somewhere else
      const sx = rnd(W - bw + 1), sy = rnd(H - bh + 1);
      for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) put((y0 + y) * W + x0 + x, copy[(sy + y) * W + sx + x]);
      break;
    }
    case 'mosaic': {                                 // coarse pixels
      const c = 4 + rnd(8 + Math.round(40 * level));
      for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) {
        put(y * W + x, copy[(y - (y - y0) % c) * W + x - (x - x0) % c]);
      }
      break;
    }
    case 'crush': {                                  // posterize to a few levels per channel
      const step = 256 / (2 + rnd(3));
      const q = v => Math.min(255, Math.round(Math.round(v / step) * step));
      for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) {
        const i = y * W + x, p = copy[i];
        put(i, (p & 0xff000000) | (q((p >>> 16) & 255) << 16) | (q((p >>> 8) & 255) << 8) | q(p & 255));
      }
      break;
    }
    case 'invert': {
      for (let y = y0; y < y0 + bh; y++) for (let x = x0; x < x0 + bw; x++) { const i = y * W + x; put(i, copy[i] ^ 0x00ffffff); }
      break;
    }
    case 'speckle': {                                // scatter colours borrowed from elsewhere in the image
      const n = Math.round(bw * bh * (0.05 + 0.3 * level));
      for (let k = 0; k < n; k++) put((y0 + rnd(bh)) * W + x0 + rnd(bw), copy[rnd(W * H)]);
      break;
    }
    case 'bars': {                                   // a few solid bars in a colour from the image
      const col = copy[rnd(W * H)], vertical = Math.random() < 0.5, count = 1 + rnd(4);
      for (let k = 0; k < count; k++) {
        const t = 1 + rnd(3 + Math.round(12 * level));
        if (vertical) { const x = x0 + rnd(bw); for (let y = y0; y < y0 + bh; y++) for (let d = 0; d < t && x + d < W; d++) put(y * W + x + d, col); }
        else { const y = y0 + rnd(bh); for (let d = 0; d < t && y + d < H; d++) for (let x = x0; x < x0 + bw; x++) put((y + d) * W + x, col); }
      }
      break;
    }
  }
}

function destroyStep(dt) {
  dt *= state.rate / 30;
  decayT += dt;
  const level = decayLevel();
  hitAcc += dt * (0.8 + 6 * level);                  // glitches per second grow with decay
  let hits = 0;
  while (hitAcc >= 1 && hits < 3) { hitAcc--; damage(level); hits++; }
  hitAcc = Math.min(hitAcc, 1);
  const melt = Math.random() < dt * (2 + 20 * level);
  if (melt) {                                        // a sort pass on a band of its own, baked in
    const c = 128 + 110 * Math.sin(decayT * 2.3);
    const w = 15 + 60 * level * (0.5 + 0.5 * Math.sin(decayT * 1.7 + 2));
    pixelSort(Math.max(0, Math.round(c - w)), Math.min(255, Math.round(c + w)));
    srcPx.set(outPx);
  }
  if (!hits && !melt) return;
  srcImg.pixels.set(new Uint8Array(srcPx.buffer));
  computeKeys();
  imageVersion++;
  if (!baked++) syncUI();                            // enable Reset image on the first hit
}

// Melt the Destroy button icon while destroying: the drip noise drifts over time and
// pulls harder as the decay level rises.
const reduceMotion = matchMedia('(prefers-reduced-motion: reduce)');
function meltIcon() {
  const t = reduceMotion.matches ? 0 : millis() / 1000;
  $('meltNoise').setAttribute('baseFrequency', `${(0.16 + 0.03 * Math.sin(t * 0.9)).toFixed(4)} ${(0.02 + 0.012 * Math.sin(t * 1.7)).toFixed(4)}`);
  $('meltMap').setAttribute('scale', (16 + 110 * decayLevel()).toFixed(1));
}

function setDestroying(on) {
  if (on && !srcPx) return;
  destroying = on;
  if (on) { stopCamera(); repenting = false; }       // destroying works on a still image
  syncUI();
}

// ---------- repentance ----------
// Repentance runs on its own once started, the opposite of Destroy: the image heals back
// toward the original while bright pixels rise up the columns in short streaks. It never
// fully heals: a share of the damage stays as a scar. The target is fixed when repentance
// starts, so each round of destroying and repenting leaves its own faint mark.

const SCAR = 0.2;                                    // share of the damage that never heals
const healLevel = () => 1 - Math.exp(-healT / 6);   // 0 at the start, towards 1 when healed

function setRepenting(on) {
  if (on && !srcPx) return;
  repenting = on;
  if (on) {
    stopCamera();
    destroying = false;
    healT = 0;
    healTarget = new Uint32Array(W * H);
    for (let i = 0; i < healTarget.length; i++) healTarget[i] = mixPx(origPx[i], srcPx[i], SCAR);
  }
  syncUI();
}

// Blend two packed RGBA pixels: e = 0 gives a, e = 1 gives b. Alpha stays opaque.
function mixPx(a, b, e) {
  let out = 0xff000000;
  for (let sh = 0; sh < 24; sh += 8) {
    const ca = (a >>> sh) & 255, cb = (b >>> sh) & 255;
    out |= Math.round(ca + (cb - ca) * e) << sh;
  }
  return out >>> 0;
}

// Move pixel a toward b by share e. Per-frame shares are tiny, so the step is rounded at
// random (dithered): on average it moves exactly e of the way and it never stalls.
function stepPx(a, b, e) {
  let out = 0xff000000;
  for (let sh = 0; sh < 24; sh += 8) {
    const ca = (a >>> sh) & 255, d = ((b >>> sh) & 255) - ca;
    const m = Math.min(Math.abs(d), Math.floor(Math.abs(d) * e + Math.random()));
    out |= (ca + Math.sign(d) * m) << sh;
  }
  return out >>> 0;
}

function repentStep(dt) {
  dt *= state.rate / 30;
  healT += dt;
  decayT *= Math.exp(-dt / 6);                      // Destroy starts gentler again after repenting
  const k = 1 - Math.exp(-dt / 6), g = gate, px = srcPx;
  for (let i = 0; i < px.length; i++) {
    if (g && g[i] !== 1) continue;
    if (px[i] !== healTarget[i]) px[i] = stepPx(px[i], healTarget[i], k);
  }
  // Rising streaks: in a few columns, sort a stretch so the brightest pixels float to the top.
  // They fade as the healing nears its end.
  const lift = Math.round((1 - healLevel()) * 6 * Math.min(1, dt * 30));
  for (let n = 0; n < lift; n++) {
    const x0 = rnd(W), bw = 1 + rnd(Math.max(2, W >> 6));
    const len = Math.round(H * (0.05 + 0.25 * Math.random())), y0 = rnd(H - len + 1);
    for (let x = x0; x < Math.min(W, x0 + bw); x++) riseColumn(x, y0, y0 + len);
  }
  srcImg.pixels.set(new Uint8Array(px.buffer));
  computeKeys();
  imageVersion++;
  if (!baked++) syncUI();
  if (healLevel() > 0.995) { repenting = false; syncUI(); }
}

// Sort pixels y0..y1 of column x, brightest first, keeping drawn areas confined.
function riseColumn(x, y0, y1) {
  const idx = [];
  for (let y = y0; y < y1; y++) { const i = y * W + x; if (!gate || gate[i] === 1) idx.push(i); }
  const vals = idx.map(i => srcPx[i]).sort((a, b) => luma(b) - luma(a));
  idx.forEach((i, j) => { srcPx[i] = vals[j]; });
}
const luma = p => (p & 255) * 299 + ((p >>> 8) & 255) * 587 + ((p >>> 16) & 255) * 114;

// Lift the Repentance icon while repenting; it glows brighter as the healing goes on.
function liftIcon() {
  $('repent').style.setProperty('--glow', (0.4 + 0.6 * healLevel()).toFixed(2));
}

function resetImage() {
  if (!srcPx || !baked) return;
  decayT = 0;
  repenting = false; healTarget = null;
  setSource(origPx);
  baked = 0;
}

function setSource(px) {
  srcPx.set(px);
  srcImg.pixels.set(new Uint8Array(srcPx.buffer));   // computeKeys reads srcImg.pixels
  computeKeys();
  imageVersion++;
  syncUI();
}

function downloadPNG() {
  if (!srcPx) return;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  if (!state.showOriginal) pixelSort(state.lo, state.hi);
  const px = state.showOriginal ? origPx : outPx;
  if (state.ascii) renderAscii(ctx, px, W, H);
  else {
    const out = ctx.createImageData(W, H);
    new Uint32Array(out.data.buffer).set(px);
    ctx.putImageData(out, 0, 0);
  }
  c.toBlob(blob => {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${fileBase()}-sorted.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  }, 'image/png');
}

function fileBase() {
  return ($('source').textContent.replace(/^Sample: /, '').replace(/\.[a-z0-9]+$/i, '') || 'image')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'image';
}

// Record a few seconds of the drifting sort with p5's saveGif(). It redraws frame by frame
// at GIF_FPS, so draw() advances time by a fixed step while recording.
// With keyframes it records exactly one loop through them, so the GIF loops cleanly.
async function recordGif() {
  if (!srcPx || recording) return;
  recording = true;
  if (state.auto) state.paused = false;
  const loop = state.auto && keyframes.length >= 2;
  if (loop) state.t = 0;
  syncUI();
  frameRate(GIF_FPS);
  try {
    await saveGif(`${fileBase()}-sorted`, gifSeconds(), { silent: true });
  } finally {
    frameRate(60);
    recording = false;
    lastSignature = '';                              // saveGif clears the canvas when it finishes
    syncUI();
  }
}

// ---------- text cells ----------

// The way ASCII Reef (github.com/a0s/ascii-reef, MIT) draws: the picture becomes a grid of
// text cells. A flat cell takes a glyph from a ramp that runs from light to heavy, tinted with
// the cell's own colour. A cell on an edge takes the stroke that runs along the edge instead.
const ASCII_RAMP = ' .:;-=+io*#08&%@$';
const ASCII_BG = '#0d0a08';
let asciiGrid = null;   // per cell luma, reused between frames

// Which character continues a line running in direction (dx, dy). y points down.
function strokeGlyph(dx, dy) {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ay < 0.42 * ax) return '-';
  if (ax < 0.42 * ay) return '|';
  return dx * dy < 0 ? '/' : '\\';
}

function renderAscii(ctx, px, w, h) {
  const cw = state.cell, ch = Math.round(cw * 5 / 3);   // monospace cells are taller than wide
  const cols = Math.ceil(w / cw), rows = Math.ceil(h / ch), n = cols * rows;
  if (!asciiGrid || asciiGrid.length !== n * 4) asciiGrid = new Float32Array(n * 4);
  const G = asciiGrid;   // r, g, b, luma per cell
  for (let r = 0, c0 = 0; r < rows; r++) {
    const y0 = r * ch, y1 = Math.min(h, y0 + ch);
    for (let c = 0; c < cols; c++, c0 += 4) {
      const x0 = c * cw, x1 = Math.min(w, x0 + cw);
      let R = 0, Gs = 0, B = 0, k = 0;
      for (let y = y0; y < y1; y += 2) {               // every other pixel is plenty for an average
        for (let x = x0, i = y * w + x0; x < x1; x += 2, i += 2) {
          const p = px[i];
          R += p & 255; Gs += (p >>> 8) & 255; B += (p >>> 16) & 255; k++;
        }
      }
      k = k || 1;
      R /= k; Gs /= k; B /= k;
      G[c0] = R; G[c0 + 1] = Gs; G[c0 + 2] = B;
      G[c0 + 3] = (R * 77 + Gs * 150 + B * 29) / 65280;   // 0 to 1
    }
  }
  ctx.save();
  ctx.fillStyle = ASCII_BG;
  ctx.fillRect(0, 0, w, h);
  ctx.font = `600 ${ch}px "IBM Plex Mono", ui-monospace, Menlo, Consolas, monospace`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const L = (c, r) => G[((r < 0 ? 0 : r >= rows ? rows - 1 : r) * cols + (c < 0 ? 0 : c >= cols ? cols - 1 : c)) * 4 + 3];
  const edgeAt = 0.05 + (100 - state.strokes) / 100 * 0.9;   // Sobel strength needed for a stroke
  const top = ASCII_RAMP.length - 1;
  let lastFill = '';
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const o = (r * cols + c) * 4, l = G[o + 3];
      const gx = L(c + 1, r - 1) + 2 * L(c + 1, r) + L(c + 1, r + 1) - L(c - 1, r - 1) - 2 * L(c - 1, r) - L(c - 1, r + 1);
      const gy = L(c - 1, r + 1) + 2 * L(c, r + 1) + L(c + 1, r + 1) - L(c - 1, r - 1) - 2 * L(c, r - 1) - L(c + 1, r - 1);
      let g;
      if (state.strokes > 0 && Math.abs(gx) + Math.abs(gy) > edgeAt * 4) g = strokeGlyph(-gy, gx);   // the edge runs across the gradient
      else g = ASCII_RAMP[Math.min(top, Math.round(Math.pow(l, 0.85) * top))];
      if (g === ' ') continue;
      // a glyph covers little of its cell, so lift the colour towards full strength to keep the picture readable
      const lift = 1.15 + 0.6 * (1 - l);
      const fill = `rgb(${Math.min(255, G[o] * lift + 18) | 0},${Math.min(255, G[o + 1] * lift + 18) | 0},${Math.min(255, G[o + 2] * lift + 18) | 0})`;
      if (fill !== lastFill) { ctx.fillStyle = fill; lastFill = fill; }
      ctx.fillText(g, c * cw + cw / 2, r * ch + ch / 2);
    }
  }
  ctx.restore();
}

// ---------- frame loop ----------

function draw() {
  if (!srcPx) return;                                // image still loading
  if (cam && camReady) updateCamera();
  if (!state.paused && state.auto) {
    const dt = recording ? 1 / GIF_FPS : deltaTime / 1000;
    state.t += dt;
    state.phase += dt * state.speed / 20;            // speed 20 is one radian per second
    if (keyframes.length >= 2) playKeys();
    else {
      const t = state.t;
      state.lo = Math.round(30 + 120 * (0.5 + 0.5 * Math.sin(t * 0.7)));
      state.hi = Math.round(Math.min(255, state.lo + 40 + 100 * (0.5 + 0.5 * Math.sin(t * 0.43 + 1))));
      syncBand();
    }
  }
  if (maskDirty) { maskDirty = false; rebuildMask(); }
  if (overlayDirty) { overlayDirty = false; renderOverlay(); }

  if (destroying && !state.showOriginal) destroyStep(recording ? 1 / GIF_FPS : deltaTime / 1000);
  if (destroying) meltIcon();
  if (repenting && !state.showOriginal) repentStep(recording ? 1 / GIF_FPS : deltaTime / 1000);
  if (repenting) liftIcon();

  // Only re-sort when something that affects the output changed.
  const sig = [
    state.lo, state.hi, state.angle, state.reverse, state.mode, state.showOriginal, imageVersion, maskVersion,
    state.path, state.curl, state.scale, state.seed, state.breaks, state.edge, state.length,
    state.sortBy, state.spanDir, state.split,
    state.grad || state.rgrad ? GRAD_FIELDS.map(k => state[k]) : '',
    state.path === 'wave' ? [state.amp, state.waves, state.wnoise, state.phase.toFixed(2)] : '',
    state.ascii ? [state.cell, state.strokes] : '',
  ].join();
  if (sig === lastSignature && !recording) return;   // saveGif clears the canvas, so always draw while recording
  lastSignature = sig;

  const t0 = performance.now();
  if (state.showOriginal) outPx.set(origPx);
  else pixelSort(state.lo, state.hi);
  lastSortMs = performance.now() - t0;

  if (state.ascii) renderAscii(drawingContext, outPx, W, H);
  else {
    loadPixels();
    new Uint32Array(pixels.buffer).set(outPx);
    updatePixels();
  }
  updateReadout();
}

// ---------- keyframes ----------

const keySnapshot = () => Object.fromEntries([...KEY_NUM, ...KEY_SET].map(k => [k, state[k]]));
const keysPlaying = () => keyframes.length >= 2 && state.auto && !state.paused;
const gifSeconds = () => (state.auto && keyframes.length >= 2 ? keyframes.length * state.step : GIF_SECONDS);

// Set the state between key a (e = 0) and key b (e = 1). The angle takes the short way round.
function blendKeys(a, b, e) {
  const prevMode = state.mode, prevBy = state.sortBy;
  for (const k of KEY_NUM) state[k] = Math.round(a[k] + (b[k] - a[k]) * e);
  const d = ((b.angle - a.angle + 270) % 180) - 90;
  state.angle = ((Math.round(a.angle + d * e) % 180) + 180) % 180;
  const s = e < 0.5 ? a : b;
  for (const k of KEY_SET) state[k] = s[k];
  if ((state.mode !== prevMode || state.sortBy !== prevBy) && srcImg) computeKeys();
}

function playKeys() {
  const n = keyframes.length, u = (state.t / state.step) % n;
  const i = Math.floor(u), f = u - i, e = f * f * (3 - 2 * f);   // smoothstep: settles on each key
  blendKeys(keyframes[i], keyframes[(i + 1) % n], e);
  curKey = f < 0.5 ? i : (i + 1) % n;
  syncUI();
}

// Stop on a key so it can be edited; Play carries on from it.
function selectKey(i) {
  curKey = i;
  if (i < 0) return syncUI();
  blendKeys(keyframes[i], keyframes[i], 0);
  state.auto = true; state.paused = true;
  state.t = i * state.step;
  syncUI();
}

// Keys and step persist in localStorage. Storage can be blocked (private mode, file://
// in some browsers), so every access is guarded and a failure just means no saved keys.
function saveKeys() {
  try { localStorage.setItem(KEY_STORE, JSON.stringify({ step: state.step, keys: keyframes })); } catch {}
}

function loadKeys() {
  let data;
  try { data = JSON.parse(localStorage.getItem(KEY_STORE)); } catch { return; }
  if (!data || !Array.isArray(data.keys)) return;
  // Keys saved before a setting existed take its current default.
  data.keys = data.keys.map(k => (k && typeof k === 'object' ? { ...keySnapshot(), ...k } : k));
  const valid = k => k && KEY_NUM.every(f => Number.isFinite(k[f])) &&
    Number.isInteger(k.mode) && k.mode >= 0 && k.mode < MODES.length &&
    typeof k.reverse === 'boolean' && ['straight', 'flow', 'wave'].includes(k.path) &&
    ['none', 'edges', 'random'].includes(k.breaks) && Number.isFinite(k.seed) &&
    Number.isInteger(k.sortBy) && k.sortBy >= -1 && k.sortBy < MODES.length &&
    ['same', 'alternate', 'random'].includes(k.spanDir);
  keyframes = data.keys.filter(valid).slice(0, MAX_KEYS)
    .map(k => Object.fromEntries([...KEY_NUM, ...KEY_SET].map(f => [f, k[f]])));
  if (Number.isFinite(data.step)) state.step = Math.max(0.5, Math.min(8, data.step));
  if (keyframes.length) blendKeys(keyframes[0], keyframes[0], 0);   // start on key 1
}

function addKey() {
  if (keyframes.length >= MAX_KEYS) return;
  const at = curKey < 0 ? keyframes.length : curKey + 1;
  keyframes.splice(at, 0, keySnapshot());
  saveKeys();
  selectKey(at);
}

function updateKey() {
  if (curKey < 0) return;
  keyframes[curKey] = keySnapshot();
  saveKeys();
  selectKey(curKey);
}

function deleteKey() {
  if (curKey < 0) return;
  keyframes.splice(curKey, 1);
  saveKeys();
  selectKey(Math.min(curKey, keyframes.length - 1));
}

function setStep(s) {
  const next = Math.max(0.5, Math.min(8, s));
  state.t *= next / state.step;                      // keep the place in the loop
  state.step = next;
  saveKeys();
  syncUI();
}

// Editing a keyed setting while keys play would be overwritten next frame, so pause first.
function holdKeys() {
  if (keysPlaying()) { state.paused = true; syncUI(); }
}

function renderKeys() {
  const box = $('keys'), n = keyframes.length;
  if (box.children.length !== n) {
    box.replaceChildren(...keyframes.map((_, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = i + 1;
      b.setAttribute('aria-label', `Key ${i + 1}`);
      b.addEventListener('click', () => selectKey(i));
      return b;
    }));
  }
  [...box.children].forEach((b, i) => b.setAttribute('aria-pressed', i === curKey));
  $('keyAdd').disabled = n >= MAX_KEYS;
  $('keyUpdate').disabled = $('keyDelete').disabled = curKey < 0;
  $('stepRow').hidden = n < 2;
  $('step').value = Math.round(state.step * 10); $('stepOut').textContent = state.step.toFixed(1) + 's';
  $('keyHint').textContent =
    n === 0 ? 'Add key saves a keyframe. Two or more play in a loop. If you do not know what keyframes are, figure it out.' :
    n === 1 ? 'Great job, you made one! Now change something and make one more. One plus one is two.' :
    'Look, it moves! Click a number to stop it. Change stuff. Then press Update. You are doing so well.';
}

// ---------- UI ----------

function setBand(lo, hi) {
  lo = Math.max(0, Math.min(255, Math.round(lo)));
  hi = Math.max(0, Math.min(255, Math.round(hi)));
  if (lo > hi) [lo, hi] = [hi, lo];
  state.lo = lo; state.hi = hi;
  state.auto = false;
  syncUI();
}

function setTool(t) {
  state.tool = t;
  hoverHit = null;
  overlayDirty = true;
  syncUI();
}

function setBrush(size) {
  state.brush = Math.max(4, Math.min(160, Math.round(size)));
  overlayDirty = true;
  syncUI();
}

function setShowOriginal(on) {
  state.showOriginal = on;
  $('compare').classList.toggle('active', on);
  overlayDirty = true;
}

function bindUI() {
  $('play').addEventListener('click', togglePause);

  document.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => setMode(+b.dataset.mode)));
  document.querySelectorAll('[data-dir]').forEach(b => b.addEventListener('click', () => setAngle(b.dataset.dir === 'v' ? 90 : 0)));
  $('angle').addEventListener('input', e => setAngle(+e.target.value));
  $('bake').addEventListener('click', bake);
  $('reset').addEventListener('click', resetImage);
  $('download').addEventListener('click', downloadPNG);
  $('gif').addEventListener('click', recordGif);
  $('camera').addEventListener('click', () => (cam ? stopCamera() : startCamera()));
  document.querySelectorAll('[data-path]').forEach(b => b.addEventListener('click', () => { state.path = b.dataset.path; syncUI(); }));
  document.querySelectorAll('[data-breaks]').forEach(b => b.addEventListener('click', () => { state.breaks = b.dataset.breaks; syncUI(); }));
  $('curl').addEventListener('input', e => { state.curl = +e.target.value; syncUI(); });
  $('scale').addEventListener('input', e => { state.scale = +e.target.value; syncUI(); });
  ['amp', 'waves', 'wnoise', 'speed'].forEach(id => $(id).addEventListener('input', e => { state[id] = +e.target.value; syncUI(); }));
  $('edge').addEventListener('input', e => { state.edge = +e.target.value; syncUI(); });
  $('length').addEventListener('input', e => { state.length = +e.target.value; syncUI(); });
  document.querySelectorAll('.reseed').forEach(b => b.addEventListener('click', reseed));
  document.querySelectorAll('[data-rev]').forEach(b => b.addEventListener('click', () => { state.reverse = b.dataset.rev === '1'; syncUI(); }));
  document.querySelectorAll('[data-tool]').forEach(b => b.addEventListener('click', () => setTool(b.dataset.tool)));
  document.querySelectorAll('[data-spandir]').forEach(b => b.addEventListener('click', () => { state.spanDir = b.dataset.spandir; syncUI(); }));
  $('sortBy').addEventListener('change', e => setSortBy(+e.target.value));
  $('split').addEventListener('input', e => { state.split = +e.target.value; syncUI(); });
  $('areaOwn').addEventListener('change', e => { setAreaAngle(e.target.checked ? state.angle : null); areaAngleEdit = false; });
  $('areaAngle').addEventListener('input', e => setAreaAngle(+e.target.value));
  $('areaAngle').addEventListener('change', () => { areaAngleEdit = false; });
  ['gamt', 'ramt', 'rfeather'].forEach(id => $(id).addEventListener('input', e => { state[id] = +e.target.value; overlayDirty = true; syncUI(); }));
  $('gradRemove').addEventListener('click', () => removeGrad('grad'));
  $('radRemove').addEventListener('click', () => removeGrad('radial'));
  $('rinvert').addEventListener('change', e => { snapshot(); state.rinvert = e.target.checked; overlayDirty = true; syncUI(); });

  $('lo').addEventListener('input', e => setBand(+e.target.value, state.hi));
  $('hi').addEventListener('input', e => setBand(state.lo, +e.target.value));
  $('auto').addEventListener('change', e => { state.auto = e.target.checked; if (state.auto) state.paused = false; syncUI(); });

  $('keyAdd').addEventListener('click', addKey);
  $('keyUpdate').addEventListener('click', updateKey);
  $('keyDelete').addEventListener('click', deleteKey);
  $('step').addEventListener('input', e => setStep(+e.target.value / 10));
  // Capture phase: pause before the control's own handler changes the setting.
  const keyed = '[data-mode], [data-dir], [data-path], [data-breaks], [data-rev], [data-spandir], .reseed, #sortBy, #split, #angle, #curl, #scale, #edge, #length, #amp, #waves, #wnoise, #speed, #gamt, #ramt, #rfeather, #rinvert';
  ['click', 'input'].forEach(ev => document.addEventListener(ev, e => { if (e.target.closest?.(keyed)) holdKeys(); }, true));

  $('brush').addEventListener('input', e => setBrush(+e.target.value));
  $('invert').addEventListener('change', e => { state.invert = e.target.checked; if (mask) rebuildGate(); syncAreaUI(); });
  $('showMask').addEventListener('change', e => { state.showMask = e.target.checked; overlayDirty = true; });
  $('undo').addEventListener('click', undo);
  $('clear').addEventListener('click', clearAreas);

  // Hold-to-compare
  const cmp = $('compare');
  cmp.addEventListener('pointerdown', e => { e.preventDefault(); setShowOriginal(true); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => cmp.addEventListener(ev, () => setShowOriginal(false)));

  $('destroy').addEventListener('click', () => setDestroying(!destroying));
  $('repent').addEventListener('click', () => setRepenting(!repenting));
  $('rate').addEventListener('input', e => { state.rate = +e.target.value; syncUI(); });
  $('ascii').addEventListener('change', e => { state.ascii = e.target.checked; syncUI(); });
  ['cell', 'strokes'].forEach(id => $(id).addEventListener('input', e => { state[id] = +e.target.value; syncUI(); }));

  // Canvas drag: sets the band (x = low, y = high) or draws areas, depending on the tool
  const canvas = document.querySelector('#stage canvas');
  const toImage = e => {
    const r = canvas.getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * W, y: ((e.clientY - r.top) / r.height) * H };
  };
  const bandFromPointer = e => {
    const r = canvas.getBoundingClientRect();
    setBand(((e.clientX - r.left) / r.width) * 255, ((e.clientY - r.top) / r.height) * 255);
  };
  canvas.addEventListener('pointerdown', e => {
    if (!srcPx || e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    if (state.tool === 'band') bandFromPointer(e);
    else startGesture(e, toImage(e));
  });
  canvas.addEventListener('pointermove', e => {
    if (!srcPx) return;
    const p = toImage(e);
    if (state.tool !== 'band') { hover = p; overlayDirty = true; }
    if (!canvas.hasPointerCapture(e.pointerId)) {
      const h = isGradTool(state.tool) ? gradHit(state.tool, p) : editTool() ? hitTest(p) : null;
      if (h?.s !== hoverHit?.s || h?.edges !== hoverHit?.edges) { hoverHit = h; updateCursor(); }
      return;
    }
    if (state.tool === 'band') bandFromPointer(e);
    else if (drag) moveGesture(e, p);
  });
  const release = () => { if (drag) endGesture(); };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
  canvas.addEventListener('pointerleave', () => { hover = null; if (!drag) hoverHit = null; overlayDirty = true; });
  window.addEventListener('resize', () => { overlayDirty = true; });

  // File upload + drag and drop
  $('file').addEventListener('change', e => { loadFile(e.target.files[0]); e.target.value = ''; });
  const stage = $('stage');
  // The whole window accepts a dropped file; the canvas outline shows while one is dragged over the page.
  const hasFiles = e => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  let dragDepth = 0;
  window.addEventListener('dragenter', e => { if (!hasFiles(e)) return; dragDepth++; stage.classList.add('dragover'); });
  window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('dragleave', e => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; stage.classList.remove('dragover'); } });
  window.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    stage.classList.remove('dragover');
    loadFile(e.dataTransfer.files[0]);
  });

  // Keyboard shortcuts (ignored while typing in or pressing a control)
  window.addEventListener('keydown', e => {
    const key = e.key.toLowerCase();
    if ((e.ctrlKey || e.metaKey) && key === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if ((e.ctrlKey || e.metaKey) && key === 's') { e.preventDefault(); downloadPNG(); return; }
    if (e.target.closest('input, button, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    if ('vfxn,.rmw'.includes(key)) holdKeys();
    switch (key) {
      case 'a': addKey(); break;
      case ' ': e.preventDefault(); togglePause(); break;
      case 'v': setAngle(state.angle === 90 ? 0 : 90); break;
      case 'f': state.path = { straight: 'flow', flow: 'wave', wave: 'straight' }[state.path]; syncUI(); break;
      case 'x': state.breaks = { none: 'edges', edges: 'random', random: 'none' }[state.breaks]; syncUI(); break;
      case 'n': reseed(); break;
      case 'c': cam ? stopCamera() : startCamera(); break;
      case 'g': recordGif(); break;
      case 'k': bake(); break;
      case ',': setAngle(state.angle - 5); break;
      case '.': setAngle(state.angle + 5); break;
      case 'r': state.reverse = !state.reverse; syncUI(); break;
      case 'w': state.spanDir = { same: 'alternate', alternate: 'random', random: 'same' }[state.spanDir]; syncUI(); break;
      case 'm': setMode((state.mode + 1) % MODES.length); break;
      case 'o': setShowOriginal(true); break;
      case 'd': setDestroying(!destroying); break;
      case 'p': setRepenting(!repenting); break;
      case 'b': setTool('brush'); break;
      case 'l': setTool('lasso'); break;
      case 'e': setTool('erase'); break;
      case 't': setTool('grad'); break;
      case 'u': setTool('radial'); break;
      case 'h': state.ascii = !state.ascii; syncUI(); break;
      case 'escape': if (selected) { selected = null; overlayDirty = true; } else setTool('band'); break;
      case 'delete': case 'backspace':
        if (isGradTool(state.tool)) { e.preventDefault(); removeGrad(state.tool); }
        else if (editTool()) { e.preventDefault(); deleteSelected(); }
        break;
      case '[': setBrush(state.brush * 0.8); break;
      case ']': setBrush(state.brush * 1.25); break;
      case 'i': state.invert = !state.invert; $('invert').checked = state.invert; if (mask) rebuildGate(); syncAreaUI(); break;
    }
  });
  window.addEventListener('keyup', e => { if (e.key.toLowerCase() === 'o') setShowOriginal(false); });
}

function togglePause() {
  if (!state.auto) { state.auto = true; state.paused = false; }
  else state.paused = !state.paused;
  syncUI();
}

function setAngle(a) {
  state.angle = ((Math.round(a) % 180) + 180) % 180;
  syncUI();
}

function setMode(m) {
  state.mode = m;
  if (srcImg) computeKeys();
  syncUI();
}

function setSortBy(m) {
  state.sortBy = m;
  if (srcImg) computeKeys();
  syncUI();
}

// New noise field for flow lines and new random span lengths.
function reseed() {
  state.seed = 1 + Math.floor(Math.random() * 1e6);
  syncUI();
}

function syncUI() {
  $('play').textContent = state.auto && !state.paused ? 'Pause' : 'Play';
  document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', +b.dataset.mode === state.mode));
  document.querySelectorAll('[data-dir]').forEach(b => b.setAttribute('aria-pressed', state.angle === (b.dataset.dir === 'v' ? 90 : 0)));
  $('angle').value = state.angle; $('angleOut').textContent = state.angle + '°';
  $('split').value = state.split; $('splitOut').textContent = state.split + '°';
  $('sortBy').value = state.sortBy;
  document.querySelectorAll('[data-spandir]').forEach(b => b.setAttribute('aria-pressed', b.dataset.spandir === state.spanDir));
  $('reset').disabled = !baked;
  $('destroy').classList.toggle('active', destroying);
  $('destroy').setAttribute('aria-pressed', destroying);
  $('destroyLabel').textContent = destroying ? 'Stop damnation' : 'Damnation';
  $('destroySub').hidden = !destroying;
  $('repent').classList.toggle('active', repenting);
  $('repent').setAttribute('aria-pressed', repenting);
  $('repentLabel').textContent = repenting ? 'Stop repentance' : 'Repentance';
  $('rate').value = state.rate; $('rateOut').textContent = state.rate;
  $('ascii').checked = state.ascii;
  $('asciiRows').hidden = !state.ascii;
  $('cell').value = state.cell; $('cellOut').textContent = state.cell;
  $('strokes').value = state.strokes; $('strokesOut').textContent = state.strokes;
  document.querySelectorAll('[data-path]').forEach(b => b.setAttribute('aria-pressed', b.dataset.path === state.path));
  $('flowRows').hidden = state.path !== 'flow';
  $('curl').value = state.curl; $('curlOut').textContent = state.curl;
  $('scale').value = state.scale; $('scaleOut').textContent = state.scale;
  $('waveRows').hidden = state.path !== 'wave';
  for (const id of ['amp', 'waves', 'wnoise', 'speed']) { $(id).value = state[id]; $(id + 'Out').textContent = state[id]; }
  document.querySelectorAll('[data-breaks]').forEach(b => b.setAttribute('aria-pressed', b.dataset.breaks === state.breaks));
  $('edgeRow').hidden = state.breaks !== 'edges';
  $('lengthRow').hidden = state.breaks !== 'random';
  $('edge').value = state.edge; $('edgeOut').textContent = state.edge;
  $('length').value = state.length; $('lengthOut').textContent = state.length;
  $('camera').textContent = cam ? 'Stop camera' : 'Use camera';
  $('camera').classList.toggle('active', !!cam);
  $('gif').disabled = recording || !srcPx;
  $('gif').textContent = recording ? 'Recording' : 'Record GIF';
  $('gif').title = `Records a ${+gifSeconds().toFixed(1)} second GIF`;
  document.querySelectorAll('[data-rev]').forEach(b => b.setAttribute('aria-pressed', (b.dataset.rev === '1') === state.reverse));
  document.querySelectorAll('[data-tool]').forEach(b => b.setAttribute('aria-pressed', b.dataset.tool === state.tool));
  $('auto').checked = state.auto;
  $('band').dataset.mode = MODES[state.mode];
  $('brushRow').hidden = !(state.tool === 'brush' || state.tool === 'erase');
  $('brush').value = state.brush; $('brushOut').textContent = state.brush;
  // each gradient's controls show with its tool, or while it is on and the other gradient tool is not picked
  $('gradRow').hidden = !(state.tool === 'grad' || (state.grad && !isGradTool(state.tool)));
  $('radRow').hidden = !(state.tool === 'radial' || (state.rgrad && !isGradTool(state.tool)));
  $('gamt').value = state.gamt; $('gamtOut').textContent = signed(state.gamt);
  $('ramt').value = state.ramt; $('ramtOut').textContent = signed(state.ramt);
  $('rfeather').value = state.rfeather; $('rfeatherOut').textContent = state.rfeather;
  $('rinvert').checked = state.rinvert;
  $('gradRemove').disabled = !state.grad;
  $('radRemove').disabled = !state.rgrad;
  $('toolHint').textContent = TOOL_HINTS[state.tool];
  updateCursor();
  renderKeys();
  syncBand();
  if (mask) syncAreaUI();
}

function syncBand() {
  $('lo').value = state.lo; $('loOut').textContent = state.lo;
  $('hi').value = state.hi; $('hiOut').textContent = state.hi;
  const band = $('band');
  band.style.setProperty('--lo', (state.lo / 255 * 100) + '%');
  band.style.setProperty('--hi', (state.hi / 255 * 100) + '%');
}

function updateReadout() {
  const share = maskCount ? (state.invert ? W * H - maskCount : maskCount) / (W * H) * 100 : 100;
  $('readout').innerHTML =
    `image <b>${W} x ${H}</b><br>` +
    `band <b>${state.lo} to ${state.hi}</b> ${MODES[state.mode]}${okeys !== keys ? `, ordered by ${MODES[state.sortBy]}` : ''}<br>` +
    `angle <b>${state.angle}°</b> ${state.path}${state.split ? `, split ${state.split}°` : ''}, passes baked <b>${baked}</b><br>` +
    `spans <b>${state.spanDir === 'same' ? 'all alike' : state.spanDir}</b>${groups.some(g => g.angle != null) ? `, area angles <b>${groups.filter(g => g.angle != null).length}</b>` : ''}<br>` +
    `decay <b>${Math.round(decayLevel() * 100)}%</b>${destroying ? ', destroying' : ''}<br>` +
    `breaks <b>${state.breaks === 'none' ? 'none' : state.breaks === 'edges' ? 'at edges' : 'random'}</b>, lines <b>${paths ? paths.starts.length - 1 : 0}</b><br>` +
    `keys <b>${keyframes.length || 'none'}</b>${keyframes.length >= 2 ? `, ${state.step.toFixed(1)}s each` : ''}<br>` +
    `areas <b>${maskCount ? share.toFixed(1) + '%' : 'none, whole image'}</b>, gradients <b>${[state.grad && 'linear ' + signed(state.gamt), state.rgrad && 'radial ' + signed(state.ramt) + (state.rinvert ? ' outside' : '')].filter(Boolean).join(', ') || 'none'}</b><br>` +
    `${state.ascii ? `text cells <b>${Math.ceil(W / state.cell)} x ${Math.ceil(H / Math.round(state.cell * 5 / 3))}</b><br>` : ''}` +
    `sort <b>${lastSortMs.toFixed(1)} ms</b> per frame`;
}
