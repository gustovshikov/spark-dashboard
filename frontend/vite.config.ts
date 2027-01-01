import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import path from 'path'

const backendUrl = process.env.VITE_BACKEND_URL || 'http://localhost:3000'
const wsBackendUrl = backendUrl.replace(/^http/, 'ws')

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/ws': {
        target: wsBackendUrl,
        ws: true,
      },
      '/api': {
        target: backendUrl,
        // Keep the browser Host so the API can validate Origin, as for /ws.
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
  },
})
