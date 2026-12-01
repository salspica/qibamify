/**
 * 细胞流体：把「分配结果」变成有惯性的动画。
 * 移植自 Spu7Nix/obamify 的 src/app/morph_sim.rs，参数按 60fps 重新标定。
 *
 * 每个细胞 = 源图的一个像素块，它有：
 *   - 一个弹簧力把自己拉向分配到的目标位置 dst
 *   - 与邻居的排斥力（保持细胞铺满画面，形成 Voronoi 流动感）
 *   - 与邻居的速度对齐力（流体感）
 *   - 同一笔之间的额外吸引力（画板里让一笔不散开）
 *
 * 渲染时用最近细胞（Voronoi / JFA 思路）着色，因此细胞之间的边界会自动
 * 变形，看起来像一滩有生命的像素。
 */

const DAMPING = 0.9;
const PERSONAL_SPACE = 0.6;
const ALIGNMENT = 0.35;
const STROKE_ATTRACT = 0.8;

export class Physics {
  readonly n: number;
  readonly n2: number;
  readonly R: number;
  readonly ps: number;

  px: Float32Array;
  py: Float32Array;
  vx: Float32Array;
  vy: Float32Array;
  /** 距离上次被「激活」的帧数，用于弹簧的缓入曲线 */
  age: Float32Array;
  /** 弹簧强度（画板涂抹时按笔画设置，静态模式统一 0.13） */
  force: Float32Array;
  stroke: Uint32Array;
  dstX: Float32Array;
  dstY: Float32Array;

  /** 收敛加速倍数（保留给需要临时加速的场合，默认 1） */
  boost = 1;

  /**
   * 0..1 的「热度」：收尾时降下来，排斥力让路。
   * 软弹簧 + 满排斥力会互相卡住，细胞停在离目标一格的地方，画面就散了。
   */
  heat = 1;

  /** 静止时的轻微抖动幅度（像素）。让画面永远不会彻底冻住。 */
  jitter: number;
  /** 每个细胞的抖动相位（0..1023） */
  private phase: Uint16Array;
  private sinLUT: Float32Array;

  /** 每一帧的运动量（= 平均位移 / ps），用于判断是否已经静止 */
  motion = 0;
  private heads: Int32Array;
  private next: Int32Array;
  private accX: Float32Array;
  private accY: Float32Array;
  private maxV: number;

  constructor(n: number, R: number) {
    this.n = n;
    this.n2 = n * n;
    this.R = R;
    this.ps = R / n;
    this.maxV = this.ps * 1.6;
    this.jitter = Math.min(0.9, this.ps * 0.07);
    this.px = new Float32Array(this.n2);
    this.py = new Float32Array(this.n2);
    this.vx = new Float32Array(this.n2);
    this.vy = new Float32Array(this.n2);
    this.age = new Float32Array(this.n2);
    this.force = new Float32Array(this.n2);
    this.stroke = new Uint32Array(this.n2);
    this.dstX = new Float32Array(this.n2);
    this.dstY = new Float32Array(this.n2);
    this.heads = new Int32Array(this.n2).fill(-1);
    this.accX = new Float32Array(this.n2);
    this.accY = new Float32Array(this.n2);
    this.next = new Int32Array(this.n2);
    this.phase = new Uint16Array(this.n2);
    this.sinLUT = new Float32Array(1024);
    for (let i = 0; i < 1024; i++) this.sinLUT[i] = Math.sin((i / 1024) * Math.PI * 2);
    let seed = 12345;
    for (let i = 0; i < this.n2; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      this.phase[i] = (seed >>> 16) & 1023;
    }
    this.reset();
  }

  /** 细胞回到整齐的网格上（等同于恒等分配）。 */
  reset(): void {
    const { n, ps } = this;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const i = y * n + x;
        this.px[i] = (x + 0.5) * ps;
        this.py[i] = (y + 0.5) * ps;
        this.vx[i] = 0;
        this.vy[i] = 0;
        this.age[i] = 0;
        this.force[i] = 0.13;
        this.stroke[i] = 0;
        this.dstX[i] = this.px[i];
        this.dstY[i] = this.py[i];
      }
    }
  }

  /**
   * pos[cell] = 目标位置格号；t 是抖动相位的时间（每帧 +6 左右）。
   * 目标点上叠加了一个很轻的正弦偏移，于是画面永远不会彻底静止——
   * 幅度只有 ~0.4px，表现为细胞边界在极轻地"呼吸"。
   */
  setTargets(pos: Uint32Array, t = 0): void {
    const { n, ps, dstX, dstY, sinLUT, phase, jitter } = this;
    for (let i = 0; i < this.n2; i++) {
      const p = pos[i];
      const ph = phase[i];
      dstX[i] = ((p % n) + 0.5) * ps + sinLUT[(t + ph) & 1023] * jitter;
      dstY[i] = (((p / n) | 0) + 0.5) * ps + sinLUT[(t + ph + 256) & 1023] * jitter;
    }
  }

  /** 把细胞「踢」一下：重置缓入曲线，让它从静止开始加速飞向新位置。 */
  kick(cell: number, force: number, stroke: number): void {
    this.age[cell] = 0;
    this.force[cell] = force;
    this.stroke[cell] = stroke;
  }

  /** 全体重置缓入曲线（播放形变动画时，每次换方向都要重新缓入）。 */
  resetAge(): void {
    this.age.fill(0);
  }

  /** 目标 = 「原图」布局（每个细胞回到自己原位），用于播放时的另一半。 */
  setIdentityTargets(t = 0): void {
    const { n, ps, dstX, dstY, sinLUT, phase, jitter } = this;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const i = y * n + x;
        const p = phase[i];
        dstX[i] = (x + 0.5) * ps + sinLUT[(t + p) & 1023] * jitter;
        dstY[i] = (y + 0.5) * ps + sinLUT[(t + p + 256) & 1023] * jitter;
      }
    }
  }

  update(): void {
    const { n, n2, ps, R, px, py, vx, vy, age, force, dstX, dstY, heads, next, boost, heat } = this;
    const personal = ps * PERSONAL_SPACE;
    const personal2 = personal * personal;

    // ---- 空间哈希：细胞 -> 网格桶 ----
    heads.fill(-1);
    for (let i = 0; i < n2; i++) {
      let bx = (px[i] / ps) | 0;
      let by = (py[i] / ps) | 0;
      if (bx < 0) bx = 0;
      else if (bx >= n) bx = n - 1;
      if (by < 0) by = 0;
      else if (by >= n) by = n - 1;
      const b = by * n + bx;
      next[i] = heads[b];
      heads[b] = i;
    }

    let totalMove = 0;
    const ax = this.accX;
    const ay = this.accY;

    for (let i = 0; i < n2; i++) {
      const x = px[i];
      const y = py[i];
      let accx = 0;
      let accy = 0;

      // ---- 弹簧：飞向目标（线性 + 缓入，避免四次方弹簧在近距离抖动）----
      const f = force[i];
      const a = age[i];
      // fs：相对「静止细胞」的刚度倍数（画笔涂抹的细胞 force 更大 → 反应更快）
      const fs = f / 0.13;
      let ramp = (a / 20) * fs;
      if (ramp > 1) ramp = 1;
      // 弹簧刚度按实测调：0.0035 → 0.006 时 100px 位移约 0.75 秒到 5% 以内，
      // 过冲只有 4px，之后是长长的指数尾巴（不会硬停）。
      const spring = (0.006 + 0.004 * ramp * ramp) * fs * fs * boost;
      accx += (dstX[i] - x) * spring;
      accy += (dstY[i] - y) * spring;

      // ---- 墙 ----
      const wall = personal * 0.5;
      if (x < wall) accx += (wall - x) / wall;
      else if (x > R - wall) accx -= (x - (R - wall)) / wall;
      if (y < wall) accy += (wall - y) / wall;
      else if (y > R - wall) accy -= (y - (R - wall)) / wall;

      // ---- 邻居：排斥 + 速度对齐 + 同笔吸引 ----
      let bx = (x / ps) | 0;
      let by = (y / ps) | 0;
      if (bx < 0) bx = 0;
      else if (bx >= n) bx = n - 1;
      if (by < 0) by = 0;
      else if (by >= n) by = n - 1;
      let avgVx = 0;
      let avgVy = 0;
      let count = 0;
      const sid = this.stroke[i];
      // 离目标越近，排斥力越弱：
      // 弹簧调软之后，排斥力会在终点附近把细胞顶住、卡在离目标 1 格多的地方，
      // 排列就散了（颜色对但看着像没变换）。让它靠近目标时自动让路。
      const tdx = dstX[i] - x;
      const tdy = dstY[i] - y;
      const tDist = Math.sqrt(tdx * tdx + tdy * tdy);
      const repScale = Math.min(1, tDist / (2 * ps)) * heat;
      for (let oy = -1; oy <= 1; oy++) {
        const yy = by + oy;
        if (yy < 0 || yy >= n) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const xx = bx + ox;
          if (xx < 0 || xx >= n) continue;
          let j = heads[yy * n + xx];
          while (j !== -1) {
            if (j !== i) {
              const ddx = px[j] - x;
              const ddy = py[j] - y;
              const d2 = ddx * ddx + ddy * ddy;
              if (d2 > 1e-6 && d2 < personal2) {
                const d = Math.sqrt(d2);
                const wgt = ((1 / d) * (personal - d)) / personal;
                accx -= ddx * wgt * repScale;
                accy -= ddy * wgt * repScale;
                if (sid !== 0 && sid === this.stroke[j]) {
                  accx += ddx * wgt * STROKE_ATTRACT;
                  accy += ddy * wgt * STROKE_ATTRACT;
                }
                avgVx += vx[j] * wgt;
                avgVy += vy[j] * wgt;
                count += wgt;
              }
            }
            j = next[j];
          }
        }
      }
      if (count > 0) {
        // 对齐力同样要靠近目标时收敛，否则它会把速度抹平成 0、弹簧就永远推不动
        const al = ALIGNMENT * repScale;
        accx += (avgVx / count - vx[i]) * al;
        accy += (avgVy / count - vy[i]) * al;
      }

      ax[i] = accx;
      ay[i] = accy;
    }

    const maxV = this.maxV * boost;
    for (let i = 0; i < n2; i++) {
      let nvx = (vx[i] + ax[i]) * DAMPING;
      let nvy = (vy[i] + ay[i]) * DAMPING;
      if (nvx > maxV) nvx = maxV;
      else if (nvx < -maxV) nvx = -maxV;
      if (nvy > maxV) nvy = maxV;
      else if (nvy < -maxV) nvy = -maxV;
      vx[i] = nvx;
      vy[i] = nvy;
      // 位置限制在画布内
      let x = px[i] + nvx;
      let y = py[i] + nvy;
      if (x < 0) x = 0;
      else if (x > R) x = R;
      if (y < 0) y = 0;
      else if (y > R) y = R;
      totalMove += Math.abs(x - px[i]) + Math.abs(y - py[i]);
      px[i] = x;
      py[i] = y;
      if (age[i] < 1e6) age[i] += 1;
    }
    this.motion = totalMove / (n2 * ps);
  }
}

