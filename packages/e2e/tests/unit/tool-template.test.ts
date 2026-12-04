import { describe, expect, it } from 'vitest';
import {
  bindToolOutputs,
  canonicalToolOutput,
  expandToolAction,
  expandToolTracePostcondition,
  maskedOutputDigest,
  matchesToolOutputLeaf,
  readToolOutputLeaf,
  sanitizeToolInput,
} from '@e2e-dev/core/lib/cache/tool-template';
import { expandTrace, templateTrace } from '@e2e-dev/core/lib/cache/template';
import type { ActionTrace } from '@e2e-dev/core/lib/cache/trace';
import type { JsonValue } from '@e2e-dev/core/lib/types';

const identity = (text: string): string => text;
const redactSecret = (secret: string) => (text: string): string => text.replaceAll(secret, '<secret:tok>');

const bindOptions = (instruction: string, params?: Record<string, JsonValue>) => ({ instruction, params, templates: [], redact: identity });

const baseTrace = (actions: ActionTrace['actions'], extra: Partial<ActionTrace> = {}): ActionTrace => ({
  actions,
  executor: { name: 'built-in', version: '1' },
  recordedFor: { testId: 't1', targetId: 'web', instructionDigest: '0'.repeat(64) },
  summary: 'done',
  startPath: '/',
  ...extra,
});

describe('tool-template', () => {
  describe('canonicalToolOutput and sanitizeToolInput', () => {
    it('hashes key-order-independent canonical JSON and normalizes undefined', () => {
      const a = canonicalToolOutput({ b: 2, a: 1 }, identity);
      const b = canonicalToolOutput({ a: 1, b: 2 }, identity);
      expect(a).toBeDefined();
      expect(a?.digest).toBe(b?.digest);
      expect(canonicalToolOutput(undefined, identity)?.json).toBeNull();
      expect(sanitizeToolInput(undefined, identity)).toEqual({});
    });

    it('rejects secrets in tool inputs and outputs', () => {
      const redact = redactSecret('s3cret-token');
      expect(canonicalToolOutput({ code: 's3cret-token' }, redact)).toBeUndefined();
      expect(sanitizeToolInput({ token: 's3cret-token' }, redact)).toBeUndefined();
    });

    it('rejects cycles, Map, Set, Error, async iterables, and oversized inputs', () => {
      const cyclic: Record<string, unknown> = {};
      cyclic['self'] = cyclic;
      expect(canonicalToolOutput(cyclic, identity)).toBeUndefined();
      expect(canonicalToolOutput(new Map([['a', 1]]), identity)).toBeUndefined();
      expect(canonicalToolOutput(new Set([1]), identity)).toBeUndefined();
      expect(canonicalToolOutput(new Error('boom'), identity)).toBeUndefined();
      expect(canonicalToolOutput((async function* () { yield 'x'; })(), identity)).toBeUndefined();
      expect(sanitizeToolInput({ big: 'x'.repeat(5_000) }, identity)).toBeUndefined();
    });

    it('accepts a long unbound output string that a stored input would refuse', () => {
      const output = { code: '482910', body: `Your code is 482910. ${'x'.repeat(10_000)}` };
      expect(canonicalToolOutput(output, identity)?.json).toEqual(output);
      expect(sanitizeToolInput(output, identity)).toBeUndefined();
    });
  });

  describe('readToolOutputLeaf', () => {
    it('reads root scalars, nested objects, arrays, and RFC 6901 escaped keys', () => {
      expect(readToolOutputLeaf('CODE-1', '')).toBe('CODE-1');
      expect(readToolOutputLeaf(482910, '')).toBe('482910');
      expect(readToolOutputLeaf({ items: [{ 'a/b~c': 'val' }] }, '/items/0/a~1b~0c')).toBe('val');
      expect(readToolOutputLeaf({ flag: true }, '/flag')).toBeUndefined();
      expect(readToolOutputLeaf({ nested: {} }, '/nested')).toBeUndefined();
      expect(readToolOutputLeaf({ code: '1' }, '/missing')).toBeUndefined();
    });
  });

  describe('bindToolOutputs and expansion', () => {
    it('binds downstream actions, chained tool inputs, URLs, and end anchors causally', () => {
      const listDigest = canonicalToolOutput({ id: 'msg_101' }, identity)!.digest;
      const readDigest = canonicalToolOutput({ code: '482910', link: 'https://app.test/verify?t=tok 99' }, identity)!.digest;
      const trace = baseTrace(
        [
          { name: 'type', summary: 'before', target: { role: 'textbox', name: 'Note' }, value: '482910' },
          { name: 'callTool', summary: 'tool list_inbox', tool: 'list_inbox', mutates: false, input: {}, outputDigest: listDigest },
          { name: 'callTool', summary: 'tool read_email', tool: 'read_email', mutates: false, input: { id: 'msg_101' }, outputDigest: readDigest },
          { name: 'type', summary: 'type code', target: { role: 'textbox', name: 'Code' }, value: '482910' },
          { name: 'navigate', summary: 'go', url: 'https://app.test/verify?t=tok 99' },
          { name: 'navigate', summary: 'go encoded', url: 'https://app.test/check?q=tok%2099' },
        ],
        {
          endPath: '/verified/482910',
          endAnchors: [{ role: 'status', name: 'Code 482910 accepted' }],
          summary: 'Verified 482910',
        },
      );
      const outputs = new Map<number, JsonValue>([
        [1, { id: 'msg_101' }],
        [2, { code: '482910', link: 'https://app.test/verify?t=tok 99', token: 'tok 99' }],
      ]);

      const bound = bindToolOutputs(trace, outputs, {
        instruction: 'verify the account',
        params: undefined,
        templates: [],
        redact: identity,
      });

      // Action 0 happened before the tools: must stay literal.
      expect(bound.actions[0]).toMatchObject({ name: 'type', value: '482910' });
      expect(bound.actions[1]).toMatchObject({ name: 'callTool', boundPaths: ['/id'], maskedOutputDigest: maskedOutputDigest({ id: 'msg_101' }, ['/id']) });
      expect(bound.actions[2]).toMatchObject({ name: 'callTool', input: { id: '{{tool:1:/id}}' }, boundPaths: ['/code', '/link', '/token'] });
      expect(bound.actions[3]).toMatchObject({ name: 'type', value: '{{tool:2:/code}}' });
      expect(bound.actions[4]).toMatchObject({ name: 'navigate', url: '{{tool:2:/link}}' });
      expect(bound.actions[5]).toMatchObject({ name: 'navigate', url: 'https://app.test/check?q={{tool:2:/token|uri}}' });
      expect(bound.endPath).toBe('/verified/{{tool:2:/code}}');
      expect(bound.endAnchors?.[0]?.name).toBe('Code {{tool:2:/code}} accepted');
      // Summary stays literal like templateTrace.
      expect(bound.summary).toBe('Verified 482910');

      const liveValues = new Map<string, string>([
        ['1:/id', 'msg_202'],
        ['2:/code', '918273'],
        ['2:/link', 'https://app.test/verify?t=tok 77'],
        ['2:/token', 'tok 77'],
      ]);
      expect(expandToolAction(bound.actions[2]!, liveValues)).toMatchObject({ input: { id: 'msg_202' } });
      expect(expandToolAction(bound.actions[3]!, liveValues)).toMatchObject({ value: '918273' });
      expect(expandToolAction(bound.actions[5]!, liveValues)).toMatchObject({ url: 'https://app.test/check?q=tok%2077' });
      const post = expandToolTracePostcondition(bound, liveValues);
      expect(post?.endPath).toBe('/verified/918273');
      expect(post?.endAnchors?.[0]?.name).toBe('Code 918273 accepted');
    });

    it('never binds instruction/param values, short substrings, or colliding leaves', () => {
      const d1 = canonicalToolOutput({ email: 'ada@test', short: 'ok', dup: 'SAME-99' }, identity)!.digest;
      const d2 = canonicalToolOutput({ dup: 'SAME-99', pin: 42 }, identity)!.digest;
      const trace = baseTrace([
        { name: 'callTool', summary: 'tool a', tool: 'a', mutates: false, input: {}, outputDigest: d1 },
        { name: 'callTool', summary: 'tool b', tool: 'b', mutates: false, input: {}, outputDigest: d2 },
        { name: 'type', summary: 'email', target: { role: 'textbox', name: 'Email' }, value: 'ada@test' },
        { name: 'tap', summary: 'book', target: { role: 'button', name: 'Book now' } },
        { name: 'type', summary: 'dup', target: { role: 'textbox', name: 'Code' }, value: 'SAME-99' },
        { name: 'type', summary: 'pin', target: { role: 'textbox', name: 'Pin' }, value: '42' },
      ]);
      const outputs = new Map<number, JsonValue>([
        [0, { email: 'ada@test', short: 'ok', dup: 'SAME-99' }],
        [1, { dup: 'SAME-99', pin: 42 }],
      ]);

      const bound = bindToolOutputs(trace, outputs, {
        instruction: 'sign in',
        params: { email: 'ada@test' },
        templates: [],
        redact: identity,
      });
      // Param value stays literal.
      expect(bound.actions[2]).toMatchObject({ value: 'ada@test' });
      // Short leaf "ok" does not match inside "Book now".
      expect(bound.actions[3]).toMatchObject({ target: { name: 'Book now' } });
      // Colliding "SAME-99" owned by both tools is skipped.
      expect(bound.actions[4]).toMatchObject({ value: 'SAME-99' });
      // Exact 2-digit number leaf binds cleanly.
      expect(bound.actions[5]).toMatchObject({ value: '{{tool:1:/pin}}' });
      expect(bound.actions[1]).toMatchObject({ boundPaths: ['/pin'] });
    });

    it('matchesToolOutputLeaf skips values already in instruction or params, and values two outputs share', () => {
      const one = (output: JsonValue) => new Map<number, JsonValue>([[0, output]]);
      expect(matchesToolOutputLeaf('482910', one({ code: '482910' }), bindOptions('verify'))).toBe(true);
      expect(matchesToolOutputLeaf('482910', one({ code: '482910' }), bindOptions('enter 482910'))).toBe(false);
      expect(matchesToolOutputLeaf('ada@test', one({ email: 'ada@test' }), bindOptions('verify', { email: 'ada@test' }))).toBe(false);
      expect(matchesToolOutputLeaf('example.com', one({ domain: 'example.com' }), bindOptions('verify', { note: 'mail example.com users' }))).toBe(false);
      const shared = new Map<number, JsonValue>([[0, { code: '482910' }], [1, { last: '482910' }]]);
      expect(matchesToolOutputLeaf('482910', shared, bindOptions('verify'))).toBe(false);
    });

    it('never binds a pair from summary text alone, and names bound values in summaries', () => {
      const digest = canonicalToolOutput({ id: 'msg_101' }, identity)!.digest;
      const call: ActionTrace['actions'][number] = { name: 'callTool', summary: 'tool list_inbox', tool: 'list_inbox', mutates: false, input: {}, outputDigest: digest };
      const outputs = new Map<number, JsonValue>([[0, { id: 'msg_101' }]]);

      const mentioned = bindToolOutputs(
        baseTrace([call, { name: 'tap', summary: 'open message msg_101', target: { role: 'button', name: 'Open' } }]),
        outputs,
        bindOptions('read the inbox'),
      );
      expect(mentioned.actions[0]).not.toHaveProperty('boundPaths');
      expect(mentioned.actions[0]).not.toHaveProperty('maskedOutputDigest');
      expect(mentioned.actions[1]).toMatchObject({ summary: 'open message msg_101' });

      const typed = bindToolOutputs(
        baseTrace([call, { name: 'type', summary: 'type "msg_101" into textbox "Id"', target: { role: 'textbox', name: 'Id' }, value: 'msg_101' }]),
        outputs,
        bindOptions('read the inbox'),
      );
      expect(typed.actions[0]).toMatchObject({ boundPaths: ['/id'] });
      expect(typed.actions[1]).toMatchObject({ summary: 'type "{{tool:0:/id}}" into textbox "Id"', value: '{{tool:0:/id}}' });
    });

    it('keeps a unique() value whole when a tool leaf is spelled inside it', () => {
      const digest = canonicalToolOutput({ domain: 'example.com' }, identity)!.digest;
      const recorded = baseTrace([
        { name: 'callTool', summary: 'tool mail_domain', tool: 'mail_domain', mutates: false, input: {}, outputDigest: digest },
        { name: 'type', summary: 'type email', target: { role: 'textbox', name: 'Email' }, value: 'ada+1733@example.com' },
        { name: 'navigate', summary: 'open inbox', url: 'https://example.com/inbox' },
      ]);
      const params = { email: 'ada+1733@example.com' };
      const templated = templateTrace(recorded, [{ pointer: '/email', value: 'ada+1733@example.com' }])!;
      const bound = bindToolOutputs(templated, new Map([[0, { domain: 'example.com' }]]), {
        instruction: 'sign up with {email}',
        params,
        templates: [{ pointer: '/email', value: 'ada+1733@example.com' }],
        redact: identity,
      });
      expect(bound.actions[1]).toMatchObject({ value: '{{param:/email}}' });
      expect(bound.actions[2]).toMatchObject({ url: 'https://{{tool:0:/domain}}/inbox' });

      const replayed = expandTrace(bound, [{ pointer: '/email', value: 'ada+2000@example.com' }])!;
      const values = new Map([['0:/domain', 'example.org']]);
      expect(expandToolAction(replayed.actions[1]!, values)).toMatchObject({ value: 'ada+2000@example.com' });
      expect(expandToolAction(replayed.actions[2]!, values)).toMatchObject({ url: 'https://example.org/inbox' });
    });
  });

  describe('maskedOutputDigest', () => {
    it('ignores the bound leaves and catches a change in any other field', () => {
      expect(maskedOutputDigest({ ready: true, id: 'item-1' }, ['/id'])).toBe(maskedOutputDigest({ ready: true, id: 'item-2' }, ['/id']));
      expect(maskedOutputDigest({ ready: true, id: 'item-1' }, ['/id'])).not.toBe(maskedOutputDigest({ ready: false, id: 'item-2' }, ['/id']));
      expect(maskedOutputDigest({ first: 'Ada', last: 'Lovelace' }, ['/first'])).not.toBe(
        maskedOutputDigest({ first: 'Grace', last: 'Hopper' }, ['/first']),
      );
    });
  });
});
