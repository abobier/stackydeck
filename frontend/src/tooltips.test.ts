import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

function collectTsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.tsx')) {
      out.push(full);
    }
  }
  return out;
}

function findMissingTitles(src: string): string[] {
  const missing: string[] = [];
  const n = src.length;
  let i = 0;

  while (i < n) {
    const isBtn = src.startsWith('<button', i);
    const isAnchor = !isBtn && src.startsWith('<a', i);
    if (isBtn || isAnchor) {
      const after = src[i + (isBtn ? 7 : 2)] ?? '';
      if (/[ \t\n\r>]/.test(after)) {
        const line = src.slice(0, i).split('\n').length;
        let depth = 0;
        let inStr: string | null = null;
        let j = i + 1;
        while (j < n) {
          const ch = src[j];
          if (inStr) {
            if (ch === '\\') {
              j += 2;
              continue;
            }
            if (ch === inStr) {
              inStr = null;
            }
          } else {
            if (ch === '"' || ch === "'" || ch === '`') {
              inStr = ch;
            } else if (ch === '{') {
              depth += 1;
            } else if (ch === '}') {
              depth = Math.max(0, depth - 1);
            } else if (ch === '>' && depth === 0) {
              break;
            }
          }
          j += 1;
        }
        const tag = src.slice(i, j + 1);
        if (!tag.includes('title=')) {
          missing.push(`L${line}: ${tag.replace(/\s+/g, ' ').slice(0, 90)}`);
        }
        i = j + 1;
        continue;
      }
    }
    i += 1;
  }

  return missing;
}

describe('tooltip coverage', () => {
  it('ensures every <button> and <a> across frontend/src has a title tooltip', () => {
    const files = collectTsxFiles(SRC_DIR).sort();
    expect(files.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of files) {
      const rel = path.relative(SRC_DIR, file);
      for (const item of findMissingTitles(fs.readFileSync(file, 'utf8'))) {
        violations.push(`${rel} ${item}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
