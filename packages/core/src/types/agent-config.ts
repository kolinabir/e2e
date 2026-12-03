/**
 * The shape of one `agents` entry, with `Tool` the type of one `tools` entry:
 * a config's `AgentConfig` takes tool factories, and `createAgent`'s takes
 * `defineTool` values only. Not re-exported from `types.ts`, so neither entry
 * point names it.
 */

import type { StepExecutor } from '../agent/executor.ts';
import type { AgentOptions } from '../types.ts';

/** The built-in agent with its options and `Tool` tools, or a custom brain under `executor`. */
export type AgentConfigEntry<Tool> = AgentOptions &
  (
    | {
        executor?: never;
        /**
         * How the acting agent should work, appended to the built-in execution
         * rules: its persona, its caution, what it verifies before it finishes.
         * Only the act loop reads it. The judges behind `assert`, `waitFor`,
         * and `extract` never see it, so nothing here can talk a judge into a
         * verdict.
         */
        system?: string;
        /** Project tools, offered beside the built-in toolset. An `undefined` entry is the tool left out. */
        tools?: Readonly<Record<string, Tool | undefined>>;
      }
    | {
        /**
         * A custom brain `agent.act()` dispatches to instead of the built-in
         * agent. The model, judge, budgets, and context still apply; `system`
         * and `tools` belong to the built-in agent and are rejected here.
         */
        executor: StepExecutor;
        system?: never;
        tools?: never;
      }
  );
