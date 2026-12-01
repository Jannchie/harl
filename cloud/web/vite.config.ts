import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { defineConfig } from 'vite'

// 云端的页面：构建产物 web/dist 由 Worker 当静态资源发（见 ../wrangler.jsonc）。
// 开发时接口代理到 `pnpm --filter harl-cloud dev` 起的本地服务（scripts/dev.ts，Node 里跑同一份 Worker 代码）。
export default defineConfig({
  plugins: [vue(), UnoCSS()],
  server: {
    port: 7464,
    strictPort: true,
    watch: { ignored: ['**/*.stackdump'] },
    proxy: {
      '/v1': 'http://127.0.0.1:7465',
      '/__dev': 'http://127.0.0.1:7465',
    },
  },
  build: { outDir: 'dist' },
})
