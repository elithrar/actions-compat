import { describe, expect, it, vi } from 'vitest';
import {
  normalizeWorkflowInput,
  reviewGitHubWorkflow,
  type WorkflowCompatibilityFinding,
} from './compatibility';
import { parseGitHubWorkflow } from './parse';
import type { CompatibilityWarning, ParsedGitHubWorkflow } from './types';

vi.mock('@actions/workflow-parser', () => ({
  parseWorkflow: () => ({
    context: { errors: { getErrors: () => [] } },
    value: {},
  }),
}));

const compatibilitySource = `
name: Compatibility review
on: push
permissions: read-all
jobs:
  build:
    runs-on: windows-latest
    steps:
      - id: checkout
        uses: actions/checkout@v4
      - id: local
        uses: ./actions/local
      - id: cache
        uses: actions/cache@v4
      - id: remote
        uses: example/remote-action@v1
`;

describe('reviewGitHubWorkflow', () => {
  it('returns the same report for source and parsed inputs', () => {
    const path = '.github/workflows/compatibility.yml';
    const parsed = parseGitHubWorkflow(compatibilitySource, path);
    const expected = reviewGitHubWorkflow(compatibilitySource, { path });

    expect(reviewGitHubWorkflow({ source: compatibilitySource, path })).toEqual(
      expected
    );
    expect(reviewGitHubWorkflow(parsed)).toEqual(expected);
    expect(reviewGitHubWorkflow({ parsed })).toEqual(expected);
  });

  it('reports emulated, no-op, and runtime-dependent behavior with context', () => {
    const report = reviewGitHubWorkflow(compatibilitySource, {
      path: '.github/workflows/compatibility.yml',
    });

    expect(report).toMatchObject({
      schemaVersion: 1,
      target: 'actions-compat',
      status: 'compatible-with-warnings',
      workflow: {
        name: 'Compatibility review',
        path: '.github/workflows/compatibility.yml',
      },
      summary: {
        emulated: 2,
        'no-op': 3,
        skipped: 0,
        error: 0,
        'runtime-dependent': 1,
      },
    });
    expect(findFinding(report.findings, 'RUNNER_OS_EMULATED')).toMatchObject({
      severity: 'warning',
      behavior: 'emulated',
      location: { job: 'build' },
    });
    expect(
      findFinding(report.findings, 'GITHUB_SERVICE_ACTION_NOOP')
    ).toMatchObject({
      severity: 'warning',
      behavior: 'no-op',
      location: { job: 'build', step: 'cache' },
    });
    expect(
      findFinding(report.findings, 'LOCAL_ACTION_REQUIRES_RUNTIME')
    ).toMatchObject({
      severity: 'info',
      behavior: 'runtime-dependent',
      location: { job: 'build', step: 'local' },
    });
  });

  it('preserves parsed findings, deduplicates them, and blocks on errors', () => {
    const parsed = parseGitHubWorkflow(
      'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n',
      '.github/workflows/blocked.yml'
    );
    const error = warning({
      code: 'JOB_RUNTIME_FEATURE_UNSUPPORTED',
      message: 'Service containers cannot be migrated automatically.',
      feature: 'services',
      behavior: 'error',
      workflow: 'Blocked workflow',
      path: parsed.path,
      job: 'build',
    });
    const noOp = { ...error, behavior: 'no-op' as const };
    const input: ParsedGitHubWorkflow = {
      ...parsed,
      warnings: [noOp, error, { ...error }],
    };

    const report = reviewGitHubWorkflow({ parsed: input });

    expect(report.status).toBe('blocked');
    expect(report.summary.error).toBe(1);
    expect(
      report.findings.filter(
        (finding) => finding.code === 'JOB_RUNTIME_FEATURE_UNSUPPORTED'
      )
    ).toEqual([
      expect.objectContaining({
        severity: 'error',
        behavior: 'error',
        location: expect.objectContaining({
          path: parsed.path,
          job: 'build',
        }),
      }),
    ]);
  });

  it('recomputes derived warnings from the editable workflow definition', () => {
    const parsed = parseGitHubWorkflow(
      'on: push\npermissions: read-all\njobs:\n  build:\n    runs-on: ubuntu-latest\n'
    );
    parsed.warnings = [];

    expect(
      findFinding(
        reviewGitHubWorkflow({ parsed }).findings,
        'WORKFLOW_PERMISSIONS_NOOP'
      )
    ).toBeDefined();

    delete parsed.workflow.permissions;
    parsed.warnings.push(
      warning({
        code: 'WORKFLOW_PERMISSIONS_NOOP',
        message: 'stale derived warning',
        feature: 'permissions',
        behavior: 'no-op',
        workflow: 'CI',
        path: parsed.path,
      })
    );
    expect(
      findFinding(
        reviewGitHubWorkflow({ parsed }).findings,
        'WORKFLOW_PERMISSIONS_NOOP'
      )
    ).toBeUndefined();
  });

  it('reports statically visible adapter input and expression no-ops', () => {
    const report = reviewGitHubWorkflow(`
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - id: checkout
        uses: actions/checkout@v4
        with:
          persist-credentials: false
      - id: node
        uses: actions/setup-node@v4
        with:
          cache: pnpm
      - id: bun
        uses: oven-sh/setup-bun@v2
        with:
          bun-version: latest
          registry-url: https://registry.npmjs.org
      - id: hash
        run: echo "\${{ hashFiles ('**') }}"
`);

    expect(findFinding(report.findings, 'CHECKOUT_INPUT_NOOP')).toBeDefined();
    expect(findFinding(report.findings, 'SETUP_NODE_CACHE_NOOP')).toBeDefined();
    expect(
      findFinding(report.findings, 'SETUP_BUN_ADAPTER_EMULATED')
    ).toBeDefined();
    expect(findFinding(report.findings, 'SETUP_BUN_INPUT_NOOP')).toBeDefined();
    expect(findFinding(report.findings, 'HASH_FILES_NOOP')).toBeDefined();
    expect(report.summary['no-op']).toBe(4);
  });

  it('does not report function-like literal text as a hashFiles call', () => {
    const report = reviewGitHubWorkflow(`
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: echo "hashFiles ('**') is only documentation"
`);

    expect(findFinding(report.findings, 'HASH_FILES_NOOP')).toBeUndefined();
    expect(report.status).toBe('compatible');
  });

  it('reports non-push triggers even when push is also configured', () => {
    for (const trigger of [
      ['push', 'pull_request'],
      { push: null, schedule: [{ cron: '0 0 * * *' }] },
    ]) {
      const parsed = parseGitHubWorkflow(
        'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n'
      );
      parsed.workflow.on = trigger;

      expect(
        findFinding(
          reviewGitHubWorkflow({ parsed }).findings,
          'WORKFLOW_EVENT_UNSUPPORTED'
        )
      ).toMatchObject({ behavior: 'skipped', severity: 'warning' });
    }
  });

  it('blocks workflows that cannot run because they have no push trigger', () => {
    const report = reviewGitHubWorkflow(`
on: pull_request
jobs:
  build:
    runs-on: ubuntu-latest
`);

    expect(report.status).toBe('blocked');
    expect(
      findFinding(report.findings, 'WORKFLOW_EVENT_UNSUPPORTED')
    ).toMatchObject({ behavior: 'skipped', severity: 'error' });
  });

  it('promotes execution-bearing static incompatibilities in strict mode', () => {
    const report = reviewGitHubWorkflow(
      `
on: [push, pull_request]
jobs:
  build:
    runs-on: custom-runner
    container: node:22
    steps:
      - uses: example/remote-action@v1
      - uses: actions/cache@v4
  reusable:
    uses: ./.github/workflows/reusable.yml
`,
      { unsupported: 'error' }
    );

    expect(report.status).toBe('blocked');
    for (const code of [
      'WORKFLOW_EVENT_UNSUPPORTED',
      'RUNNER_OS_EMULATED',
      'JOB_CONTAINER_NOOP',
      'REMOTE_ACTION_UNSUPPORTED',
      'REUSABLE_WORKFLOW_SKIPPED',
    ] as const) {
      expect(findFinding(report.findings, code)).toMatchObject({
        behavior: 'error',
        severity: 'error',
      });
    }
    expect(
      findFinding(report.findings, 'GITHUB_SERVICE_ACTION_NOOP')
    ).toMatchObject({ behavior: 'no-op', severity: 'warning' });
  });

  it('reports expression-based runner selection as runtime-dependent', () => {
    const parsed = minimalParsedWorkflow();
    parsed.workflow.jobs.build!['runs-on'] = '${{ matrix.os }}';

    expect(
      findFinding(
        reviewGitHubWorkflow({ parsed }).findings,
        'RUNNER_OS_EMULATED'
      )
    ).toMatchObject({ behavior: 'runtime-dependent', severity: 'warning' });

    const strict = reviewGitHubWorkflow({ parsed }, { unsupported: 'error' });
    expect(strict.status).toBe('blocked');
    expect(findFinding(strict.findings, 'RUNNER_OS_EMULATED')).toMatchObject({
      behavior: 'runtime-dependent',
      severity: 'error',
    });
  });

  it.each([
    ['ubuntu-latest', false],
    ['custom-linux-large', false],
    [['self-hosted', 'x64'], false],
    ['custom-runner', true],
    ['darwin-arm64', true],
    [['ubuntu-latest', 'windows-latest'], true],
  ])('matches executor runner compatibility for %j', (runsOn, warns) => {
    const parsed = minimalParsedWorkflow();
    parsed.workflow.jobs.build!['runs-on'] = runsOn;

    expect(
      findFinding(
        reviewGitHubWorkflow({ parsed }).findings,
        'RUNNER_OS_EMULATED'
      ) !== undefined
    ).toBe(warns);
  });

  it('rejects malformed review option values with a configuration error', () => {
    expect(() =>
      reviewGitHubWorkflow(compatibilitySource, {
        path: 42 as unknown as string,
      })
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'path',
      })
    );
    expect(() =>
      reviewGitHubWorkflow(compatibilitySource, {
        unsupported: 'ignore' as 'warn',
      })
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'unsupported',
      })
    );
  });

  it.each([
    [{ on: null, jobs: {} }, 'workflow.on'],
    [{ on: 'push' }, 'workflow.jobs'],
    [{ on: 'push', jobs: [] }, 'workflow.jobs'],
    [{ on: 'push', jobs: {} }, 'workflow.jobs'],
    [{ on: 'push', jobs: { build: null } }, 'workflow.jobs.build'],
    [
      {
        on: 'push',
        jobs: { build: { 'runs-on': 'ubuntu-latest', steps: [null] } },
      },
      'workflow.jobs.build.steps.0',
    ],
    [
      {
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 42, run: 'echo unsafe' }],
          },
        },
      },
      'workflow.jobs.build.steps.0.id',
    ],
    [
      {
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ uses: 42 }],
          },
        },
      },
      'workflow.jobs.build.steps.0.uses',
    ],
    [
      {
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ run: { command: 'echo unsafe' } }],
          },
        },
      },
      'workflow.jobs.build.steps.0.run',
    ],
    [
      { on: 'push', jobs: { build: { steps: [] } } },
      'workflow.jobs.build.runs-on',
    ],
    [
      {
        on: 'push',
        jobs: {
          build: {
            uses: './.github/workflows/reusable.yml',
            'runs-on': 'ubuntu-latest',
          },
        },
      },
      'workflow.jobs.build',
    ],
    [
      {
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ run: 'echo ok', uses: 'actions/checkout@v4' }],
          },
        },
      },
      'workflow.jobs.build.steps.0',
    ],
    [
      {
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ name: 'empty step' }],
          },
        },
      },
      'workflow.jobs.build.steps.0',
    ],
  ])('rejects malformed parsed workflow shape %#', (workflow, option) => {
    expect(() =>
      reviewGitHubWorkflow({
        parsed: {
          path: '.github/workflows/invalid.yml',
          workflow,
          warnings: [],
        } as unknown as ParsedGitHubWorkflow,
      })
    ).toThrow(expect.objectContaining({ code: 'INVALID_OPTION', option }));
  });

  it('omits explicit undefined optional fields from normalized definitions', () => {
    const parsed = parseGitHubWorkflow(
      'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n'
    );
    parsed.workflow.permissions = undefined;

    const report = reviewGitHubWorkflow({ parsed });

    expect(report.status).toBe('compatible');
    expect(
      Object.hasOwn(normalizeWorkflowInput({ parsed }).workflow, 'permissions')
    ).toBe(false);
  });

  it.each([
    [compatibilitySource, { path: '' }, 'path'],
    [{ source: compatibilitySource, path: '' }, {}, 'workflow.path'],
  ])('rejects empty source paths %#', (input, options, option) => {
    expect(() => reviewGitHubWorkflow(input as string, options)).toThrow(
      expect.objectContaining({ code: 'INVALID_OPTION', option })
    );
  });

  it.each([
    [{ code: 'NOT_A_WARNING' }, 'workflow.warnings.0'],
    [{ job: 42 }, 'workflow.warnings.0.job'],
  ])('rejects malformed supplied warning fields %#', (override, option) => {
    const parsed = parseGitHubWorkflow(
      'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n'
    );
    parsed.warnings = [
      {
        ...warning({
          code: 'RUNNER_OS_EMULATED',
          message: 'warning',
          feature: 'runs-on',
          behavior: 'emulated',
          workflow: 'CI',
        }),
        ...override,
      } as CompatibilityWarning,
    ];

    expect(() => reviewGitHubWorkflow({ parsed })).toThrow(
      expect.objectContaining({ code: 'INVALID_OPTION', option })
    );
  });

  it('uses the parsed workflow path for supplied warnings without a path', () => {
    const parsed = parseGitHubWorkflow(
      'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n',
      '.github/workflows/context.yml'
    );
    parsed.warnings.push(
      warning({
        code: 'RUNNER_OS_EMULATED',
        message: 'warning',
        feature: 'runs-on',
        behavior: 'emulated',
        workflow: 'CI',
      })
    );

    expect(
      findFinding(
        reviewGitHubWorkflow({ parsed }).findings,
        'RUNNER_OS_EMULATED'
      )?.location.path
    ).toBe('.github/workflows/context.yml');
  });

  it('bounds programmatic definition string data', () => {
    const parsed = parseGitHubWorkflow(
      'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n'
    );
    parsed.workflow.extension = 'x'.repeat(1024 * 1024);

    expect(() => reviewGitHubWorkflow({ parsed })).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'workflow',
      })
    );
  });

  it.each([
    [
      'workflow name',
      () => {
        const parsed = minimalParsedWorkflow();
        parsed.workflow.name = 'é'.repeat(2049);
        return parsed;
      },
      'workflow.name',
    ],
    [
      'job identifier',
      () => {
        const parsed = minimalParsedWorkflow();
        parsed.workflow.jobs = {
          ['é'.repeat(257)]: { 'runs-on': 'ubuntu-latest' },
        };
        return parsed;
      },
      'workflow.jobs',
    ],
    [
      'step identifier',
      () => {
        const parsed = minimalParsedWorkflow();
        parsed.workflow.jobs.build!.steps = [
          { id: 'é'.repeat(257), run: 'echo ok' },
        ];
        return parsed;
      },
      'workflow.jobs.build.steps.0.id',
    ],
    [
      'job count',
      () => {
        const parsed = minimalParsedWorkflow();
        parsed.workflow.jobs = Object.fromEntries(
          Array.from({ length: 1001 }, (_, index) => [
            `job-${index}`,
            { 'runs-on': 'ubuntu-latest' },
          ])
        );
        return parsed;
      },
      'workflow.jobs',
    ],
    [
      'top-level step count',
      () => {
        const parsed = minimalParsedWorkflow();
        parsed.workflow.jobs.build!.steps = Array.from(
          { length: 5001 },
          (_, index) => ({ run: `echo ${index}` })
        );
        return parsed;
      },
      'workflow.jobs',
    ],
  ])('enforces the parsed workflow %s bound', (_name, create, option) => {
    expect(() => reviewGitHubWorkflow({ parsed: create() })).toThrow(
      expect.objectContaining({ code: 'INVALID_OPTION', option })
    );
  });

  it.each(['background', 'wait', 'wait-all', 'cancel', 'parallel'])(
    'rejects the programmatic concurrent step key %s',
    (key) => {
      const parsed = minimalParsedWorkflow();
      const step = { run: 'echo ok', [key]: false };
      parsed.workflow.jobs.build!.steps = [step];

      expect(() => reviewGitHubWorkflow({ parsed })).toThrow(
        expect.objectContaining({
          code: 'INVALID_OPTION',
          option: `workflow.jobs.build.steps.0.${key}`,
        })
      );
    }
  );

  it('enforces the UTF-8 workflow path bound on every input branch', () => {
    const oversizedPath = 'é'.repeat(513);
    const calls: Array<() => unknown> = [
      () => reviewGitHubWorkflow(compatibilitySource, { path: oversizedPath }),
      () =>
        reviewGitHubWorkflow({
          source: compatibilitySource,
          path: oversizedPath,
        }),
      () => {
        const parsed = minimalParsedWorkflow();
        parsed.path = oversizedPath;
        return reviewGitHubWorkflow(parsed);
      },
      () => {
        const parsed = minimalParsedWorkflow();
        parsed.path = oversizedPath;
        return reviewGitHubWorkflow({ parsed });
      },
      () => {
        const parsed = minimalParsedWorkflow();
        parsed.path = oversizedPath;
        return reviewGitHubWorkflow({ parsed }, { path: '<override>' });
      },
    ];

    for (const call of calls) {
      expect(call).toThrow(expect.objectContaining({ code: 'INVALID_OPTION' }));
    }

    const maximumPath = 'é'.repeat(512);
    expect(
      reviewGitHubWorkflow(compatibilitySource, { path: maximumPath }).workflow
        .path
    ).toBe(maximumPath);
  });
});

function findFinding(
  findings: WorkflowCompatibilityFinding[],
  code: WorkflowCompatibilityFinding['code']
): WorkflowCompatibilityFinding | undefined {
  return findings.find((candidate) => candidate.code === code);
}

function warning(value: CompatibilityWarning): CompatibilityWarning {
  return value;
}

function minimalParsedWorkflow(): ParsedGitHubWorkflow {
  return parseGitHubWorkflow(
    'on: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n'
  );
}
