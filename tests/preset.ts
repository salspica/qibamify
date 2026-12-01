/** 用 cat 样例复现：检查是否 Node 端也失败 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodePng, encodePng } from './png.ts';
import { lanczos3Rgb } from '../src/ui/image.ts';
import { Solver, type GridData } from '../src/engine/solver.ts';
import { StaticRunner, makeCoarseGrid } from '../src/engine/solve.ts';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..', '..', 'obamify');
const N = 128;

const toRgba = (r: { width: number; height: number; rgb: Uint8Array }) => {
  const a = new Uint8ClampedArray(r.width * r.height * 4);
  for (let i = 0; i < r.width * r.height; i++) {
    a[i * 4] = r.rgb[i * 3];
    a[i * 4 + 1] = r.rgb[i * 3 + 1];
    a[i * 4 + 2] = r.rgb[i * 3 + 2];
    a[i * 4 + 3] = 255;
  }
  return a;
};
const gridify = (r: { width: number; height: number; rgb: Uint8Array }) => {
  const f = lanczos3Rgb(toRgba(r), r.width, r.height, N, N);
  const u = new Uint8Array(N * N * 3);
  for (let i = 0; i < N * N * 3; i++) u[i] = f[i];
  return u;
};

const name = process.argv[2] ?? 'cat';
const srcR = decodePng(readFileSync(join(repo, 'presets', name, 'source.png')));
const tgtR = decodePng(readFileSync(join(repo, 'src', 'app', 'calculate', 'target256.png')));
const wR = decodePng(readFileSync(join(repo, 'src', 'app', 'calculate', 'weights256.png')));
const wf = lanczos3Rgb(toRgba(wR), wR.width, wR.height, N, N);
const w = new Float64Array(N * N);
for (let i = 0; i < N * N; i++) w[i] = wf[i * 3];

const grid: GridData = { n: N, src: gridify(srcR), tgt: gridify(tgtR), w };
const fine = new Solver(grid);
fine.useStrokes = false;
const coarse = new Solver(makeCoarseGrid(grid, 32));
coarse.useStrokes = false;
const runner = new StaticRunner(fine, coarse);
const t0 = performance.now();
while (!runner.step(1000));
const img = new Uint8Array(N * N * 3);
fine.toRgb(img);
writeFileSync(join(here, '.tmp', `node-${name}.png`), encodePng({ width: N, height: N, rgb: img }, 4));
console.log(name, 'cost', fine.totalCost().toExponential(4), 'time', ((performance.now() - t0) / 1000).toFixed(2) + 's');
