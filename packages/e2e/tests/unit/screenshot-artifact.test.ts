/** A screenshot artifact keeps its own file, whatever label it was given. */

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeScreenshot } from '@e2e-dev/core/lib/run/artifacts';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'e2e-screenshot-artifact-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('writeScreenshot', () => {
  it('numbers a repeated label, and one that cuts alike, instead of overwriting the first image', async () => {
    const names = [
      await writeScreenshot(dir, 'Defect 1', new Uint8Array([1])),
      await writeScreenshot(dir, 'Defect-1', new Uint8Array([2])),
      await writeScreenshot(dir, 'Defect 1', new Uint8Array([3])),
    ];
    expect(names).toEqual(['Defect-1.png', 'Defect-1-2.png', 'Defect-1-3.png']);
    expect(names.map((name) => [...readFileSync(path.join(dir, name))])).toEqual([[1], [2], [3]]);
  });

  it('cuts a long label to a file name the file system takes', () => {
    expect(writeScreenshot(dir, 'x'.repeat(300), new Uint8Array([1]))).toBe(`${'x'.repeat(100)}.png`);
  });
});
