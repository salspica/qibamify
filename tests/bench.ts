/** 内层循环微基准：定位瓶颈。 */
import { Solver } from '../src/engine/solver.ts';

const N = 128;
const n2 = N * N;
const src = new Uint8Array(n2 * 3);
const tgt = new Uint8Array(n2 * 3);
const w = new Float64Array(n2);
for (let i = 0; i < n2; i++) {
  src[i * 3] = (Math.random() * 256) | 0;
  src[i * 3 + 1] = (Math.random() * 256) | 0;
  src[i * 3 + 2] = (Math.random() * 256) | 0;
  tgt[i * 3] = (i * 7) & 255;
  tgt[i * 3 + 1] = (i * 13) & 255;
  tgt[i * 3 + 2] = (i * 29) & 255;
  w[i] = 255;
}

function bench(name: string, fn: (attempts: number) => number) {
  fn(2_000_000); // warmup
  const A = 30_000_000;
  const t0 = performance.now();
  const swaps = fn(A);
  const dt = performance.now() - t0;
  console.log(`${name.padEnd(26)} ${(A / dt / 1000).toFixed(1)}M/s  swaps=${swaps}  ${(dt).toFixed(0)}ms`);
  return A / dt / 1000;
}

// ---- 1) 完整 solver.chunk ----
const s = new Solver({ n: N, src: src.slice(), tgt: tgt.slice(), w: w.slice() });
s.useStrokes = false;
bench('solver.chunk (aged=32)', (a) => s.chunk(a, 32, 0));
bench('solver.chunk (aged=4)', (a) => s.chunk(a, 4, 0));

// ---- 2) 手写等价内核（无 stroke、无 aged、无 pos） ----
function rawKernel(attempts: number): number {
  const cells = s.cells;
  const col = s.col;
  const h = s.h;
  const T = s.tgt;
  const mask = n2 - 1;
  const n1 = N - 1;
  const shift = 7;
  const prox = 13;
  let rnd = 12345;
  let swaps = 0;
  const ri = 8;
  const span = 2 * ri + 1;
  const invSpan = span / 65536;
  for (let k = 0; k < attempts; k++) {
    rnd = (Math.imul(rnd, 1664525) + 1013904223) | 0;
    const a = (rnd >>> 7) & mask;
    const ax = a & n1;
    const ay = a >>> shift;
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
    const ca = col[a];
    const cb = col[b];
    const tb = T[b];
    const ta = T[a];
    const dx = ax - bx;
    const dy = ay - by;
    const sp = (dx * dx + dy * dy) * prox;
    const sp2 = sp * sp;
    let dr = (ca & 255) - (tb & 255);
    let dg = ((ca >> 8) & 255) - ((tb >> 8) & 255);
    let db = ((ca >> 16) & 255) - ((tb >> 16) & 255);
    const c1 = (dr * dr + dg * dg + db * db) * ((tb >>> 24) & 255) + sp2;
    dr = (cb & 255) - (ta & 255);
    dg = ((cb >> 8) & 255) - ((ta >> 8) & 255);
    db = ((cb >> 16) & 255) - ((ta >> 16) & 255);
    const c2 = (dr * dr + dg * dg + db * db) * ((ta >>> 24) & 255) + sp2;
    if (h[a] - c1 + (h[b] - c2) > 0) {
      const ka = cells[a];
      const kb = cells[b];
      cells[a] = kb;
      cells[b] = ka;
      col[a] = cb;
      col[b] = ca;
      h[a] = c2;
      h[b] = c1;
      swaps++;
    }
  }
  return swaps;
}
bench('raw kernel (no pos/stroke)', rawKernel);

// ---- 3) 只算不算（测量纯算术成本） ----
function arithOnly(attempts: number): number {
  const col = s.col;
  const T = s.tgt;
  const mask = n2 - 1;
  const n1 = N - 1;
  const prox = 13;
  let rnd = 12345;
  let acc = 0;
  const ri = 8;
  const span = 2 * ri + 1;
  const invSpan = span / 65536;
  for (let k = 0; k < attempts; k++) {
    rnd = (Math.imul(rnd, 1664525) + 1013904223) | 0;
    const a = (rnd >>> 7) & mask;
    const ax = a & n1;
    const ay = a >>> 7;
    rnd = (Math.imul(rnd, 1664525) + 1013904223) | 0;
    let bx = ax + ((((rnd >>> 7) & 65535) * invSpan) | 0) - ri;
    rnd = (Math.imul(rnd, 1664525) + 1013904223) | 0;
    let by = ay + ((((rnd >>> 7) & 65535) * invSpan) | 0) - ri;
    if (bx < 0) bx = 0;
    else if (bx > n1) bx = n1;
    if (by < 0) by = 0;
    else if (by > n1) by = n1;
    const b = (by << 7) | bx;
    const ca = col[a];
    const tb = T[b];
    const dx = ax - bx;
    const dy = ay - by;
    const sp = (dx * dx + dy * dy) * prox;
    const sp2 = sp * sp;
    let dr = (ca & 255) - (tb & 255);
    let dg = ((ca >> 8) & 255) - ((tb >> 8) & 255);
    let db = ((ca >> 16) & 255) - ((tb >> 16) & 255);
    acc += (dr * dr + dg * dg + db * db) * ((tb >>> 24) & 255) + sp2;
  }
  return acc > 1e300 ? 1 : 0;
}
bench('arith only', arithOnly);
