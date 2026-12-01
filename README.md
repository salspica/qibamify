# QIBAMIFY

把**任意图片**、**任意涂鸦**，用 [Spu7Nix/obamify](https://github.com/Spu7Nix/obamify) 的像素分配算法
实时变成一张**固定的底图**。

| 模式 | 做什么 |
| --- | --- |
| **图片 → 底图** | 拖入 / 选一张图，自动开始，约 3 秒把它「洗牌」成底图。整个过程有动画：像素块自己飞过去。 |
| **在线画板** | 在一块布上随便画，每一笔都会在几十毫秒内被重新分配到底图的正确位置，画面像液体一样流动。 |
| **原理** | 页面内一页简短解释（代价函数、随机交换退火、流体动画）。 |

菜单里还有：

- **互换底图 ⇄ 示例图**：一键把两张图的角色对调，再自动跑一遍反向的变换。
- **导出 GIF（循环）**：把「原图 → 底图 → 原图」这一整段录成无限循环的 GIF（360×360 / 12fps / 约 2.6 MB，导出约 5 秒）。

界面只有一个居中的画布 + 右上角一个菜单，所有操作都收在菜单里，不会挡住画面。

> **背景为什么不变形？** 重要度≈0 的位置颜色项几乎不计，代价只剩空间项——搬一格要付钱却没有收益，
> 于是像素留在原地。背景跟着你原图走，只有主体被重新拼。这是代价函数的直接结果，不是后处理。

---

## 快速开始

```bash
npm install
npm run dev        # http://127.0.0.1:5273
npm run build      # 产物在 dist/，纯静态
npm run preview    # 本地预览构建产物
```

浏览器要求：`OffscreenCanvas` + module worker（Chrome / Edge 69+、Firefox 105+、Safari 16.4+）。

---

## 部署到别的服务器

产物是纯静态文件，没有后端、没有数据库、没有 API key。

```bash
git clone https://github.com/salspica/qibamify.git
cd qibamify
npm ci
npm run build          # 产出 dist/
# 然后把 dist/ 整个目录丢给任意静态服务器
```

nginx 最小配置：

```nginx
server {
  listen 80;
  server_name your.domain;
  root /var/www/qibamify/dist;
  index index.html;
  location / {
    try_files $uri $uri/ /index.html;
  }
}
```

几点说明：

- 单页应用，但**没有前端路由**，`try_files` 那一行只是兜底，不加也能跑。
- `dist/` 里没有任何运行时依赖，`node_modules` 不需要上传。
- 想验证是不是 GPU 路径：页面能正常播放形变即可；加 `?nogl=1` 会强制退回 CPU 渲染（调试用）。
- 不需要 CDN、不需要跨域配置；如果把 `dist/` 放在子路径下（如 `/qibamify/`），
  把 `vite.config.ts` 里的 `base` 改成 `'/qibamify/'` 再构建。

---

## 换底图 / 换示例图

底图固定为 `public/assets/target.png`，重要性蒙版是同目录的 `target-weights.png`
（灰度，白 = 重点区域，尺寸随意，会被缩放）。示例图是 `public/samples/demo.png`。

- 换底图：直接覆盖这两个文件即可（蒙版可以直接删掉，那样全图等权重，画面会更「像」但更杂）。
- 换示例图：覆盖 `public/samples/demo.png`。
- 改路径：`src/main.ts` 顶部的 `TARGET_URL` / `TARGET_WEIGHTS` / `DEMO_URL`。

分辨率和「接近度」是写死的常量（`GRID = 128`、`PROXIMITY = 13`），界面上不再提供调整。

---

## 代码结构

```
src/
  main.ts               页面逻辑、菜单、两个模式的 UI、Worker 通信
  style.css             全部样式（深色 + 橙色强调）
  ui/image.ts           图片加载、网格化（Lanczos3）
  engine/
    solver.ts           ★ 核心：代价函数 + 随机交换退火（位置主序，cache 友好）
    solve.ts            多尺度调度：32×32 粗解 → 播种到 128×128 精修
    physics.ts          细胞流体（弹簧 / 排斥 / 对齐 / 同笔吸引）
    render.ts           Voronoi 渲染 CPU 版（降级用）
    renderGL.ts         Voronoi 渲染 WebGL2 版（默认走这条，全分辨率 0.5ms/帧）
    engine.ts           把 solver + physics + renderer 串成一帧（含播放变换）
    worker.ts           Worker 入口：60fps 循环 + 消息分发
    protocol.ts         主线程 ↔ Worker 的消息类型
public/
  assets/target.png            默认底图
  assets/target-weights.png    重要性蒙版
  samples/demo.png             唯一的一张示例图
tests/
  ui.ts                 Playwright 全流程回归（自动跑示例 → 菜单 → 播放 → 换图 → 下载 → 画板 → 手机）
  golden.ts             用官方 preset 复现它的 output.png（算法正确性）
  quality.ts            预算 / 参数对画质的影响
  bench.ts              内层循环微基准
```

## 算法（与原项目的对应关系）

原项目在 `src/app/calculate/mod.rs`，核心只有一条公式：

```
cost(坑位, 原料) = 颜色差² × 重要度(坑位) + (距离² × 接近度)²
```

- **颜色差²**：原料 RGB 与坑位目标 RGB 的欧氏距离平方。
- **重要度**：底图自带的一张蒙版（主体 255 / 背景 ≈0）。
- **距离²**：原料原位置到坑位的网格距离平方。**这一项被平方了一次**，所以远距离搬家的代价是四次方增长。
- 精确解是 O(n⁶) 的匈牙利算法，n=128 不可行 → 原项目用随机交换的局部搜索：
  随机位置 A、半径 `md` 内随机位置 B，交换后总代价下降就保留；`md` 从 n 退火到 2。

本项目的改动：

1. **多尺度**：先在 32×32 上完整退火，再按 4×4 放大成 128×128 初值精修。
2. **位置主序**：所有状态按「坑位」存放，交换只改两个相邻下标 → 全部命中缓存。
3. **画板的活动半径**：`max_dist = 2 + 30·e^(−age/55)`，从未被画过的细胞恒为 2，
   于是「只有刚画的地方会流动，其余画面稳定」。
4. **笔画粘性**：同笔相邻给予巨额负代价奖励，让一笔保持成一团被推着走，而不是碎成噪点。
5. **渲染**：WebGL2 全分辨率 Voronoi（`renderGL.ts`），片元着色器只查自己周围 3×3 个桶。
   空桶会向邻居借一个细胞填缝，找不到时用全体平均色兜底——所以形变过程中不会露黑缝。
6. **播放变换**：在「原图布局」和「分配结果」之间来回形变；**导出 GIF** 用同一套物理世界逐帧推进（不依赖真实帧率），所以导出的循环每次都一样、首尾能接上。

## 性能

128×128 网格、全分辨率 GPU 渲染（无独显的测试机，headless）：

```
画板模式：求解 6ms + 物理 4ms + 渲染 0.5ms   ≈ 60fps
静态模式：求解约 2s（带实时动画）+ 收拢约 1.5s
CPU 降级：渲染 ~10ms（384²），仍可 40fps 左右
```

## 许可

算法来自 [Spu7Nix/obamify](https://github.com/Spu7Nix/obamify)（MIT License）；GIF 编码用 [gifenc](https://github.com/mattdesl/gifenc)（MIT）。
本仓库的代码同样以 MIT 发布。
