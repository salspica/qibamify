/**
 * Obamify 核心：像素分配优化器
 * ------------------------------------------------------------------
 * 移植自 Spu7Nix/obamify (src/app/calculate/mod.rs)。
 *
 * 问题建模：把源图切成 n×n 个「细胞」，把目标图切成 n×n 个「位置」。
 * 求一个双射 assign: 位置 -> 细胞，使总代价最小：
 *
 *   cost(pos, cell) = color_dist²(cell, pos) * weight(pos)
 *                   + (spatial_dist²(cell, pos) * proximity)²
 *
 * color_dist² 为 RGB 欧氏距离平方，spatial_dist² 为网格距离平方，
 * weight 来自目标图的重要性蒙版（脸高、背景低）。
 *
 * 精确求解是 O(n⁶) 的匈牙利算法，n=128 不可行，因此原项目用随机交换的
 * 局部搜索（他们称之为 genetic）：
 *   - 随机挑位置 a，在半径 md 内挑位置 b
 *   - 计算两细胞交换后的总代价变化，变好就交换
 *   - md 随代数由 n 逐步收缩到 2，先粗排后精修（模拟退火）
 *
 * 画板模式再加一项「笔画粘性奖励」：细胞若被换到与自己同一笔相邻的位置，
 * 给一个巨大的负代价奖励，使一笔画不会碎成噪声，而是像一团液体流动。
 *
 * 性能要点：所有状态按「位置」存放（position-major），交换时只改动 a、b
 * 两个相邻下标的数组元素，随机访问全部落在同一批 cache line 上。
 */

export interface GridData {
  n: number;
  /** n*n*3 source colors (per cell) */
  src: Uint8Array;
  /** n*n*3 target colors (per position) */
  tgt: Uint8Array;
  /** n*n target importance weight, 0..255 */
  w: Float64Array | Uint8Array;
}

/** 笔画粘性奖励（代价单位）。见文件头。 */
export const STROKE_REWARD = 4.0e7;

/** 从未被画过的细胞用这个 tick，让它永远只有最小活动半径 */
export const NEVER_PAINTED = -1_000_000;

export class Solver {
  readonly n: number;
  readonly n2: number;
  readonly shift: number;
  readonly mask: number;

  /** position -> cell id */
  cells: Uint32Array;
  /** 每个细胞自己的颜色（打包 r|g<<8|b<<16）。这是权威数据。 */
  readonly cellColor: Int32Array;
  /** position -> 该位置细胞的颜色 = cellColor[cells[p]]（交换时一起换） */
  col: Int32Array;
  /** position -> 该位置细胞的 stroke id */
  stk: Uint32Array;
  /** position -> 该位置细胞最后一次被绘制的 tick */
  tck: Int32Array;
  /** position -> 该位置细胞当前代价（越小越好） */
  h: Float64Array;
  /** cell -> position，交换时维护（仅绘制时读，可为 O(n²) 重建） */
  pos: Uint32Array;
  /** position -> 目标颜色 + 权重 (r | g<<8 | b<<16 | w<<24) */
  readonly tgt: Int32Array;

  proximity = 13;
  useStrokes = true;

  private rng = 0x2f6e2b1 >>> 0;
  readonly mdTable: Float64Array;

  constructor(grid: GridData) {
    const n = grid.n;
    this.n = n;
    this.n2 = n * n;
    this.shift = Math.log2(n) | 0;
    this.mask = this.n2 - 1;

    const n2 = this.n2;
    this.cells = new Uint32Array(n2);
    this.col = new Int32Array(n2);
    this.cellColor = new Int32Array(n2);
    this.stk = new Uint32Array(n2);
    this.tck = new Int32Array(n2);
    this.h = new Float64Array(n2);
    this.pos = new Uint32Array(n2);
    this.tgt = new Int32Array(n2);

    for (let i = 0; i < n2; i++) {
      this.tgt[i] =
        grid.tgt[i * 3] | (grid.tgt[i * 3 + 1] << 8) | (grid.tgt[i * 3 + 2] << 16) | ((grid.w[i] & 255) << 24);
      const c = grid.src[i * 3] | (grid.src[i * 3 + 1] << 8) | (grid.src[i * 3 + 2] << 16);
      this.cellColor[i] = c;
      this.col[i] = c;
    }

    // 画板模式下每个细胞的可跳跃半径：刚被画到的细胞可以跑很远，
    // 越久没被画就越「恋家」，最终固定在 2 格以内。
    // （原版是 0.99^(age/30)，衰减太慢，整个画面会一直沸腾、无法安定）
    this.mdTable = new Float64Array(8192);
    const base = n / 4;
    for (let age = 0; age < this.mdTable.length; age++) {
      this.mdTable[age] = Math.max(2, Math.round(2 + (base - 2) * Math.exp(-age / 55)));
    }
    this.reset();
  }

  /** 换一个随机种子（同一次求解的可重复性靠它） */
  setSeed(s: number): void {
    this.rng = (s >>> 0) || 0x9e3779b9;
  }

  /** 恢复恒等分配（每个细胞回到原位）。 */
  reset(): void {
    const { n2, cells } = this;
    for (let i = 0; i < n2; i++) {
      cells[i] = i;
      this.pos[i] = i;
      this.stk[i] = 0;
      this.tck[i] = NEVER_PAINTED;
    }
    this.recomputeAll();
  }

  /** 用 cells 数组重建 pos / h。 */
  recomputeAll(): void {
    const { n2, cells } = this;
    for (let p = 0; p < n2; p++) this.pos[cells[p]] = p;
    for (let p = 0; p < n2; p++) this.h[p] = this.costAt(p);
  }

  private costAt(p: number): number {
    const c = this.col[p];
    const t = this.tgt[p];
    const dr = (c & 255) - (t & 255);
    const dg = ((c >> 8) & 255) - ((t >> 8) & 255);
    const db = ((c >> 16) & 255) - ((t >> 16) & 255);
    const w = (t >>> 24) & 255;
    const n = this.n;
    const dx = (this.cells[p] & (n - 1)) - (p & (n - 1));
    const dy = (this.cells[p] >> this.shift) - (p >> this.shift);
    const sp = (dx * dx + dy * dy) * this.proximity;
    return (dr * dr + dg * dg + db * db) * w + sp * sp;
  }

  /** 细胞 cell 放到位置 p 的基础代价（忽略笔画奖励）。 */
  costOfCellAt(cell: number, p: number): number {
    const c = this.col[this.pos[cell]];
    const t = this.tgt[p];
    const dr = (c & 255) - (t & 255);
    const dg = ((c >> 8) & 255) - ((t >> 8) & 255);
    const db = ((c >> 16) & 255) - ((t >> 16) & 255);
    const w = (t >>> 24) & 255;
    const n = this.n;
    const dx = (cell & (n - 1)) - (p & (n - 1));
    const dy = (cell >> this.shift) - (p >> this.shift);
    const sp = (dx * dx + dy * dy) * this.proximity;
    return (dr * dr + dg * dg + db * db) * w + sp * sp;
  }

  /** 把当前分配渲染成 n*n*3 的 RGB 图（位置 p 显示被分配到此的细胞颜色）。 */
  toRgb(out: Uint8Array): void {
    const { n2, col } = this;
    for (let p = 0; p < n2; p++) {
      const c = col[p];
      out[p * 3] = c & 255;
      out[p * 3 + 1] = (c >> 8) & 255;
      out[p * 3 + 2] = (c >> 16) & 255;
    }
  }

  /** 改颜色后让 col 与 cells 重新对齐（多尺度播种 / 清空画布后必须调用）。 */
  syncColors(): void {
    for (let p = 0; p < this.n2; p++) this.col[p] = this.cellColor[this.cells[p]];
  }

  /** 修改某细胞颜色（画板涂抹）。位置不变，但要刷新它的代价。 */
  setCellColor(cell: number, r: number, g: number, b: number): void {
    const packed = r | (g << 8) | (b << 16);
    this.cellColor[cell] = packed;
    const p = this.pos[cell];
    this.col[p] = packed;
    this.h[p] = this.costAt(p);
  }

  /** 记录一次涂抹：颜色 + 笔画 id + tick。 */
  paintCell(cell: number, r: number, g: number, b: number, strokeId: number, tick: number): void {
    const packed = r | (g << 8) | (b << 16);
    this.cellColor[cell] = packed;
    const p = this.pos[cell];
    this.col[p] = packed;
    this.stk[p] = strokeId;
    this.tck[p] = tick;
    this.h[p] = this.costAt(p);
  }

  /** 当前代价总和（诊断用）。 */
  totalCost(): number {
    let sum = 0;
    for (let p = 0; p < this.n2; p++) sum += this.h[p];
    return sum;
  }

  /** 直接设置某细胞的目标位置（用于多尺度初始化，之后需 recomputeAll）。 */
  setCellPosition(cell: number, p: number): void {
    this.cells[p] = cell;
  }

  /**
   * 跑 `attempts` 次随机交换尝试，返回实际交换次数。
   * @param md 固定半径；传 -1 表示按细胞年龄自适应（画板模式）
   * @param tick 当前帧计数
   */
  chunk(attempts: number, md: number, tick: number): number {
    const n = this.n;
    const n1 = n - 1;
    const shift = this.shift;
    const mask = this.mask;
    const cells = this.cells;
    const col = this.col;
    const stk = this.stk;
    const tck = this.tck;
    const h = this.h;
    const pos = this.pos;
    const tgt = this.tgt;
    const mdTable = this.mdTable;
    const prox = this.proximity;
    const useStrokes = this.useStrokes;
    const aged = md < 0;
    let rnd = this.rng;
    let swaps = 0;

    for (let k = 0; k < attempts; k++) {
      rnd = (Math.imul(rnd, 1664525) + 1013904223) | 0;
      const a = (rnd >>> 7) & mask;
      const ax = a & n1;
      const ay = a >>> shift;

      let r = md;
      if (aged) {
        let age = tick - tck[a];
        if (age < 0) age = 0;
        else if (age > 8191) age = 8191;
        r = mdTable[age];
      }
      let ri = r | 0;
      if (ri < 1) ri = 1;
      const span = 2 * ri + 1;
      const invSpan = span / 65536;

      rnd = (Math.imul(rnd, 1664525) + 1013904223) | 0;
      let bx = ax + ((((rnd >>> 7) & 65535) * invSpan) | 0) - ri;
      rnd = (Math.imul(rnd, 1664525) + 1013904223) | 0;
      let by = ay + ((((rnd >>> 7) & 65535) * invSpan) | 0) - ri;
      if (bx < 0) bx = 0;
      else if (bx > n1) bx = n1;
      if (by < 0) by = 0;
      else if (by > n1) by = n1;
      const b = (by << shift) | bx;
      if (b === a) continue;

      // 代价：a 处细胞搬到 b（b 是自由槽位则代价为 0）
      // ⚠ 空间项必须是「细胞的**原位** → 目标位置」的距离，
      //    不是 a、b 两个位置之间的距离（两者只差 md 格，会几乎免费）。
      const ca = col[a];
      const cb = col[b];
      const tb = tgt[b];
      const ta = tgt[a];
      const ka = cells[a];
      const kb = cells[b];
      let dr = (ca & 255) - (tb & 255);
      let dg = ((ca >> 8) & 255) - ((tb >> 8) & 255);
      let db = ((ca >> 16) & 255) - ((tb >> 16) & 255);
      let dx = (ka & n1) - bx;
      let dy = (ka >>> shift) - by;
      let sp = (dx * dx + dy * dy) * prox;
      let c1 = (dr * dr + dg * dg + db * db) * ((tb >>> 24) & 255) + sp * sp;

      // 代价：b 处细胞搬到 a
      dr = (cb & 255) - (ta & 255);
      dg = ((cb >> 8) & 255) - ((ta >> 8) & 255);
      db = ((cb >> 16) & 255) - ((ta >> 16) & 255);
      dx = (kb & n1) - ax;
      dy = (kb >>> shift) - ay;
      sp = (dx * dx + dy * dy) * prox;
      let c2 = (dr * dr + dg * dg + db * db) * ((ta >>> 24) & 255) + sp * sp;

      if (useStrokes) {
        const sA = stk[a];
        if (sA !== 0) {
          let hit = false;
          if (by > 0) { const q = b - n; if (q !== a && stk[q] === sA) hit = true; }
          if (!hit && by < n1) { const q = b + n; if (q !== a && stk[q] === sA) hit = true; }
          if (!hit && bx > 0) { const q = b - 1; if (q !== a && stk[q] === sA) hit = true; }
          if (!hit && bx < n1) { const q = b + 1; if (q !== a && stk[q] === sA) hit = true; }
          if (hit) c1 -= STROKE_REWARD;
        }
        const sB = stk[b];
        if (sB !== 0) {
          let hit = false;
          if (ay > 0) { const q = a - n; if (q !== b && stk[q] === sB) hit = true; }
          if (!hit && ay < n1) { const q = a + n; if (q !== b && stk[q] === sB) hit = true; }
          if (!hit && ax > 0) { const q = a - 1; if (q !== b && stk[q] === sB) hit = true; }
          if (!hit && ax < n1) { const q = a + 1; if (q !== b && stk[q] === sB) hit = true; }
          if (hit) c2 -= STROKE_REWARD;
        }
      }

      if (h[a] - c1 + (h[b] - c2) > 0) {
        const ka = cells[a];
        const kb = cells[b];
        cells[a] = kb;
        cells[b] = ka;
        col[a] = cb;
        col[b] = ca;
        const sa = stk[a];
        stk[a] = stk[b];
        stk[b] = sa;
        const ta2 = tck[a];
        tck[a] = tck[b];
        tck[b] = ta2;
        pos[ka] = b;
        pos[kb] = a;
        h[a] = c2;
        h[b] = c1;
        swaps++;
      }
    }
    this.rng = rnd;
    return swaps;
  }
}
