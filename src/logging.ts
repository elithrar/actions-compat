import type { WorkflowStep } from 'cloudflare:workers';
import { ActionsCompatError } from './errors';
import { utf8Prefix } from './text';
import type {
  ActionsCompatLogEvent,
  ActionsCompatLogger,
  CompatibilityWarning,
  CompatibilityWarningCode,
  GitHubWorkflowRunResult,
  WorkflowConclusion,
} from './types';

const MAX_WARNING_CALLBACKS = 100;
const MAX_FAILED_STEPS = 20;

export const consoleLogger: ActionsCompatLogger = {
  log(event) {
    const method =
      event.level === 'error'
        ? console.error
        : event.level === 'warn'
          ? console.warn
          : console.info;
    method(event);
  },
};

export type WorkflowRunLogInput = {
  workflowInstanceId: string;
  cloudflareWorkflowName: string;
  workflowName: string;
  workflowPath: string;
  owner: string;
  repository: string;
  ref: string;
  sha: string;
  durationMs: number;
  result?: GitHubWorkflowRunResult;
  caughtError?: Readonly<{ value: unknown }>;
};

export function createWorkflowRunLogEvent(
  input: WorkflowRunLogInput
): ActionsCompatLogEvent {
  const warnings = input.result?.warnings ?? [];
  const failedSteps = (input.result?.jobs ?? [])
    .flatMap((job) =>
      job.steps
        .filter((step) => step.outcome === 'failure')
        .map((step) => ({
          job: boundedLogText(job.id, 512),
          step: boundedLogText(step.id, 512),
          exitCode: step.exitCode,
        }))
    )
    .slice(0, MAX_FAILED_STEPS);
  const conclusion = input.result?.conclusion ?? 'error';
  const caughtError = input.caughtError;
  const knownError =
    caughtError?.value instanceof ActionsCompatError
      ? caughtError.value
      : undefined;
  return Object.freeze({
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    level: logLevel(conclusion, warnings, caughtError !== undefined),
    event: 'github_workflow_run_finished',
    service: 'actions-compat',
    workflowInstanceId: boundedLogText(input.workflowInstanceId, 1024),
    cloudflareWorkflowName: boundedLogText(input.cloudflareWorkflowName, 1024),
    workflow: {
      name: boundedLogText(
        input.result?.workflow.name ?? input.workflowName,
        4096
      ),
      path: boundedLogText(
        input.result?.workflow.path ?? input.workflowPath,
        1024
      ),
    },
    source: {
      owner: boundedLogText(input.result?.event.owner ?? input.owner, 1024),
      repository: boundedLogText(
        input.result?.event.repository ?? input.repository,
        1024
      ),
      ref: boundedLogText(input.result?.event.ref ?? input.ref, 4096),
      sha: boundedLogText(input.result?.event.sha ?? input.sha, 256),
    },
    conclusion,
    durationMs: Math.max(0, Math.round(input.durationMs)),
    jobs: conclusionCounts(input.result?.jobs ?? []),
    steps: conclusionCounts(
      (input.result?.jobs ?? []).flatMap((job) => job.steps)
    ),
    failedSteps,
    failedStepsTruncated:
      (input.result?.jobs ?? []).reduce(
        (count, job) =>
          count + job.steps.filter((step) => step.outcome === 'failure').length,
        0
      ) > MAX_FAILED_STEPS,
    warningCount: warnings.length,
    warningsByCode: warningCounts(warnings),
    warningCallbacksTruncated: warnings.length > MAX_WARNING_CALLBACKS,
    ...(caughtError !== undefined
      ? {
          error: {
            code: logErrorCode(knownError),
            name:
              caughtError.value instanceof Error
                ? boundedLogText(caughtError.value.name, 1024)
                : 'UnknownError',
            message: boundedLogText(safeErrorMessage(caughtError.value), 4096),
            ...(knownError
              ? {
                  phase: knownError.phase,
                  context: boundedErrorContext(knownError.context),
                }
              : {}),
          },
        }
      : {}),
  });
}

function logErrorCode(
  error: ActionsCompatError | undefined
): NonNullable<ActionsCompatLogEvent['error']>['code'] {
  return error?.code ?? 'INTERNAL_ERROR';
}

export async function reportWorkflowRun(
  step: WorkflowStep,
  logger: ActionsCompatLogger | false | undefined,
  input: WorkflowRunLogInput
): Promise<void> {
  if (logger === false) {
    return;
  }
  const sink = logger ?? consoleLogger;
  const event = createWorkflowRunLogEvent(input);
  try {
    await step.do(
      'actions-compat:report',
      { retries: { limit: 0, delay: 1 }, timeout: '1 minute' },
      async () => {
        let loggerFailureStage: 'warning-callback' | 'run-event' | undefined;
        if (sink.warn) {
          for (const warning of (input.result?.warnings ?? []).slice(
            0,
            MAX_WARNING_CALLBACKS
          )) {
            // Preserve warning order for legacy sinks without creating an
            // unbounded set of concurrent callback promises.
            // oxlint-disable-next-line eslint/no-await-in-loop
            const emitted = await invokeLogger(() => sink.warn!(warning));
            if (!emitted) {
              loggerFailureStage ??= 'warning-callback';
            }
          }
        }
        if (sink.log) {
          if (!(await invokeLogger(() => sink.log!(event)))) {
            loggerFailureStage ??= 'run-event';
          }
        }
        if (loggerFailureStage) {
          reportLoggerFailure(event.workflowInstanceId, loggerFailureStage);
        }
        return {
          emitted: true,
          loggerFailed: loggerFailureStage !== undefined,
        };
      }
    );
  } catch {
    // Observability must never change the workflow's logical result.
    reportLoggerFailure(event.workflowInstanceId, 'report-step');
  }
}

function reportLoggerFailure(
  workflowInstanceId: string,
  stage: 'warning-callback' | 'run-event' | 'report-step'
): void {
  try {
    console.error({
      level: 'error',
      event: 'actions_compat_logger_failed',
      service: 'actions-compat',
      workflowInstanceId,
      stage,
    });
  } catch {
    // A console implementation must not change the workflow result either.
  }
}

async function invokeLogger(
  callback: () => void | Promise<void>
): Promise<boolean> {
  try {
    await callback();
    return true;
  } catch {
    return false;
  }
}

function conclusionCounts(
  values: Array<{ conclusion: WorkflowConclusion }>
): Record<WorkflowConclusion, number> & { total: number } {
  const counts = { total: values.length, success: 0, failure: 0, skipped: 0 };
  for (const value of values) {
    counts[value.conclusion] += 1;
  }
  return counts;
}

function warningCounts(
  warnings: CompatibilityWarning[]
): Partial<Record<CompatibilityWarningCode, number>> {
  const counts: Partial<Record<CompatibilityWarningCode, number>> = {};
  for (const warning of warnings) {
    counts[warning.code] = (counts[warning.code] ?? 0) + 1;
  }
  return counts;
}

function logLevel(
  conclusion: WorkflowConclusion | 'error',
  warnings: CompatibilityWarning[],
  caughtError: boolean
): ActionsCompatLogEvent['level'] {
  if (caughtError || conclusion === 'failure' || conclusion === 'error') {
    return 'error';
  }
  return warnings.some(
    (warning) =>
      warning.code === 'RUNNER_OS_EMULATED' ||
      warning.behavior === 'error' ||
      warning.behavior === 'no-op' ||
      (warning.behavior === 'skipped' && conclusion !== 'skipped')
  )
    ? 'warn'
    : 'info';
}

function safeErrorMessage(error: unknown): string {
  return error instanceof ActionsCompatError
    ? error.message
    : 'Unexpected workflow execution error';
}

function boundedErrorContext(
  context: ActionsCompatError['context']
): NonNullable<ActionsCompatLogEvent['error']>['context'] {
  return Object.freeze(
    Object.fromEntries(
      Object.entries(context).map(([key, value]) => [
        key,
        boundedLogText(value, 1024),
      ])
    )
  );
}

function boundedLogText(value: string, maxBytes: number): string {
  return utf8Prefix(value, maxBytes);
}
