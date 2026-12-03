/**
 * Config file helpers. `defineConfig` keeps the config's inferred type and
 * types options that depend on other options in the config. `defineService`
 * defines a single service.
 */

import type { CopyableServiceValue, Service, ServiceMap, ServiceStartContext, ServiceValues, Target } from '@e2e-dev/core/lib/types';
import type { E2EConfig } from '../run-types.ts';

/** Each target with the keys `Target` doesn't have typed as `never`, so `defineConfig` refuses one, such as `platform`, as `satisfies E2EConfig` does. */
type KnownTargetKeys<Targets> = { readonly [Index in keyof Targets]: { readonly [Key in Exclude<keyof Targets[Index], keyof Target>]: never } };

/**
 * Returns `config` unchanged with its inferred type, so `typeof config` can
 * be a type argument of `test.extend`. Use it in place of
 * `satisfies E2EConfig` so options that depend on other options in the
 * config are typed.
 */
export function defineConfig<const Config extends E2EConfig<ServiceValues<Services>>, Services extends ServiceMap = {}>(
  config: Config &
    { readonly services?: Services } &
    { readonly [Key in Exclude<keyof Config, keyof E2EConfig>]: never } &
    { readonly targets: KnownTargetKeys<Config['targets']> } &
    CheckedTools<Config, NoInfer<ServiceValues<Services>>>,
): Config {
  return config;
}

/**
 * The config's agents with each tool factory checked against `Values`, the
 * service values the config gives it. `E2EConfig` declares a factory as a
 * method, whose parameter TypeScript compares both ways, so a factory that
 * reads a service the config doesn't start would still be an `E2EConfig`.
 * Here the values must be assignable to what the factory reads.
 */
type CheckedTools<Config, Values> = Config extends { readonly agents?: infer Agents }
  ? { readonly agents?: CheckedAgents<NonNullable<Agents>, Values> | undefined }
  : unknown;

/** Each agents map in a union, with every entry's tools checked against `Values`. */
type CheckedAgents<Agents, Values> = Agents extends unknown
  ? { readonly [Name in keyof Agents]: CheckedAgentTools<NonNullable<Agents[Name]>, Values> | undefined }
  : never;

/** One agents entry (or union of entries), with its tools map checked when present. */
type CheckedAgentTools<Agent, Values> = Agent extends { readonly tools?: infer Tools }
  ? { readonly tools?: CheckedToolMap<NonNullable<Tools>, Values> | undefined }
  : unknown;

/** Each tools map in a union, with every factory entry checked against `Values`. */
type CheckedToolMap<Tools, Values> = Tools extends unknown
  ? { readonly [Tool in keyof Tools]: CheckedTool<Tools[Tool], Values> }
  : never;

/** One tools entry, or an error naming the problem when it is a factory that reads services the config doesn't give it. */
type CheckedTool<Tool, Values> = Tool extends (context: infer Context) => unknown
  ? { readonly services: Values } extends Context
    ? Tool
    : { readonly 'this tool factory reads services the config does not start, or with another type': Values }
  : Tool;

/**
 * Returns `service` unchanged, preserving the inferred type that `start`
 * yields for both the config and tests. A yielded value that can't be copied
 * to tests is a type error.
 */
export function defineService<Value extends object>(
  service: Service<Value> & { start(context: ServiceStartContext): AsyncGenerator<NoInfer<CopyableServiceValue<Value>>, void, undefined> },
): Service<Value> {
  return service;
}
