import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'
import { defineConfig } from 'vite'

// 云端的页面：构建产物 web/dist 由 Worker 当静态资源发（见 ../wrangler.jsonc）。
// 开发时接口代理到 `pnpm --filter harl-cloud dev` 起的本地服务（scripts/dev.ts，Node 里跑同一份 Worker 代码）。
export default defineConfig({
  // 指明配置文件：构建是从 cloud/ 跑的（vite build web），不指明的话 UnoCSS 会先在当前目录找一遍、
  // 打一行「Config file not found」的 ERROR 再按 vite 的 root 找到——产物是对的，但那行报错会让人以为图标没了
  plugins: [vue(), UnoCSS({ configFile: fileURLToPath(new URL('./uno.config.ts', import.meta.url)) })],
  // harl-ui 是工作区里直接引源码的包：保证它和页面用的是同一份 vue
  resolve: { dedupe: ['vue'] },
  server: {
    port: 7464,
    strictPort: true,
    watch: { ignored: ['**/*.stackdump'] },
    proxy: {
      '/v1': 'http://127.0.0.1:7465',
      '/badge': 'http://127.0.0.1:7465',
      '/card': 'http://127.0.0.1:7465',
      '/oauth': 'http://127.0.0.1:7465',
      '/mcp': 'http://127.0.0.1:7465',
      '/.well-known': 'http://127.0.0.1:7465',
      '/__dev': 'http://127.0.0.1:7465',
    },
  },
  build: { outDir: 'dist' },
})
