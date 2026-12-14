/**
 * Which test files need happy-dom, and where CI runs them: shared by
 * scripts/dom-test-allowlist.test.ts (every DOM-gated file runs somewhere in CI)
 * and scripts/test-sandbox.ts (run a file the way CI does, or refuse it).
 */
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const repoRoot = resolve(import.meta.dir, '..');
export const DOM_LIST = 'tests/dom-test-list.txt';

/** These files name the DOM_TESTS token they reason about, so they would
 *  otherwise flag themselves. They need no DOM and run in the default sweep. */
export const DOM_GATE_SELF = new Set([
  'scripts/dom-test-allowlist.test.ts',
  // The sandbox command's proof checks that it sets and drops that variable; it needs no DOM either.
  'scripts/test-sandbox.test.ts',
]);

/**
 * A file is DOM-gated when it skips itself without happy-dom: the repo's
 * convention is a `hasDom` constant feeding `describe.if` / `test.if` /
 * `skipIf`. Files that merely document `DOM_TESTS=1` in a header comment count
 * too — that comment is the author saying the file needs the flag.
 */
export function isDomGated(source: string): boolean {
  if (/\b(describe|test|it)\.(if|skipIf)\(!?hasDom\)/.test(source)) return true;
  return /DOM_TESTS/.test(source);
}

/** The paths in the DOM list, comment lines left out. */
export function domListFiles(): string[] {
  return readFileSync(join(repoRoot, DOM_LIST), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}

export const DOM_OWN_PROCESS_LIST = 'tests/dom-own-process-list.txt';

/** DOM-gated files that run in their own process, without --isolate (see the list's header). */
export function ownProcessDomStepFiles(): string[] {
  return readFileSync(join(repoRoot, DOM_OWN_PROCESS_LIST), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
}
