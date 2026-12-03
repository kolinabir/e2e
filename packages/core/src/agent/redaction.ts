/** Live attempt redaction for executor helpers without exposing secret values. */
import { realmSlot } from '../internal/realm-slot.ts';
import type { StepExecutorContext } from './executor.ts';

export const executorRedactors = realmSlot<(text: string) => string>('e2e.executor-redactor.v1');

/** The own properties of an `Error` a copy keeps besides its enumerable ones; `errors` is an `AggregateError`'s. */
const ERROR_KEYS = ['name', 'message', 'stack', 'cause', 'errors'] as const;

/**
 * Redacts every text field and key before a tool result enters model history.
 * Plain and null-prototype objects, arrays, maps, sets, and errors are
 * copied with their text redacted; the value itself is never changed. A value
 * met again (a cycle, or one object in two places) is the same copy again.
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

    if (entry instanceof Map) {
      const map = new Map<unknown, unknown>();
      copies.set(entry, map);
      for (const [key, item] of entry) map.set(visit(key), visit(item));
      return map;
    }

    if (entry instanceof Set) {
      const set = new Set<unknown>();
      copies.set(entry, set);
      for (const item of entry) set.add(visit(item));
      return set;
    }

    if (typeof DOMException !== 'undefined' && entry instanceof DOMException) {
      const error = new DOMException(redact(entry.message), redact(entry.name));
      copies.set(entry, error);
      for (const key of ERROR_KEYS) {
        if (key === 'name' || key === 'message') continue;
        const descriptor = Object.getOwnPropertyDescriptor(entry, key);
        if (descriptor === undefined) continue;
        const property: unknown = Reflect.get(entry, key);
        Object.defineProperty(error, key, { value: visit(property), enumerable: descriptor.enumerable ?? false, writable: true, configurable: true });
      }
      for (const [key, item] of Object.entries(entry)) {
        if (!ERROR_KEYS.some((known) => known === key)) define(error, redact(key), visit(item));
      }
      return error;
    }

    if (entry instanceof Error) {
      const error = new Error();
      Object.setPrototypeOf(error, Object.getPrototypeOf(entry));
      delete error.stack;
      copies.set(entry, error);
      for (const key of ERROR_KEYS) {
        const descriptor = Object.getOwnPropertyDescriptor(entry, key);
        if (descriptor === undefined) continue;
        const property: unknown = Reflect.get(entry, key);
        Object.defineProperty(error, key, { value: visit(property), enumerable: descriptor.enumerable ?? false, writable: true, configurable: true });
      }
      for (const [key, item] of Object.entries(entry)) {
        if (!ERROR_KEYS.some((known) => known === key)) define(error, redact(key), visit(item));
      }
      return error;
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
