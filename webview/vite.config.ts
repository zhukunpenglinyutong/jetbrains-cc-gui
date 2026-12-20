import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';
import { changelogPages } from './scripts/changelogPages';

export default defineConfig({
  // A stable asset origin lets Remote JCEF reuse chunks across chat browsers.
  base: 'https://cc-gui-webview.local/',
  plugins: [
    react(),
    changelogPages(),
  ],
  esbuild: {
    drop: ['debugger'],
    keepNames: true,
  },
  build: {
    minify: 'esbuild',
    assetsInlineLimit: 0,
    cssCodeSplit: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: undefined,
      },
    },
  },
});
