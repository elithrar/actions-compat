import type { WorkflowStep } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionsCompatError, GitHubWorkflowValidationError } from './errors';
import {
  consoleLogger,
  createWorkflowRunLogEvent,
  reportWorkflowRun,
  type WorkflowRunLogInput,
} from './logging';
import type {
  ActionsCompatLogEvent,
  CompatibilityWarning,
  GitHubJobResult,
  GitHubStepResult,
  GitHubWorkflowRunResult,
  WorkflowConclusion,
} from './types';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('consoleLogger', () => {
  it('passes structured events to the console method for their severity', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = createWorkflowRunLogEvent(logInput(successfulResult()));
    const infoEvent: ActionsCompatLogEvent = { ...base, level: 'info' };
    const warnEvent: ActionsCompatLogEvent = { ...base, level: 'warn' };
    const errorEvent: ActionsCompatLogEvent = { ...base, level: 'error' };

    consoleLogger.log?.(infoEvent);
    consoleLogger.log?.(warnEvent);
    consoleLogger.log?.(errorEvent);

    expect(info).toHaveBeenCalledOnce();
    expect(info).toHaveBeenCalledWith(infoEvent);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(warnEvent);
    expect(error).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(errorEvent);
    expect(typeof info.mock.calls[0]?.[0]).toBe('object');
    expect(typeof warn.mock.calls[0]?.[0]).toBe('object');
    expect(typeof error.mock.calls[0]?.[0]).toBe('object');
  });
});

describe('createWorkflowRunLogEvent', () => {
  it('includes correlation, outcome counts, and failed command context', () => {
    const event = createWorkflowRunLogEvent(logInput(failedResult()));

    expect(event).toMatchObject({
      schemaVersion: 1,
      level: 'error',
      event: 'github_workflow_run_finished',
      service: 'actions-compat',
      workflowInstanceId: 'workflow-instance-123',
      cloudflareWorkflowName: 'actions-compat-ci',
      workflow: {
        name: 'CI',
        path: '.github/workflows/ci.yml',
      },
      source: {
        owner: 'acme',
        repository: 'widgets',
        ref: 'refs/heads/main',
        sha: 'after-sha',
      },
      conclusion: 'failure',
      durationMs: 124,
      jobs: { total: 3, success: 1, failure: 1, skipped: 1 },
      steps: { total: 4, success: 1, failure: 1, skipped: 2 },
      failedSteps: [{ job: 'test', step: 'run-tests', exitCode: 17 }],
      failedStepsTruncated: false,
      warningCount: 2,
      warningsByCode: {
        CHECKOUT_ADAPTER_EMULATED: 1,
        REMOTE_ACTION_UNSUPPORTED: 1,
      },
      warningCallbacksTruncated: false,
    });
    expect(event.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('distinguishes runner emulation, adapter emulation, and whole-workflow skips', () => {
    const adapterEmulation = successfulResult();
    adapterEmulation.warnings = [
      warning('CHECKOUT_ADAPTER_EMULATED', 'Checkout was emulated.'),
    ];
    const runnerEmulation = successfulResult();
    runnerEmulation.warnings = [
      warning('RUNNER_OS_EMULATED', 'The requested runner was emulated.'),
    ];
    const incomplete = successfulResult();
    incomplete.warnings = [
      {
        ...warning('REMOTE_ACTION_UNSUPPORTED', 'Remote action was skipped.'),
        behavior: 'no-op',
      },
    ];
    const triggerSkip = workflowResult('skipped', []);
    triggerSkip.warnings = [
      {
        ...warning(
          'WORKFLOW_TRIGGER_SKIPPED',
          'The push did not match the workflow trigger.'
        ),
        behavior: 'skipped',
      },
    ];

    expect(createWorkflowRunLogEvent(logInput(adapterEmulation)).level).toBe(
      'info'
    );
    expect(createWorkflowRunLogEvent(logInput(runnerEmulation)).level).toBe(
      'warn'
    );
    expect(createWorkflowRunLogEvent(logInput(incomplete)).level).toBe('warn');
    expect(createWorkflowRunLogEvent(logInput(triggerSkip)).level).toBe('info');
  });

  it('preserves UTF-8 boundaries for every bounded metadata class', () => {
    const result = failedResult();
    result.workflow.name = multibyteBoundary(4096);
    result.workflow.path = multibyteBoundary(1024);
    result.event.owner = multibyteBoundary(1024);
    result.event.repository = multibyteBoundary(1024);
    result.event.ref = multibyteBoundary(4096);
    result.event.sha = multibyteBoundary(256);
    result.jobs[1]!.id = multibyteBoundary(512);
    result.jobs[1]!.steps[0]!.id = multibyteBoundary(512);
    const error = new ActionsCompatError(
      multibyteBoundary(4096),
      'WORKFLOW_RUN_FAILED',
      {
        phase: 'execute',
        context: { workflowPath: multibyteBoundary(1024) },
      }
    );
    error.name = multibyteBoundary(1024);
    const event = createWorkflowRunLogEvent({
      ...logInput(result),
      workflowInstanceId: multibyteBoundary(1024),
      cloudflareWorkflowName: multibyteBoundary(1024),
      caughtError: { value: error },
    });

    expect(event.error).toBeDefined();
    for (const [value, maxBytes] of [
      [event.workflowInstanceId, 1024],
      [event.cloudflareWorkflowName, 1024],
      [event.workflow.name, 4096],
      [event.workflow.path, 1024],
      [event.source.owner, 1024],
      [event.source.repository, 1024],
      [event.source.ref, 4096],
      [event.source.sha, 256],
      [event.failedSteps[0]!.job, 512],
      [event.failedSteps[0]!.step, 512],
      [event.error!.name, 1024],
      [event.error!.message, 4096],
      [event.error!.context!.workflowPath!, 1024],
    ] as const) {
      expectUtf8Prefix(value, maxBytes);
    }
  });

  it('does not copy command logs, outputs, summaries, annotations, or warning messages', () => {
    const sensitive = 'do-not-log-this-secret';
    const result = successfulResult();
    result.jobs[0]!.outputs = { token: sensitive };
    result.jobs[0]!.steps[0] = stepResult('build', 'success', 0, {
      stdout: sensitive,
      stderr: sensitive,
      outputs: { token: sensitive },
      summary: sensitive,
      annotations: [{ level: 'error', message: sensitive }],
      warnings: [warning('CHECKOUT_ADAPTER_EMULATED', sensitive)],
    });
    result.warnings = [warning('CHECKOUT_ADAPTER_EMULATED', sensitive)];

    const serialized = JSON.stringify(
      createWorkflowRunLogEvent(logInput(result))
    );

    expect(serialized).not.toContain(sensitive);
    expect(serialized).not.toContain('"stdout"');
    expect(serialized).not.toContain('"stderr"');
    expect(serialized).not.toContain('"outputs"');
    expect(serialized).not.toContain('"summary"');
    expect(serialized).not.toContain('"annotations"');
    expect(serialized).not.toContain('"message"');
  });

  it('does not log messages from unclassified execution errors', () => {
    const sensitive = 'provider-error-containing-a-secret';
    const event = createWorkflowRunLogEvent({
      ...logInput(successfulResult()),
      result: undefined,
      caughtError: { value: new Error(sensitive) },
    });

    expect(event.error).toEqual({
      code: 'INTERNAL_ERROR',
      name: 'Error',
      message: 'Unexpected workflow execution error',
    });
    expect(JSON.stringify(event)).not.toContain(sensitive);
  });

  it('includes bounded machine-readable context for actions-compat errors', () => {
    const error = new GitHubWorkflowValidationError(
      '.github/workflows/ci.yml',
      [{ message: 'Invalid expression', job: 'test', step: 'build' }],
      {
        code: 'EXPRESSION_EVALUATION_FAILED',
        phase: 'execute',
        context: {
          workflowPath: '.github/workflows/ci.yml',
          job: 'test',
          step: 'build',
          feature: 'expression',
        },
      }
    );

    const event = createWorkflowRunLogEvent({
      ...logInput(successfulResult()),
      result: undefined,
      caughtError: { value: error },
    });

    expect(event.error).toMatchObject({
      code: 'EXPRESSION_EVALUATION_FAILED',
      phase: 'execute',
      context: {
        workflowPath: '.github/workflows/ci.yml',
        job: 'test',
        step: 'build',
        feature: 'expression',
      },
    });
    expect(Object.isFrozen(event.error?.context)).toBe(true);
  });

  it.each([undefined, null, false, 0, ''])(
    'represents a caught falsy error value %# as an error',
    (value) => {
      const event = createWorkflowRunLogEvent({
        ...logInput(successfulResult()),
        result: undefined,
        caughtError: { value },
      });

      expect(event).toMatchObject({
        conclusion: 'error',
        level: 'error',
        error: {
          code: 'INTERNAL_ERROR',
          name: 'UnknownError',
          message: 'Unexpected workflow execution error',
        },
      });
    }
  );
});

describe('reportWorkflowRun', () => {
  it('reports once inside a no-retry Workflow step', async () => {
    const harness = workflowStepHarness();
    let callbackActive = false;
    harness.onCallback = (active) => {
      callbackActive = active;
    };
    const log = vi.fn<() => void>(() => {
      expect(callbackActive).toBe(true);
    });

    await reportWorkflowRun(
      harness.step,
      { log },
      logInput(successfulResult())
    );

    expect(harness.doMock).toHaveBeenCalledOnce();
    expect(harness.doMock).toHaveBeenCalledWith(
      'actions-compat:report',
      { retries: { limit: 0, delay: 1 }, timeout: '1 minute' },
      expect.any(Function)
    );
    expect(log).toHaveBeenCalledOnce();
  });

  it('awaits asynchronous sinks before reporting completes', async () => {
    const harness = workflowStepHarness();
    let delivered = false;

    await reportWorkflowRun(
      harness.step,
      {
        async log() {
          await Promise.resolve();
          delivered = true;
        },
      },
      logInput(successfulResult())
    );

    expect(delivered).toBe(true);
    expect(harness.doMock).toHaveBeenCalledOnce();
  });

  it('caps legacy warning callbacks and exposes the renamed truncation field', async () => {
    const harness = workflowStepHarness();
    const result = successfulResult();
    result.warnings = Array.from({ length: 101 }, (_, index) => ({
      ...warning('CHECKOUT_INPUT_NOOP', `Ignored checkout input ${index}.`),
      feature: `actions/checkout.with.input-${index}`,
      behavior: 'no-op',
    }));
    const warn = vi.fn<() => void>();
    const log = vi.fn<(event: Readonly<ActionsCompatLogEvent>) => void>();

    await reportWorkflowRun(harness.step, { log, warn }, logInput(result));

    expect(warn).toHaveBeenCalledTimes(100);
    expect(log).toHaveBeenCalledOnce();
    expect(log.mock.calls[0]![0]).toMatchObject({
      warningCount: 101,
      warningCallbacksTruncated: true,
    });
    expect(log.mock.calls[0]![0]).not.toHaveProperty('warningsTruncated');
  });

  it('contains synchronous exceptions and asynchronous rejections from sinks', async () => {
    const harness = workflowStepHarness();
    const fallback = vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = failedResult();

    await expect(
      reportWorkflowRun(
        harness.step,
        {
          warn() {
            throw new Error('warning sink failed');
          },
          async log() {
            throw new Error('event sink failed');
          },
        },
        logInput(result)
      )
    ).resolves.toBeUndefined();

    expect(harness.doMock).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledWith({
      level: 'error',
      event: 'actions_compat_logger_failed',
      service: 'actions-compat',
      workflowInstanceId: 'workflow-instance-123',
      stage: 'warning-callback',
    });
  });

  it('emits a bounded fallback when the reporting step rejects', async () => {
    const harness = workflowStepHarness();
    harness.doMock.mockRejectedValueOnce(new Error('durable step failed'));
    const fallback = vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(
      reportWorkflowRun(
        harness.step,
        { log: vi.fn<() => void>() },
        logInput(successfulResult())
      )
    ).resolves.toBeUndefined();

    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledWith({
      level: 'error',
      event: 'actions_compat_logger_failed',
      service: 'actions-compat',
      workflowInstanceId: 'workflow-instance-123',
      stage: 'report-step',
    });
  });

  it('identifies run-event sink failures separately from callback failures', async () => {
    const harness = workflowStepHarness();
    const fallback = vi.spyOn(console, 'error').mockImplementation(() => {});

    await reportWorkflowRun(
      harness.step,
      {
        log() {
          throw new Error('run event sink failed');
        },
      },
      logInput(successfulResult())
    );

    expect(fallback).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledWith({
      level: 'error',
      event: 'actions_compat_logger_failed',
      service: 'actions-compat',
      workflowInstanceId: 'workflow-instance-123',
      stage: 'run-event',
    });
  });

  it('does not schedule or emit anything when logging is disabled', async () => {
    const harness = workflowStepHarness();
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await reportWorkflowRun(harness.step, false, logInput(successfulResult()));

    expect(harness.doMock).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

function logInput(result: GitHubWorkflowRunResult): WorkflowRunLogInput {
  return {
    workflowInstanceId: 'workflow-instance-123',
    cloudflareWorkflowName: 'actions-compat-ci',
    workflowName: 'Configured workflow name',
    workflowPath: '.github/workflows/configured.yml',
    owner: 'configured-owner',
    repository: 'configured-repository',
    ref: 'refs/heads/configured',
    sha: 'configured-sha',
    durationMs: 124.4,
    result,
  };
}

function successfulResult(): GitHubWorkflowRunResult {
  return workflowResult('success', [
    jobResult('build', 'success', [stepResult('build', 'success', 0)]),
  ]);
}

function failedResult(): GitHubWorkflowRunResult {
  return {
    ...workflowResult('failure', [
      jobResult('build', 'success', [
        stepResult('build', 'success', 0),
        stepResult('publish', 'skipped', null),
      ]),
      jobResult('test', 'failure', [stepResult('run-tests', 'failure', 17)]),
      jobResult('docs', 'skipped', [stepResult('build-docs', 'skipped', null)]),
    ]),
    warnings: [
      warning('CHECKOUT_ADAPTER_EMULATED', 'Checkout was emulated.'),
      warning('REMOTE_ACTION_UNSUPPORTED', 'A remote action was skipped.'),
    ],
  };
}

function workflowResult(
  conclusion: WorkflowConclusion,
  jobs: GitHubJobResult[]
): GitHubWorkflowRunResult {
  return {
    workflowInstanceId: 'workflow-instance-123',
    workflow: { name: 'CI', path: '.github/workflows/ci.yml' },
    event: {
      name: 'push',
      owner: 'acme',
      repository: 'widgets',
      ref: 'refs/heads/main',
      sha: 'after-sha',
      branch: 'main',
    },
    conclusion,
    jobs,
    warnings: [],
  };
}

function jobResult(
  id: string,
  conclusion: WorkflowConclusion,
  steps: GitHubStepResult[]
): GitHubJobResult {
  return {
    id,
    baseId: id,
    name: id,
    conclusion,
    outputs: {},
    steps,
    warnings: [],
  };
}

function stepResult(
  id: string,
  conclusion: WorkflowConclusion,
  exitCode: number | null,
  overrides: Partial<GitHubStepResult> = {}
): GitHubStepResult {
  return {
    id,
    name: id,
    outcome: conclusion,
    conclusion,
    exitCode,
    stdout: '',
    stderr: '',
    outputs: {},
    summary: '',
    annotations: [],
    warnings: [],
    ...overrides,
  };
}

function warning(
  code: CompatibilityWarning['code'],
  message: string
): CompatibilityWarning {
  return {
    code,
    message,
    feature: 'test feature',
    behavior: 'emulated',
    workflow: 'CI',
  };
}

function multibyteBoundary(maxBytes: number): string {
  return `${'a'.repeat(maxBytes - 1)}💥tail`;
}

function expectUtf8Prefix(value: string, maxBytes: number): void {
  expect(value).toBe('a'.repeat(maxBytes - 1));
  expect(new TextEncoder().encode(value)).toHaveLength(maxBytes - 1);
  expect(value).not.toContain('\uFFFD');
}

function workflowStepHarness(): {
  step: WorkflowStep;
  doMock: ReturnType<typeof vi.fn>;
  onCallback?: (active: boolean) => void;
} {
  const harness: {
    step: WorkflowStep;
    doMock: ReturnType<typeof vi.fn>;
    onCallback?: (active: boolean) => void;
  } = {
    step: undefined as unknown as WorkflowStep,
    doMock: vi.fn<(...arguments_: unknown[]) => Promise<unknown>>(),
  };
  harness.doMock.mockImplementation(async (...arguments_: unknown[]) => {
    const callback = arguments_[2];
    if (typeof callback !== 'function') {
      throw new TypeError('Expected a Workflow step callback.');
    }
    harness.onCallback?.(true);
    try {
      return await callback({});
    } finally {
      harness.onCallback?.(false);
    }
  });
  harness.step = { do: harness.doMock } as unknown as WorkflowStep;
  return harness;
}
