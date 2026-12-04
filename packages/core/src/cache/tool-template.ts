/**
 * Tool-output slots and digest helpers for replayable `callTool` trace entries.
 *
 * Mirrors `template.ts`'s placeholder grammar (`{{tool:<slot>:<pointer>}}` and
 * `{{tool:<slot>:<pointer>|<encoding>}}`), where `<slot>` is the 0-based index
 * of the `callTool` action in `trace.actions` and `<pointer>` is an RFC 6901
 * JSON Pointer into that tool's canonical JSON output.
 *
 * Binding is strictly causal and fail-closed:
 * - Action `i` may bind only to `callTool` outputs at `slot < i`; end anchors
 *   and `endPath` may bind to any `callTool` in the trace.
 * - Values already spelled in the step's instruction, params, or `unique()`
 *   templates are never bound to a tool output.
 * - Substring matches require a leaf of at least 4 characters; shorter leaves
 *   bind only on exact full-string equality (and number leaves require length
 *   >= 2), so `"1"` or `"ok"` never corrupts unrelated text.
 * - Ambiguous leaves (two outputs sharing a spelling) are skipped rather than
 *   guessed; if the output later changes, the digest check hands off safely.
 * - Any tool input or output that redaction modifies (contains a configured
 *   secret) is rejected so secrets never reach disk, digests, or bound paths.
 */

import { canonicalJson, sha256Hex } from '../internal/ids.ts';
import { normalizeText } from '../internal/text.ts';
import type { JsonValue } from '../types.ts';
import { paramPointer, type ParamTemplate } from './template.ts';
import {
  MAX_TRACE_INPUT_CHARS,
  mapActionText,
  mapDescriptorListText,
  mapTraceText,
  type ActionTrace,
  type RecordedAction,
} from './trace.ts';

/** Max serialized JSON size admitted for a recorded `callTool` input. */
export const MAX_TRACE_TOOL_INPUT_BYTES = 16 * 1024;
/** Max nesting depth admitted for a recorded `callTool` input. */
export const MAX_TRACE_TOOL_INPUT_DEPTH = 16;
/** Max number of bound output paths stored on one `callTool` action. */
export const MAX_TRACE_BOUND_PATHS = 64;
/** Max length of a single bound JSON Pointer string. */
export const MAX_TRACE_BOUND_PATH_CHARS = 256;

const TOOL_PLACEHOLDER_PREFIX = '{{tool:';
const TOOL_PLACEHOLDER = /\{\{tool:(\d+):(.*?)\}\}/gsu;

/** Minimum length for substring replacement (exact full-string matches allow shorter leaves). */
const MIN_SUBSTRING_LEAF_CHARS = 4;

type Encoding = 'uri' | 'form' | 'slug' | 'flat';

const ENCODERS: Readonly<Record<Encoding, (value: string) => string>> = {
  uri: (value) => encodeURIComponent(value),
  form: (value) => new URLSearchParams([['v', value]]).toString().slice(2),
  slug: (value) =>
    value
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N}]+/gu, '-')
      .replaceAll(/^-+|-+$/g, ''),
  flat: normalizeText,
};

function encode(encoding: Encoding, value: string): string | undefined {
  try {
    return ENCODERS[encoding](value);
  } catch {
    return undefined;
  }
}

function spellPointer(pointer: string): string {
  return pointer.replaceAll('|', '~2').replaceAll(/\}(?=\}|$)/gu, '~3');
}

function readPointer(spelled: string): string {
  return spelled.replaceAll('~2', '|').replaceAll('~3', '}');
}

function placeholder(slot: number, pointer: string, encoding?: Encoding): string {
  return `${TOOL_PLACEHOLDER_PREFIX}${String(slot)}:${spellPointer(pointer)}${encoding === undefined ? '' : `|${encoding}`}}}`;
}

function parsePlaceholderTail(inner: string): { readonly pointer: string; readonly encoding: Encoding | undefined } | undefined {
  const bar = inner.lastIndexOf('|');
  if (bar === -1) return { pointer: readPointer(inner), encoding: undefined };
  const encoding = inner.slice(bar + 1);
  return Object.hasOwn(ENCODERS, encoding) ? { pointer: readPointer(inner.slice(0, bar)), encoding: encoding as Encoding } : undefined;
}

/** One scalar leaf extracted from a tool's canonical JSON output. */
export interface ToolOutputLeaf {
  readonly pointer: string;
  readonly value: string;
  readonly kind: 'string' | 'number';
}

/** Canonical JSON projection + SHA-256 digest of a tool's output, or undefined if unserializable or secret-bearing. */
export function canonicalToolOutput(
  value: unknown,
  redact: (text: string) => string,
): { readonly json: JsonValue; readonly digest: string } | undefined {
  const json = toPlainJson(value === undefined ? null : value);
  if (json === undefined) return undefined;
  const serialized = canonicalJson(json);
  // Fail closed: a secret-bearing tool output never enters a digest or binding.
  if (redact(serialized) !== serialized) return undefined;
  return { json, digest: sha256Hex(serialized) };
}

/** Validates and normalizes a tool's input for cache storage, or undefined if unserializable, oversized, or secret-bearing. */
export function sanitizeToolInput(
  value: unknown,
  redact: (text: string) => string,
): JsonValue | undefined {
  const json = toPlainJson(value === undefined ? {} : value);
  if (json === undefined) return undefined;
  if (!fitsToolInputLimits(json, 0)) return undefined;
  const serialized = canonicalJson(json);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_TRACE_TOOL_INPUT_BYTES) return undefined;
  if (redact(serialized) !== serialized) return undefined;
  return json;
}

/** Validates a JSON value already parsed from disk for `callTool.input`. */
export function readToolInputJson(document: unknown): JsonValue | undefined {
  if (!isPlainJsonValue(document, 0)) return undefined;
  const serialized = canonicalJson(document);
  return Buffer.byteLength(serialized, 'utf8') <= MAX_TRACE_TOOL_INPUT_BYTES ? document : undefined;
}

function isUncacheableObject(value: object): boolean {
  return (
    value instanceof Map ||
    value instanceof Set ||
    value instanceof Error ||
    Symbol.asyncIterator in value
  );
}

function toPlainJson(value: unknown): JsonValue | undefined {
  if (typeof value === 'object' && value !== null && isUncacheableObject(value)) return undefined;
  try {
    const text = JSON.stringify(value, (_key, entry: unknown) => {
      if (typeof entry === 'object' && entry !== null && isUncacheableObject(entry)) {
        throw new TypeError('uncacheable tool value');
      }
      return entry;
    });
    if (text === undefined) return undefined;
    const parsed: unknown = JSON.parse(text);
    return isPlainJsonValue(parsed, 0) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function fitsToolInputLimits(value: JsonValue, depth: number): boolean {
  if (depth > MAX_TRACE_TOOL_INPUT_DEPTH) return false;
  if (typeof value === 'string') return value.length <= MAX_TRACE_INPUT_CHARS;
  if (typeof value === 'number') return Number.isFinite(value);
  if (value === null || typeof value === 'boolean') return true;
  if (Array.isArray(value)) return (value as readonly JsonValue[]).every((item) => fitsToolInputLimits(item, depth + 1));
  return Object.values(value).every((item) => fitsToolInputLimits(item, depth + 1));
}

function isPlainJsonValue(value: unknown, depth: number): value is JsonValue {
  if (depth > MAX_TRACE_TOOL_INPUT_DEPTH) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= MAX_TRACE_INPUT_CHARS;
  if (Array.isArray(value)) return value.every((item) => isPlainJsonValue(item, depth + 1));
  if (typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value as Record<string, unknown>).every((item) => isPlainJsonValue(item, depth + 1));
}

/** Extracts bindable string and finite-number leaves from a canonical JSON tool output. */
export function extractToolOutputLeaves(output: JsonValue): readonly ToolOutputLeaf[] {
  const out: ToolOutputLeaf[] = [];
  const walk = (value: JsonValue, pointer: string, depth: number): void => {
    if (depth > MAX_TRACE_TOOL_INPUT_DEPTH || pointer.length > MAX_TRACE_BOUND_PATH_CHARS) return;
    if (typeof value === 'string') {
      if (value !== '' && value.length <= MAX_TRACE_INPUT_CHARS) out.push({ pointer, value, kind: 'string' });
      return;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) out.push({ pointer, value: String(value), kind: 'number' });
      return;
    }
    if (value === null || typeof value === 'boolean') return;
    if (Array.isArray(value)) {
      (value as readonly JsonValue[]).forEach((item, index) => walk(item, paramPointer(pointer, index), depth + 1));
      return;
    }
    for (const [key, item] of Object.entries(value)) walk(item, paramPointer(pointer, key), depth + 1);
  };
  walk(output, '', 0);
  return out;
}

/** Reads one bindable scalar leaf at an RFC 6901 JSON Pointer inside `output`, or undefined if missing/non-scalar. */
export function readToolOutputLeaf(output: JsonValue, pointer: string): string | undefined {
  let current: JsonValue | undefined = output;
  if (pointer !== '') {
    if (!pointer.startsWith('/')) return undefined;
    const segments = pointer.slice(1).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
    for (const segment of segments) {
      if (current === null || current === undefined || typeof current !== 'object') return undefined;
      if (Array.isArray(current)) {
        if (!/^(?:0|[1-9]\d*)$/u.test(segment)) return undefined;
        current = (current as readonly JsonValue[])[Number(segment)];
      } else {
        const record = current as Readonly<Record<string, JsonValue>>;
        if (!Object.hasOwn(record, segment)) return undefined;
        current = record[segment];
      }
    }
  }
  if (typeof current === 'string') return current !== '' && current.length <= MAX_TRACE_INPUT_CHARS ? current : undefined;
  if (typeof current === 'number') return Number.isFinite(current) ? String(current) : undefined;
  return undefined;
}

/** Collects every scalar string spelled in the step's instruction, params, and `unique()` templates. */
function stepProvidedValues(
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
  templates: readonly ParamTemplate[],
): ReadonlySet<string> {
  const values = new Set<string>();
  const add = (text: string): void => {
    if (text === '') return;
    values.add(text);
    for (const encoding of Object.keys(ENCODERS) as Encoding[]) {
      const encoded = encode(encoding, text);
      if (encoded !== undefined && encoded !== '') values.add(encoded);
    }
  };
  for (const template of templates) add(template.value);
  const walk = (value: JsonValue): void => {
    if (typeof value === 'string') add(value);
    else if (typeof value === 'number' && Number.isFinite(value)) add(String(value));
    else if (Array.isArray(value)) (value as readonly JsonValue[]).forEach(walk);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(walk);
  };
  if (params !== undefined) walk(params);
  if (instruction !== '') values.add(instruction);
  return values;
}

/**
 * Whether `value` is an exact leaf of an earlier tool output in this step and
 * not already supplied by the step's instruction or params. Lets `recordTrace`
 * keep a tool-fed fill as a bindable `type` action instead of turning it into
 * an unreplayable screen-derived gap (e.g. an OTP field filled from `readInbox`).
 */
export function matchesToolOutputLeaf(
  value: string,
  outputs: readonly JsonValue[],
  instruction: string,
  params: Readonly<Record<string, JsonValue>> | undefined,
): boolean {
  if (value === '' || outputs.length === 0) return false;
  if (instruction.includes(value)) return false;
  const provided = stepProvidedValues('', params, []);
  if (provided.has(value)) return false;
  for (const output of outputs) {
    for (const leaf of extractToolOutputLeaves(output)) {
      if (leaf.kind === 'number' && leaf.value.length < 2) continue;
      if (leaf.value === value) return true;
    }
  }
  return false;
}

interface CandidateSpelling {
  readonly slot: number;
  readonly pointer: string;
  readonly key: string;
  readonly text: string;
  readonly placeholder: string;
  readonly exactOnly: boolean;
}

function candidateSpellings(
  outputs: ReadonlyMap<number, JsonValue>,
  maxSlotExclusive: number,
  instruction: string,
  provided: ReadonlySet<string>,
  redact: (text: string) => string,
): readonly CandidateSpelling[] {
  const raw: CandidateSpelling[] = [];
  for (const [slot, output] of outputs) {
    if (slot >= maxSlotExclusive) continue;
    for (const leaf of extractToolOutputLeaves(output)) {
      if (leaf.kind === 'number' && leaf.value.length < 2) continue;
      if (redact(leaf.pointer) !== leaf.pointer) continue;
      if (provided.has(leaf.value) || instruction.includes(leaf.value)) continue;
      const key = `${String(slot)}:${leaf.pointer}`;
      const seen = new Set<string>([leaf.value]);
      raw.push({
        slot,
        pointer: leaf.pointer,
        key,
        text: leaf.value,
        placeholder: placeholder(slot, leaf.pointer),
        exactOnly: leaf.value.length < MIN_SUBSTRING_LEAF_CHARS,
      });
      if (leaf.value.length >= MIN_SUBSTRING_LEAF_CHARS) {
        for (const encoding of Object.keys(ENCODERS) as Encoding[]) {
          const encoded = encode(encoding, leaf.value);
          if (encoded === undefined || encoded.length < MIN_SUBSTRING_LEAF_CHARS || seen.has(encoded) || provided.has(encoded)) continue;
          seen.add(encoded);
          raw.push({
            slot,
            pointer: leaf.pointer,
            key,
            text: encoded,
            placeholder: placeholder(slot, leaf.pointer, encoding),
            exactOnly: false,
          });
        }
      }
    }
  }
  // Drop any spelling owned by two distinct (slot, pointer) pairs so binding
  // never guesses which output produced the text.
  const owners = new Map<string, string>();
  const collidingKeys = new Set<string>();
  for (const entry of raw) {
    const existing = owners.get(entry.text);
    if (existing !== undefined && existing !== entry.key) {
      collidingKeys.add(existing);
      collidingKeys.add(entry.key);
    } else {
      owners.set(entry.text, entry.key);
    }
  }
  return raw
    .filter((entry) => !collidingKeys.has(entry.key))
    .toSorted((a, b) => b.text.length - a.text.length || a.slot - b.slot || a.pointer.localeCompare(b.pointer));
}

function bindText(
  text: string,
  candidates: readonly CandidateSpelling[],
  used: Map<number, Set<string>>,
): string {
  if (candidates.length === 0 || text === '') return text;
  const mark = (candidate: CandidateSpelling): void => {
    let set = used.get(candidate.slot);
    if (set === undefined) {
      set = new Set<string>();
      used.set(candidate.slot, set);
    }
    set.add(candidate.pointer);
  };
  // Exact full-string matches run first (allowing short leaves like "42").
  for (const candidate of candidates) {
    if (candidate.text === text) {
      mark(candidate);
      return candidate.placeholder;
    }
  }
  type Segment = { readonly literal: boolean; readonly text: string };
  let segments: Segment[] = [{ literal: true, text }];
  for (const candidate of candidates) {
    if (candidate.exactOnly) continue;
    const next: Segment[] = [];
    for (const segment of segments) {
      if (!segment.literal || !segment.text.includes(candidate.text)) {
        next.push(segment);
        continue;
      }
      mark(candidate);
      const parts = segment.text.split(candidate.text);
      parts.forEach((part, index) => {
        if (part !== '') next.push({ literal: true, text: part });
        if (index < parts.length - 1) next.push({ literal: false, text: candidate.placeholder });
      });
    }
    segments = next;
  }
  return segments.map((segment) => segment.text).join('');
}

export interface BindToolOutputsOptions {
  readonly instruction: string;
  readonly params: Readonly<Record<string, JsonValue>> | undefined;
  readonly templates: readonly ParamTemplate[];
  readonly redact: (text: string) => string;
}

/**
 * Rewrites downstream actions and postcondition fields of `trace` to reference
 * earlier `callTool` outputs via `{{tool:<slot>:<pointer>}}` placeholders, and
 * records the referenced pointers in each `CallToolAction.boundPaths`.
 */
export function bindToolOutputs(
  trace: ActionTrace,
  outputs: ReadonlyMap<number, JsonValue>,
  options: BindToolOutputsOptions,
): ActionTrace {
  if (outputs.size === 0) return trace;
  // Fail closed if any text already spells a tool placeholder literally.
  let hasLiteral = false;
  mapTraceText(trace, (text) => {
    if (text.includes(TOOL_PLACEHOLDER_PREFIX)) hasLiteral = true;
    return text;
  });
  if (hasLiteral) return trace;

  const provided = stepProvidedValues(options.instruction, options.params, options.templates);
  const used = new Map<number, Set<string>>();

  const actions: RecordedAction[] = trace.actions.map((action, index) => {
    const candidates = candidateSpellings(outputs, index, options.instruction, provided, options.redact);
    if (candidates.length === 0) return action;
    const mapped = mapActionText(action, (text) => bindText(text, candidates, used));
    return mapped === undefined ? action : { ...mapped, summary: action.summary };
  });

  const allCandidates = candidateSpellings(outputs, trace.actions.length, options.instruction, provided, options.redact);
  const bindTail = (text: string): string => bindText(text, allCandidates, used);
  const endPath = trace.endPath === undefined ? undefined : bindTail(trace.endPath);
  const endAnchors = trace.endAnchors === undefined ? undefined : mapDescriptorListText(trace.endAnchors, bindTail);
  const goneAnchors = trace.goneAnchors === undefined ? undefined : mapDescriptorListText(trace.goneAnchors, bindTail);

  let overflowed = false;
  const finalizedActions = actions.map((action, index) => {
    if (action.name !== 'callTool') return action;
    const bound = used.get(index);
    if (bound === undefined || bound.size === 0) return action;
    const boundPaths = [...bound].toSorted();
    if (boundPaths.length > MAX_TRACE_BOUND_PATHS) {
      overflowed = true;
      return action;
    }
    return { ...action, boundPaths };
  });
  if (overflowed) return trace;

  return {
    ...trace,
    actions: finalizedActions,
    ...(endPath === undefined ? {} : { endPath }),
    ...(endAnchors === undefined ? {} : { endAnchors }),
    ...(goneAnchors === undefined ? {} : { goneAnchors }),
  };
}

/** Fills `{{tool:<slot>:<pointer>[|<encoding>]}}` placeholders from `values`, or undefined if any cannot resolve. */
export function expandToolText(text: string, values: ReadonlyMap<string, string>): string | undefined {
  if (!text.includes(TOOL_PLACEHOLDER_PREFIX)) return text;
  let missing = false;
  const expanded = text.replace(TOOL_PLACEHOLDER, (_match, slot: string, tail: string) => {
    const parsed = parsePlaceholderTail(tail);
    const value = parsed === undefined ? undefined : values.get(`${slot}:${parsed.pointer}`);
    if (parsed === undefined || value === undefined) {
      missing = true;
      return '';
    }
    const filled = parsed.encoding === undefined ? value : encode(parsed.encoding, value);
    if (filled === undefined) {
      missing = true;
      return '';
    }
    return filled;
  });
  // Any malformed `{{tool:` left unexpanded fails closed.
  return missing || expanded.includes(TOOL_PLACEHOLDER_PREFIX) ? undefined : expanded;
}

/** Expands `{{tool:...}}` placeholders inside one recorded action. */
export function expandToolAction(action: RecordedAction, values: ReadonlyMap<string, string>): RecordedAction | undefined {
  return mapActionText(action, (text) => expandToolText(text, values));
}

/** Expands `{{tool:...}}` placeholders inside a trace's end postconditions (`endPath`, `endAnchors`, `goneAnchors`). */
export function expandToolTracePostcondition(trace: ActionTrace, values: ReadonlyMap<string, string>): ActionTrace | undefined {
  const expand = (text: string): string | undefined => expandToolText(text, values);
  const endPath = trace.endPath === undefined ? undefined : expand(trace.endPath);
  if (trace.endPath !== undefined && endPath === undefined) return undefined;
  const endAnchors = trace.endAnchors === undefined ? undefined : mapDescriptorListText(trace.endAnchors, expand);
  if (trace.endAnchors !== undefined && endAnchors === undefined) return undefined;
  const goneAnchors = trace.goneAnchors === undefined ? undefined : mapDescriptorListText(trace.goneAnchors, expand);
  if (trace.goneAnchors !== undefined && goneAnchors === undefined) return undefined;
  return {
    ...trace,
    ...(endPath === undefined ? {} : { endPath }),
    ...(endAnchors === undefined ? {} : { endAnchors }),
    ...(goneAnchors === undefined ? {} : { goneAnchors }),
  };
}
