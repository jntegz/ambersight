// SPDX-License-Identifier: AGPL-3.0-only
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { defineConfig, type Plugin } from 'vite';

/**
 * Names the files of the pages that load on demand in index.html. The browser fetches them once the
 * first page is up, and the service worker (web/public/sw.js) keeps exactly the files that
 * index.html names, so without this those pages would not open offline.
 */
const nameLazyFiles = (): Plugin => ({
  name: 'name-lazy-files',
  transformIndexHtml: {
    order: 'post',
    handler(html, { bundle }) {
      const files = Object.values(bundle ?? {}).map((f) => f.fileName).filter((f) => /^assets\/.+\.(js|css)$/.test(f) && !html.includes(f)).sort();
      return files.map((f) => ({ tag: 'link', attrs: { rel: 'prefetch', as: f.endsWith('.css') ? 'style' : 'script', href: `/${f}` }, injectTo: 'head' as const }));
    },
  },
});

export default defineConfig({
  root: 'web',
  plugins: [svelte(), nameLazyFiles()],
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2022' },
  server: {
    // `npm run dev:web` proxies the API to `wrangler dev` on port 8787.
    proxy: { '/api': 'http://localhost:8787' },
  },
});
