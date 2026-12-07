import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const projectRoot = dirname(fileURLToPath(import.meta.url));

/**
 * The project uses moduleResolution: NodeNext, so its imports carry `.js`
 * extensions while the files on disk are `.ts`. Rewrite those specifiers to the
 * real TypeScript sources so tests run without a build step.
 */
function resolveTsSourcesFromJsExtensions() {
  return {
    name: 'ayyoo-js-specifier-to-ts',
    enforce: 'pre' as const,
    resolveId(source: string, importer?: string): string | null {
      if (!source.startsWith('.') || !source.endsWith('.js') || source.endsWith('.d.ts')) {
        return null;
      }

      const candidate = resolve(importer ? dirname(importer) : projectRoot, `${source.slice(0, -3)}.ts`);

      return existsSync(candidate) ? candidate : null;
    },
  };
}

export default defineConfig({
  plugins: [resolveTsSourcesFromJsExtensions()],
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});
