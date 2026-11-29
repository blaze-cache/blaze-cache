import { defineConfig } from 'vitest/config';

/**
 * Component tests run in jsdom and only pick up `*.dom.test.tsx`. The `node:test` suite
 * (plain `.test.mjs`) stays in its own lane — Vitest's Jest-style API is for real DOM
 * interactions, not for re-running the headless store tests.
 */
export default defineConfig({
  test: {
    environment: 'jsdom',
    globals: true,
    include: ['test/**/*.dom.test.{ts,tsx}'],
    setupFiles: ['./test/setup.ts'],
  },
});
