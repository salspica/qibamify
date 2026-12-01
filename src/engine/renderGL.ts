/**
 * WebGL2 版 Voronoi 渲染（对齐 obamify.com 的观感：全分辨率、边缘平滑的多边形色块）。
 *
 * 原项目用 wgpu 的 seed → JFA → shade 三个 pass。这里用一个更直接的做法：
 *   1. CPU 把 16k 个细胞按所在桶压成 (桶 × K) 的查询表（K=2，桶里最多两个细胞）；
 *   2. 片元着色器对自己的 3×3 桶取最多 18 个候选，算最近的那个，直接上色。
 * 一次 draw call 搞定，1080p 也是 GPU 免费。
 */
import type { CellRenderer } from './render';

const VERT = `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uCells;    // (n*n) x K, RGBA32F: x, y, packedRGB, valid
uniform int uN;
uniform int uK;
uniform vec2 uSize;
uniform vec3 uFallback;   // 实在找不到细胞时用的兜底色（全体平均色），避免出现黑缝

out vec4 fragColor;

void main() {
  int bx = int(gl_FragCoord.x);
  int by = int(uSize.y) - 1 - int(gl_FragCoord.y);
  vec2 fp = vec2(float(bx) + 0.5, float(by) + 0.5);

  float ps = uSize.x / float(uN);
  int cx = clamp(int(fp.x / ps), 0, uN - 1);
  int cy = clamp(int(fp.y / ps), 0, uN - 1);
  int x0 = max(cx - 1, 0);
  int x1 = min(cx + 1, uN - 1);
  int y0 = max(cy - 1, 0);
  int y1 = min(cy + 1, uN - 1);

  float bestD = 1e30;
  float bestC = 0.0;
  bool found = false;

  for (int yy = y0; yy <= y1; yy++) {
    for (int xx = x0; xx <= x1; xx++) {
      int bucket = yy * uN + xx;
      for (int k = 0; k < uK; k++) {
        vec4 c = texelFetch(uCells, ivec2(bucket, k), 0);
        if (c.w > 0.5) {
          vec2 d = c.xy - fp;
          float dd = d.x * d.x + d.y * d.y;
          if (dd < bestD) {
            bestD = dd;
            bestC = c.z;
            found = true;
          }
        }
      }
    }
  }

  vec3 col = uFallback;
  if (found) {
    float r = mod(bestC, 256.0);
    float g = mod(floor(bestC / 256.0), 256.0);
    float b = floor(bestC / 65536.0);
    col = vec3(r, g, b) / 255.0;
  }

  fragColor = vec4(col, 1.0);
}`;

const SLOTS = 3;

function compile(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error('shader: ' + gl.getShaderInfoLog(sh));
  }
  return sh;
}

export function createGLRenderer(canvas: OffscreenCanvas, n: number): CellRenderer | null {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
    // 导出 GIF 时要在绘制之后 readPixels，必须保留绘制缓冲
    preserveDrawingBuffer: true,
  }) as WebGL2RenderingContext | null;
  if (!gl) return null;
  try {
    return new GLRenderer(gl, canvas.width, n);
  } catch (err) {
    console.warn('GL renderer unavailable, falling back to CPU:', err);
    return null;
  }
}

class GLRenderer implements CellRenderer {
  readonly R: number;
  readonly n: number;
  private gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private buf: Float32Array;
  private counts: Int32Array;
  private cellsTex: WebGLTexture;
  private uCells: WebGLUniformLocation;
  private uN: WebGLUniformLocation;
  private uK: WebGLUniformLocation;
  private uSize: WebGLUniformLocation;
  private uFallback: WebGLUniformLocation;

  constructor(gl: WebGL2RenderingContext, R: number, n: number) {
    this.gl = gl;
    this.R = R;
    this.n = n;
    const n2 = n * n;

    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('link: ' + gl.getProgramInfoLog(prog));
    }
    this.prog = prog;
    gl.useProgram(prog);

    this.uCells = gl.getUniformLocation(prog, 'uCells')!;
    this.uN = gl.getUniformLocation(prog, 'uN')!;
    this.uK = gl.getUniformLocation(prog, 'uK')!;
    this.uSize = gl.getUniformLocation(prog, 'uSize')!;
    this.uFallback = gl.getUniformLocation(prog, 'uFallback')!;

    // ---- 细胞查询表纹理 ----
    this.buf = new Float32Array(n2 * SLOTS * 4);
    this.counts = new Int32Array(n2);
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, n2, SLOTS, 0, gl.RGBA, gl.FLOAT, this.buf);
    this.cellsTex = tex;

    // 画布尺寸经常不是 4 的倍数，R8 纹理按默认的 UNPACK_ALIGNMENT=4 上传会错行
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

    // 顶点：3 个点的全屏三角形，不需要 VBO
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.viewport(0, 0, R, R);
  }


  render(px: Float32Array, py: Float32Array, colors: Int32Array): void {
    const gl = this.gl;
    const { n, R } = this;
    const n2 = n * n;
    const ps = R / n;
    const buf = this.buf;
    const counts = this.counts;
    counts.fill(0);
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;

    for (let i = 0; i < n2; i++) {
      const c = colors[i];
      sumR += c & 255;
      sumG += (c >> 8) & 255;
      sumB += (c >> 16) & 255;
      let bx = (px[i] / ps) | 0;
      let by = (py[i] / ps) | 0;
      if (bx < 0) bx = 0;
      else if (bx >= n) bx = n - 1;
      if (by < 0) by = 0;
      else if (by >= n) by = n - 1;
      const b = by * n + bx;
      const slot = counts[b];
      if (slot >= SLOTS) continue;
      counts[b] = slot + 1;
      const o = (slot * n2 + b) * 4;
      buf[o] = px[i];
      buf[o + 1] = py[i];
      buf[o + 2] = c;
      buf[o + 3] = 1;
    }
    // 清掉本帧没用到的槽位（上一帧可能残留）
    for (let b = 0; b < n2; b++) {
      const c = counts[b];
      for (let k = c; k < SLOTS; k++) buf[(k * n2 + b) * 4 + 3] = 0;
    }

    // ---- 填缝：空桶向相邻的非空桶「借」一个细胞 ----
    // 细胞在形变中会局部变稀疏，空桶会让 3×3 查询落空、露出黑底。
    // 把邻居的（位置, 颜色）复制过来，缝隙就被相近的颜色填上了。
    for (let round = 0; round < 4; round++) {
      let filled = 0;
      for (let b = 0; b < n2; b++) {
        if (counts[b] !== 0) continue;
        let src = -1;
        if (b >= n && counts[b - n] !== 0) src = b - n;
        else if (b < n2 - n && counts[b + n] !== 0) src = b + n;
        else if (b % n !== 0 && counts[b - 1] !== 0) src = b - 1;
        else if (b % n !== n - 1 && counts[b + 1] !== 0) src = b + 1;
        if (src < 0) continue;
        const so = src * 4;
        const dO = b * 4;
        buf[dO] = buf[so];
        buf[dO + 1] = buf[so + 1];
        buf[dO + 2] = buf[so + 2];
        buf[dO + 3] = 1;
        counts[b] = 1;
        filled++;
      }
      if (filled === 0) break;
    }

    gl.bindTexture(gl.TEXTURE_2D, this.cellsTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, n2, SLOTS, gl.RGBA, gl.FLOAT, buf);

    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.cellsTex);
    gl.uniform1i(this.uCells, 0);
    gl.uniform1i(this.uN, n);
    gl.uniform1i(this.uK, SLOTS);
    gl.uniform2f(this.uSize, R, R);
    gl.uniform3f(this.uFallback, sumR / n2 / 255, sumG / n2 / 255, sumB / n2 / 255);

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  debugInfo(): string {
    return `err=${this.gl.getError()} R=${this.R}`;
  }

  /** 读回上一帧的像素（GL 的原点在左下，这里翻成自上而下） */
  snapshot(): Uint8ClampedArray | null {
    const { gl, R } = this;
    const raw = new Uint8Array(R * R * 4);
    gl.readPixels(0, 0, R, R, gl.RGBA, gl.UNSIGNED_BYTE, raw);
    if (gl.getError() !== 0) return null;
    const flip = new Uint8ClampedArray(R * R * 4);
    const row = R * 4;
    for (let y = 0; y < R; y++) {
      flip.set(raw.subarray((R - 1 - y) * row, (R - y) * row), y * row);
    }
    return flip;
  }
}


