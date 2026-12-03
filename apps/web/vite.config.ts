import { fileURLToPath } from 'node:url';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

const backend = 'http://127.0.0.1:3000';

export default defineConfig(({ mode }) => ({
  resolve: { alias: mode === 'browser-test' ? { 'livekit-client': fileURLToPath(new URL('./e2e/mocks/livekit.ts', import.meta.url)) } : undefined },
  plugins: [sveltekit({ alias: { '$lib': 'src/lib' }, adapter: adapter({ fallback: 'index.html', pages: 'dist', assets: 'dist' }) })],
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': backend,
      '/auth': backend,
      '/ws': { target: backend, ws: true },
      '/collaboration': { target: backend, ws: true }
    }
  }
}));
