/** 质量实验：预算 / 金字塔层数 对脸部细节的影响 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng, resizeRaster } from './png.ts';
import { Solver, type GridData } from '../src/engine/solver.ts';
import { StaticRunner, makeCoarseGrid, DEFAULT_RUNNER, seedFromCoarse, type RunnerConfig } from '../src/engine/solve.ts';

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

function solvePyramid(levels: number[], cfg: Partial<RunnerConfig>): { fine: Solver; ms: number } {
  const solvers = levels.map((n) => {
    const g = n === N ? grid : makeCoarseGrid(grid, n);
    const s = new Solver(g);
    s.useStrokes = false;
    return s;
  });
  const t0 = performance.now();
  for (let i = 0; i < solvers.length; i++) {
    const isLast = i === solvers.length - 1;
    if (!isLast) {
      const c = { ...DEFAULT_RUNNER, ...cfg, coarseGens: 70 };
      const runner = new StaticRunner(solvers[i], null, { ...c, fineMdStart: solvers[i].n, fineDecay: 0.9 });
      while (!runner.step(200));
    } else {
      seedFromCoarse(solvers[i], solvers[i - 1]);
      const c = { ...DEFAULT_RUNNER, ...cfg };
      const runner = new StaticRunner(solvers[i], null, c);
      while (!runner.step(200));
    }
  }
  return { fine: solvers[solvers.length - 1], ms: performance.now() - t0 };
}

function run(name: string, levels: number[], cfg: Partial<RunnerConfig>) {
  const { fine, ms } = solvePyramid(levels, cfg);
  const img = new Uint8Array(N * N * 3);
  fine.toRgb(img);
  writeFileSync(join(outDir, `${name}.png`), encodePng({ width: N, height: N, rgb: img }, 4));
  // 脸部区域 1:1 裁切，方便人眼比较
  const face = new Uint8Array(64 * 64 * 3 * 4);
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      for (let s = 0; s < 4; s++) {
        for (let t = 0; t < 4; t++) {
          const si = ((y * 2 + 32) * N + (x * 2 + 32)) * 3;
          const di = (((y * 4 + t) * 256) + (x * 4 + s)) * 3;
          face[di] = img[si];
          face[di + 1] = img[si + 1];
          face[di + 2] = img[si + 2];
        }
      }
    }
  }
  writeFileSync(join(outDir, `${name}-face.png`), encodePng({ width: 256, height: 256, rgb: face }));
  console.log(`${name.padEnd(14)} ${(ms / 1000).toFixed(2)}s cost=${fine.totalCost().toExponential(4)}`);
}

run('p2-default', [32, 128], {});
run('p3-default', [32, 64, 128], {});
run('p3-slow', [32, 64, 128], { fineMdStart: 8, fineDecay: 0.97, finePerPixel: 120 });
run('p2-slow', [32, 128], { fineMdStart: 9, fineDecay: 0.97, finePerPixel: 120 });
