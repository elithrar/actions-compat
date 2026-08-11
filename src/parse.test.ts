import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ActionsCompatConfigurationError,
  GitHubWorkflowValidationError,
} from './errors';
import { MAX_WORKFLOW_SOURCE_BYTES, parseGitHubAction } from './parse';

const parseWorkflow = vi.hoisted(() =>
  vi.fn<(...arguments_: unknown[]) => unknown>()
);

vi.mock('@actions/workflow-parser', () => ({
  NoOperationTraceWriter: vi.fn<() => void>(),
  parseWorkflow,
}));

beforeEach(() => {
  parseWorkflow.mockReset().mockReturnValue({
    context: { errors: { getErrors: () => [] } },
    value: {},
  });
});

function getValidationError(run: () => unknown): GitHubWorkflowValidationError {
  try {
    run();
  } catch (error) {
    if (error instanceof GitHubWorkflowValidationError) {
      return error;
    }
    throw error;
  }
  throw new Error('Expected workflow validation to fail');
}

describe('parseGitHubAction', () => {
  it.each([
    [42, undefined, 'source'],
    ['on: push\njobs: {}', '', 'path'],
    ['on: push\njobs: {}', 42, 'path'],
  ])('rejects malformed public arguments %#', (source, path, option) => {
    expect(() =>
      parseGitHubAction(source as string, path as string | undefined)
    ).toThrow(
      expect.objectContaining<Partial<ActionsCompatConfigurationError>>({
        code: 'INVALID_OPTION',
        option,
      })
    );
  });

  it('rejects oversized source before either YAML parser runs', () => {
    const error = getValidationError(() =>
      parseGitHubAction('x'.repeat(MAX_WORKFLOW_SOURCE_BYTES + 1))
    );

    expect(error.issues).toEqual([
      {
        message: `Workflow exceeds the ${MAX_WORKFLOW_SOURCE_BYTES}-byte limit`,
      },
    ]);
    expect(parseWorkflow).not.toHaveBeenCalled();
  });

  it('parses `on` as a YAML 1.2 key', () => {
    const parsed = parseGitHubAction(
      `
name: YAML 1.2
on:
  push:
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
      '.github/workflows/ci.yml'
    );

    expect(parsed.path).toBe('.github/workflows/ci.yml');
    expect(parsed.workflow).toHaveProperty('on');
    expect(parsed.workflow).not.toHaveProperty('true');
    expect(parsed.workflow.on).toEqual({ push: null });
  });

  it('normalizes scalar push filters to the public array contract', () => {
    const parsed = parseGitHubAction(`
on:
  push:
    branches: main
    branches-ignore: legacy
    tags: v1
    tags-ignore: beta
    paths: src/**
    paths-ignore: docs/**
jobs:
  build:
    runs-on: ubuntu-latest
`);

    expect(parsed.workflow.on).toEqual({
      push: {
        branches: ['main'],
        'branches-ignore': ['legacy'],
        tags: ['v1'],
        'tags-ignore': ['beta'],
        paths: ['src/**'],
        'paths-ignore': ['docs/**'],
      },
    });
  });

  it('normalizes scalar filters across event configurations and preserves schedules', () => {
    const parsed = parseGitHubAction(`
on:
  pull_request:
    branches: main
    paths-ignore: docs/**
  pull_request_target:
    types: opened
  issues:
    types: closed
  schedule:
    - cron: '0 0 * * *'
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`);

    expect(parsed.workflow.on).toEqual({
      pull_request: {
        branches: ['main'],
        'paths-ignore': ['docs/**'],
      },
      pull_request_target: { types: ['opened'] },
      issues: { types: ['closed'] },
      schedule: [{ cron: '0 0 * * *' }],
    });
  });

  it('normalizes numeric and boolean trigger filter values', () => {
    const parsed = parseGitHubAction(`
on:
  push:
    branches: 123
    branches-ignore: [legacy, 2]
    tags: true
    paths: [src/**, 3]
    paths-ignore: false
  issues:
    types: [opened, 4]
jobs:
  build:
    runs-on: ubuntu-latest
`);

    expect(parsed.workflow.on).toEqual({
      push: {
        branches: ['123'],
        'branches-ignore': ['legacy', '2'],
        tags: ['true'],
        paths: ['src/**', '3'],
        'paths-ignore': ['false'],
      },
      issues: { types: ['opened', '4'] },
    });
  });

  it('preserves a mapped runner group and labels', () => {
    const parsed = parseGitHubAction(`
on: push
jobs:
  build:
    runs-on:
      group: ubuntu-runners
      labels: ubuntu-24.04
    steps:
      - run: echo ok
`);

    expect(parsed.workflow.jobs.build?.['runs-on']).toEqual({
      group: 'ubuntu-runners',
      labels: 'ubuntu-24.04',
    });
  });

  it('reports malformed workflows with their source path and issues', () => {
    const parse = () =>
      parseGitHubAction(
        `
on: [push
jobs:
  build:
    runs-on: ubuntu-latest
`,
        '.github/workflows/broken.yml'
      );

    const error = getValidationError(parse);

    expect(error.path).toBe('.github/workflows/broken.yml');
    expect(error.issues.length).toBeGreaterThan(0);
    expect(error.message).toContain(
      'Invalid GitHub Actions workflow .github/workflows/broken.yml'
    );
  });

  it('returns a validation error for a null job definition', () => {
    const error = getValidationError(() =>
      parseGitHubAction('on: push\njobs:\n  build:\n')
    );

    expect(error.issues).toEqual([{ message: 'Job build must be a mapping' }]);
    expect(parseWorkflow).not.toHaveBeenCalled();
  });

  it('bounds YAML errors before building a validation exception', () => {
    const duplicateKeys = 'on: push\njobs:\n' + '  build: {}\n'.repeat(30_000);
    const invalidTokens = ']\n'.repeat(400_000);

    for (const source of [duplicateKeys, invalidTokens]) {
      const error = getValidationError(() => parseGitHubAction(source));
      expect(error.issues.length).toBeLessThanOrEqual(101);
      expect(error.message.length).toBeLessThan(10_000);
    }
    expect(parseWorkflow).not.toHaveBeenCalled();
  });

  it('reports alias expansion limits as structured validation issues', () => {
    const aliases = Array.from(
      { length: 101 },
      (_, index) => `  copy_${index}: *job`
    ).join('\n');
    const error = getValidationError(() =>
      parseGitHubAction(`
on: push
jobs:
  build: &job
    runs-on: ubuntu-latest
${aliases}
`)
    );

    expect(error.issues).toEqual([
      {
        message:
          'YAML could not be converted within the alias expansion safety limit',
      },
    ]);
    expect(parseWorkflow).not.toHaveBeenCalled();
  });

  it('preserves workflow-parser validation issue locations', () => {
    parseWorkflow.mockReturnValueOnce({
      context: {
        errors: {
          getErrors: () => [
            {
              message: 'Unexpected value',
              range: { start: { line: 4, column: 7 } },
            },
          ],
        },
      },
      value: undefined,
    });

    const error = getValidationError(() =>
      parseGitHubAction(
        `
on: push
jobs:
  build:
    runs-on: ubuntu-latest
`,
        '.github/workflows/invalid.yml'
      )
    );

    expect(error.issues).toEqual([
      { message: 'Unexpected value', line: 4, column: 7 },
    ]);
  });

  it('stops upstream validation after a bounded number of issues', () => {
    parseWorkflow.mockImplementationOnce((...arguments_: unknown[]) => {
      const trace = arguments_[1] as {
        error: (message: string) => void;
      };
      for (let index = 0; index < 40_000; index += 1) {
        trace.error(`Unexpected value ${index}`);
      }
      throw new Error('unreachable');
    });

    const error = getValidationError(() =>
      parseGitHubAction(
        'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n'
      )
    );

    expect(error.issues).toHaveLength(101);
    expect(error.issues[0]?.message).toBe('Unexpected value 0');
    expect(error.issues.at(-1)?.message).toBe(
      'Additional validation issues were omitted after the first 100'
    );
  });

  it('rejects documents that do not have a trigger and non-empty jobs', () => {
    expect(() =>
      parseGitHubAction(`
name: Incomplete
jobs: {}
`)
    ).toThrow(GitHubWorkflowValidationError);
  });

  it('fails closed on concurrent step syntax instead of omitting commands', () => {
    for (const step of [
      'run: echo background\n        background: true',
      'wait: server',
      'wait-all:',
      'cancel: server',
      'parallel:\n          - run: exit 1\n          - run: echo skipped',
    ]) {
      const error = getValidationError(() =>
        parseGitHubAction(`
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - ${step}
`)
      );

      expect(error.issues).toEqual([
        {
          message:
            'Background, wait, cancel, and parallel steps are unsupported because live runner processes cannot cross Cloudflare Sandbox snapshots.',
        },
      ]);
    }
    expect(parseWorkflow).not.toHaveBeenCalled();
  });

  it('rejects oversized metadata before the second parser pass', () => {
    const longName = 'n'.repeat(4097);
    const longJobId = `j${'x'.repeat(512)}`;
    const error = getValidationError(() =>
      parseGitHubAction(
        JSON.stringify({
          name: longName,
          on: 'push',
          jobs: {
            [longJobId]: { 'runs-on': 'ubuntu-latest', steps: [] },
          },
        })
      )
    );

    expect(error.issues).toEqual([
      { message: 'Workflow name exceeds the 4096-byte metadata limit' },
      { message: 'A job identifier exceeds the 512-byte metadata limit' },
    ]);
    expect(parseWorkflow).not.toHaveBeenCalled();
  });

  it('rejects oversized step identifiers before matrix execution can repeat them', () => {
    const error = getValidationError(() =>
      parseGitHubAction(
        JSON.stringify({
          on: 'push',
          jobs: {
            build: {
              'runs-on': 'ubuntu-latest',
              steps: [{ id: `s${'x'.repeat(512)}`, if: false, run: 'true' }],
            },
          },
        })
      )
    );

    expect(error.issues).toEqual([
      { message: 'A step identifier exceeds the 512-byte metadata limit' },
    ]);
    expect(parseWorkflow).not.toHaveBeenCalled();
  });

  it('admits the documented 5,000-step logical-workflow boundary', () => {
    const steps = '      - run: echo ok\n'.repeat(5000);
    const parsed = parseGitHubAction(`
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
${steps}`);

    expect(parsed.workflow.jobs.build?.steps).toHaveLength(5000);
    expect(parseWorkflow).toHaveBeenCalledOnce();
  });

  it('does not count block-scalar script lines as YAML structure', () => {
    const script = '          echo ok\n'.repeat(20_000);
    const parsed = parseGitHubAction(`
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: |
${script}`);

    expect(parsed.workflow.jobs.build?.steps?.[0]?.run).toContain('echo ok');
    expect(parseWorkflow).toHaveBeenCalledOnce();
  });

  it('rejects cyclic YAML alias values before workflow evaluation', () => {
    const error = getValidationError(() =>
      parseGitHubAction(`
on: push
jobs:
  build: &build
    runs-on: ubuntu-latest
    self: *build
`)
    );

    expect(error.issues).toEqual([
      {
        message:
          'YAML aliases must not create cyclic or excessively deep values',
      },
    ]);
    expect(parseWorkflow).not.toHaveBeenCalled();
  });

  it('returns warnings for accepted GitHub-only workflow and job features', () => {
    const parsed = parseGitHubAction(
      `
name: Compatibility
on: push
permissions: read-all
concurrency: workflow-group
jobs:
  build:
    runs-on: ubuntu-latest
    permissions: {}
    concurrency: build-group
    container: node:22
    services:
      redis:
        image: redis
    snapshot: custom-linux-image
    environment: production
    steps:
      - run: echo ok
  delegated:
    uses: owner/repository/.github/workflows/reusable.yml@main
`,
      '.github/workflows/compatibility.yml'
    );

    expect(parsed.warnings.map((warning) => warning.code)).toEqual([
      'WORKFLOW_PERMISSIONS_NOOP',
      'WORKFLOW_CONCURRENCY_NOOP',
      'JOB_PERMISSIONS_NOOP',
      'JOB_CONCURRENCY_NOOP',
      'JOB_CONTAINER_NOOP',
      'JOB_SERVICES_NOOP',
      'JOB_SNAPSHOT_NOOP',
      'JOB_ENVIRONMENT_NOOP',
      'REUSABLE_WORKFLOW_SKIPPED',
    ]);
    expect(parsed.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workflow: 'Compatibility',
          path: '.github/workflows/compatibility.yml',
          job: 'build',
          feature: 'container',
          behavior: 'no-op',
        }),
        expect.objectContaining({
          job: 'build',
          feature: 'snapshot',
          code: 'JOB_SNAPSHOT_NOOP',
          behavior: 'no-op',
        }),
        expect.objectContaining({
          job: 'delegated',
          feature: 'reusable-workflows',
          behavior: 'skipped',
        }),
      ])
    );
  });
});
