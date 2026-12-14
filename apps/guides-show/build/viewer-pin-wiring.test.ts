/**
 * The viewer pin (`packages/core/guide-viewer-manifest.ts`) is generated and
 * gitignored; a checkout holds only the fallback pin (an older viewer). A
 * shipping build that stops running `build:viewer-pin` would still build and
 * pass every test, and silently ship exports pinned to the old viewer. This
 * keeps every shipping path wired to the generator, reading the package
 * scripts command by command.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../../..');
const read = (file: string) => readFileSync(path.join(root, file), 'utf8');
const scripts = (file: string) => (JSON.parse(read(file)) as { scripts: Record<string, string> }).scripts;
/** The commands of a package script. */
const chain = (script: string | undefined) => (script ?? '').split('&&').map((c) => c.trim());

const PIN = 'bun run build:viewer-pin';
describe('every shipping build pins its own viewer', () => {
  test('root build:viewer-pin drops the old build manifest, builds the viewer, then writes the pin from it', () => {
    expect(chain(scripts('package.json')['build:viewer-pin'])).toEqual([
      'rm -f apps/guides-show/dist/viewer/manifest.json',
      'bun run --cwd apps/guides-show build:viewer',
      'bun run --cwd apps/guides-show sync:manifest',
    ]);
  });

  test('packages published by hand pin first: core, Pi', () => {
    const PIN_FROM_ROOT = 'bun run --cwd ../.. build:viewer-pin';
    expect(chain(scripts('packages/core/package.json').prepack)).toContain(PIN_FROM_ROOT);
    const pi = chain(scripts('apps/pi-extension/package.json').prepublishOnly);
    expect(pi.indexOf(PIN)).toBeGreaterThan(-1);
    expect(pi.indexOf(PIN)).toBeLessThan(pi.indexOf('bun run build:pi'));
  });
});
