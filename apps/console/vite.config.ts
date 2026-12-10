import { fileURLToPath, URL } from 'node:url'

import { tanstackRouter } from '@tanstack/router-plugin/vite'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

export default defineConfig(({ mode }) => {
  const local = loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), '')
  const apiTarget = local.CONSOLE_API_TARGET ?? 'http://127.0.0.1:8787'
  return {
    plugins: [
      tanstackRouter({ target: 'react', autoCodeSplitting: true }),
      react(),
      tailwindcss(),
    ],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
      dedupe: ['react', 'react-dom', '@tanstack/react-query', '@tanstack/react-router', 'zustand'],
    },
    server: {
      port: 5174,
      proxy: {
        '/api': {
          target: apiTarget,
          changeOrigin: false,
          ws: true,
        },
        '/health': {
          target: apiTarget,
          changeOrigin: false,
        },
        '/ready': {
          target: apiTarget,
          changeOrigin: false,
        },
      },
    },
    build: {
      outDir: 'dist',
      sourcemap: true,
      rollupOptions: {
        output: {
          codeSplitting: {
            groups: [
              {
                name: 'shared',
                test: /(preload-helper|[\\/]node_modules[\\/](clsx|tailwind-merge|use-sync-external-store)[\\/])/,
              },
              { name: 'react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/ },
              { name: 'monaco', test: /[\\/]node_modules[\\/](monaco-editor|@monaco-editor)[\\/]/ },
              { name: 'terminal', test: /[\\/]node_modules[\\/]@xterm[\\/]/ },
              { name: 'charts', test: /[\\/]node_modules[\\/](recharts|d3-[^\\/]+|victory-[^\\/]+)[\\/]/ },
            ],
          },
        },
      },
    },
  }
})
