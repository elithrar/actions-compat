import type { WorkflowStep } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { ActionsCompatConfigurationError } from './errors';
import { defineGitHubWorkflow, importGitHubWorkflow } from './import';
import { reportWorkflowRun } from './logging';
import { validateImportOptions } from './options';
import type {
  ImportGitHubWorkflowOptions,
  ParsedGitHubWorkflow,
} from './types';

vi.mock('@cloudflare/ci', () => ({
  CIWorkflow: class MockCIWorkflow {
    readonly mocked = true;
  },
}));
vi.mock('./compatibility', () => ({
  normalizeWorkflowInput: vi.fn<(input: { parsed: unknown }) => unknown>(
    (input) => input.parsed
  ),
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

function optionsWith(
  option: string,
  value: unknown
): ImportGitHubWorkflowOptions {
  return { [option]: value } as unknown as ImportGitHubWorkflowOptions;
}

const definition: ParsedGitHubWorkflow = {
  path: '.github/workflows/ci.yml',
  workflow: {
    name: 'CI',
    on: 'push',
    jobs: {},
  },
  warnings: [],
};

describe('validateImportOptions', () => {
  it.each([
    ['name', 42, 'name'],
    ['name', '💥'.repeat(1025), 'name'],
    ['vars', null, 'vars'],
    ['vars', [], 'vars'],
    ['vars', { GOOD: 'value', BAD: 42 }, 'vars'],
    ['vars', { '': 'value' }, 'vars'],
    ['secrets', 'SECRET_BINDING', 'secrets'],
    ['secrets', { TOKEN: 42 }, 'secrets'],
    ['secrets', { TOKEN: '' }, 'secrets.TOKEN'],
    ['secrets', { TOKEN: 'PATH' }, 'secrets.TOKEN'],
    ['secrets', { TOKEN: 'github_output' }, 'secrets.TOKEN'],
    ['maxLogBytes', 1023, 'maxLogBytes'],
    ['maxLogBytes', 1024.5, 'maxLogBytes'],
    ['maxLogBytes', Number.NaN, 'maxLogBytes'],
    ['maxLogBytes', 1024 * 1024 + 1, 'maxLogBytes'],
    ['ignoreTriggers', 'yes', 'ignoreTriggers'],
    ['unsupported', 'ignore', 'unsupported'],
    ['snapshotRetentionSeconds', 0, 'snapshotRetentionSeconds'],
    [
      'snapshotRetentionSeconds',
      Number.POSITIVE_INFINITY,
      'snapshotRetentionSeconds',
    ],
    ['logger', null, 'logger'],
    ['logger', [], 'logger'],
    ['logger', () => undefined, 'logger'],
    ['logger', {}, 'logger'],
    ['logger', { log: 'console' }, 'logger.log'],
    ['logger', { log: () => undefined, warn: true }, 'logger.warn'],
  ])(
    'rejects malformed %s values synchronously',
    (option, value, expectedOption) => {
      let caught: unknown;

      try {
        validateImportOptions(optionsWith(option, value));
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ActionsCompatConfigurationError);
      expect(caught).toMatchObject({
        code: 'INVALID_OPTION',
        phase: 'configure',
        option: expectedOption,
        context: { feature: expectedOption },
      });
    }
  );

  it.each([
    {},
    { maxLogBytes: 1024 },
    { maxLogBytes: 1024 * 1024 },
    { snapshotRetentionSeconds: 0.5 },
    { logger: false },
    { logger: { log: () => undefined } },
    { logger: { warn: () => undefined } },
    { logger: { log: () => undefined, warn: () => undefined } },
  ] satisfies ImportGitHubWorkflowOptions[])(
    'accepts supported shapes',
    (options) => {
      expect(() => validateImportOptions(options)).not.toThrow();
    }
  );

  it('returns a snapshot of mutable option records and logger callbacks', async () => {
    const firstLog = vi.fn<(event: unknown) => void>();
    const secondLog = vi.fn<(event: unknown) => void>();
    const options: ImportGitHubWorkflowOptions = {
      maxLogBytes: 4096,
      unsupported: 'warn',
      vars: { CHANNEL: 'stable' },
      secrets: { TOKEN: 'PACKAGE_TOKEN' },
      logger: { log: firstLog },
    };
    const validated = validateImportOptions(options);

    options.maxLogBytes = 0;
    options.unsupported = 'other' as 'warn';
    options.vars!.CHANNEL = 'changed';
    options.secrets!.TOKEN = 'PATH';
    options.logger = { log: secondLog };
    if (validated.logger) {
      if (validated.logger.log) {
        await Reflect.apply(validated.logger.log, validated.logger, [{}]);
      }
    }

    expect(validated).toMatchObject({
      maxLogBytes: 4096,
      unsupported: 'warn',
      vars: { CHANNEL: 'stable' },
      secrets: { TOKEN: 'PACKAGE_TOKEN' },
    });
    expect(firstLog).toHaveBeenCalledOnce();
    expect(secondLog).not.toHaveBeenCalled();
  });
});

describe('public workflow constructors', () => {
  it('rejects a malformed options container with a configuration error', () => {
    expect(() =>
      validateImportOptions(null as unknown as ImportGitHubWorkflowOptions)
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        phase: 'configure',
        option: 'options',
      })
    );
  });

  it('throws option errors synchronously when importing a workflow', () => {
    const create = () =>
      importGitHubWorkflow(
        '.github/workflows/ci.yml',
        optionsWith('maxLogBytes', 0)
      );

    expect(create).toThrow(ActionsCompatConfigurationError);
    expect(create).toThrow(
      'Invalid actions-compat option maxLogBytes: must be a safe integer from 1024 through 1048576'
    );
  });

  it('throws option errors synchronously for embedded definitions', () => {
    const create = () =>
      defineGitHubWorkflow(definition, optionsWith('logger', {}));

    expect(create).toThrow(ActionsCompatConfigurationError);
    expect(create).toThrow(
      'Invalid actions-compat option logger: must provide log() or warn()'
    );
  });
});

describe('reportWorkflowRun', () => {
  it.each([
    [
      'throws',
      () => {
        throw new Error('logger failed');
      },
    ],
    [
      'rejects',
      async () => {
        throw new Error('logger failed');
      },
    ],
  ])(
    'does not change the workflow result when a logger %s',
    async (_name, log) => {
      const doStep = vi.fn<(...arguments_: unknown[]) => Promise<unknown>>(
        async (...arguments_) => {
          const callback = arguments_[2];
          if (typeof callback !== 'function') {
            throw new TypeError('Expected a workflow step callback');
          }
          return callback();
        }
      );
      const step = { do: doStep } as unknown as WorkflowStep;
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);

      await expect(
        reportWorkflowRun(
          step,
          { log },
          {
            workflowInstanceId: 'workflow-instance-123',
            cloudflareWorkflowName: 'actions-compat-ci',
            workflowName: 'CI',
            workflowPath: '.github/workflows/ci.yml',
            owner: 'acme',
            repository: 'widgets',
            ref: 'refs/heads/main',
            sha: '0123456789abcdef',
            durationMs: 12,
          }
        )
      ).resolves.toBeUndefined();

      expect(doStep).toHaveBeenCalledWith(
        'actions-compat:report',
        { retries: { limit: 0, delay: 1 }, timeout: '1 minute' },
        expect.any(Function)
      );
      expect(consoleError).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith({
        level: 'error',
        event: 'actions_compat_logger_failed',
        service: 'actions-compat',
        workflowInstanceId: 'workflow-instance-123',
        stage: 'run-event',
      });

      consoleError.mockRestore();
    }
  );
});
