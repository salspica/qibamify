/// <reference lib="webworker" />
/**
 * Worker 入口：持有 OffscreenCanvas，跑 60fps 的
 *   [求解 -> 物理 -> 渲染] 循环，主线程只负责 UI 和输入。
 */
import { Engine } from './engine';
import type { FromWorker, InitPayload, ToWorker } from './protocol';

let engine: Engine | null = null;
let canvasObj: OffscreenCanvas | null = null;
let running = false;
let paused = false;
let lastStats = 0;

const post = (msg: FromWorker) => (self as unknown as Worker).postMessage(msg);

self.onmessage = async (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  try {
    switch (msg.t) {
      case 'init':
        if (msg.canvas) canvasObj = msg.canvas;
        if (!canvasObj) throw new Error('canvas 未初始化');
        engine = new Engine({ ...msg.opts, canvas: canvasObj });
        paused = false;
        post({ t: 'ready' });
        wake();
        break;
      case 'proximity':
        engine?.setProximity(msg.v);
        wake();
        break;
      case 'paint':
        engine?.paintSegment(msg.x0, msg.y0, msg.x1, msg.y1, msg.radius, msg.r, msg.g, msg.b, msg.alpha, msg.newStroke);
        wake();
        break;
      case 'clear':
        engine?.resetCanvas(msg.kind);
        wake();
        break;
      case 'budget':
        engine?.setSolveBudget(msg.ms);
        break;
      case 'export': {
        if (!engine) break;
        const blob = await engine.exportPng(msg.scale);
        post({ t: 'png', id: msg.id, blob });
        break;
      }
      case 'gif': {
        if (!engine) break;
        // 录制期间停掉实时循环，逐帧推进才有稳定的时间线
        running = false;
        try {
          const blob = await engine.captureGif(
            { fps: msg.fps, size: msg.size, secondsPerPhase: msg.secondsPerPhase },
            (pct) => post({ t: 'gifProgress', pct }),
          );
          post({ t: 'gif', blob });
        } finally {
          wake();
        }
        break;
      }
      case 'play':
        engine?.setPlaying(msg.on);
        wake();
        break;
      case 'pause':
        paused = true;
        break;
      case 'resume':
        paused = false;
        wake();
        break;
      case 'wake':
        wake();
        break;
    }
  } catch (err) {
    post({ t: 'error', message: err instanceof Error ? err.message : String(err) });
  }
};

function wake() {
  if (running || paused || !engine) return;
  running = true;
  tick();
}

/** Worker 里没有 rAF，用 setTimeout 顶到 ~60fps */
function tick() {
  if (!engine) {
    running = false;
    return;
  }
  if (paused) {
    running = false;
    return;
  }
  const t0 = performance.now();
  const stats = engine.frame();
  if (t0 - lastStats > 120) {
    lastStats = t0;
    post({ t: 'stats', stats });
  }
  if (!stats.alive) {
    running = false;
    post({ t: 'stats', stats });
    return;
  }
  const elapsed = performance.now() - t0;
  // 静止后只是轻微呼吸，降到 30fps 省电
  const interval = stats.stage === 'idle' ? 30 : 15;
  setTimeout(tick, Math.max(0, interval - elapsed));
}

export type { InitPayload };

