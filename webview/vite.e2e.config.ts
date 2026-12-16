import { defineConfig } from 'vite';
import base from './vite.config';

// Playwright runs against a fixed checkout and needs no filesystem watchers.
export default defineConfig({
  ...base,
  server: { ...base.server, watch: null },
});
