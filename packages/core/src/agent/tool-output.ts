/**
 * The bound on what a project tool may hand the model in one result. A tool
 * that returns a whole log or API payload would otherwise put it in the
 * transcript for every later turn of the step. Two limits apply, lines and
 * bytes, whichever is reached first; the cut never splits a line, and the
 * notice says exactly how much was left out, so the model can ask for a
 * narrower result instead of guessing at what it did not see.
 */

/** Lines a tool result keeps. */
export const MAX_TOOL_OUTPUT_LINES = 400;

/** Bytes a tool result keeps; screens are bounded separately by the observation budget. */
export const MAX_TOOL_OUTPUT_BYTES = 16 * 1024;

export interface BoundToolOutput {
  readonly text: string;
  readonly truncated: boolean;
  /** Which limit cut the output; undefined when it fit. */
  readonly by?: 'lines' | 'bytes';
  readonly totalLines: number;
  readonly totalBytes: number;
}

/** Bytes and lines set aside for the notice, so the whole result stays inside the limits. */
const NOTICE_RESERVE_BYTES = 256;
const NOTICE_RESERVE_LINES = 1;

/**
 * Cuts a tool result to the limits, with a notice naming what is missing. The
 * cut lands on a line boundary, except for a first line that alone exceeds
 * the byte budget, which keeps its head. The result, notice included, fits the
 * limits it advertises.
 */
export function boundToolOutput(text: string, limits = { maxLines: MAX_TOOL_OUTPUT_LINES, maxBytes: MAX_TOOL_OUTPUT_BYTES }): BoundToolOutput {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const lines = text.split('\n');
  const totalLines = lines.length;
  if (totalLines <= limits.maxLines && totalBytes <= limits.maxBytes) {
    return { text, truncated: false, totalLines, totalBytes };
  }
  const lineBudget = Math.max(1, limits.maxLines - NOTICE_RESERVE_LINES);
  const byteBudget = Math.max(64, limits.maxBytes - NOTICE_RESERVE_BYTES);
  const kept: string[] = [];
  let bytes = 0;
  let by: 'lines' | 'bytes' = 'lines';
  for (const line of lines) {
    if (kept.length >= lineBudget) break;
    const lineBytes = Buffer.byteLength(line, 'utf8') + (kept.length === 0 ? 0 : 1);
    if (bytes + lineBytes > byteBudget) {
      by = 'bytes';
      break;
    }
    kept.push(line);
    bytes += lineBytes;
  }
  // A first line longer than the whole byte budget keeps nothing of the text;
  // its head is better than an empty result, and the notice still says so.
  if (kept.length === 0) {
    const head = Buffer.from(text, 'utf8').subarray(0, byteBudget).toString('utf8').replace(/�+$/u, '');
    kept.push(head);
    bytes = Buffer.byteLength(head, 'utf8');
  }
  const notice = `[tool output truncated: showing ${String(kept.length)} of ${String(totalLines)} lines, ${formatBytes(bytes)} of ${formatBytes(totalBytes)}; the ${by} limit was reached. Ask for a narrower result if you need the rest.]`;
  return { text: `${kept.join('\n')}\n${notice}`, truncated: true, by, totalLines, totalBytes };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/**
 * `JSON.stringify` for a tool's output, with each reference back to an object
 * that contains it written as `"[Circular]"`: a service or tool can return a
 * cyclic value, which `JSON.stringify` refuses with a `TypeError`. An object
 * met twice outside a cycle is written both times, as `JSON.stringify` does.
 */
export function toolOutputJson(value: unknown, space?: number): string | undefined {
  const ancestors: unknown[] = [];
  return JSON.stringify(
    value,
    function (this: unknown, _key: string, entry: unknown) {
      if (typeof entry !== 'object' || entry === null) return entry;
      // The holder is the object this entry belongs to: whatever was entered
      // after it has been written out already, so it is no longer an ancestor.
      while (ancestors.length > 0 && ancestors.at(-1) !== this) ancestors.pop();
      if (ancestors.includes(entry)) return '[Circular]';
      ancestors.push(entry);
      return entry;
    },
    space,
  );
}
