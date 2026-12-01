/**
 * 求解调度：多尺度（coarse-to-fine）退火。
 *
 * 单尺度从 md=n 一直退火到 md=2 需要几百代，而 md 很大时几乎 99.9% 的随机
 * 交换都是无效的，浪费算力。改成：
 *   1. 先在 n/4 的粗网格上完整退火，把「大块结构」摆对；
 *   2. 把粗解按 4×4 块放大成细网格初值，再在 md≈8→2 做局部精修。
 * 这样总交换次数减少一个数量级，质量反而更稳。
 */
import { Solver, type GridData } from './solver';

/** 面积平均下采样（保持 n 为 2 的幂）。 */
export function makeCoarseGrid(g: GridData, cn: number): GridData {
  const n = g.n;
  const k = n / cn;
  const src = new Uint8Array(cn * cn * 3);
  const tgt = new Uint8Array(cn * cn * 3);
  const w = new Float64Array(cn * cn);
  const box = (from: Uint8Array, to: Uint8Array) => {
    for (let y = 0; y < cn; y++) {
      for (let x = 0; x < cn; x++) {
        let r = 0, gg = 0, b = 0;
        for (let j = 0; j < k; j++) {
          for (let i = 0; i < k; i++) {
            const o = ((y * k + j) * n + (x * k + i)) * 3;
            r += from[o];
            gg += from[o + 1];
            b += from[o + 2];
          }
        }
        const o = (y * cn + x) * 3;
        const cnt = k * k;
        to[o] = r / cnt;
        to[o + 1] = gg / cnt;
        to[o + 2] = b / cnt;
      }
    }
  };
  box(g.src, src);
  box(g.tgt, tgt);
  for (let y = 0; y < cn; y++) {
    for (let x = 0; x < cn; x++) {
      let a = 0;
      for (let j = 0; j < k; j++) {
        for (let i = 0; i < k; i++) a += Number(g.w[(y * k + j) * n + (x * k + i)]);
      }
      w[y * cn + x] = a / (k * k);
    }
  }
  return { n: cn, src, tgt, w };
}

/** 用粗解播种细解：粗网格每格对应细网格的 k×k 块。 */
export function seedFromCoarse(fine: Solver, coarse: Solver): void {
  const k = fine.n / coarse.n;
  const nc = coarse.n;
  const posC = coarse.pos;
  for (let cy = 0; cy < nc; cy++) {
    for (let cx = 0; cx < nc; cx++) {
      const dp = posC[cy * nc + cx];
      const dx = dp % nc;
      const dy = (dp / nc) | 0;
      for (let j = 0; j < k; j++) {
        for (let i = 0; i < k; i++) {
          const fCell = (cy * k + j) * fine.n + (cx * k + i);
          const d = (dy * k + j) * fine.n + (dx * k + i);
          fine.setCellPosition(fCell, d);
        }
      }
    }
  }
  fine.syncColors();
  fine.recomputeAll();
}

export interface RunnerConfig {
  /** 粗网格边长，0 表示不做粗解 */
  coarseN: number;
  /** 粗解阶段代数与每代每像素尝试次数 */
  coarseGens: number;
  coarsePerPixel: number;
  /** 细化阶段 md 的起点与终点 */
  fineMdStart: number;
  fineMdEnd: number;
  fineDecay: number;
  finePerPixel: number;
  /** 收敛判定：一代内交换次数低于此值即认为稳定 */
  settleSwaps: number;
}

export const DEFAULT_RUNNER: RunnerConfig = {
  coarseN: 32,
  coarseGens: 42,
  coarsePerPixel: 48,
  // 细阶段从 md=12 起步：够修正粗解的 4×4 块边界，又不至于把「色差本来就小」
  // 的素材（亮、低对比度）搅成噪点。
  fineMdStart: 12,
  fineMdEnd: 2,
  fineDecay: 0.93,
  finePerPixel: 36,
  settleSwaps: 12,
};

export interface RunnerState {
  stage: 'coarse' | 'fine' | 'done';
  md: number;
  gen: number;
  progress: number;
  lastSwaps: number;
}

/** 分步执行的退火求解器：每次 step() 只跑 budgetMs 毫秒，方便和渲染交织。 */
export class StaticRunner {
  readonly fine: Solver;
  readonly coarse: Solver | null;
  private cfg: RunnerConfig;
  private md: number;
  private gen = 0;
  private totalGens: number;
  private lastSwaps = 0;
  private stage: 'coarse' | 'fine' | 'done' = 'coarse';
  /** 本代还剩多少次交换尝试（一代会被拆成很多小片，保证不吃满一帧） */
  private genLeft = 0;
  private genSwaps = 0;

  constructor(fine: Solver, coarse: Solver | null, cfg: RunnerConfig = DEFAULT_RUNNER) {
    this.fine = fine;
    this.coarse = coarse;
    this.cfg = cfg;
    this.totalGens = cfg.coarseGens + Math.ceil(Math.log(cfg.fineMdEnd / cfg.fineMdStart) / Math.log(cfg.fineDecay));
    if (!coarse) {
      this.stage = 'fine';
      this.md = cfg.fineMdStart * (fine.n / 128);
    } else {
      this.md = coarse.n;
    }
  }

  get state(): RunnerState {
    const done = this.stage === 'done';
    return {
      stage: this.stage,
      md: this.md,
      gen: this.gen,
      progress: done ? 1 : Math.min(0.999, this.gen / this.totalGens),
      lastSwaps: this.lastSwaps,
    };
  }

  private beginGeneration(): void {
    const solver = this.stage === 'coarse' ? this.coarse! : this.fine;
    const perPixel = this.stage === 'coarse' ? this.cfg.coarsePerPixel : this.cfg.finePerPixel;
    this.genLeft = perPixel * solver.n2;
    this.genSwaps = 0;
  }

  private endGeneration(): void {
    this.lastSwaps = this.genSwaps;
    this.gen++;
    if (this.stage === 'coarse') {
      this.md = Math.max(2, this.md * 0.94);
      if (this.gen >= this.cfg.coarseGens) {
        seedFromCoarse(this.fine, this.coarse!);
        this.stage = 'fine';
        this.md = this.cfg.fineMdStart;
        this.gen = this.cfg.coarseGens;
      }
    } else {
      this.md *= this.cfg.fineDecay;
      if (this.md <= this.cfg.fineMdEnd || (this.md < 4 && this.genSwaps <= this.cfg.settleSwaps)) {
        this.stage = 'done';
        this.md = this.cfg.fineMdEnd;
        this.gen = this.totalGens;
      }
    }
  }

  /** 跑一段预算内的计算。返回是否已完成。 */
  step(budgetMs: number, now = performance.now()): boolean {
    if (this.stage === 'done') return true;
    const target = now + budgetMs;
    // 每次只跑一小片（约 0.15ms），既不让一帧超时，也不改变随机序列
    const SLICE = 4096;
    do {
      if (this.genLeft <= 0) this.beginGeneration();
      const solver = this.stage === 'coarse' ? this.coarse! : this.fine;
      const md = this.stage === 'coarse' ? this.md : Math.max(2, Math.round(this.md));
      const take = Math.min(this.genLeft, SLICE);
      this.genSwaps += solver.chunk(take, md, 0);
      this.genLeft -= take;
      if (this.genLeft <= 0) this.endGeneration();
    } while (performance.now() < target && (this.stage as string) !== 'done');
    return (this.stage as string) === 'done';
  }
}

