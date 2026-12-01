/** 图像加载 / 方框裁剪 / 网格化 */

export interface Crop {
  /** -1 最左/最上，0 居中，1 最右/最下 */
  x: number;
  y: number;
  /** 1 = 恰好填满（cover），>1 放大 */
  zoom: number;
}

export const IDENTITY_CROP: Crop = { x: 0, y: 0, zoom: 1 };

export function loadImageFromUrl(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`无法加载图片: ${url}`));
    img.src = url;
  });
}

export function loadImageFromFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片解析失败'));
      img.src = reader.result as string;
    };
    reader.onerror = () => reject(new Error('文件读取失败'));
    reader.readAsDataURL(file);
  });
}

/** 计算 cover 裁剪后的源矩形 */
function coverRect(img: HTMLImageElement, crop: Crop) {
  const zoom = Math.max(1, crop.zoom);
  const side = Math.min(img.naturalWidth, img.naturalHeight) / zoom;
  const maxX = img.naturalWidth - side;
  const maxY = img.naturalHeight - side;
  const nx = (Math.max(-1, Math.min(1, crop.x)) + 1) * 0.5;
  const ny = (Math.max(-1, Math.min(1, crop.y)) + 1) * 0.5;
  return { sx: nx * maxX, sy: ny * maxY, side };
}

/** 把图片按裁剪状态画进 size×size 的画布 */
export function paintCover(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  img: HTMLImageElement,
  crop: Crop,
  size: number,
  background = '#000',
): void {
  ctx.save();
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, size, size);
  const { sx, sy, side } = coverRect(img, crop);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
  ctx.restore();
}

/** 取出 n×n 的 RGB 网格（透明像素合成到黑底）。 */
export function extractGrid(img: HTMLImageElement, crop: Crop, n: number): Uint8Array {
  const src = cropToImageData(img, crop);
  const rgb = lanczos3Rgb(src.data, src.w, src.h, n, n);
  const out = new Uint8Array(n * n * 3);
  for (let i = 0; i < n * n * 3; i++) out[i] = rgb[i];
  return out;
}

/** 取出权重蒙版（灰度，取红通道） */
export function extractWeights(img: HTMLImageElement, crop: Crop, n: number): Float64Array {
  const src = cropToImageData(img, crop);
  const rgb = lanczos3Rgb(src.data, src.w, src.h, n, n);
  const out = new Float64Array(n * n);
  for (let i = 0; i < n * n; i++) out[i] = rgb[i * 3];
  return out;
}

/**
 * 把裁剪区域先 drawImage 到「接近原始尺寸」的中间画布（最大 1024），
 * 再用 Lanczos3 缩到网格尺寸。直接用 canvas 的 drawImage 缩小会把细节糊掉，
 * 而 obamify 原版用的是 Lanczos3——这里对齐它。
 */
function cropToImageData(img: HTMLImageElement, crop: Crop, maxSide = 1024) {
  const { sx, sy, side } = coverRect(img, crop);
  let s = Math.min(maxSide, Math.max(1, Math.round(side)));
  // 太小的图放大一点再缩，避免极端情况下的锯齿
  if (s < 8) s = 8;
  const canvas = document.createElement('canvas');
  canvas.width = s;
  canvas.height = s;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, s, s);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, sx, sy, side, side, 0, 0, s, s);
  return { data: ctx.getImageData(0, 0, s, s).data, w: s, h: s };
}

function lanczos(x: number): number {
  if (x === 0) return 1;
  if (x <= -3 || x >= 3) return 0;
  const px = Math.PI * x;
  return (3 * Math.sin(px) * Math.sin(px / 3)) / (px * px);
}

/** 可分离的 Lanczos3 缩放，返回 RGB 浮点数组（0..255）。 */
export function lanczos3Rgb(
  src: Uint8ClampedArray,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Float32Array {
  const ch = 4;
  // --- 水平 ---
  const tmp = new Float32Array(sh * dw * 3);
  const fx = sw / dw;
  const supportX = Math.max(1, fx * 3);
  const wx: Float32Array[] = [];
  const ix: Int32Array[] = [];
  for (let x = 0; x < dw; x++) {
    const center = (x + 0.5) * fx - 0.5;
    const from = Math.max(0, Math.ceil(center - supportX));
    const to = Math.min(sw - 1, Math.floor(center + supportX));
    const n = to - from + 1;
    const wgt = new Float32Array(n);
    const idx = new Int32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = lanczos((from + i - center) / fx);
      wgt[i] = v;
      idx[i] = from + i;
      sum += v;
    }
    if (sum !== 0) for (let i = 0; i < n; i++) wgt[i] /= sum;
    wx.push(wgt);
    ix.push(idx);
  }
  for (let y = 0; y < sh; y++) {
    const row = y * sw;
    for (let x = 0; x < dw; x++) {
      const wgt = wx[x];
      const idx = ix[x];
      let r = 0;
      let g = 0;
      let b = 0;
      for (let k = 0; k < wgt.length; k++) {
        const o = (row + idx[k]) * ch;
        const w = wgt[k];
        r += src[o] * w;
        g += src[o + 1] * w;
        b += src[o + 2] * w;
      }
      const t = (y * dw + x) * 3;
      tmp[t] = r;
      tmp[t + 1] = g;
      tmp[t + 2] = b;
    }
  }
  // --- 垂直 ---
  const out = new Float32Array(dw * dh * 3);
  const fy = sh / dh;
  const supportY = Math.max(1, fy * 3);
  for (let y = 0; y < dh; y++) {
    const center = (y + 0.5) * fy - 0.5;
    const from = Math.max(0, Math.ceil(center - supportY));
    const to = Math.min(sh - 1, Math.floor(center + supportY));
    const n = to - from + 1;
    const wgt = new Float32Array(n);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = lanczos((from + i - center) / fy);
      wgt[i] = v;
      sum += v;
    }
    if (sum !== 0) for (let i = 0; i < n; i++) wgt[i] /= sum;
    for (let x = 0; x < dw; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let i = 0; i < n; i++) {
        const o = ((from + i) * dw + x) * 3;
        const w = wgt[i];
        r += tmp[o] * w;
        g += tmp[o + 1] * w;
        b += tmp[o + 2] * w;
      }
      const t = (y * dw + x) * 3;
      out[t] = Math.max(0, Math.min(255, r));
      out[t + 1] = Math.max(0, Math.min(255, g));
      out[t + 2] = Math.max(0, Math.min(255, b));
    }
  }
  return out;
}

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
