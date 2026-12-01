import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5273,
    strictPort: true,
    watch: {
      // 测试脚本会往 tests/.tmp 里写截图/下载文件，
      // 不忽略的话 Windows 上会 EBUSY 把 dev server 弄崩。
      ignored: ['**/tests/**', '**/dist/**'],
    },
  },
  build: {
    target: 'es2022',
  },
});
