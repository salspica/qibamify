/**
 * Voronoi 渲染（CPU 版，用于没有 WebGL2 的环境）。
 * 对应 obamify 的 seed / jfa / shade 三个 shader。
 *
 * 加速靠「按桶压缩排序」：
 *   1. 计数排序把 16k 个细胞按所在桶排成连续数组（cpx / cpy / ccol）；
 *   2. 逐像素时 9 个候选全部是连续内存里的顺序访问，
 *      不用再沿着 heads/next 指针乱跳，省掉大量 cache miss。
 * 每个细胞都保留（不做近似），所以不会出现「空洞」。
 */

export type CellRenderer = {
  render(px: Float32Array, py: Float32Array, colors: Int32Array): void;
  /** 取上一帧的 RGBA 像素（导出 GIF 用）；拿不到就返回 null */
  snapshot?(): Uint8ClampedArray | null;
  /** 可选：调试信息（当前是用 GPU 还是 CPU） */
  debugInfo?(): string;
};

export class VoronoiRenderer implements CellRenderer {
  readonly R: number;
  readonly n: number;
  private n1: number;
  private ps: number;
  private bucketOf: Int32Array;
  private start: Int32Array;
  private cursor: Int32Array;
  private cpx: Float32Array;
  private cpy: Float32Array;
  private ccol: Int32Array;
  private ids: Int32Array;
  private out32: Uint32Array;
  private img: ImageData;
  private ctx: OffscreenCanvasRenderingContext2D;
  private bxOf: Int32Array;
  private byOf: Int32Array;

  constructor(canvas: OffscreenCanvas, n: number) {
    this.R = canvas.width;
    this.n = n;
    this.n1 = n - 1;
    this.ps = this.R / n;
    const n2 = n * n;
    this.bucketOf = new Int32Array(n2);
    this.start = new Int32Array(n2 + 1);
    this.cursor = new Int32Array(n2);
    this.cpx = new Float32Array(n2);
    this.cpy = new Float32Array(n2);
    this.ccol = new Int32Array(n2);
    this.ids = new Int32Array(this.R * this.R).fill(-1);
    this.bxOf = new Int32Array(this.R);
    this.byOf = new Int32Array(this.R);
    for (let i = 0; i < this.R; i++) {
      const b = Math.min(this.n1, (i / this.ps) | 0);
      this.bxOf[i] = b;
      this.byOf[i] = b;
    }
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw new Error('no 2d context');
    this.ctx = ctx;
    this.img = ctx.createImageData(this.R, this.R);
    this.out32 = new Uint32Array(this.img.data.buffer);
  }

  render(px: Float32Array, py: Float32Array, colors: Int32Array): void {
    const { R, n, n1, ps } = this;
    const n2 = n * n;
    const bucketOf = this.bucketOf;
    const start = this.start;
    const cursor = this.cursor;
    const cpx = this.cpx;
    const cpy = this.cpy;
    const ccol = this.ccol;
    const bxOf = this.bxOf;
    const byOf = this.byOf;

    // ---- 1. 计数排序：按桶把细胞压成连续数组 ----
    start.fill(0);
    for (let i = 0; i < n2; i++) {
      let bx = (px[i] / ps) | 0;
      let by = (py[i] / ps) | 0;
      if (bx < 0) bx = 0;
      else if (bx > n1) bx = n1;
      if (by < 0) by = 0;
      else if (by > n1) by = n1;
      const b = by * n + bx;
      bucketOf[i] = b;
      start[b + 1]++;
    }
    for (let b = 0; b < n2; b++) start[b + 1] += start[b];
    cursor.set(start.subarray(0, n2));
    for (let i = 0; i < n2; i++) {
      const p = cursor[bucketOf[i]]++;
      cpx[p] = px[i];
      cpy[p] = py[i];
      ccol[p] = colors[i];
    }

    // ---- 2. 逐像素：9 个桶里取最近 ----
    const out = this.out32;
    const ids = this.ids;
    let o = 0;
    for (let y = 0; y < R; y++) {
      const by = byOf[y];
      const y0 = by > 0 ? by - 1 : 0;
      const y1 = by < n1 ? by + 1 : n1;
      for (let x = 0; x < R; x++, o++) {
        const bx = bxOf[x];
        const x0 = bx > 0 ? bx - 1 : 0;
        const x1 = bx < n1 ? bx + 1 : n1;
        let bestD = 1e30;
        let bestC = -1;
        let bestJ = -1;
        for (let yy = y0; yy <= y1; yy++) {
          const base = yy * n;
          const rowEnd = start[base + x1 + 1];
          for (let j = start[base + x0]; j < rowEnd; j++) {
            const dx = cpx[j] - x;
            const dy = cpy[j] - y;
            const d = dx * dx + dy * dy;
            if (d < bestD) {
              bestD = d;
              bestC = ccol[j];
              bestJ = j;
            }
          }
        }
        if (bestC < 0) {
          // 3×3 全空（几乎不可能）：沿用上一帧，兜底全盘扫描
          let prev = ids[o];
          if (prev < 0) {
            let bd = 1e30;
            for (let j = 0; j < n2; j++) {
              const dx = px[j] - x;
              const dy = py[j] - y;
              const d = dx * dx + dy * dy;
              if (d < bd) {
                bd = d;
                prev = j;
              }
            }
          }
          ids[o] = prev;
          bestC = colors[prev >= 0 ? prev : 0];
        } else {
          ids[o] = bestJ;
        }
        out[o] = (bestC | 0xff000000) >>> 0;
      }
    }
    this.ctx.putImageData(this.img, 0, 0);
  }

  /** 上一帧的 RGBA（ImageData 本来就是自上而下，直接给） */
  snapshot(): Uint8ClampedArray {
    return this.img.data;
  }
}

