/**
 * `e2e/agent`: the agent's tools and executor seam, which `@e2e-dev/core` owns and
 * publishes as `@e2e-dev/core/agent`.
 */

export * from '@e2e-dev/core/lib/agent/public';
export type { AgentToolEntry, AgentToolFactory, ServiceValue, ServiceValues } from '@e2e-dev/core/lib/types';
