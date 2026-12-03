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

  it('copies cyclic objects and arrays as cycles, without changing them', () => {
    const order: Record<string, unknown> = { note: TOKEN };
    order['self'] = order;
    const list: unknown[] = [TOKEN];
    list.push(list);
    const redacted = redactToolResult(stepContext(), { order, list });
    expect(redacted.order['note']).toBe('<secret:key>');
    expect(redacted.order['self']).toBe(redacted.order);
    expect(redacted.list[0]).toBe('<secret:key>');
    expect(redacted.list[1]).toBe(redacted.list);
    expect(order['note']).toBe(TOKEN);
    expect(list[0]).toBe(TOKEN);
  });
});
