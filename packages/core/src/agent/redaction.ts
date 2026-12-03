/** Live attempt redaction for executor helpers without exposing secret values. */
import { realmSlot } from '../internal/realm-slot.ts';
import type { StepExecutorContext } from './executor.ts';

export const executorRedactors = realmSlot<(text: string) => string>('e2e.executor-redactor.v1');

/**
 * Redacts every text field and key before a tool result enters model history.
 * Arrays and plain or null-prototype objects are copied with their text
 * redacted; the value itself is never changed. A value met again (a cycle,
 * or one object in two places) is the same copy again.
 */
export function redactToolResult<T>(context: StepExecutorContext, value: T): T {
  const redact = executorRedactors.get(context);
  if (redact === undefined) return value;

  const copies = new WeakMap<object, unknown>();

  const visit = (entry: unknown): unknown => {
    if (typeof entry === 'string') return redact(entry);
    if (typeof entry !== 'object' || entry === null) return entry;

    const copied = copies.get(entry);
    if (copied !== undefined) return copied;

    if (Array.isArray(entry)) {
      const array: unknown[] = [];
      copies.set(entry, array);
      for (const item of entry) array.push(visit(item));
      return array;
    }

    const prototype: unknown = Object.getPrototypeOf(entry);
    if (prototype === Object.prototype || prototype === null) {
      const object: object = prototype === null ? Object.create(null) : {};
      copies.set(entry, object);
      for (const [key, item] of Object.entries(entry)) define(object, redact(key), visit(item));
      return object;
    }

    return entry;
  };

  return visit(value) as T;
}

/** Sets an own enumerable property, so a key named `__proto__` stays a key. */
function define(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}
