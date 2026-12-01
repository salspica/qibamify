/** 主线程 <-> Worker 的消息协议 */
import type { FrameStats, Mode } from './engine';

export interface InitPayload {
  n: number;
  R: number;
  src: Uint8Array;
  tgt: Uint8Array;
  w: Float64Array;
  mode: Mode;
  proximity: number;
  solveBudget: number;
  seed?: number;
  /** 强制用 CPU 渲染（?nogl=1，用于调试 / 对比） */
  noGL?: boolean;
}

export type ToWorker =
  | { t: 'init'; opts: InitPayload; canvas?: OffscreenCanvas }
  | { t: 'proximity'; v: number }
  | {
      t: 'paint';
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
  | { t: 'clear'; kind: 'blank' | 'target' }
  | { t: 'export'; id: number; scale: number }
  | { t: 'gif'; fps: number; size: number; secondsPerPhase: number }
  | { t: 'budget'; ms: number }
  | { t: 'play'; on: boolean }
  | { t: 'wake' }
  | { t: 'pause' }
  | { t: 'resume' };

export type FromWorker =
  | { t: 'ready' }
  | { t: 'stats'; stats: FrameStats }
  | { t: 'png'; id: number; blob: Blob }
  | { t: 'gifProgress'; pct: number }
  | { t: 'gif'; blob: Blob }
  | { t: 'error'; message: string };


