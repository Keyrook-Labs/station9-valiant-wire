/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: { css: true },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8091',
      '/twiml': 'http://127.0.0.1:8091',
      '/audio': 'http://127.0.0.1:8091',
      '/ws': {
        target: 'ws://127.0.0.1:8091',
        ws: true,
      },
    },
  },
});
