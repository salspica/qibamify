/**
 * 离线验证：用 obamify 仓库自带的 preset 复现其 output.png，
 * 顺带对比单尺度 / 多尺度求解的质量与耗时。
 *
 *   npm test
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng, resizeRaster } from './png.ts';
import { Solver, type GridData } from '../src/engine/solver.ts';
import { StaticRunner, makeCoarseGrid, DEFAULT_RUNNER } from '../src/engine/solve.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', 'obamify');
const outDir = join(here, '.tmp');
mkdirSync(outDir, { recursive: true });

const N = 128;

const load = (p: string) => decodePng(readFileSync(p));

const src = load(join(repo, 'presets', 'blackhole', 'source.png'));
const tgt = load(join(repo, 'presets', 'blackhole', 'target.png'));
const wRaster = resizeRaster(load(join(repo, 'src', 'app', 'calculate', 'weights256.png')), N);
const w = new Float64Array(N * N);
for (let i = 0; i < N * N; i++) w[i] = wRaster.rgb[i * 3];

const grid: GridData = { n: N, src: src.rgb, tgt: tgt.rgb, w };

function write(name: string, rgb: Uint8Array, size = N) {
  writeFileSync(join(outDir, name), encodePng({ width: size, height: size, rgb }, 4));
}

// ---------------------------------------------------------------- 吞吐量
{
  const s = new Solver(grid);
  s.useStrokes = false;
  const t0 = performance.now();
  const attempts = 40_000_000;
  s.chunk(attempts, -1, 100);
  const dt = performance.now() - t0;
  console.log(`throughput: ${(attempts / dt / 1000).toFixed(1)}M attempts/s  (${(dt).toFixed(0)}ms for 40M)`);
}

// ---------------------------------------------------------------- 单尺度
{
  const s = new Solver(grid);
  s.useStrokes = false;
  const t0 = performance.now();
  let md = N;
  let gen = 0;
  let swaps = 0;
  while (md > 2) {
    swaps = s.chunk(24 * N * N, md, 0);
    gen++;
    md = Math.max(2, md * 0.94);
    if (md <= 3 && swaps < 10) break;
  }
  const dt = performance.now() - t0;
  const img = new Uint8Array(N * N * 3);
  s.toRgb(img);
  write('single.png', img);
  console.log(`single-scale: gens=${gen} time=${dt.toFixed(0)}ms lastSwaps=${swaps} cost=${s.totalCost().toExponential(3)}`);
}

// ---------------------------------------------------------------- 多尺度
{
  const fine = new Solver(grid);
  fine.useStrokes = false;
  const coarse = new Solver(makeCoarseGrid(grid, DEFAULT_RUNNER.coarseN));
  coarse.useStrokes = false;
  const runner = new StaticRunner(fine, coarse);
  const t0 = performance.now();
  let last = 0;
  while (!runner.step(500)) {
    last = performance.now() - t0;
    if (last > 60_000) break;
  }
  const dt = performance.now() - t0;
  const img = new Uint8Array(N * N * 3);
  fine.toRgb(img);
  write('multi.png', img);
  console.log(`multi-scale: gens=${runner.state.gen} time=${dt.toFixed(0)}ms cost=${fine.totalCost().toExponential(3)}`);
}

write('source.png', src.rgb);
console.log('written to', outDir);
