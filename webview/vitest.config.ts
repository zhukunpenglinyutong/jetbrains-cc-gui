import { defineConfig } from 'vitest/config';
import { changelogPages } from './scripts/changelogPages';

export default defineConfig({
  plugins: [changelogPages()],
  test: {
    environment: 'happy-dom',
    setupFiles: ['./vitest-setup.ts'],
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    globals: true,
  },
});
