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
    chunkSizeWarningLimit: 2000,
  },
})
