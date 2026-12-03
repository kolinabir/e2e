import { setImmediate } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { defineTool } from '@e2e-dev/core/lib/agent/tool';
import { checkAgentTools, resolveAgentTools } from '@e2e-dev/core/lib/config/agent';
import { resolveConfig } from '../../src/config/resolve-run.ts';
import type { E2EConfig } from '../../src/run-types.ts';
import { stubEngine } from '../helpers/fake-engine.ts';

const lookup = defineTool({ description: 'looks something up', inputSchema: z.object({}), execute: async () => 'found' }, { mutates: false });

function resolve(agents: NonNullable<E2EConfig['agents']>) {
  return resolveConfig({ targets: [{ name: 'web', engine: stubEngine('web') }], agents }, { projectRoot: '/tmp/e2e-tool-factories', env: {} });
}

describe('a tool factory in the config', () => {
  it('loads without being called, beside defineTool tools', () => {
    const factory = vi.fn(() => lookup);
    const config = resolve({ default: { tools: { lookup, inbox: factory, left: undefined } } });
    expect(factory).not.toHaveBeenCalled();
    expect(Object.keys(config.agent.tools)).toEqual(['lookup', 'inbox']);
  });

  it('is refused under a reserved name before it is called', () => {
    const factory = vi.fn(() => lookup);
    expect(() => resolve({ default: { tools: { tap: factory } } })).toThrow("agents.default.tools.tap: the tap tool name is reserved for the agent's own tools");
    expect(factory).not.toHaveBeenCalled();
  });
});

describe('building the tools from the services', () => {
  it('calls each factory with the services and keeps the defineTool tools', () => {
    const services = { mailbox: { url: 'http://127.0.0.1:4010' } };
    const factory = vi.fn((_context: { readonly services: Readonly<Record<string, unknown>> }) => lookup);
    const { agent } = resolve({ default: { tools: { lookup, inbox: factory } } });
    expect(resolveAgentTools(agent.tools, services, 'agents.default')).toEqual({ lookup, inbox: lookup });
    expect(factory).toHaveBeenCalledExactlyOnceWith({ services });
  });

  it('calls a factory once per agent and service values, and again for others', () => {
    const factory = vi.fn(() => lookup);
    const first = resolve({ default: { tools: { inbox: factory } } }).agent.tools;
    const second = resolve({ default: { tools: { inbox: factory } } }).agent.tools;
    const services = {};
    const built = resolveAgentTools(first, services, 'agents.default');
    expect(resolveAgentTools(first, services, 'agents.default')).toBe(built);
    expect(factory).toHaveBeenCalledTimes(1);
    resolveAgentTools(first, {}, 'agents.default');
    resolveAgentTools(second, services, 'agents.default');
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it('fails a factory that returns no defineTool value', () => {
    const { agent } = resolve({ default: { tools: { inbox: () => ({ execute: async () => 'raw' }) as never } } });
    expect(() => resolveAgentTools(agent.tools, {}, 'agents.default')).toThrow(expect.objectContaining({
      code: 'INVALID_CONFIG',
      message: 'agents.default.tools.inbox was not created with defineTool; undeclared semantics are not trusted',
    }));
  });

  it('fails a factory whose tool has no execute function', () => {
    const toolless = { tool: {}, annotations: { mutates: false }, [Symbol.for('e2e.defined-tool.v1')]: true };
    const { agent } = resolve({ default: { tools: { inbox: () => toolless } } });
    expect(() => resolveAgentTools(agent.tools, {}, 'agents.default')).toThrow(expect.objectContaining({
      code: 'INVALID_CONFIG',
      message: 'agents.default.tools.inbox has no execute function',
    }));
  });

  it('fails a factory that throws, keeping what it threw as the cause', () => {
    const thrown = new Error('mailbox is not running');
    const { agent } = resolve({ default: { tools: { inbox: () => { throw thrown; } } } });
    expect(() => resolveAgentTools(agent.tools, {}, 'agents.default')).toThrow(expect.objectContaining({
      code: 'INVALID_CONFIG',
      message: 'agents.default.tools.inbox threw while it built its tool: mailbox is not running',
      cause: thrown,
    }));
  });

  describe('a factory that returns a promise', () => {
    const unhandled = vi.fn();
    afterEach(() => {
      process.off('unhandledRejection', unhandled);
    });

    it('fails, and its rejection is handled', async () => {
      process.on('unhandledRejection', unhandled);
      const resolved = resolve({ default: { tools: { inbox: (async () => lookup) as never } } });
      const rejected = resolve({ default: { tools: { inbox: (async () => { throw new Error('late'); }) as never } } });
      for (const { agent } of [resolved, rejected]) {
        expect(() => resolveAgentTools(agent.tools, {}, 'agents.default')).toThrow(expect.objectContaining({
          code: 'INVALID_CONFIG',
          message: "agents.default.tools.inbox returned a promise; a tool factory returns its defineTool value synchronously, and the tool's execute function awaits the service",
        }));
      }
      await setImmediate();
      expect(unhandled).not.toHaveBeenCalled();
    });
  });

  it('checks every agent, naming the one whose factory failed', () => {
    const config = resolve({ default: { tools: { lookup } }, buyer: { tools: { cart: () => { throw new Error('no cart'); } } } });
    expect(() => checkAgentTools(config.agents, {})).toThrow('agents.buyer.tools.cart threw while it built its tool: no cart');
  });
});
