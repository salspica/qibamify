/**
 * 引擎：把 solver（分配）+ physics（流体）+ renderer（Voronoi）串成一帧一帧的动画。
 * 跑在 Web Worker 里，持有 OffscreenCanvas，所以主线程完全不会被算力卡住。
 */
import { NEVER_PAINTED, Solver, type GridData } from './solver';
import { Physics } from './physics';
import { VoronoiRenderer, type CellRenderer } from './render';
import { createGLRenderer } from './renderGL';
import { StaticRunner, makeCoarseGrid, DEFAULT_RUNNER } from './solve';
import { GIFEncoder, quantize, applyPalette } from 'gifenc';

export type Mode = 'static' | 'draw';

export interface InitOptions {
  n: number;
  R: number;
  src: Uint8Array;
  tgt: Uint8Array;
  w: Float64Array;
  mode: Mode;
  canvas: OffscreenCanvas;
  proximity: number;
  /** 每帧给求解器的时间预算（ms） */
  solveBudget: number;
  seed?: number;
  noGL?: boolean;
}

export interface FrameStats {
  stage: 'solving' | 'settling' | 'idle' | 'live';
  progress: number;
  motion: number;
  swaps: number;
  fps: number;
  solveMs: number;
  physMs: number;
  renderMs: number;
  cost?: number;
  glInfo?: string;
  /** true = 还要继续跑（静止时的轻微抖动也要一直渲染） */
  alive?: boolean;
}

const STATIC_SETTLE_MAX = 60;
/** 播放形变时，每个方向保持多少帧（60fps 下 150 帧 = 2.5 秒） */
const PLAY_HOLD = 210;

export class Engine {
  readonly n: number;
  readonly R: number;
  readonly mode: Mode;
  readonly solver: Solver;
  readonly physics: Physics;
  readonly renderer: CellRenderer;
  /** 每个细胞当前颜色（打包），直接复用 solver 的权威数组 */
  readonly cellColors: Int32Array;

  private runner: StaticRunner | null = null;
  private stage: 'solving' | 'settling' | 'idle' | 'live';
  private tick = 0;
  private strokeCount = 0;
  private frameCount = 0;
  private fps = 60;
  private lastFrame = 0;
  private frames = 0;
  private fpsClock = 0;
  private settleFrames = 0;
  private solveBudget: number;
  private needsRender = true;
  private timings = { solve: 0, phys: 0, render: 0 };
  private playing = false;
  private playPhase = 0;
  private playTimer = 0;
  private tgtGrid: GridData;
  private baseSrc: Uint8Array;
  private blankSrc: Uint8Array;

  constructor(opts: InitOptions) {
    const n = opts.n;
    this.n = n;
    this.R = opts.R;
    this.mode = opts.mode;
    this.solveBudget = opts.solveBudget;
    this.tgtGrid = { n, src: opts.src, tgt: opts.tgt, w: opts.w };
    this.baseSrc = opts.src.slice();
    this.blankSrc = new Uint8Array(n * n * 3).fill(255);

    this.solver = new Solver(this.tgtGrid);
    this.solver.proximity = opts.proximity;
    this.solver.useStrokes = opts.mode === 'draw';
    if (opts.seed !== undefined) this.solver.setSeed(opts.seed);

    this.cellColors = this.solver.cellColor;

    this.physics = new Physics(n, opts.R);
    // 优先用 GPU（1080p 级别的全分辨率 Voronoi），没有 WebGL2 就退回 CPU
    this.renderer = (opts.noGL ? null : createGLRenderer(opts.canvas, n)) ?? new VoronoiRenderer(opts.canvas, n);

    if (opts.mode === 'static') {
      const coarse = new Solver(makeCoarseGrid(this.tgtGrid, Math.min(DEFAULT_RUNNER.coarseN, n / 2)));
      coarse.proximity = opts.proximity;
      coarse.useStrokes = false;
      this.runner = new StaticRunner(this.solver, coarse);
      this.stage = 'solving';
    } else {
      this.stage = 'live';
    }
    this.lastFrame = performance.now();
    this.fpsClock = this.lastFrame;
  }

  get stats(): FrameStats {
    return {
      // 播放中不能报 idle，否则 worker 的循环会停下来
      stage: this.playing ? 'live' : this.stage,
      progress: this.runner ? this.runner.state.progress : 1,
      motion: this.physics.motion,
      swaps: 0,
      fps: this.fps,
      solveMs: this.timings.solve,
      physMs: this.timings.phys,
      renderMs: this.timings.render,
      cost: this.solver.totalCost(),
      glInfo: this.renderer.debugInfo ? this.renderer.debugInfo() : 'cpu',
      alive: this.playing || this.physics.jitter > 0,
    };
  }

  setProximity(v: number): void {
    this.solver.proximity = v;
    this.solver.recomputeAll();
  }

  /** 播放 / 暂停「原图 ⇄ 变换后」的来回形变（对应官方的 play transformation）。 */
  setPlaying(on: boolean): void {
    this.playing = on;
    this.playTimer = 0;
    this.playPhase = 0;
    this.physics.boost = 1;
    if (on) this.physics.resetAge();
    this.needsRender = true;
  }

  /**
   * 导出「播放变换」的循环 GIF：原图 → 底图 → 原图。
   * 逐帧推进物理世界（不依赖真实帧率），所以导出结果稳定、可循环。
   */
  async captureGif(
    opts: { fps: number; size: number; secondsPerPhase: number },
    onProgress: (pct: number) => void,
  ): Promise<Blob> {
    const fps = Math.max(6, Math.min(30, Math.round(opts.fps)));
    const size = Math.max(120, Math.min(this.R, Math.round(opts.size)));
    const perPhase = Math.max(6, Math.round(fps * opts.secondsPerPhase));
    const steps = Math.max(1, Math.round(60 / fps));
    const total = perPhase * 2;

    const full = new OffscreenCanvas(this.R, this.R);
    const fctx = full.getContext('2d')!;
    const small = new OffscreenCanvas(size, size);
    const sctx = small.getContext('2d', { willReadFrequently: true })!;
    const frame = new ImageData(this.R, this.R);

    // 抖动是给「静止画面」用的，录进 GIF 会变成噪点
    const jitter = this.physics.jitter;
    this.physics.jitter = 0;
    this.physics.reset();
    this.physics.resetAge();

    const gif = GIFEncoder();
    const delay = Math.round(1000 / fps);
    let palette: number[][] | null = null;
    let tick = 0;
    try {
      for (let f = 0; f < total; f++) {
        if (f === perPhase) this.physics.resetAge(); // 回程重新缓入
        const towardTarget = f < perPhase;
        for (let s = 0; s < steps; s++) {
          if (towardTarget) this.physics.setTargets(this.solver.pos, tick * 6);
          else this.physics.setIdentityTargets(tick * 6);
          this.physics.update();
          tick++;
        }
        this.renderer.render(this.physics.px, this.physics.py, this.cellColors);
        const rgba = this.renderer.snapshot?.();
        if (!rgba) throw new Error('这个浏览器读不回画面像素，无法导出 GIF');

        frame.data.set(rgba);
        fctx.putImageData(frame, 0, 0);
        sctx.drawImage(full, 0, 0, size, size);
        const scaled = sctx.getImageData(0, 0, size, size);
        // 底图只是同一批像素的重新排列，颜色直方图几乎一样 ——
        // 所以全局只用一张调色板：快很多，文件也小很多。
        if (!palette) palette = quantize(scaled.data, 128);
        const index = applyPalette(scaled.data, palette);
        gif.writeFrame(index, size, size, { palette, delay, repeat: f === 0 ? 0 : undefined });
        onProgress((f + 1) / total);
        // 让出事件循环，进度和 UI 才能跟得上
        if (f % 4 === 3) await new Promise((r) => setTimeout(r, 0));
      }
      gif.finish();
    } finally {
      this.physics.jitter = jitter;
      // 回到「分配结果」，让画面自己弹回去
      this.physics.setTargets(this.solver.pos, 0);
      this.needsRender = true;
    }
    const bytes = gif.bytes();
    return new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer], { type: 'image/gif' });
  }

  /** 画板：把 src 换成另一张图（空画布 / 底图） */
  resetCanvas(kind: 'blank' | 'target'): void {
    const n2 = this.n * this.n;
    const src = kind === 'blank' ? this.blankSrc : this.baseSrc;
    for (let i = 0; i < n2; i++) {
      this.solver.cellColor[i] = src[i * 3] | (src[i * 3 + 1] << 8) | (src[i * 3 + 2] << 16);
      this.solver.stk[i] = 0;
      this.solver.tck[i] = NEVER_PAINTED;
    }
    for (let i = 0; i < n2; i++) this.solver.cells[i] = i;
    this.solver.syncColors();
    this.solver.recomputeAll();
    this.physics.reset();
    this.strokeCount = 0;
    this.tick = 0;
    this.needsRender = true;
  }

  /**
   * 涂抹一段笔画（画布坐标，单位 = 渲染像素）。
   * 用「到线段的距离」判断哪些细胞被刷到，和 obamify 的 draw() 一致。
   */
  paintSegment(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    radius: number,
    r: number,
    g: number,
    b: number,
    alpha: number,
    newStroke: boolean,
  ): void {
    if (newStroke) this.strokeCount++;
    const stroke = this.strokeCount;
    const { physics, solver, cellColors } = this;
    const px = physics.px;
    const py = physics.py;
    const feather = Math.max(3, radius * 0.35);
    const outer = radius + feather;
    const vx = x1 - x0;
    const vy = y1 - y0;
    const len2 = vx * vx + vy * vy || 1e-6;

    // 只遍历笔画包围盒内的细胞
    const minX = Math.min(x0, x1) - outer;
    const maxX = Math.max(x0, x1) + outer;
    const minY = Math.min(y0, y1) - outer;
    const maxY = Math.max(y0, y1) + outer;

    const touched: number[] = [];
    for (let i = 0; i < this.n * this.n; i++) {
      const x = px[i];
      const y = py[i];
      if (x < minX || x > maxX || y < minY || y > maxY) continue;
      // 点到线段距离
      let t = ((x - x0) * vx + (y - y0) * vy) / len2;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const dx = x - (x0 + vx * t);
      const dy = y - (y0 + vy * t);
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d >= outer) continue;
      let a = alpha;
      if (d > radius) a *= 1 - (d - radius) / feather;
      if (a <= 0.002) continue;

      const c = cellColors[i];
      const nr = (c & 255) + (r - (c & 255)) * a;
      const ng = ((c >> 8) & 255) + (g - ((c >> 8) & 255)) * a;
      const nb = ((c >> 16) & 255) + (b - ((c >> 16) & 255)) * a;
      const packed = (nr | 0) | ((ng | 0) << 8) | ((nb | 0) << 16);
      cellColors[i] = packed;
      solver.paintCell(i, nr | 0, ng | 0, nb | 0, stroke, this.tick);
      physics.kick(i, 0.55, stroke);
      touched.push(i);
    }
    if (touched.length) this.needsRender = true;
  }

  endStroke(): void {
    this.strokeCount = Math.max(0, this.strokeCount);
  }

  frame(): FrameStats {
    const now = performance.now();
    const dt = now - this.lastFrame;
    this.lastFrame = now;
    this.frames++;
    if (now - this.fpsClock > 500) {
      this.fps = (this.frames * 1000) / (now - this.fpsClock);
      this.frames = 0;
      this.fpsClock = now;
    }
    this.frameCount++;
    this.tick++;

    let t0 = performance.now();
    if (this.stage === 'solving' && this.runner) {
      const done = this.runner.step(this.solveBudget, now);
      this.needsRender = true;
      if (done) {
        this.stage = 'settling';
        this.settleFrames = 0;
        // 收尾不加速：要的是慢慢缓出
      }
    } else if (this.stage === 'live') {
      // 画板：持续用小半径做局部再平衡
      const deadline = now + this.solveBudget * 0.55;
      const chunk = 16384;
      do {
        this.solver.chunk(chunk, -1, this.tick);
      } while (performance.now() < deadline);
    } else if (this.stage === 'settling') {
      this.settleFrames++;
      if (this.physics.motion < 0.0015 || this.settleFrames > STATIC_SETTLE_MAX) {
        this.stage = 'idle';
      }
    }
    const tSolve = performance.now() - t0;
    t0 = performance.now();

    // ---- 播放形变：在「变换后」和「原图」之间来回 ----
    if (this.playing) {
      this.playTimer++;
      if (this.playTimer >= PLAY_HOLD) {
        this.playTimer = 0;
        this.playPhase = 1 - this.playPhase;
        this.physics.resetAge();
      }
      if (this.playPhase === 0) this.physics.setTargets(this.solver.pos, this.tick * 6);
      else this.physics.setIdentityTargets(this.tick * 6);
    } else {
      this.physics.setTargets(this.solver.pos, this.tick * 6);
    }
    this.physics.update();
    const tPhys = performance.now() - t0;
    t0 = performance.now();

    if (this.needsRender || this.physics.motion > 0.0005) {
      this.renderer.render(this.physics.px, this.physics.py, this.cellColors);
      this.needsRender = false;
    }
    const tRender = performance.now() - t0;
    this.timings.solve = tSolve;
    this.timings.phys = tPhys;
    this.timings.render = tRender;
    void dt;
    return this.stats;
  }

  /** 画板模式下每帧的求解预算（由外部按帧时间调节） */
  setSolveBudget(ms: number): void {
    this.solveBudget = ms;
  }

  /** 导出「分配结果」图：位置 p 的 n×n 方块取该位置细胞的颜色，最近邻放大。 */
  async exportPng(scale: number): Promise<Blob> {
    const n = this.n;
    const small = new OffscreenCanvas(n, n);
    const sctx = small.getContext('2d')!;
    const img = sctx.createImageData(n, n);
    const out = new Uint32Array(img.data.buffer);
    for (let p = 0; p < n * n; p++) {
      out[p] = (this.solver.col[p] | 0xff000000) >>> 0;
    }
    sctx.putImageData(img, 0, 0);
    const big = new OffscreenCanvas(n * scale, n * scale);
    const bctx = big.getContext('2d')!;
    bctx.imageSmoothingEnabled = false;
    bctx.drawImage(small, 0, 0, n * scale, n * scale);
    return big.convertToBlob({ type: 'image/png' });
  }
}












