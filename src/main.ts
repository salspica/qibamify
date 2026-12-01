import './style.css';
import {
  IDENTITY_CROP,
  downloadBlob,
  extractGrid,
  extractWeights,
  loadImageFromFile,
  loadImageFromUrl,
} from './ui/image';
import type { FrameStats } from './engine/engine';
import type { FromWorker, InitPayload, ToWorker } from './engine/protocol';

/** 固定的底图（QIBAMIFY 的招牌图）与它的人像蒙版 */
const TARGET_URL = '/assets/target.png';
const TARGET_WEIGHTS = '/assets/target-weights.png';
/** 唯一的一张示例图（互换角色时它也可以当底图） */
const DEMO_URL = '/samples/demo.png';
const DEMO_WEIGHTS = '/samples/demo-weights.png';

/** 分辨率与接近度都写死，界面上不再提供 */
const GRID = 128;
const PROXIMITY = 13;

const $ = <T extends HTMLElement = HTMLElement>(sel: string): T => {
  const el = document.querySelector(sel);
  if (!el) throw new Error(`missing element: ${sel}`);
  return el as T;
};

/* ------------------------------------------------------------------ worker */
class StageWorker {
  readonly canvas: HTMLCanvasElement;
  private worker: Worker | null = null;
  private nextId = 1;
  private pending = new Map<number, (blob: Blob) => void>();
  private gifResolve: ((blob: Blob) => void) | null = null;
  private gifReject: ((err: Error) => void) | null = null;
  onStats: ((s: FrameStats) => void) | null = null;
  onError: ((m: string) => void) | null = null;
  onGifProgress: ((pct: number) => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
  }

  start(opts: Omit<InitPayload, 'R'>): void {
    if (!this.worker) {
      this.fitCanvas();
      const off = this.canvas.transferControlToOffscreen();
      const worker = new Worker(new URL('./engine/worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (ev: MessageEvent<FromWorker>) => {
        const msg = ev.data;
        if (msg.t === 'stats') this.onStats?.(msg.stats);
        else if (msg.t === 'error') {
          this.onError?.(msg.message);
          this.gifReject?.(new Error(msg.message));
          this.gifResolve = null;
          this.gifReject = null;
        } else if (msg.t === 'gifProgress') this.onGifProgress?.(msg.pct);
        else if (msg.t === 'gif') {
          this.gifResolve?.(msg.blob);
          this.gifResolve = null;
          this.gifReject = null;
        } else if (msg.t === 'png') {
          const cb = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          cb?.(msg.blob);
        }
      };
      worker.onerror = (e) => this.onError?.(e.message);
      this.worker = worker;
      const payload = { t: 'init', opts: { ...opts, R: this.canvas.width }, canvas: off } satisfies ToWorker;
      worker.postMessage(payload, [off]);
    } else {
      const payload = { t: 'init', opts: { ...opts, R: this.canvas.width } } satisfies ToWorker;
      this.worker.postMessage(payload);
    }
  }

  /** 画布内部分辨率跟着显示尺寸走（GPU 可扛 1080p，纯 CPU 降级时压到 384） */
  private fitCanvas(): void {
    const rect = this.canvas.getBoundingClientRect();
    const css = rect.width > 100 ? rect.width : 640;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const noGL = new URLSearchParams(location.search).has('nogl');
    const glOk = !noGL && !!document.createElement('canvas').getContext('webgl2');
    let size = Math.round(css * dpr);
    size = Math.max(384, Math.min(glOk ? 1080 : 384, size));
    this.canvas.width = size;
    this.canvas.height = size;
  }

  send(msg: ToWorker): void {
    this.worker?.postMessage(msg);
  }

  exportPng(scale: number): Promise<Blob> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send({ t: 'export', id, scale });
    });
  }

  /** 导出「播放变换」的循环 GIF */
  exportGif(opts: { fps: number; size: number; secondsPerPhase: number }): Promise<Blob> {
    return new Promise((resolve, reject) => {
      this.gifResolve = resolve;
      this.gifReject = reject;
      this.send({ t: 'gif', ...opts });
    });
  }
}

/* ------------------------------------------------------------------ state */
interface PaintOp {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  radius: number;
  r: number;
  g: number;
  b: number;
  alpha: number;
  newStroke: boolean;
}

const state = {
  view: 'upload' as 'upload' | 'draw' | 'about',
  swapped: false,
  source: null as HTMLImageElement | null,
  sourceName: '',
  target: null as { img: HTMLImageElement; weights: HTMLImageElement | null } | null,
  prox: PROXIMITY,
  solving: false,
  exporting: false,
  solvedOnce: false,
  playing: false,
  uploadWorker: null as StageWorker | null,
  drawWorker: null as StageWorker | null,
  drawReady: false,
  brush: 26,
  color: '#151515',
  strokes: [] as PaintOp[][],
  pendingStroke: null as PaintOp[] | null,
  drawing: false,
};

/* ------------------------------------------------------------------ utils */
let toastTimer = 0;
function toast(message: string): void {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el?.classList.remove('show'), 2400);
}

function setStatus(text: string, idle = false): void {
  const el = $('#status');
  el.textContent = text;
  el.classList.toggle('idle', idle);
}

function setProgress(pct: number, done = false): void {
  const bar = $('#progress-bar');
  bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  bar.classList.toggle('done', done);
}

/* ------------------------------------------------------------------ views */
function setView(name: typeof state.view): void {
  state.view = name;
  document.querySelectorAll<HTMLElement>('.view').forEach((v) => {
    v.classList.toggle('active', v.id === `view-${name}`);
  });
  if (name === 'draw') {
    ensureDrawWorker();
    state.drawWorker?.send({ t: 'resume' });
  } else {
    state.drawWorker?.send({ t: 'pause' });
  }
  syncMenu();
}

/* ------------------------------------------------------------------ target */
/** 当前「底图 / 示例图」的一对角色（互换功能会交换它们） */
function roles(): { target: string; weights: string; demo: string; demoWeights: string } {
  return state.swapped
    ? { target: DEMO_URL, weights: DEMO_WEIGHTS, demo: TARGET_URL, demoWeights: TARGET_WEIGHTS }
    : { target: TARGET_URL, weights: TARGET_WEIGHTS, demo: DEMO_URL, demoWeights: DEMO_WEIGHTS };
}

async function loadTarget(): Promise<void> {
  const r = roles();
  const [img, weights] = await Promise.all([
    loadImageFromUrl(r.target),
    loadImageFromUrl(r.weights).catch(() => null),
  ]);
  state.target = { img, weights };
  const ghost = document.getElementById('draw-ghost');
  if (ghost) ghost.style.backgroundImage = `url("${r.target}")`;
  syncMenu();
}

/* ------------------------------------------------------------------ upload */
async function setSource(img: HTMLImageElement, name: string): Promise<void> {
  state.source = img;
  state.sourceName = name;
}

/** 自动开始：选了图就直接跑，不需要「开始」按钮 */
async function runUpload(seed?: number): Promise<void> {
  if (!state.source || !state.target) return;
  if (!state.uploadWorker) {
    state.uploadWorker = new StageWorker($('#stage-upload') as HTMLCanvasElement);
    state.uploadWorker.onStats = onUploadStats;
    state.uploadWorker.onError = (m) => toast(`出错了：${m}`);
  }
  const n = GRID;
  const src = extractGrid(state.source, IDENTITY_CROP, n);
  const tgt = extractGrid(state.target.img, IDENTITY_CROP, n);
  const w = state.target.weights
    ? extractWeights(state.target.weights, IDENTITY_CROP, n)
    : new Float64Array(n * n).fill(255);

  $('#view-upload').dataset.state = 'solving';
  state.solving = true;
  state.playing = false;
  setStatus('正在七巴马化… 0%');
  setProgress(0);
  syncMenu();

  state.uploadWorker.start({
    n,
    src,
    tgt,
    w,
    mode: 'static',
    proximity: state.prox,
    solveBudget: 16,
    seed: seed ?? ((Math.random() * 0x7fffffff) | 0),
    noGL: new URLSearchParams(location.search).has('nogl'),
  });
}

function onUploadStats(s: FrameStats): void {
  (window as unknown as { __uploadStats: unknown }).__uploadStats = s;
  if (!state.solving) return;
  const pct = Math.round(Math.min(1, s.progress) * 100);
  setProgress(pct);
  setStatus(s.stage === 'settling' ? '正在收拢… 100%' : `正在七巴马化… ${pct}%`);
  if (s.stage === 'idle') {
    state.solving = false;
    state.solvedOnce = true;
    $('#view-upload').dataset.state = 'done';
    setStatus('', true);
    setProgress(100, true);
    syncMenu();
  }
}

/* ------------------------------------------------------------------ menu */
function syncMenu(): void {
  const play = document.getElementById('mi-play');
  if (play) play.textContent = state.playing ? '暂停变换' : '播放变换';
  const swap = document.getElementById('mi-swap');
  if (swap) swap.textContent = state.swapped ? '换回默认底图' : '互换底图 ⇄ 示例图';
  const busy = state.solving || state.exporting;
  document.querySelectorAll<HTMLButtonElement>('.menu-item').forEach((b) => {
    const act = b.dataset.act;
    if (act === 'play' || act === 'reroll' || act === 'download' || act === 'swap' || act === 'gif') {
      b.disabled = !state.solvedOnce || busy;
    }
    if (act === 'draw' && state.view === 'draw') b.textContent = '返回图片';
    else if (act === 'draw') b.textContent = '在线画板';
    if (act === 'about' && state.view === 'about') b.textContent = '返回图片';
    else if (act === 'about') b.textContent = '它是怎么工作的';
  });
}

function toggleMenu(open?: boolean): void {
  const menu = $('#menu');
  const btn = $('#btn-menu');
  const next = open ?? menu.hasAttribute('hidden');
  menu.toggleAttribute('hidden', !next);
  btn.setAttribute('aria-expanded', String(next));
  if (next) syncMenu();
}

/* ------------------------------------------------------------------ files */
const fileInput = document.createElement('input');
fileInput.type = 'file';
fileInput.accept = 'image/*';
fileInput.style.display = 'none';
document.body.appendChild(fileInput);

async function pickFile(): Promise<void> {
  fileInput.value = '';
  fileInput.click();
}

async function useFile(file: File): Promise<void> {
  try {
    const img = await loadImageFromFile(file);
    await setSource(img, file.name);
    setView('upload');
    void runUpload();
  } catch (err) {
    toast((err as Error).message);
  }
}

fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void useFile(file);
});

/* ------------------------------------------------------------------ download */
async function download(): Promise<void> {
  const worker = state.view === 'draw' ? state.drawWorker : state.uploadWorker;
  if (!worker) return;
  const blob = await worker.exportPng(8);
  downloadBlob(blob, 'qibamify.png');
}

/** 导出循环 GIF：原图 → 底图 → 原图，一直循环 */
async function exportGif(): Promise<void> {
  const worker = state.view === 'draw' ? state.drawWorker : state.uploadWorker;
  if (!worker || state.exporting) return;
  state.exporting = true;
  syncMenu();
  setStatus('正在录制 GIF… 0%');
  setProgress(0);
  worker.onGifProgress = (p) => {
    setStatus(`正在录制 GIF… ${Math.round(p * 100)}%`);
    setProgress(p * 100);
  };
  try {
    const blob = await worker.exportGif({ fps: 12, size: 360, secondsPerPhase: 2.5 });
    downloadBlob(blob, 'qibamify.gif');
    toast(`GIF 已导出：${(blob.size / 1024 / 1024).toFixed(2)} MB，可循环播放`);
  } catch (err) {
    toast(`GIF 导出失败：${(err as Error).message}`);
  } finally {
    state.exporting = false;
    worker.onGifProgress = null;
    setStatus('', true);
    setProgress(100, true);
    syncMenu();
  }
}

/* ------------------------------------------------------------------ draw */
function ensureDrawWorker(): void {
  if (state.drawWorker) return;
  const worker = new StageWorker($('#stage-draw') as HTMLCanvasElement);
  state.drawWorker = worker;
  worker.onStats = (s) => {
    (window as unknown as { __stats: FrameStats }).__stats = s;
  };
  worker.onError = (m) => toast(`出错了：${m}`);
  restartDraw();
}

function restartDraw(seed?: number): void {
  const worker = state.drawWorker;
  if (!worker || !state.target) return;
  const n = GRID;
  const tgt = extractGrid(state.target.img, IDENTITY_CROP, n);
  const w = state.target.weights
    ? extractWeights(state.target.weights, IDENTITY_CROP, n)
    : new Float64Array(n * n).fill(255);
  state.strokes = [];
  state.drawReady = true;
  worker.start({
    n,
    src: tgt,
    tgt,
    w,
    mode: 'draw',
    proximity: PROXIMITY,
    solveBudget: 10,
    seed: seed ?? 1,
    noGL: new URLSearchParams(location.search).has('nogl'),
  });
  worker.send({ t: 'clear', kind: 'blank' });
}

function drawPoint(e: PointerEvent): { x: number; y: number } {
  const canvas = $('#stage-draw') as HTMLCanvasElement;
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((e.clientX - rect.left) / rect.width) * canvas.width,
    y: ((e.clientY - rect.top) / rect.height) * canvas.height,
  };
}

function hexToRgb(hex: string): [number, number, number] {
  const v = hex.replace('#', '');
  const full = v.length === 3 ? v.split('').map((c) => c + c).join('') : v;
  const num = parseInt(full, 16);
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

function initDrawUi(): void {
  const canvas = $('#stage-draw') as HTMLCanvasElement;
  const cursor = $('#brush-cursor');
  let last: { x: number; y: number } | null = null;

  const updateCursor = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    const size = (state.brush * 2 * rect.width) / canvas.width;
    cursor.style.display = 'block';
    cursor.style.width = `${size}px`;
    cursor.style.height = `${size}px`;
    cursor.style.left = `${e.clientX - rect.left}px`;
    cursor.style.top = `${e.clientY - rect.top}px`;
  };

  const pushPoint = (p: { x: number; y: number }, newStroke: boolean) => {
    const worker = state.drawWorker;
    if (!worker) return;
    const [r, g, b] = hexToRgb(state.color);
    const from = last ?? p;
    const op: PaintOp = {
      x0: from.x,
      y0: from.y,
      x1: p.x,
      y1: p.y,
      radius: state.brush,
      r,
      g,
      b,
      alpha: 0.5,
      newStroke,
    };
    worker.send({ t: 'paint', ...op });
    if (state.pendingStroke) state.pendingStroke.push(op);
    last = p;
  };

  canvas.addEventListener('pointerdown', (e) => {
    if (!state.drawWorker) return;
    canvas.setPointerCapture(e.pointerId);
    state.drawing = true;
    state.pendingStroke = [];
    last = null;
    updateCursor(e);
    pushPoint(drawPoint(e), true);
  });

  canvas.addEventListener('pointermove', (e) => {
    updateCursor(e);
    if (!state.drawing) return;
    const events = 'getCoalescedEvents' in e ? e.getCoalescedEvents() : [e];
    for (const ev of events.length ? events : [e]) pushPoint(drawPoint(ev as PointerEvent), false);
  });

  const finish = () => {
    if (!state.drawing) return;
    state.drawing = false;
    if (state.pendingStroke && state.pendingStroke.length) state.strokes.push(state.pendingStroke);
    state.pendingStroke = null;
    last = null;
  };
  canvas.addEventListener('pointerup', finish);
  canvas.addEventListener('pointercancel', finish);
  canvas.addEventListener('pointerleave', () => {
    cursor.style.display = 'none';
  });
  window.addEventListener('pointerup', finish);

  const brush = $('#brush') as HTMLInputElement;
  brush.addEventListener('input', () => {
    state.brush = Number(brush.value);
  });

  document.querySelectorAll<HTMLElement>('.swatch[data-color]').forEach((sw) => {
    sw.addEventListener('click', () => {
      document.querySelectorAll('.swatch').forEach((s) => s.classList.remove('active'));
      sw.classList.add('active');
      state.color = sw.dataset.color!;
    });
  });

  $('#btn-undo').addEventListener('click', () => {
    if (!state.strokes.length) return;
    state.strokes.pop();
    replayStrokes();
  });

  $('#btn-reset').addEventListener('click', () => restartDraw());
}

function replayStrokes(): void {
  const worker = state.drawWorker;
  if (!worker) return;
  worker.send({ t: 'clear', kind: 'blank' });
  for (const stroke of state.strokes) {
    for (const op of stroke) worker.send({ t: 'paint', ...op });
  }
}

/* ------------------------------------------------------------------ boot */
async function boot(): Promise<void> {
  await loadTarget();
  initDrawUi();

  // 菜单
  $('#btn-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleMenu();
  });
  document.addEventListener('click', (e) => {
    if (!(e.target as HTMLElement).closest('.topbar')) toggleMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') toggleMenu(false);
    if (e.key === 'd' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void download();
    }
  });

  document.querySelectorAll<HTMLButtonElement>('.menu-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      const act = btn.dataset.act;
      toggleMenu(false);
      switch (act) {
        case 'pick':
          void pickFile();
          break;
        case 'sample':
          void useDemo();
          break;
        case 'download':
          void download();
          break;
        case 'gif':
          void exportGif();
          break;
        case 'play': {
          state.playing = !state.playing;
          state.uploadWorker?.send({ t: 'play', on: state.playing });
          syncMenu();
          break;
        }
        case 'swap':
          void swapRoles();
          break;
        case 'reroll':
          void runUpload();
          break;
        case 'draw':
          setView(state.view === 'draw' ? 'upload' : 'draw');
          break;
        case 'about':
          setView(state.view === 'about' ? 'upload' : 'about');
          break;
      }
    });
  });

  // 拖放：整页都能接
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', (e) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) void useFile(file);
  });

  // 示例图：进页面就自动跑一遍
  await useDemo();
}

async function useDemo(): Promise<void> {
  try {
    const img = await loadImageFromUrl(roles().demo);
    await setSource(img, '示例图');
    setView('upload');
    await runUpload();
    $('#view-upload').dataset.state = 'solving';
  } catch (err) {
    toast((err as Error).message);
  }
}

/** 一键互换：底图 ⇄ 示例图，然后立刻用新示例图（= 旧底图）跑一遍 */
async function swapRoles(): Promise<void> {
  state.swapped = !state.swapped;
  await loadTarget();
  if (state.drawWorker) restartDraw();
  await useDemo();
  toast(state.swapped ? '已互换：底图 ⇄ 示例图' : '已换回默认底图');
}

void boot();
