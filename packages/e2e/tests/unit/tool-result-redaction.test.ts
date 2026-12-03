import { describe, expect, it } from 'vitest';
import type { StepExecutorContext } from '@e2e-dev/core/lib/agent/executor';
import { executorRedactors, redactToolResult } from '@e2e-dev/core/lib/agent/redaction';

const TOKEN = 'sk-live-0123456789';

/** A step context whose redactor replaces the token; the redactor is all `redactToolResult` reads of it. */
function stepContext(): StepExecutorContext {
  const context = {} as StepExecutorContext;
  executorRedactors.set(context, (text) => text.replaceAll(TOKEN, '<secret:key>'));
  return context;
}

describe('redactToolResult', () => {
  it('redacts the keys and values of a null-prototype object and keeps its prototype', () => {
    const dictionary = Object.assign(Object.create(null) as Record<string, string>, { [TOKEN]: `value ${TOKEN}` });
    const redacted = redactToolResult(stepContext(), dictionary);
    expect(Object.getPrototypeOf(redacted)).toBeNull();
    expect({ ...redacted }).toEqual({ '<secret:key>': 'value <secret:key>' });
    expect(dictionary[TOKEN]).toBe(`value ${TOKEN}`);
  });

  it('keeps a key named __proto__ as a key', () => {
    const value: unknown = JSON.parse(`{"__proto__":"${TOKEN}"}`);
    const redacted = redactToolResult(stepContext(), value);
    expect(Object.getOwnPropertyDescriptor(redacted, '__proto__')?.value).toBe('<secret:key>');
    expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
  });

  it('redacts the keys and values of a map and the values of a set', () => {
    const map = new Map([[TOKEN, [TOKEN]]]);
    const set = new Set([TOKEN, 1]);
    const redacted = redactToolResult(stepContext(), { map, set });
    expect(redacted.map).toEqual(new Map([['<secret:key>', ['<secret:key>']]]));
    expect(redacted.set).toEqual(new Set(['<secret:key>', 1]));
    expect(map.get(TOKEN)).toEqual([TOKEN]);
    expect(set.has(TOKEN)).toBe(true);
  });

  it('copies an error with its message, stack, cause, and own fields redacted, and leaves the error alone', () => {
    class LookupError extends Error {
      readonly query = `q=${TOKEN}`;
    }
    const cause = new Error(`upstream ${TOKEN}`);
    const error = new LookupError(`lookup failed for ${TOKEN}`, { cause });
    const redacted = redactToolResult(stepContext(), error);
    expect(redacted).not.toBe(error);
    expect(redacted).toBeInstanceOf(LookupError);
    expect(redacted.message).toBe('lookup failed for <secret:key>');
    expect(redacted.stack).not.toContain(TOKEN);
    expect(redacted.stack).toContain('lookup failed for <secret:key>');
    expect((redacted.cause as Error).message).toBe('upstream <secret:key>');
    expect(redacted.query).toBe('q=<secret:key>');
    expect(Object.keys(redacted)).toEqual(['query']);
    expect(error.message).toBe(`lookup failed for ${TOKEN}`);
    expect(cause.message).toBe(`upstream ${TOKEN}`);
  });

  it('copies an AggregateError with its errors redacted, and leaves it alone', () => {
    const inner = new Error(`inner ${TOKEN}`);
    const error = new AggregateError([inner, TOKEN], `outer ${TOKEN}`);
    const redacted = redactToolResult(stepContext(), error);
    expect(redacted).toBeInstanceOf(AggregateError);
    expect(redacted.message).toBe('outer <secret:key>');
    expect((redacted.errors[0] as Error).message).toBe('inner <secret:key>');
    expect(redacted.errors[1]).toBe('<secret:key>');
    expect(Object.keys(redacted)).toEqual([]);
    expect(error.errors[1]).toBe(TOKEN);
    expect(inner.message).toBe(`inner ${TOKEN}`);
  });

  it('copies cyclic objects, arrays, and maps as cycles, without changing them', () => {
    const order: Record<string, unknown> = { note: TOKEN };
    order['self'] = order;
    const list: unknown[] = [TOKEN];
    list.push(list);
    const map = new Map<string, unknown>([['note', TOKEN]]);
    map.set('self', map);
    const redacted = redactToolResult(stepContext(), { order, list, map });
    expect(redacted.order['note']).toBe('<secret:key>');
    expect(redacted.order['self']).toBe(redacted.order);
    expect(redacted.list[0]).toBe('<secret:key>');
    expect(redacted.list[1]).toBe(redacted.list);
    expect(redacted.map.get('note')).toBe('<secret:key>');
    expect(redacted.map.get('self')).toBe(redacted.map);
    expect(order['note']).toBe(TOKEN);
    expect(list[0]).toBe(TOKEN);
    expect(map.get('note')).toBe(TOKEN);
  });

  it('copies DOMException instances without breaking WebIDL getters or mutating the original', () => {
    const cause = new Error(`inner ${TOKEN}`);
    const original = new DOMException(`aborted ${TOKEN}`, 'AbortError');
    Object.defineProperty(original, 'cause', { value: cause, enumerable: false, writable: true, configurable: true });
    const redacted = redactToolResult(stepContext(), original);
    expect(redacted).toBeInstanceOf(DOMException);
    expect(redacted).not.toBe(original);
    expect(redacted.name).toBe('AbortError');
    expect(redacted.message).toBe('aborted <secret:key>');
    expect((redacted as { cause?: Error }).cause?.message).toBe('inner <secret:key>');
    expect(original.message).toBe(`aborted ${TOKEN}`);
    expect(cause.message).toBe(`inner ${TOKEN}`);
  });

  it('returns the value as it is when the step has no redactor', () => {
    const value = { note: TOKEN };
    expect(redactToolResult({} as StepExecutorContext, value)).toBe(value);
  });
});
