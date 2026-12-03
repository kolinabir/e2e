/** Hosted test runners keep a worker alive while opening isolated per-test attempts. */

import { discoverConfig, loadConfigModule, missingConfigError } from '../config/load.ts';
import { resolveConfig, type ResolvedRunConfig } from '../config/resolve-run.ts';
import { classifyError, ConfigurationError, errorMessage, serializeError, type SerializedError } from '@e2e-dev/core/lib/internal/errors';
import { NEVER_ABORTS } from '@e2e-dev/core/lib/internal/time';
import type { TestFixtures } from '@e2e-dev/core/lib/types';
import type { E2EConfig, Report } from '../run-types.ts';
import { allocateTargetPorts } from './app-ports.ts';
import { processSecrets, registerProviderKeys, registerStaticSecrets } from '@e2e-dev/core/lib/run/secrecy';
import { warnOfNodeDebug } from './node-debug.ts';
import { selectTarget } from './select-target.ts';
import { openStandaloneHost, type HostedReport } from './standalone-kinds.ts';
import type { StandaloneHost } from '@e2e-dev/core/lib/run/standalone';
import { copyServiceValues, startServices } from './services.ts';
import { checkAgentTools } from '@e2e-dev/core/lib/config/agent';
import type { StepProgress, StepRecord } from '@e2e-dev/core/lib/run/steps';
import { reserveHostedRun } from './public-ownership.ts';
import { redactOpening } from '@e2e-dev/core/lib/run/redact-opening';

export interface OpenHostOptions {
  /** Config search directory, or project root of a config value; default `process.cwd()`. */
  readonly cwd?: string | undefined;
  /** Path relative to `cwd`, or a config value; default the nearest config file. Files load fresh per host. */
  readonly config?: string | E2EConfig | undefined;
  /** May be omitted only when the config declares one target. */
  readonly target?: string | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Cancels provisioning, initialization, and every session's operations. Close still releases resources. */
  readonly signal?: AbortSignal | undefined;
  readonly headed?: boolean | undefined;
  /** Progress outside steps: provisioning, leases, services, and app processes. Must not throw. */
  readonly onNotice?: ((target: string, message: string) => void) | undefined;
}

export interface OpenSessionOptions {
  /** Test title, treated as untrusted text, never a raw path component. */
  readonly name: string;
  /**
   * Deadline for the session's operations in milliseconds, counted from when
   * it opens; default the config's `timeout`. Positive and finite. Expiry cuts
   * running operations and fails the session as timed out; it does not bound
   * opening (use `signal`) and does not close the session.
   */
  readonly timeout?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly agent?: string | undefined;
  /** The same step progress feed reporters receive. Must not block or throw. */
  readonly onStep?: ((progress: StepProgress) => void) | undefined;
}

export interface E2EHost<Fixtures extends object = Record<string, unknown>> extends AsyncDisposable {
  readonly runId: string;
  readonly target: string;
  /** One opening, live, or closing hosted session per process; open sequentially. */
  openSession(options: OpenSessionOptions): Promise<E2ESession<Fixtures>>;
  /** Cancels or ends a pending or active session, then disposes the worker, stops its app processes, stops its services, and releases resources once. */
  close(): Promise<readonly SerializedError[]>;
}

export interface E2ESession<Fixtures extends object = Record<string, unknown>> extends AsyncDisposable {
  readonly runId: string;
  readonly attemptId: string;
  readonly target: string;
  readonly fixtures: TestFixtures & Fixtures;
  readonly artifactsDir: string;
  /** Absolute per-session trace path. Written before close settles successfully. */
  readonly tracePath: string;
  steps(): readonly StepRecord[];
  /** The session Report after close and a successful trace write; otherwise undefined. */
  report(): Report | undefined;
  /** Idempotent. Returns soft assertion, abandoned-operation, and cleanup failures. Disposal throws them as AggregateError. */
  close(): Promise<readonly SerializedError[]>;
}

/** Opens a worker-scoped host that handles preparation, services, app processes, and engine initialization. */
export async function openHost<Fixtures extends object = Record<string, unknown>>(
  options: OpenHostOptions = {},
): Promise<E2EHost<Fixtures>> {
  return redactOpening(() => openHostWorker<Fixtures>(options));
}

/** Loads the selected target and opens its worker behind the redacted public boundary. */
async function openHostWorker<Fixtures extends object>(options: OpenHostOptions): Promise<E2EHost<Fixtures>> {
  const release = reserveHostedRun();
  try {
    const cwd = options.cwd ?? process.cwd();
    const env = options.env ?? process.env;
    registerProviderKeys(env);
    warnOfNodeDebug();
    const loaded = await loadHostConfig(cwd, options.config, env);
    registerStaticSecrets(loaded.allSecrets);
    const { config, target } = await allocateTargetPorts(loaded, selectTarget(loaded, options.target, 'pass `target` to openHost'));
    const signal = options.signal ?? NEVER_ABORTS;
    const notice = (message: string): void => options.onNotice?.('service', processSecrets.redact(message));

    // Services start before the app command, since its `env` function reads
    // them. openHost doesn't handle signals, so nothing forces a service to stop.
    const services = await startServices(config.services, signal, NEVER_ABORTS, {
      starting: () => undefined,
      ready: (name, durationMs) => notice(`service "${name}" started in ${durationMs} ms`),
      stopFailed: (cause) => notice(`cleanup after a failed start: ${errorMessage(cause)}`),
    }, config);

    const serviceValues = copyServiceValues(services.wire, services.call);

    let host: StandaloneHost<HostedReport>;

    try {
      // A tool factory that throws or returns no tool fails here, before the app command starts.
      checkAgentTools(config.agents, serviceValues);

      host = await openStandaloneHost({
        config, target, headed: options.headed ?? false, env, signal,
        services: serviceValues,
        ...(options.onNotice === undefined ? {} : { notice: options.onNotice }),
      });
    } catch (cause) {
      await services.stop((failure) => notice(`cleanup after a failed start: ${errorMessage(failure)}`));

      throw cause;
    }

    const closeHost = async (): Promise<readonly SerializedError[]> => {
      try {
        // The host stops its app processes, and the services stop after them.
        const errors = [...await host.close()];

        await services.stop((cause) => {
          errors.push(serializeError(classifyError(cause), { phase: 'cleanup', projectRoot: config.projectRoot, redact: processSecrets.redact }));
        });

        return errors;
      } finally {
        release();
      }
    };

    let closing: Promise<readonly SerializedError[]> | undefined;

    const close = (): Promise<readonly SerializedError[]> => {
      closing ??= closeHost();

      return closing;
    };

    return {
      runId: host.runId, target: target.name, close,
      [Symbol.asyncDispose]: () => dispose(close, 'host'),
      openSession: (sessionOptions) => redactOpening(async () => {
        if (typeof sessionOptions.name !== 'string') throw new ConfigurationError('INVALID_CONFIG', 'a hosted session requires a string name');
        const attempt = await host.openAttempt({
          name: sessionOptions.name,
          signal: sessionOptions.signal ?? NEVER_ABORTS,
          timeoutMs: sessionOptions.timeout ?? config.timeout,
          agent: sessionOptions.agent,
          ...(sessionOptions.onStep === undefined ? {} : { onProgress: sessionOptions.onStep }),
        });
        return {
          runId: attempt.runId, attemptId: attempt.attemptId, target: target.name,
          fixtures: attempt.fixtures as TestFixtures & Fixtures,
          artifactsDir: attempt.artifactsDir, tracePath: attempt.tracePath,
          steps: () => attempt.steps.all(), report: () => attempt.extra.report && structuredClone(attempt.extra.report), close: attempt.close,
          [Symbol.asyncDispose]: () => dispose(attempt.close, 'session'),
        };
      }),
    };
  } catch (cause) {
    release();
    throw cause;
  }
}

/** `await using` has no result to return; it throws failures rather than dropping them. */
async function dispose(close: () => Promise<readonly SerializedError[]>, owner: string): Promise<void> {
  const failures = await close();
  if (failures.length > 0) throw new AggregateError(failures, `closing the e2e ${owner} failed: ${failures.map((failure) => failure.message).join('; ')}`);
}

/** Each host gets fresh file-config engine instances; a value resolves against cwd. */
async function loadHostConfig(cwd: string, config: string | E2EConfig | undefined, env: NodeJS.ProcessEnv): Promise<ResolvedRunConfig> {
  if (typeof config === 'object') return resolveConfig(config, { projectRoot: cwd, env });
  const discovered = discoverConfig(cwd, config);
  if (discovered.configPath === undefined) throw missingConfigError(cwd);
  const raw = await loadConfigModule(discovered.configPath, { graph: true });
  return resolveConfig(raw, { projectRoot: discovered.projectRoot, configPath: discovered.configPath, env });
}
