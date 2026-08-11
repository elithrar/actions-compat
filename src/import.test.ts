import type {
  CiParams,
  CiWorkflowPayload,
  CloudflareArtifacts,
  CloudflareArtifactsPushEvent,
} from '@cloudflare/ci';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionsCompatConfigurationError } from './errors';
import { executeGitHubAction } from './executor';
import {
  defineGitHubWorkflow,
  generateWorkflow,
  ignoredEventResult,
} from './import';
import { parseGitHubWorkflow } from './parse';

vi.mock('@cloudflare/ci', () => ({
  CIWorkflow: class MockCIWorkflow {
    readonly mocked = true;
    protected readonly env: unknown;

    constructor(_context: unknown, env: unknown) {
      this.env = env;
    }

    protected async pipeline(
      _event: unknown,
      _step: unknown,
      _ci: unknown
    ): Promise<void> {
      throw new TypeError(
        'Expected the workflow subclass to implement pipeline'
      );
    }

    async run(
      event: unknown,
      step: unknown
    ): Promise<{ conclusion: 'success' }> {
      await this.pipeline(event, step, {});
      return { conclusion: 'success' };
    }
  },
}));
vi.mock('./compatibility', () => ({
  normalizeWorkflowInput: vi.fn<
    (input: { parsed: unknown }, path?: string) => unknown
  >((input) => input.parsed),
}));
vi.mock('./executor', () => ({
  executeGitHubAction: vi.fn<(...arguments_: unknown[]) => unknown>(),
}));
vi.mock('./load', () => ({
  loadGitHubAction: vi.fn<(...arguments_: unknown[]) => unknown>(),
  validateWorkflowPath: vi.fn<(...arguments_: unknown[]) => unknown>(),
}));
vi.mock('./parse', () => ({
  parseGitHubWorkflow: vi.fn<(...arguments_: unknown[]) => unknown>(),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe('generateWorkflow', () => {
  it('accepts a YAML string without separate source metadata', () => {
    const source = 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n';
    vi.mocked(parseGitHubWorkflow).mockReturnValueOnce({
      path: '<workflow>',
      workflow: {
        on: 'push',
        jobs: { test: { 'runs-on': 'ubuntu-latest' } },
      },
      warnings: [],
    });

    const Workflow = generateWorkflow(source);

    expect(parseGitHubWorkflow).toHaveBeenCalledWith(source, undefined);
    expect(Workflow.workflowPath).toBe('<workflow>');
  });

  it('creates a Worker workflow class from bundled YAML source', () => {
    const source = 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n';
    const parsed = {
      path: '.github/workflows/actions.yml',
      workflow: {
        on: 'push',
        jobs: { test: { 'runs-on': 'ubuntu-latest' } },
      },
      warnings: [],
    };
    vi.mocked(parseGitHubWorkflow).mockReturnValueOnce(parsed);

    const Workflow = generateWorkflow(source, {
      path: parsed.path,
      unsupported: 'error',
    });

    expect(parseGitHubWorkflow).toHaveBeenCalledWith(source, parsed.path);
    expect(Workflow.workflowPath).toBe(parsed.path);
  });

  it('validates runtime options before parsing the YAML source', () => {
    expect(() =>
      generateWorkflow('not valid yaml', { maxLogBytes: 0 })
    ).toThrow(
      expect.objectContaining<Partial<ActionsCompatConfigurationError>>({
        code: 'INVALID_OPTION',
        option: 'maxLogBytes',
      })
    );
    expect(parseGitHubWorkflow).not.toHaveBeenCalled();
  });

  it('rejects a malformed options container', () => {
    expect(() => generateWorkflow('on: push', null as never)).toThrow(
      expect.objectContaining<Partial<ActionsCompatConfigurationError>>({
        code: 'INVALID_OPTION',
        option: 'options',
      })
    );
  });
});

describe('workflow lifecycle reporting', () => {
  it('derives duration from the stable Workflow event timestamp', async () => {
    const harness = workflowLifecycleHarness();
    const result = ignoredEventResult(
      '.github/workflows/ci.yml',
      undefined,
      harness.event.payload,
      harness.event.instanceId
    );
    vi.mocked(executeGitHubAction).mockResolvedValueOnce(result);
    vi.spyOn(Date, 'now').mockReturnValue(20_000);

    await harness.workflow.run(harness.event, harness.step);

    expect(harness.log).toHaveBeenCalledOnce();
    expect(harness.log).toHaveBeenCalledWith(
      expect.objectContaining({
        workflowInstanceId: harness.event.instanceId,
        durationMs: 19_000,
      })
    );
  });

  it('reports an undefined rejection as an error before rethrowing it', async () => {
    const harness = workflowLifecycleHarness();
    vi.mocked(executeGitHubAction).mockRejectedValueOnce(undefined);

    await expect(
      harness.workflow.run(harness.event, harness.step)
    ).rejects.toBeUndefined();

    expect(harness.log).toHaveBeenCalledOnce();
    expect(harness.log).toHaveBeenCalledWith(
      expect.objectContaining({
        conclusion: 'error',
        level: 'error',
        error: {
          code: 'INTERNAL_ERROR',
          name: 'UnknownError',
          message: 'Unexpected workflow execution error',
        },
      })
    );
  });
});

function workflowLifecycleHarness() {
  const payload: CiParams<CloudflareArtifacts> = {
    provider: 'cloudflare-artifacts',
    providerData: { namespace: 'acme' },
    event: { type: 'push' },
    owner: 'acme',
    repo: 'widgets',
    sha: 'after-sha',
    trigger: 'push',
    ref: 'refs/heads/main',
    branch: 'main',
  };
  const event: WorkflowEvent<CiWorkflowPayload<CloudflareArtifacts>> = {
    payload,
    timestamp: new Date(1_000),
    instanceId: 'workflow-instance-123',
    workflowName: 'actions-compat-ci',
  };
  const log = vi.fn<(event: unknown) => void>();
  const Workflow = defineGitHubWorkflow(
    {
      path: '.github/workflows/ci.yml',
      workflow: {
        name: 'CI',
        on: 'push',
        jobs: { build: { 'runs-on': 'ubuntu-latest' } },
      },
      warnings: [],
    },
    { logger: { log } }
  );
  const workflow = new Workflow(
    {} as ExecutionContext,
    {} as ConstructorParameters<typeof Workflow>[1]
  );
  const doStep = vi.fn<(...arguments_: unknown[]) => Promise<unknown>>(
    async (...arguments_) => {
      const callback = arguments_[2];
      if (typeof callback !== 'function') {
        throw new TypeError('Expected a workflow step callback');
      }
      return callback({});
    }
  );
  const step = { do: doStep } as unknown as WorkflowStep;
  return { event, log, step, workflow };
}

describe('ignoredEventResult', () => {
  it('reports the Artifacts ref-deletion limitation explicitly', () => {
    const payload: CloudflareArtifactsPushEvent = {
      type: 'cf.artifacts.repo.pushed',
      source: { namespace: 'acme', repoName: 'widgets' },
      payload: {
        ref: 'refs/heads/feature',
        before: 'before-sha',
        after: '0000000000000000000000000000000000000000',
        commits: [],
      },
    };

    const result = ignoredEventResult(
      '.github/workflows/ci.yml',
      undefined,
      payload as CiWorkflowPayload<CloudflareArtifacts>
    );

    expect(result).toMatchObject({
      conclusion: 'skipped',
      event: {
        ref: 'refs/heads/feature',
        branch: 'feature',
        sha: '0000000000000000000000000000000000000000',
      },
      warnings: [
        {
          code: 'ARTIFACTS_REF_DELETION_SKIPPED',
          feature: 'on.push',
          behavior: 'skipped',
        },
      ],
    });
  });
});
