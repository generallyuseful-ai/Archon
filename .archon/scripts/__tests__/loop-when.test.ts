import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseLoopPrevWhenAtom, parseWhenAtom } from '../../../packages/workflows/src/when-atom';

// A `when:` that does not parse fails closed: the node skips on every run with no error
// (sigma-ref #1618: the loop's handoff skipped every lap for a day). Parse them all here.
const root = join(import.meta.dir, '../../workflows/sdlc');

function yamlFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return yamlFiles(path);
    return /\.ya?ml$/.test(name) ? [path] : [];
  });
}

const conditions = yamlFiles(root).flatMap(file =>
  [...readFileSync(file, 'utf8').matchAll(/^\s*when:\s*"(.*)"\s*$/gm)].map(m => ({ file, expr: m[1] ?? '' }))
);

describe('every when: condition in the sdlc workflows parses', () => {
  it('finds conditions to check', () => {
    expect(conditions.length).toBeGreaterThan(10);
  });
  for (const { file, expr } of conditions) {
    it(`${file.slice(root.length + 1)}: ${expr}`, () => {
      for (const atom of expr.split(/\|\||&&/).map(a => a.trim())) {
        const parsed = atom.startsWith('$LOOP_PREV.') ? parseLoopPrevWhenAtom(atom) : parseWhenAtom(atom);
        expect(parsed, atom).not.toBeNull();
      }
    });
  }
});
