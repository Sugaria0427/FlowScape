import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// 开发时把 /api 与 /ws 代理到网关（uvicorn gateway.app:app --port 8765）
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8765',
      '/ws': { target: 'ws://127.0.0.1:8765', ws: true },
    },
  },
  build: {
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        // 大依赖单独成包：变动少、可长期缓存，页面代码改动时不必重新下载
        manualChunks: (id: string) => {
          if (id.includes('node_modules/pixi.js') || id.includes('node_modules/@pixi')) return 'pixi'
          if (id.includes('node_modules/echarts') || id.includes('node_modules/zrender')) return 'echarts'
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) return 'react'
        },
      },
    },
  },
})
