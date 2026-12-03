// Animated threshold pixel sorter.
//
// Pixels whose sort key (brightness / hue / saturation) falls inside a
// [lo, hi] band form contiguous "spans" along each column or row; each span
// gets sorted by key. Moving the band over time makes the sort breathe.

const MAX_W = 1000, MAX_H = 800;      // downscale big images to keep it realtime
const MODES = ['brightness', 'hue', 'saturation'];

let W, H;
let srcImg;
let srcPx;          // Uint32Array: original pixels (RGBA packed)
let outPx;          // Uint32Array: working buffer for the sorted frame
let keys;           // Uint8Array: sort key (0-255) per pixel
let imageVersion = 0;
let lastSignature = '';
let lastSortMs = 0;
const counts = new Uint32Array(256);

const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
const state = {
  vertical: true, reverse: false, mode: 0,
  paused: !!reducedMotion, auto: true, showOriginal: false,
  t: 0, lo: 60, hi: 160,
};

const $ = id => document.getElementById(id);

function setup() {
  pixelDensity(1);
  const c = createCanvas(10, 10);
  c.parent('stage');
  bindUI();
  syncUI();
  noLoop();                                          // start the loop once an image is in
  loadNative(window.SAMPLE_IMAGE, useImage, () => {
    $('source').textContent = "Couldn't load the sample image. Upload one to start.";
  });
}

// ---------- image loading ----------

// Load with a plain <img> instead of p5's loadImage: p5 fetch()es the URL, which
// browsers refuse for file:// pages. Data and blob URLs never taint the canvas.
function loadNative(url, onOk, onErr) {
  const el = new Image();
  el.onload = () => onOk(el);
  el.onerror = onErr;
  el.src = url;
}

function useImage(el) {
  const s = Math.min(1, MAX_W / el.naturalWidth, MAX_H / el.naturalHeight);
  W = Math.round(el.naturalWidth * s); H = Math.round(el.naturalHeight * s);
  resizeCanvas(W, H);

  const img = createImage(W, H);
  img.drawingContext.drawImage(el, 0, 0, W, H);
  img.loadPixels();
  srcPx = new Uint32Array(img.pixels.slice().buffer);
  outPx = new Uint32Array(W * H);
  srcImg = img;
  imageVersion++;
  computeKeys();
  loop();
}

function loadFile(file) {
  if (!file || !file.type.startsWith('image/')) return;
  const url = URL.createObjectURL(file);
  loadNative(url, el => {
    useImage(el);
    URL.revokeObjectURL(url);
    $('source').textContent = file.name;
  }, () => {
    URL.revokeObjectURL(url);
    $('source').textContent = `Couldn't read ${file.name}. Try a PNG, JPEG or WebP.`;
  });
}

function computeKeys() {
  const p = srcImg.pixels, mode = MODES[state.mode];
  keys = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < keys.length; i++, j += 4) {
    const r = p[j], g = p[j + 1], b = p[j + 2];
    if (mode === 'brightness') {
      keys[i] = (r * 299 + g * 587 + b * 114) / 1000;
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
  lastSignature = '';
}

// ---------- sorting ----------

// Counting sort of one span: keys are 0-255 so this is O(n), fast enough for realtime.
function sortSpan(base, stride, from, to) {
  if (to - from < 2) return;
  counts.fill(0);
  for (let i = from; i < to; i++) counts[keys[base + i * stride]]++;
  let acc = 0;
  if (state.reverse) {
    for (let k = 255; k >= 0; k--) { const c = counts[k]; counts[k] = acc; acc += c; }
  } else {
    for (let k = 0; k < 256; k++) { const c = counts[k]; counts[k] = acc; acc += c; }
  }
  for (let i = from; i < to; i++) {
    const idx = base + i * stride;
    const pos = from + counts[keys[idx]]++;
    outPx[base + pos * stride] = srcPx[idx];
  }
}

function pixelSort(lo, hi) {
  outPx.set(srcPx);
  const lines = state.vertical ? W : H;
  const len = state.vertical ? H : W;
  const stride = state.vertical ? W : 1;
  for (let line = 0; line < lines; line++) {
    const base = state.vertical ? line : line * W;
    let i = 0;
    while (i < len) {
      const k = keys[base + i * stride];
      if (k < lo || k > hi) { i++; continue; }
      let j = i + 1;
      while (j < len) {
        const kj = keys[base + j * stride];
        if (kj < lo || kj > hi) break;
        j++;
      }
      sortSpan(base, stride, i, j);
      i = j;
    }
  }
}

// ---------- frame loop ----------

function draw() {
  if (!srcPx) return;                                // image still loading
  if (!state.paused && state.auto) {
    state.t += deltaTime / 1000;
    const t = state.t;
    state.lo = Math.round(30 + 120 * (0.5 + 0.5 * Math.sin(t * 0.7)));
    state.hi = Math.round(Math.min(255, state.lo + 40 + 100 * (0.5 + 0.5 * Math.sin(t * 0.43 + 1))));
    syncBand();
  }

  // Only re-sort when something that affects the output changed.
  const sig = [state.lo, state.hi, state.vertical, state.reverse, state.mode, state.showOriginal, imageVersion].join();
  if (sig === lastSignature) return;
  lastSignature = sig;

  const t0 = performance.now();
  if (state.showOriginal) outPx.set(srcPx);
  else pixelSort(state.lo, state.hi);
  lastSortMs = performance.now() - t0;

  loadPixels();
  new Uint32Array(pixels.buffer).set(outPx);
  updatePixels();
  updateReadout();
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

function bindUI() {
  $('play').addEventListener('click', togglePause);

  document.querySelectorAll('[data-mode]').forEach(b => b.addEventListener('click', () => setMode(+b.dataset.mode)));
  document.querySelectorAll('[data-dir]').forEach(b => b.addEventListener('click', () => { state.vertical = b.dataset.dir === 'v'; syncUI(); }));
  document.querySelectorAll('[data-rev]').forEach(b => b.addEventListener('click', () => { state.reverse = b.dataset.rev === '1'; syncUI(); }));

  $('lo').addEventListener('input', e => setBand(+e.target.value, state.hi));
  $('hi').addEventListener('input', e => setBand(state.lo, +e.target.value));
  $('auto').addEventListener('change', e => { state.auto = e.target.checked; if (state.auto) state.paused = false; syncUI(); });

  // Hold-to-compare
  const cmp = $('compare');
  const on = e => { e.preventDefault(); state.showOriginal = true; cmp.classList.add('active'); };
  const off = () => { state.showOriginal = false; cmp.classList.remove('active'); };
  cmp.addEventListener('pointerdown', on);
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => cmp.addEventListener(ev, off));

  // Drag on the canvas to set the band: x = low, y = high
  const canvas = document.querySelector('#stage canvas');
  const fromPointer = e => {
    const r = canvas.getBoundingClientRect();
    setBand(((e.clientX - r.left) / r.width) * 255, ((e.clientY - r.top) / r.height) * 255);
  };
  canvas.addEventListener('pointerdown', e => { canvas.setPointerCapture(e.pointerId); fromPointer(e); });
  canvas.addEventListener('pointermove', e => { if (canvas.hasPointerCapture(e.pointerId)) fromPointer(e); });

  // File upload + drag and drop
  $('file').addEventListener('change', e => { loadFile(e.target.files[0]); e.target.value = ''; });
  const stage = $('stage');
  stage.addEventListener('dragover', e => { e.preventDefault(); stage.classList.add('dragover'); });
  stage.addEventListener('dragleave', () => stage.classList.remove('dragover'));
  stage.addEventListener('drop', e => { e.preventDefault(); stage.classList.remove('dragover'); loadFile(e.dataTransfer.files[0]); });

  // Keyboard shortcuts (ignored while typing in or pressing a control)
  window.addEventListener('keydown', e => {
    if (e.target.closest('input, button, select, textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    switch (e.key.toLowerCase()) {
      case ' ': e.preventDefault(); togglePause(); break;
      case 'v': state.vertical = !state.vertical; syncUI(); break;
      case 'r': state.reverse = !state.reverse; syncUI(); break;
      case 'm': setMode((state.mode + 1) % MODES.length); break;
      case 'o': state.showOriginal = true; cmp.classList.add('active'); break;
    }
  });
  window.addEventListener('keyup', e => { if (e.key.toLowerCase() === 'o') off(); });
}

function togglePause() {
  if (!state.auto) { state.auto = true; state.paused = false; }
  else state.paused = !state.paused;
  syncUI();
}

function setMode(m) {
  state.mode = m;
  computeKeys();
  syncUI();
}

function syncUI() {
  $('play').textContent = state.auto && !state.paused ? 'Pause' : 'Play';
  document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-pressed', +b.dataset.mode === state.mode));
  document.querySelectorAll('[data-dir]').forEach(b => b.setAttribute('aria-pressed', (b.dataset.dir === 'v') === state.vertical));
  document.querySelectorAll('[data-rev]').forEach(b => b.setAttribute('aria-pressed', (b.dataset.rev === '1') === state.reverse));
  $('auto').checked = state.auto;
  $('band').dataset.mode = MODES[state.mode];
  syncBand();
}

function syncBand() {
  $('lo').value = state.lo; $('loOut').textContent = state.lo;
  $('hi').value = state.hi; $('hiOut').textContent = state.hi;
  const band = $('band');
  band.style.setProperty('--lo', (state.lo / 255 * 100) + '%');
  band.style.setProperty('--hi', (state.hi / 255 * 100) + '%');
}

function updateReadout() {
  $('readout').innerHTML =
    `image <b>${W} x ${H}</b><br>` +
    `band <b>${state.lo} to ${state.hi}</b> ${MODES[state.mode]}<br>` +
    `sort <b>${lastSortMs.toFixed(1)} ms</b> per frame`;
}
