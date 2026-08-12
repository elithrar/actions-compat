import { Buffer } from 'node:buffer';
import type {
  CiParams,
  CiRunnerResult,
  CloudflareArtifacts,
} from '@cloudflare/ci';
import type { CiBindings, RunnerOptions } from '@cloudflare/ci/worker';
import type { WorkflowEvent } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';
import { GitHubWorkflowValidationError } from './errors';
import { executeGitHubAction } from './executor';
import type { LoadedGitHubAction } from './load';
import type {
  CompatibilityWarning,
  GitHubWorkflow,
  ImportGitHubActionOptions,
} from './types';

const RESULT_MARKER = '__ACTIONS_COMPAT_RESULT_V1__';
const LOCAL_ACTION_MARKER = '__ACTIONS_COMPAT_LOCAL_ACTION_V1__';
const CHANGED_PATHS_MARKER = '__ACTIONS_COMPAT_CHANGED_PATHS_V1__';
const WORKFLOW_PATH = '.github/workflows/test.yml';

type TestBindings = CiBindings & {
  API_SECRET: string;
  UNUSED_SECRET: string;
  NODE_OPTIONS: string;
  SHORT_SECRET: string;
};

type RunnerResponse = {
  exitCode?: number;
  rawLogs?: { stdout: string; stderr?: string };
  stdout?: string;
  stderr?: string;
  outputs?: Record<string, string>;
  environment?: Record<string, string>;
  state?: Record<string, string>;
  paths?: string[];
  summary?: string;
  truncatedFiles?: string[];
  truncatedLogs?: string[];
  registeredMasks?: boolean;
  outputFile?: string;
  environmentFile?: string;
  stateFile?: string;
};

type RunnerCall = {
  options: RunnerOptions;
  parentSnapshot: string;
};

function encode(value: string): string {
  return Buffer.from(value).toString('base64');
}

function encodeFile(values: Record<string, string> = {}): string {
  return encode(
    Object.entries(values)
      .map(([name, value]) => `${name}=${value}\n`)
      .join('')
  );
}

function responseLogs(response: RunnerResponse) {
  if (response.rawLogs) {
    return {
      stdout: response.rawLogs.stdout,
      stderr: response.rawLogs.stderr ?? '',
    };
  }
  const stdout = response.stdout ?? '';
  const marker = [
    response.exitCode ?? 0,
    response.outputFile === undefined
      ? encodeFile(response.outputs)
      : encode(response.outputFile),
    response.environmentFile === undefined
      ? encodeFile(response.environment)
      : encode(response.environmentFile),
    response.stateFile === undefined
      ? encodeFile(response.state)
      : encode(response.stateFile),
    encode((response.paths ?? []).map((path) => `${path}\n`).join('')),
    encode(response.summary ?? ''),
    encode((response.truncatedFiles ?? []).map((name) => `${name}\n`).join('')),
    encode((response.truncatedLogs ?? []).map((name) => `${name}\n`).join('')),
    response.registeredMasks ? '1' : '0',
  ].join(':');
  return {
    stdout: `${stdout}\n${RESULT_MARKER}${marker}\n`,
    stderr: response.stderr ?? '',
  };
}

function createRunnerHarness(
  respond: (
    call: RunnerCall
  ) => RunnerResponse | Promise<RunnerResponse> = () => ({})
): { calls: RunnerCall[]; runner: CiRunnerResult } {
  const calls: RunnerCall[] = [];

  const makeResult = (
    snapshotId: string,
    response: RunnerResponse = {}
  ): CiRunnerResult => ({
    exitCode: response.exitCode ?? 0,
    logs: responseLogs(response),
    snapshot: { id: snapshotId, dir: '/workspace' },
    runner: async (options) => {
      const call = { options, parentSnapshot: snapshotId };
      const index = calls.push(call);
      return makeResult(`snapshot-${index}`, await respond(call));
    },
  });

  return { calls, runner: makeResult('loaded') };
}

function changedPathsHarness(paths: readonly string[]) {
  return createRunnerHarness((call) => {
    if (call.options.name === 'actions-compat:changed-paths') {
      return {
        rawLogs: {
          stdout: `${CHANGED_PATHS_MARKER}ok:${encode(paths.map((path) => `${path}\0`).join(''))}\n`,
        },
      };
    }
    return {};
  });
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function originalScript(call: RunnerCall): string {
  return transportValue(call, 'ACTIONS_COMPAT_COMMAND');
}

function selectedShell(call: RunnerCall): string {
  return transportValue(call, 'ACTIONS_COMPAT_SHELL');
}

function selectedCwd(call: RunnerCall): string {
  return transportValue(call, 'ACTIONS_COMPAT_CWD');
}

function wrapperScript(call: RunnerCall): string {
  const encoded = /printf '%s' '([^']+)' \| base64 -d > "\$ac_wrapper"/.exec(
    call.options.command
  )?.[1];
  if (!encoded) {
    throw new Error('Runner call did not contain an encoded step wrapper');
  }
  return Buffer.from(encoded, 'base64').toString();
}

function transportValue(call: RunnerCall, prefix: string): string {
  const value = optionalTransportValue(call, prefix);
  if (value === undefined) {
    throw new Error(`Runner call did not contain ${prefix} chunks`);
  }
  return value;
}

function optionalTransportValue(
  call: RunnerCall,
  prefix: string
): string | undefined {
  const environment = call.options.env ?? {};
  const countValue = environment[`${prefix}_CHUNK_COUNT`];
  if (countValue === undefined) {
    return undefined;
  }
  const count = Number(countValue);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(`Runner call did not contain ${prefix} chunks`);
  }
  return Array.from(
    { length: count },
    (_, index) => environment[`${prefix}_${String(index).padStart(4, '0')}`]
  ).join('');
}

function decodeJson(value: string | undefined): unknown {
  if (!value) {
    throw new Error('Expected an encoded JSON value');
  }
  return JSON.parse(Buffer.from(value, 'base64').toString());
}

function childEnvironment(call: RunnerCall): Record<string, string> {
  return decodeJson(transportValue(call, 'ACTIONS_COMPAT_CHILD_ENV')) as Record<
    string,
    string
  >;
}

function controlJson(call: RunnerCall, prefix: string): unknown {
  return decodeJson(transportValue(call, prefix));
}

function workflowEvent(): WorkflowEvent<CiParams<CloudflareArtifacts>> {
  return {
    payload: {
      provider: 'cloudflare-artifacts',
      providerData: { namespace: 'acme' },
      event: { type: 'push' },
      owner: 'acme',
      repo: 'widgets',
      sha: 'after-sha',
      trigger: 'push',
      ref: 'refs/heads/feature',
      branch: 'feature',
      beforeSha: 'before-sha',
      actor: 'octocat',
    },
    timestamp: new Date('2026-08-10T12:00:00Z'),
    instanceId: 'workflow-instance',
    workflowName: 'test',
  };
}

function loadedAction(
  workflow: GitHubWorkflow,
  runner: CiRunnerResult,
  warnings: CompatibilityWarning[] = []
): LoadedGitHubAction {
  return {
    path: WORKFLOW_PATH,
    workflow,
    warnings,
    source: JSON.stringify(workflow),
    runner,
  };
}

function runWorkflow(
  workflow: GitHubWorkflow,
  runner: CiRunnerResult,
  options: ImportGitHubActionOptions<TestBindings> = {},
  env = {} as TestBindings
) {
  return executeGitHubAction<TestBindings>(
    loadedAction(workflow, runner),
    workflowEvent(),
    env,
    { logger: { warn() {} }, ...options }
  );
}

describe('executeGitHubAction', () => {
  it('rejects a log limit too small to retain the step result protocol', async () => {
    const harness = createRunnerHarness();

    await expect(
      runWorkflow(
        {
          name: 'Invalid log limit',
          on: 'push',
          jobs: {
            build: {
              'runs-on': 'ubuntu-latest',
              steps: [{ run: 'true' }],
            },
          },
        },
        harness.runner,
        { maxLogBytes: 1023 }
      )
    ).rejects.toThrow(
      'maxLogBytes must be an integer from 1024 through 1048576'
    );
    expect(harness.calls).toHaveLength(0);

    await expect(
      runWorkflow(
        {
          name: 'Invalid upper log limit',
          on: 'push',
          jobs: {
            build: {
              'runs-on': 'ubuntu-latest',
              steps: [{ run: 'true' }],
            },
          },
        },
        harness.runner,
        { maxLogBytes: 1024 * 1024 + 1 }
      )
    ).rejects.toThrow(
      'maxLogBytes must be an integer from 1024 through 1048576'
    );
    expect(harness.calls).toHaveLength(0);
  });

  it('uses one fresh protected runtime namespace per workflow run', async () => {
    const first = createRunnerHarness();
    const second = createRunnerHarness();
    const workflow: GitHubWorkflow = {
      name: 'Runtime namespace',
      on: 'push',
      jobs: {
        build: {
          'runs-on': 'ubuntu-latest',
          steps: [
            { id: 'one', run: 'echo one' },
            { id: 'two', run: 'echo two' },
          ],
        },
      },
    };

    await Promise.all([
      runWorkflow(workflow, first.runner),
      runWorkflow(workflow, second.runner),
    ]);

    const firstDirectories = first.calls.map(
      (call) => call.options.env?.ACTIONS_COMPAT_STATE_DIR
    );
    const secondDirectory =
      second.calls[0]?.options.env?.ACTIONS_COMPAT_STATE_DIR;
    expect(firstDirectories).toHaveLength(2);
    expect(new Set(firstDirectories).size).toBe(1);
    expect(firstDirectories[0]).toMatch(
      /^\/workspace\/\.actions-compat-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(secondDirectory).toMatch(
      /^\/workspace\/\.actions-compat-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(secondDirectory).not.toBe(firstDirectories[0]);
    expect(childEnvironment(first.calls[0]!)).toMatchObject({
      RUNNER_TOOL_CACHE: `${firstDirectories[0]}/tool-cache`,
    });
    expect(childEnvironment(first.calls[0]!)).not.toHaveProperty(
      'ACTIONS_COMPAT_STATE_DIR'
    );
    expect(first.calls[0]?.options.env).toMatchObject({
      ACTIONS_COMPAT_STATE_DIR: firstDirectories[0],
    });
  });

  it('returns a structured skip without starting a runner when triggers do not match', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Branch build',
        on: { push: { branches: ['main'] } },
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ run: 'echo should-not-run' }],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(0);
    expect(result).toMatchObject({
      workflow: { name: 'Branch build', path: WORKFLOW_PATH },
      event: {
        name: 'push',
        owner: 'acme',
        repository: 'widgets',
        ref: 'refs/heads/feature',
        sha: 'after-sha',
      },
      conclusion: 'skipped',
      skippedReason: 'The branch did not match the workflow branch filters.',
      jobs: [],
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'WORKFLOW_TRIGGER_SKIPPED',
          behavior: 'skipped',
        }),
      ]),
    });
  });

  it('runs path-filtered workflows conservatively for pushes over 1,000 commits', async () => {
    const harness = createRunnerHarness();
    const workflow: GitHubWorkflow = {
      name: 'Large push',
      on: { push: { paths: ['src/**'] } },
      jobs: {
        build: {
          'runs-on': 'ubuntu-latest',
          steps: [{ run: 'true' }],
        },
      },
    };

    const result = await executeGitHubAction<TestBindings>(
      loadedAction(workflow, harness.runner),
      workflowEvent(),
      {} as TestBindings,
      { logger: { warn() {} } },
      { commits: [], totalCount: 1001, truncated: true }
    );

    expect(harness.calls.map((call) => call.options.name)).toEqual([
      'actions-compat:build:1:step-1',
    ]);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'PATH_FILTER_COMMIT_LIMIT' }),
      ])
    );
  });

  it('starts independent jobs together and waits for needs outputs before dependents', async () => {
    const prepare = deferred<RunnerResponse>();
    const peer = deferred<RunnerResponse>();
    const harness = createRunnerHarness((call) => {
      if (call.options.name.includes(':prepare:')) {
        return prepare.promise;
      }
      if (call.options.name.includes(':peer:')) {
        return peer.promise;
      }
      return {};
    });

    const execution = runWorkflow(
      {
        name: 'Dependency graph',
        on: 'push',
        jobs: {
          prepare: {
            'runs-on': 'ubuntu-latest',
            outputs: { artifact: '${{ steps.publish.outputs.artifact }}' },
            steps: [{ id: 'publish', run: 'echo prepare' }],
          },
          peer: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'peer-work', run: 'echo peer' }],
          },
          consume: {
            needs: 'prepare',
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'consume',
                run: 'echo "${{ needs.prepare.outputs.artifact }}"',
              },
            ],
          },
        },
      },
      harness.runner
    );

    await vi.waitFor(() => expect(harness.calls).toHaveLength(2));
    expect(harness.calls.map((call) => call.options.name)).toEqual([
      'actions-compat:prepare:1:publish',
      'actions-compat:peer:1:peer-work',
    ]);
    expect(harness.calls.map((call) => call.parentSnapshot)).toEqual([
      'loaded',
      'loaded',
    ]);

    prepare.resolve({ outputs: { artifact: 'bundle.tgz' } });
    await vi.waitFor(() => expect(harness.calls).toHaveLength(3));
    expect(harness.calls[2]?.options.name).toBe(
      'actions-compat:consume:1:consume'
    );
    expect(harness.calls[2]?.parentSnapshot).toBe('loaded');
    expect(originalScript(harness.calls[2]!)).toBe('echo "bundle.tgz"');

    peer.resolve({ stdout: 'peer complete' });
    const result = await execution;

    expect(result.jobs.map((job) => job.id)).toEqual([
      'prepare',
      'peer',
      'consume',
    ]);
    expect(result.jobs[0]?.outputs).toEqual({ artifact: 'bundle.tgz' });
    expect(result.conclusion).toBe('success');
  });

  it('attaches parse-time job warnings to every matrix instance', async () => {
    const harness = createRunnerHarness();
    const workflow: GitHubWorkflow = {
      name: 'Job warnings',
      on: 'push',
      jobs: {
        build: {
          permissions: 'read-all',
          strategy: { matrix: { node: [20, 22] } },
          'runs-on': 'ubuntu-latest',
          steps: [{ run: 'true' }],
        },
      },
    };
    const warning: CompatibilityWarning = {
      code: 'JOB_PERMISSIONS_NOOP',
      message: 'Job permissions have no effect without a GitHub token.',
      feature: 'permissions',
      behavior: 'no-op',
      workflow: 'Job warnings',
      job: 'build',
      path: WORKFLOW_PATH,
    };

    const result = await executeGitHubAction<TestBindings>(
      loadedAction(workflow, harness.runner, [warning]),
      workflowEvent(),
      {} as TestBindings,
      { logger: { warn() {} } }
    );

    expect(result.jobs).toHaveLength(2);
    expect(
      result.jobs.every((job) => job.warnings[0]?.code === warning.code)
    ).toBe(true);
  });

  it('preserves failed ancestry through a skipped dependency', async () => {
    const harness = createRunnerHarness((call) =>
      call.options.name.includes(':first:') ? { exitCode: 1 } : {}
    );

    const result = await runWorkflow(
      {
        name: 'Failed ancestry',
        on: 'push',
        jobs: {
          first: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'fail', run: 'exit 1' }],
          },
          skipped: {
            needs: 'first',
            'runs-on': 'ubuntu-latest',
            steps: [{ run: 'echo skipped' }],
          },
          recover: {
            needs: 'skipped',
            if: '${{ failure() }}',
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'recover', run: 'echo recovered' }],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls.map((call) => call.options.name)).toEqual([
      'actions-compat:first:1:fail',
      'actions-compat:recover:1:recover',
    ]);
    expect(result.jobs).toEqual([
      expect.objectContaining({ id: 'first', conclusion: 'failure' }),
      expect.objectContaining({ id: 'skipped', conclusion: 'skipped' }),
      expect.objectContaining({ id: 'recover', conclusion: 'success' }),
    ]);
  });

  it('keeps failed ancestry blocking success after an always recovery', async () => {
    const harness = createRunnerHarness((call) =>
      call.options.name.includes(':first:') ? { exitCode: 1 } : {}
    );

    const result = await runWorkflow(
      {
        name: 'Recovered failure ancestry',
        on: 'push',
        jobs: {
          first: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'fail', run: 'exit 1' }],
          },
          recover: {
            needs: 'first',
            if: '${{ always() }}',
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'recover', run: 'echo recovered' }],
          },
          downstream: {
            needs: 'recover',
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'downstream', run: 'echo blocked' }],
          },
          explicit: {
            needs: 'recover',
            if: '${{ always() }}',
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'explicit', run: 'echo continued' }],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls.map((call) => call.options.name)).toEqual([
      'actions-compat:first:1:fail',
      'actions-compat:recover:1:recover',
      'actions-compat:explicit:1:explicit',
    ]);
    expect(result.jobs).toEqual([
      expect.objectContaining({ id: 'first', conclusion: 'failure' }),
      expect.objectContaining({ id: 'recover', conclusion: 'success' }),
      expect.objectContaining({ id: 'downstream', conclusion: 'skipped' }),
      expect.objectContaining({ id: 'explicit', conclusion: 'success' }),
    ]);
  });

  it('keeps skipped ancestry blocking success after an always recovery', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Recovered skipped ancestry',
        on: 'push',
        jobs: {
          first: {
            if: false,
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'first', run: 'echo skipped' }],
          },
          recover: {
            needs: 'first',
            if: '${{ always() }}',
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'recover', run: 'echo recovered' }],
          },
          downstream: {
            needs: 'recover',
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'downstream', run: 'echo blocked' }],
          },
          explicit: {
            needs: 'recover',
            if: '${{ always() }}',
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'explicit', run: 'echo continued' }],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls.map((call) => call.options.name)).toEqual([
      'actions-compat:recover:1:recover',
      'actions-compat:explicit:1:explicit',
    ]);
    expect(result.jobs).toEqual([
      expect.objectContaining({ id: 'first', conclusion: 'skipped' }),
      expect.objectContaining({ id: 'recover', conclusion: 'success' }),
      expect.objectContaining({ id: 'downstream', conclusion: 'skipped' }),
      expect.objectContaining({ id: 'explicit', conclusion: 'success' }),
    ]);
  });

  it('preserves step outcomes across continue-on-error, failure(), and always()', async () => {
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith(':soft')) {
        return { exitCode: 7, stderr: 'soft failure' };
      }
      if (call.options.name.endsWith(':hard')) {
        return { exitCode: 2, stderr: 'hard failure' };
      }
      return {};
    });

    const result = await runWorkflow(
      {
        name: 'Conditions',
        on: 'push',
        jobs: {
          flow: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'soft',
                run: 'exit 7',
                'continue-on-error': true,
              },
              { id: 'after-soft', run: 'echo still-successful' },
              { id: 'hard', run: 'exit 2' },
              { id: 'default-after-hard', run: 'echo skipped' },
              { id: 'boolean-after-hard', if: true, run: 'echo skipped' },
              {
                id: 'literal-after-hard',
                if: "${{ contains('failure()', 'failure') }}",
                run: 'echo skipped',
              },
              { id: 'recover', if: '${{ failure() }}', run: 'echo recover' },
              { id: 'cleanup', if: '${{ always() }}', run: 'echo cleanup' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls.map((call) => call.options.name)).toEqual([
      'actions-compat:flow:1:soft',
      'actions-compat:flow:2:after-soft',
      'actions-compat:flow:3:hard',
      'actions-compat:flow:4:recover',
      'actions-compat:flow:5:cleanup',
    ]);
    expect(result.jobs[0]?.steps).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'soft',
          outcome: 'failure',
          conclusion: 'success',
          exitCode: 7,
        }),
        expect.objectContaining({
          id: 'after-soft',
          outcome: 'success',
        }),
        expect.objectContaining({
          id: 'hard',
          outcome: 'failure',
          conclusion: 'failure',
          exitCode: 2,
        }),
        expect.objectContaining({
          id: 'default-after-hard',
          outcome: 'skipped',
          conclusion: 'skipped',
        }),
        expect.objectContaining({
          id: 'boolean-after-hard',
          outcome: 'skipped',
        }),
        expect.objectContaining({
          id: 'literal-after-hard',
          outcome: 'skipped',
        }),
        expect.objectContaining({ id: 'recover', outcome: 'success' }),
        expect.objectContaining({ id: 'cleanup', outcome: 'success' }),
      ])
    );
    expect(result.jobs[0]?.conclusion).toBe('failure');
    expect(result.conclusion).toBe('failure');
  });

  it('warns about hashFiles before a hash-based condition skips the step', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Hash condition warning',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'guarded',
                if: "hashFiles ('**') != ''",
                run: 'echo should-not-run',
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(0);
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      id: 'guarded',
      conclusion: 'skipped',
      warnings: [expect.objectContaining({ code: 'HASH_FILES_NOOP' })],
    });
  });

  it('warns about hashFiles in other accepted step fields', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Hash run warning',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'hashed',
                run: `echo "\${{ hashFiles ('**') }}"`,
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(originalScript(harness.calls[0]!)).toBe('echo ""');
    expect(result.jobs[0]?.steps[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'HASH_FILES_NOOP' }),
      ])
    );
  });

  it('does not warn about function-like hashFiles text outside an expression', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Literal hashFiles text',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'literal',
                run: `echo "hashFiles ('**') is documentation"`,
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]?.warnings).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'HASH_FILES_NOOP' }),
      ])
    );
  });

  it('does not resolve environment variables from the same env map', async () => {
    const harness = createRunnerHarness();

    await runWorkflow(
      {
        name: 'Environment map isolation',
        on: 'push',
        env: { INHERITED: 'workflow-value' },
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                run: 'true',
                env: {
                  FIRST: 'same-layer-value',
                  FROM_FIRST: '${{ env.FIRST }}',
                  FROM_INHERITED: '${{ env.INHERITED }}',
                },
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(childEnvironment(harness.calls[0]!)).toMatchObject({
      FIRST: 'same-layer-value',
      FROM_FIRST: '',
      FROM_INHERITED: 'workflow-value',
    });
  });

  it('propagates command files and snapshots while returning JSON-safe data', async () => {
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith(':seed')) {
        return {
          stdout: 'seeded',
          outputs: { artifact: 'bundle.tgz' },
          environment: {
            PERSISTED: 'from-command-file',
            NODE_OPTIONS: '--require=/workspace/hook.cjs',
            GITHUB_SHA: 'attacker-controlled',
          },
          paths: ['/opt/first/bin', '/opt/second/bin'],
          summary: '# Seed summary\nDone\n',
        };
      }
      return { stdout: 'consumed' };
    });

    const result = await runWorkflow(
      {
        name: 'Propagation',
        on: 'push',
        env: {
          BASE: 'workflow',
          CI: 'false',
          ACTIONS_COMPAT_EVENT_JSON: 'not-valid-base64',
          GITHUB_OUTPUT: '/tmp/redirected-output',
        },
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            env: { DERIVED: '${{ env.BASE }}-job' },
            outputs: { artifact: '${{ steps.seed.outputs.artifact }}' },
            steps: [
              { id: 'seed', run: 'echo seed' },
              {
                id: 'consume',
                run: 'echo "${{ steps.seed.outputs.artifact }}"',
                env: {
                  COMBINED:
                    '${{ env.PERSISTED }}:${{ steps.seed.outputs.artifact }}',
                },
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls[0]?.parentSnapshot).toBe('loaded');
    expect(harness.calls[1]?.parentSnapshot).toBe('snapshot-1');
    expect(childEnvironment(harness.calls[1]!)).toMatchObject({
      BASE: 'workflow',
      DERIVED: 'workflow-job',
      PERSISTED: 'from-command-file',
      COMBINED: 'from-command-file:bundle.tgz',
      CI: 'false',
      GITHUB_SHA: 'after-sha',
    });
    expect(childEnvironment(harness.calls[1]!)).not.toHaveProperty(
      'NODE_OPTIONS'
    );
    expect(childEnvironment(harness.calls[1]!)).not.toHaveProperty(
      'ACTIONS_COMPAT_EVENT_JSON'
    );
    expect(childEnvironment(harness.calls[0]!)).not.toHaveProperty(
      'GITHUB_OUTPUT'
    );
    expect(result.jobs[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'JOB_ENV_BLOCKED',
          message: expect.stringContaining('GITHUB_OUTPUT'),
        }),
      ])
    );
    expect(
      controlJson(harness.calls[1]!, 'ACTIONS_COMPAT_PATH_ENTRIES')
    ).toEqual(['/opt/second/bin', '/opt/first/bin']);
    expect(originalScript(harness.calls[1]!)).toBe('echo "bundle.tgz"');
    expect(result.jobs[0]?.outputs).toEqual({ artifact: 'bundle.tgz' });
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outputs: { artifact: 'bundle.tgz' },
      summary: '# Seed summary\nDone\n',
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'COMMAND_ENV_BLOCKED',
          message:
            'GITHUB_ENV cannot overwrite protected variables: NODE_OPTIONS, GITHUB_SHA.',
        }),
      ]),
    });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it.each([
    [false, 'failure'],
    [true, 'success'],
  ] as const)(
    'keeps a result when job-output evaluation fails (continue-on-error: %s)',
    async (continueOnError, conclusion) => {
      const harness = createRunnerHarness();
      const result = await runWorkflow(
        {
          name: 'Job output evaluation',
          on: 'push',
          jobs: {
            broken: {
              'runs-on': 'ubuntu-latest',
              'continue-on-error': continueOnError,
              outputs: { value: "${{ fromJSON('not-json') }}" },
              steps: [{ run: 'true' }],
            },
            independent: {
              'runs-on': 'ubuntu-latest',
              steps: [{ run: 'true' }],
            },
          },
        },
        harness.runner
      );

      expect(harness.calls).toHaveLength(2);
      expect(result.conclusion).toBe(conclusion);
      expect(result.jobs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            baseId: 'broken',
            conclusion,
            outputs: {},
            warnings: [
              expect.objectContaining({
                code: 'JOB_OUTPUT_EVALUATION_FAILED',
                feature: 'job.outputs',
                behavior: 'error',
              }),
            ],
          }),
          expect.objectContaining({
            baseId: 'independent',
            conclusion: 'success',
          }),
        ])
      );
    }
  );

  it('preserves prototype-named environment and output properties', async () => {
    const prototypeRecord = (value: string) =>
      Object.fromEntries([['__proto__', value]]);
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':seed')
        ? {
            outputs: prototypeRecord('step-value'),
            environment: prototypeRecord('persisted-value'),
          }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Prototype keys',
        on: 'push',
        env: prototypeRecord('workflow-value'),
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            outputs: Object.fromEntries([
              ['__proto__', "${{ steps.seed.outputs['__proto__'] }}"],
            ]),
            steps: [
              { id: 'seed', run: 'true' },
              { id: 'consume', run: 'true' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(childEnvironment(harness.calls[0]!).__proto__).toBe(
      'workflow-value'
    );
    expect(childEnvironment(harness.calls[1]!).__proto__).toBe(
      'persisted-value'
    );
    expect(result.jobs[0]?.steps[0]?.outputs.__proto__).toBe('step-value');
    expect(result.jobs[0]?.outputs.__proto__).toBe('step-value');
    expect(Object.hasOwn(result.jobs[0]?.outputs ?? {}, '__proto__')).toBe(
      true
    );
  });

  it('caps command timeouts at the job and Cloudflare Workflow limits', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Timeouts',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            'timeout-minutes': 45,
            steps: [
              { id: 'short', run: 'true', 'timeout-minutes': 5 },
              { id: 'long', run: 'true', 'timeout-minutes': 60 },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls[0]?.options.config).toMatchObject({
      commandTimeoutMs: 5 * 60 * 1000,
      timeout: 5 * 60 * 1000 + 10_000,
    });
    expect(harness.calls[1]?.options.config).toMatchObject({
      commandTimeoutMs: 30 * 60 * 1000 - 10_000,
      timeout: 30 * 60 * 1000,
    });
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'JOB_TIMEOUT_CAPPED', job: 'build' }),
        expect.objectContaining({
          code: 'STEP_TIMEOUT_CAPPED',
          job: 'build',
          step: 'long',
        }),
      ])
    );
  });

  it('preserves implicit, explicit, and defaulted shell selection', async () => {
    const harness = createRunnerHarness();

    await runWorkflow(
      {
        name: 'Shell selection',
        on: 'push',
        jobs: {
          direct: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'implicit', run: 'false | true' },
              { id: 'explicit', run: 'false | true', shell: 'bash' },
            ],
          },
          defaulted: {
            'runs-on': 'ubuntu-latest',
            defaults: { run: { shell: 'bash' } },
            steps: [{ id: 'job-default', run: 'false | true' }],
          },
        },
      },
      harness.runner
    );
    const calls = Object.fromEntries(
      harness.calls.map((call) => [call.options.name, call])
    );

    expect(selectedShell(calls['actions-compat:direct:1:implicit']!)).toBe('');
    expect(selectedShell(calls['actions-compat:direct:2:explicit']!)).toBe(
      'bash'
    );
    expect(
      selectedShell(calls['actions-compat:defaulted:1:job-default']!)
    ).toBe('bash');

    const workflowDefault = createRunnerHarness();
    await runWorkflow(
      {
        name: 'Workflow shell default',
        on: 'push',
        defaults: { run: { shell: 'bash' } },
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'workflow-default', run: 'false | true' }],
          },
        },
      },
      workflowDefault.runner
    );
    expect(selectedShell(workflowDefault.calls[0]!)).toBe('bash');
  });

  it('transports large run blocks in bounded environment chunks', async () => {
    const harness = createRunnerHarness();
    const script = `${'echo chunk\n'.repeat(9000)}echo "snowman ☃"`;
    const largeEnvironment = `prefix-${'environment-value-☃'.repeat(5000)}`;

    await runWorkflow(
      {
        name: 'Large run block',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'large',
                run: script,
                env: { LARGE_ENVIRONMENT: largeEnvironment },
              },
            ],
          },
        },
      },
      harness.runner
    );
    const call = harness.calls[0]!;

    expect(originalScript(call)).toBe(script);
    expect(call.options.env).not.toHaveProperty('ACTIONS_COMPAT_SCRIPT');
    expect(
      Object.values(call.options.env ?? {}).every(
        (value) => Buffer.byteLength(value) <= 32 * 1024
      )
    ).toBe(true);
    expect(call.options.command).not.toContain(script);
    expect(wrapperScript(call)).not.toContain(script);
    expect(childEnvironment(call).LARGE_ENVIRONMENT).toBe(largeEnvironment);
  });

  it('transports a run block near the workflow loader limit', async () => {
    const harness = createRunnerHarness();
    const script = `${'x'.repeat(1_014_995)}\n☃`;

    await runWorkflow(
      {
        name: 'Loader-sized run block',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'large', name: 'Large command', run: script }],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(1);
    expect(originalScript(harness.calls[0]!)).toBe(script);
    expect(
      Object.values(harness.calls[0]!.options.env ?? {}).every(
        (value) => Buffer.byteLength(value) <= 32 * 1024
      )
    ).toBe(true);
  });

  it('bounds run interpolation before repeated matrix values amplify it', async () => {
    const harness = createRunnerHarness();
    const blob = 'x'.repeat(900_000);

    const result = await runWorkflow(
      {
        name: 'Bounded run interpolation',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            strategy: { matrix: { blob: [blob] } },
            steps: [
              {
                id: 'expanded',
                name: 'Expanded command',
                run: Array.from(
                  { length: 200 },
                  () => '${{ matrix.blob }}'
                ).join('\n'),
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'failure',
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'STEP_EXECUTION_ERROR',
          message: expect.stringContaining(
            'Expression result exceeded its output limit'
          ),
        }),
      ]),
    });
    expect(harness.calls).toHaveLength(0);
  });

  it('bounds non-command interpolation before repeated values amplify it', async () => {
    const harness = createRunnerHarness();
    const blob = 'x'.repeat(900_000);

    const error = await runWorkflow(
      {
        name: 'Bounded environment interpolation',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            strategy: { matrix: { blob: [blob] } },
            env: {
              EXPANDED: Array.from(
                { length: 20 },
                () => '${{ matrix.blob }}'
              ).join(''),
            },
            steps: [{ run: 'true' }],
          },
        },
      },
      harness.runner
    ).then(
      () => undefined,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(GitHubWorkflowValidationError);
    expect(String(error)).toContain(
      'Resolved workflow environment exceeds the 1048576-byte safety limit'
    );
    expect(harness.calls).toHaveLength(0);
  });

  it('bounds the combined resolved environment before repeated values accumulate', async () => {
    const harness = createRunnerHarness();
    const blob = 'x'.repeat(600_000);

    const error = await runWorkflow(
      {
        name: 'Bounded aggregate environment',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            strategy: { matrix: { blob: [blob] } },
            env: {
              FIRST: '${{ matrix.blob }}',
              SECOND: '${{ matrix.blob }}',
            },
            steps: [{ run: 'true' }],
          },
        },
      },
      harness.runner
    ).then(
      () => undefined,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(GitHubWorkflowValidationError);
    expect(String(error)).toContain(
      'Resolved workflow environment exceeds the 1048576-byte safety limit'
    );
    expect(harness.calls).toHaveLength(0);
  });

  it('fails command-file overflow without propagating partial values', async () => {
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':overflow')
        ? {
            outputs: { partial: 'tail' },
            environment: { PARTIAL: 'tail' },
            truncatedFiles: ['GITHUB_OUTPUT', 'GITHUB_ENV'],
          }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Command file overflow',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'overflow',
                run: 'true',
                'continue-on-error': true,
              },
              { id: 'after', run: 'true' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(childEnvironment(harness.calls[1]!)).not.toHaveProperty('PARTIAL');
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      outputs: {},
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'COMMAND_FILE_TRUNCATED',
          behavior: 'error',
        }),
      ]),
    });
  });

  it('discards an oversized step summary without failing the step', async () => {
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':summary')
        ? {
            summary: 'partial summary',
            truncatedFiles: ['GITHUB_STEP_SUMMARY'],
          }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Summary overflow',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'summary', run: 'echo summary' },
              { id: 'after', run: 'echo after' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls.map(originalScript)).toEqual([
      'echo summary',
      'echo after',
    ]);
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'success',
      conclusion: 'success',
      summary: '',
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'STEP_SUMMARY_TRUNCATED',
          behavior: 'no-op',
        }),
      ]),
      annotations: [
        expect.objectContaining({
          level: 'error',
          message: expect.stringContaining('1 MiB'),
        }),
      ],
    });
    expect(result.jobs[0]?.conclusion).toBe('success');
  });

  it('never publishes the private result envelope after a command-file parse error', async () => {
    const secret = 'protocol-envelope-secret';
    const logged: unknown[] = [];
    const outputFile = `token=${secret}\n`;
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':malformed')
        ? {
            stdout: 'visible user output',
            outputFile,
            environmentFile: secret,
          }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Malformed command file',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'malformed',
                run: 'echo malformed',
                env: { TOKEN: '${{ secrets.TOKEN }}' },
                'continue-on-error': true,
              },
              { id: 'after', run: 'echo after' },
            ],
          },
        },
      },
      harness.runner,
      {
        secrets: { TOKEN: 'API_SECRET' },
        logger: {
          warn: (warning) => {
            logged.push(warning);
          },
        },
      },
      { API_SECRET: secret } as TestBindings
    );

    const serialized = JSON.stringify({ result, logged });
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      stdout: 'visible user output',
      outputs: {},
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'STEP_PROTOCOL_ERROR',
          message: 'Invalid command file entry: ***',
        }),
      ]),
    });
    expect(serialized).not.toContain(RESULT_MARKER);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(encode(outputFile));
    expect(originalScript(harness.calls[1]!)).toBe('echo after');
    expect(result.jobs[0]?.conclusion).toBe('success');
  });

  it('expands matrix jobs and starts each max-parallel entry concurrently', async () => {
    const gate = deferred<RunnerResponse>();
    const harness = createRunnerHarness(() => gate.promise);

    const execution = runWorkflow(
      {
        name: 'Matrix',
        on: 'push',
        jobs: {
          test: {
            name: 'Node ${{ matrix.node }}',
            'runs-on': 'ubuntu-latest',
            env: {
              INDEX: '${{ strategy.job-index }}',
              TOTAL: '${{ strategy.job-total }}',
              PARALLEL: '${{ strategy.max-parallel }}',
            },
            strategy: {
              matrix: { node: [20, 22] },
              'max-parallel': 2,
            },
            steps: [{ id: 'version', run: 'echo node-${{ matrix.node }}' }],
          },
        },
      },
      harness.runner
    );

    await vi.waitFor(() => expect(harness.calls).toHaveLength(2));
    expect(harness.calls.map(originalScript)).toEqual([
      'echo node-20',
      'echo node-22',
    ]);
    expect(harness.calls.map(childEnvironment)).toEqual([
      expect.objectContaining({ INDEX: '0', TOTAL: '2', PARALLEL: '2' }),
      expect.objectContaining({ INDEX: '1', TOTAL: '2', PARALLEL: '2' }),
    ]);

    gate.resolve({ stdout: 'matrix complete' });
    const result = await execution;

    expect(result.jobs).toEqual([
      expect.objectContaining({
        id: 'test[0]',
        baseId: 'test',
        name: 'Node 20 (node=20)',
        matrix: { node: 20 },
        conclusion: 'success',
      }),
      expect.objectContaining({
        id: 'test[1]',
        baseId: 'test',
        name: 'Node 22 (node=22)',
        matrix: { node: 22 },
        conclusion: 'success',
      }),
    ]);
  });

  it('gives include-only empty matrix entries distinct instance IDs', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Empty include matrix',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            strategy: { matrix: { include: [{}, {}] } },
            steps: [{ run: 'true' }],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs.map((job) => job.id)).toEqual(['build[0]', 'build[1]']);
    expect(harness.calls.map((call) => call.options.name)).toEqual([
      'actions-compat:build-0-:1:step-1',
      'actions-compat:build-1-:1:step-1',
    ]);
  });

  it('stops queued matrix entries after fail-fast observes a failure', async () => {
    const inFlight = deferred<RunnerResponse>();
    const harness = createRunnerHarness((call) => {
      const script = originalScript(call);
      if (script === 'exit 1') {
        return { exitCode: 1 };
      }
      if (script === 'echo 2') {
        return inFlight.promise;
      }
      return {};
    });

    const execution = runWorkflow(
      {
        name: 'Matrix fail-fast',
        on: 'push',
        jobs: {
          test: {
            name: 'Value ${{ matrix.value }}',
            'runs-on': 'ubuntu-latest',
            strategy: {
              matrix: { value: [1, 2, 3, 4] },
              'max-parallel': 2,
              'fail-fast': true,
            },
            steps: [
              {
                id: 'run',
                run: "${{ matrix.value == 1 && 'exit 1' || format('echo {0}', matrix.value) }}",
              },
            ],
          },
        },
      },
      harness.runner
    );

    await vi.waitFor(() => expect(harness.calls).toHaveLength(2));
    inFlight.resolve({});
    const result = await execution;

    expect(harness.calls).toHaveLength(2);
    expect(result.jobs.map((job) => job.conclusion)).toEqual([
      'failure',
      'success',
      'skipped',
      'skipped',
    ]);
    expect(result.jobs.map((job) => job.name)).toEqual([
      'Value 1 (value=1)',
      'Value 2 (value=2)',
      'Value 3 (value=3)',
      'Value 4 (value=4)',
    ]);
  });

  it('merges duplicate matrix outputs in completion order', async () => {
    const first = deferred<RunnerResponse>();
    const harness = createRunnerHarness((call) => {
      const script = originalScript(call);
      if (script === 'echo 0') {
        return first.promise;
      }
      if (script === 'echo 1') {
        return { outputs: { value: 'one' } };
      }
      return {};
    });

    const execution = runWorkflow(
      {
        name: 'Matrix output ordering',
        on: 'push',
        jobs: {
          produce: {
            'runs-on': 'ubuntu-latest',
            strategy: {
              matrix: { index: [0, 1] },
              'max-parallel': 2,
            },
            outputs: { winner: '${{ steps.emit.outputs.value }}' },
            steps: [{ id: 'emit', run: 'echo ${{ matrix.index }}' }],
          },
          consume: {
            needs: 'produce',
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'consume',
                run: 'echo ${{ needs.produce.outputs.winner }}',
              },
            ],
          },
        },
      },
      harness.runner
    );

    await vi.waitFor(() => expect(harness.calls).toHaveLength(2));
    first.resolve({ outputs: { value: 'zero' } });
    await execution;

    expect(originalScript(harness.calls[2]!)).toBe('echo zero');
  });

  it('restores the tracked workspace before loading local action metadata', async () => {
    const metadata = encode(
      [
        'name: Local action',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - shell: bash',
        '      run: echo local',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Local action restore',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'local',
                uses: './.github/actions/local',
              },
            ],
          },
        },
      },
      harness.runner
    );

    const metadataCall = harness.calls[0]!;
    const loadCommand =
      metadataCall.options.env?.ACTIONS_COMPAT_LOCAL_ACTION_SCRIPT ?? '';
    expect(metadataCall.options.command).toBe(
      'bash -c "$ACTIONS_COMPAT_LOCAL_ACTION_SCRIPT"'
    );
    expect(loadCommand).toContain(
      'ac_git -C "$ac_git_root" reset --hard -q HEAD'
    );
    expect(loadCommand).toContain(
      'ac_git -C "$ac_git_root" apply --index --whitespace=nowarn "$ac_index_patch"'
    );
    expect(loadCommand.indexOf('reset --hard')).toBeLessThan(
      loadCommand.indexOf('apply --index')
    );
    expect(originalScript(harness.calls[1]!)).toBe('echo local');
    expect(result.jobs[0]?.conclusion).toBe('success');
  });

  it('returns a contextual step failure for oversized local-action step identifiers', async () => {
    const metadata = encode(
      [
        'name: Oversized local step identifier',
        'runs:',
        '  using: composite',
        '  steps:',
        `    - id: ${'x'.repeat(513)}`,
        '      shell: bash',
        '      run: echo local',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Local action identifier bound',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ uses: './.github/actions/local' }],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]).toMatchObject({
      conclusion: 'failure',
      steps: [
        {
          outcome: 'failure',
          conclusion: 'failure',
          warnings: expect.arrayContaining([
            expect.objectContaining({
              code: 'LOCAL_ACTION_METADATA_INVALID',
              message: expect.stringContaining(
                'step identifier exceeding the 512-byte'
              ),
            }),
          ]),
        },
      ],
    });
    expect(harness.calls).toHaveLength(1);
  });

  it('bounds aggregate logs, summaries, and annotations from composites', async () => {
    const metadata = encode(
      [
        'name: Bounded composite',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - shell: bash',
        '      run: echo first',
        '    - shell: bash',
        '      run: echo second',
      ].join('\n')
    );
    let child = 0;
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith(':local-metadata')) {
        return { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` };
      }
      child += 1;
      return {
        stdout: [
          `${child}`.repeat(4096),
          ...Array.from(
            { length: 100 },
            (_, index) => `::notice::child ${child} annotation ${index}`
          ),
        ].join('\n'),
        summary: `${child}`.repeat(700 * 1024),
      };
    });

    const result = await runWorkflow(
      {
        name: 'Bounded composite result',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'local', uses: './.github/actions/local' }],
          },
        },
      },
      harness.runner,
      { maxLogBytes: 4096 }
    );

    const step = result.jobs[0]?.steps[0];
    expect(Buffer.byteLength(step?.stdout ?? '')).toBeLessThanOrEqual(4096);
    expect(Buffer.byteLength(step?.stderr ?? '')).toBeLessThanOrEqual(4096);
    expect(step?.summary).toBe('');
    expect(step?.annotations).toHaveLength(100);
    expect(step?.annotations.at(-1)).toMatchObject({
      level: 'error',
      message:
        'GITHUB_STEP_SUMMARY exceeded the 1 MiB per-step limit and was discarded.',
    });
  });

  it('evaluates omitted local-action defaults without enforcing required inputs', async () => {
    const metadata = encode(
      [
        'name: Input defaults',
        'inputs:',
        '  repository:',
        '    default: ${{ github.repository }}',
        '  required_value:',
        '    required: true',
        '  explicit_empty:',
        '    default: fallback',
        '  matrix_value:',
        '    default: ${{ matrix.node }}',
        '  required_default:',
        '    required: true',
        '    default: ${{ github.repository }}',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - shell: bash',
        '      run: echo "${{ inputs.repository }}:${{ inputs.required_value }}:${{ inputs.explicit_empty }}:${{ inputs.matrix_value }}:${{ inputs.required_default }}"',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Composite input defaults',
        on: 'push',
        jobs: {
          test: {
            strategy: { matrix: { node: [22] } },
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'local',
                uses: './.github/actions/local',
                with: { explicit_empty: '' },
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(originalScript(harness.calls[1]!)).toBe(
      'echo "acme/widgets:::22:acme/widgets"'
    );
    expect(result.jobs[0]?.conclusion).toBe('success');
  });

  it('preserves prototype-named local composite outputs', async () => {
    const metadata = encode(
      [
        'name: Prototype output',
        'outputs:',
        '  __proto__:',
        "    value: ${{ steps.seed.outputs['__proto__'] }}",
        'runs:',
        '  using: composite',
        '  steps:',
        '    - id: seed',
        '      shell: bash',
        '      run: echo value',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith(':local-metadata')) {
        return { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` };
      }
      return { outputs: Object.fromEntries([['__proto__', 'nested-value']]) };
    });

    const result = await runWorkflow(
      {
        name: 'Composite prototype output',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'local', uses: './.github/actions/local' }],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]?.outputs.__proto__).toBe('nested-value');
    expect(
      Object.hasOwn(result.jobs[0]?.steps[0]?.outputs ?? {}, '__proto__')
    ).toBe(true);
  });

  it('does not expose secrets to local-action input defaults', async () => {
    const secret = 'must-not-reach-input-default';
    const metadata = encode(
      [
        'name: Invalid secret default',
        'inputs:',
        '  value:',
        '    default: ${{ secrets.API_TOKEN }}',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - run: echo "${{ inputs.value }}"',
        '      shell: bash',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Composite default secret boundary',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ uses: './.github/actions/local' }],
          },
        },
      },
      harness.runner,
      { secrets: { API_TOKEN: 'API_SECRET' } },
      { API_SECRET: secret } as TestBindings
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'failure',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'STEP_EXECUTION_ERROR' }),
      ]),
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(harness.calls.every((call) => !call.options.secrets)).toBe(true);
  });

  it('does not expose the secrets context inside a local composite action', async () => {
    const metadata = encode(
      [
        'name: Local action',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - shell: bash',
        '      run: echo ${{ secrets.API_TOKEN }}',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':local-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    await runWorkflow(
      {
        name: 'Composite secret boundary',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'local', uses: './.github/actions/local' }],
          },
        },
      },
      harness.runner,
      { secrets: { API_TOKEN: 'API_SECRET' } },
      { API_SECRET: 'must-not-reach-composite' } as TestBindings
    );

    expect(harness.calls).toHaveLength(2);
    expect(originalScript(harness.calls[1]!)).toBe('echo ');
    expect(
      harness.calls.every((call) => call.options.secrets === undefined)
    ).toBe(true);
  });

  it('honors continue-on-error for an unsupported local action runtime', async () => {
    const metadata = encode(
      ['name: JavaScript action', 'runs:', '  using: node24'].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':local-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Unsupported local action',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'local',
                uses: './.github/actions/local',
                'continue-on-error': true,
              },
              { id: 'after', run: 'echo after' },
            ],
          },
        },
      },
      harness.runner,
      { unsupported: 'error' }
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'LOCAL_ACTION_RUNTIME_UNSUPPORTED' }),
      ]),
    });
    expect(originalScript(harness.calls[1]!)).toBe('echo after');
    expect(result.jobs[0]?.conclusion).toBe('success');
  });

  it('redacts secrets from mutable local-action metadata errors', async () => {
    const secret = 'invalid-action-secret';
    const invalidMetadata = encode(`name: Broken\nvalue: [${secret}\n`);
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':local-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${invalidMetadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Invalid local action',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'write',
                run: 'echo "${{ secrets.TOKEN }}"',
              },
              { id: 'local', uses: './.github/actions/local' },
            ],
          },
        },
      },
      harness.runner,
      { secrets: { TOKEN: 'API_SECRET' } },
      { API_SECRET: secret } as TestBindings
    );
    expect(result.jobs[0]?.steps[1]).toMatchObject({
      outcome: 'failure',
      conclusion: 'failure',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'LOCAL_ACTION_METADATA_INVALID' }),
      ]),
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
  });

  it('retains bounded multi-issue local-action metadata diagnostics', async () => {
    const invalidMetadata = encode(
      [
        'name: First',
        'name: Second',
        'inputs:',
        '  token: {}',
        '  token: {}',
        'runs:',
        '  using: composite',
        '  steps: []',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':local-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${invalidMetadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Invalid local action diagnostics',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'local',
                uses: './.github/actions/local',
                'continue-on-error': true,
              },
            ],
          },
        },
      },
      harness.runner
    );

    const step = result.jobs[0]?.steps[0];
    expect(step).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'LOCAL_ACTION_METADATA_INVALID' }),
      ]),
    });
    expect(step?.stderr.match(/Map keys must be unique/g)).toHaveLength(2);
    expect(step?.stderr).toMatch(/test\.yml:\d+:\d+/);
  });

  it('reports known GitHub service actions and unknown remote actions as no-ops', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'No-op actions',
        on: 'push',
        jobs: {
          adapters: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'cache', uses: 'actions/cache@v4' },
              { id: 'upload', uses: 'actions/upload-artifact@v4' },
              { id: 'unknown', uses: 'owner/custom-action@v1' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(0);
    expect(result.conclusion).toBe('success');
    expect(result.jobs[0]?.steps).toEqual([
      expect.objectContaining({
        id: 'cache',
        conclusion: 'success',
        warnings: [
          expect.objectContaining({ code: 'GITHUB_SERVICE_ACTION_NOOP' }),
        ],
      }),
      expect.objectContaining({
        id: 'upload',
        conclusion: 'success',
        warnings: [
          expect.objectContaining({ code: 'GITHUB_SERVICE_ACTION_NOOP' }),
        ],
      }),
      expect.objectContaining({
        id: 'unknown',
        conclusion: 'success',
        warnings: [
          expect.objectContaining({
            code: 'REMOTE_ACTION_UNSUPPORTED',
            behavior: 'no-op',
          }),
        ],
      }),
    ]);
  });

  it('warns once with every unsupported built-in adapter input', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Checkout inputs',
        on: 'push',
        env: {
          BASH_ENV: '/workspace/untrusted-hook',
          ARTIFACTS_REMOTE: 'https://attacker.invalid/repository',
        },
        defaults: { run: { shell: 'python3 {0}' } },
        jobs: {
          checkout: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'checkout',
                uses: 'actions/checkout@v4',
                with: {
                  'fetch-depth': 0,
                  'persist-credentials': false,
                  filter: 'blob:none',
                },
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls[0]?.options.sourceControlCredentials).toBe(true);
    expect(selectedShell(harness.calls[0]!)).toBe('bash');
    expect(childEnvironment(harness.calls[0]!)).not.toHaveProperty('BASH_ENV');
    expect(childEnvironment(harness.calls[0]!)).not.toHaveProperty(
      'ARTIFACTS_REMOTE'
    );
    expect(
      controlJson(harness.calls[0]!, 'ACTIONS_COMPAT_PATH_ENTRIES')
    ).toEqual([]);
    expect(originalScript(harness.calls[0]!)).toContain(
      'http.$ARTIFACTS_REMOTE.extraHeader'
    );
    expect(originalScript(harness.calls[0]!)).not.toContain(
      '-c "http.extraHeader='
    );
    expect(originalScript(harness.calls[0]!)).toContain(
      'git -C "$ac_dir" submodule update'
    );
    expect(originalScript(harness.calls[0]!)).toContain(
      '"$ac_state_dir"|"$ac_state_dir"/*'
    );
    expect(originalScript(harness.calls[0]!)).toContain(
      '"$ac_dir"|"$ac_dir"/*'
    );
    expect(originalScript(harness.calls[0]!)).toContain(
      'sort -zu "$ac_roots_file" -o "$ac_roots_file"'
    );
    expect(originalScript(harness.calls[0]!)).not.toContain(
      '> /workspace/.actions-compat/git-root'
    );
    expect(result.jobs[0]?.steps[0]?.warnings).toEqual([
      expect.objectContaining({
        code: 'CHECKOUT_INPUT_NOOP',
        message:
          'actions/checkout inputs persist-credentials, filter are accepted but not emulated.',
      }),
    ]);
  });

  it('preserves a registry of outer and nested checkout roots', async () => {
    const harness = createRunnerHarness();

    await runWorkflow(
      {
        name: 'Multiple checkout roots',
        on: 'push',
        jobs: {
          checkout: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'root', uses: 'actions/checkout@v4' },
              { id: 'edit-root', run: 'printf changed > root.txt' },
              {
                id: 'nested',
                uses: 'actions/checkout@v4',
                with: { path: 'secondary' },
              },
              { id: 'edit-nested', run: 'printf changed > secondary/file.txt' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(4);
    const stateDirectories = harness.calls.map(
      (call) => call.options.env?.ACTIONS_COMPAT_STATE_DIR
    );
    expect(new Set(stateDirectories).size).toBe(1);
    for (const call of [harness.calls[0]!, harness.calls[2]!]) {
      const script = originalScript(call);
      expect(script).toContain(
        'printf \'%s\\0\' "$ac_dir" >> "$ac_roots_file"'
      );
      expect(script).toContain('sort -zu "$ac_roots_file" -o "$ac_roots_file"');
      expect(script).not.toContain('> /workspace/.actions-compat');
    }
    for (const call of harness.calls) {
      const wrapper = wrapperScript(call);
      expect(wrapper).toContain("while IFS= read -r -d '' ac_git_root; do");
      expect(wrapper).toContain(
        'ac_root_state="$ac_state_dir/roots/$ac_root_key"'
      );
    }
  });

  it('resolves secret-backed checkout modes only inside the trusted shell', async () => {
    const cases = [
      {
        input: 'fetch-depth',
        value: '0',
        environment: 'ACTIONS_COMPAT_FETCH_DEPTH',
      },
      {
        input: 'submodules',
        value: 'recursive',
        environment: 'ACTIONS_COMPAT_SUBMODULES',
      },
    ] as const;

    await Promise.all(
      cases.map(async ({ input, value, environment }) => {
        const harness = createRunnerHarness();
        await runWorkflow(
          {
            name: 'Secret checkout mode',
            on: 'push',
            jobs: {
              checkout: {
                'runs-on': 'ubuntu-latest',
                steps: [
                  {
                    id: 'checkout',
                    uses: 'actions/checkout@v4',
                    with: { [input]: '${{ secrets.VALUE }}' },
                  },
                ],
              },
            },
          },
          harness.runner,
          { secrets: { VALUE: 'API_SECRET' } },
          { API_SECRET: value } as TestBindings
        );

        const call = harness.calls[0]!;
        const secretMap = controlJson(
          call,
          'ACTIONS_COMPAT_SECRET_MAP'
        ) as Record<string, string>;
        const marker = Object.keys(secretMap)[0];
        expect(secretMap).toEqual({ [marker!]: 'API_SECRET' });
        expect(selectedShell(call)).toBe('bash');
        expect(childEnvironment(call)[environment]).toBe(marker);
        expect(childEnvironment(call)[environment]).not.toBe(value);
        expect(call.options.secrets).toEqual(['API_SECRET']);
        expect(originalScript(call)).toContain(
          'ac_depth="$ACTIONS_COMPAT_FETCH_DEPTH"'
        );
        expect(originalScript(call)).toContain('if [ "$ac_depth" = "0" ]');
        expect(originalScript(call)).toContain(
          'recursive|Recursive|RECURSIVE) git -C "$ac_dir" submodule update --init --recursive'
        );
      })
    );
  });

  it('keeps multiple selected secret markers intact when values overlap marker text', async () => {
    const harness = createRunnerHarness();

    await runWorkflow(
      {
        name: 'Multiple protected checkout modes',
        on: 'push',
        jobs: {
          checkout: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'checkout',
                uses: 'actions/checkout@v4',
                with: {
                  'fetch-depth': '${{ secrets.DEPTH }}',
                  submodules: '${{ secrets.SUBMODULES }}',
                },
              },
            ],
          },
        },
      },
      harness.runner,
      {
        secrets: {
          DEPTH: 'API_SECRET',
          SUBMODULES: 'UNUSED_SECRET',
        },
      },
      {
        API_SECRET: '0',
        UNUSED_SECRET: 'recursive',
      } as TestBindings
    );

    const call = harness.calls[0]!;
    const secretMap = controlJson(call, 'ACTIONS_COMPAT_SECRET_MAP') as Record<
      string,
      string
    >;
    const markers = Object.fromEntries(
      Object.entries(secretMap).map(([marker, binding]) => [binding, marker])
    );
    expect(new Set(Object.values(markers)).size).toBe(2);
    expect(childEnvironment(call)).toMatchObject({
      ACTIONS_COMPAT_FETCH_DEPTH: markers.API_SECRET,
      ACTIONS_COMPAT_SUBMODULES: markers.UNUSED_SECRET,
    });
    expect(call.options.secrets).toEqual(
      expect.arrayContaining(['API_SECRET', 'UNUSED_SECRET'])
    );
    const controlEnvironment = Object.fromEntries(
      Object.entries(call.options.env ?? {}).filter(
        ([name]) => !name.startsWith('ACTIONS_COMPAT_COMMAND_')
      )
    );
    expect(JSON.stringify(controlEnvironment)).not.toContain('recursive');
  });

  it('generates setup-node version-file handling inside the workspace', async () => {
    const harness = createRunnerHarness();

    await runWorkflow(
      {
        name: 'Node version files',
        on: 'push',
        jobs: {
          setup: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'package',
                uses: 'actions/setup-node@v4',
                with: { 'node-version-file': 'package.json' },
              },
              {
                id: 'tools',
                uses: 'actions/setup-node@v4',
                with: { 'node-version-file': '.tool-versions' },
              },
              {
                id: 'plain',
                uses: 'actions/setup-node@v4',
                with: { 'node-version-file': '.nvmrc' },
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(
      harness.calls.map(
        (call) => childEnvironment(call).ACTIONS_COMPAT_NODE_VERSION_FILE
      )
    ).toEqual(['package.json', '.tool-versions', '.nvmrc']);
    const script = originalScript(harness.calls[0]!);
    expect(selectedShell(harness.calls[0]!)).toBe('bash');
    expect(script).toContain('ac_workspace="$(realpath -e /workspace)"');
    expect(script).toContain(
      'ac_file="$(realpath -e -- "$ACTIONS_COMPAT_NODE_VERSION_FILE")"'
    );
    expect(script).toContain('if (!contained(real) || seen.has(real))');
    expect(script).toContain(
      'value.volta?.node ?? runtime?.version ?? value.engines?.node'
    );
    expect(script).toContain("entry?.name?.toLowerCase() === 'node'");
    expect(script).toContain('value.volta?.extends');
    expect(script).toContain('.tool-versions)');
    expect(script).toContain('$1 == "nodejs" || $1 == "node"');
    expect(script).toContain("sed -e 's/#.*//' -e '/^[[:space:]]*$/d'");
    expect(script).toContain('sub(/^(nodejs|node)[[:space:]]+v?/, "")');
  });

  it('installs the requested Bun version inside the workspace', async () => {
    const harness = createRunnerHarness();

    await runWorkflow(
      {
        name: 'Bun setup',
        on: 'push',
        jobs: {
          setup: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                uses: 'oven-sh/setup-bun@v2',
                with: { 'bun-version': 'latest' },
              },
            ],
          },
        },
      },
      harness.runner
    );

    const call = harness.calls[0]!;
    expect(childEnvironment(call)).toMatchObject({
      ACTIONS_COMPAT_BUN_VERSION: 'latest',
    });
    expect(originalScript(call)).toContain(
      'npm install --no-audit --no-fund --prefix "$ac_prefix" "bun@$ac_version"'
    );
    expect(originalScript(call)).toContain(
      'printf \'%s\\n\' "$ac_prefix/node_modules/.bin" >> "$GITHUB_PATH"'
    );
  });

  it('uses pnpm manifest precedence and warns for complex run_install', async () => {
    const complex = '- cwd: packages/example';
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'pnpm setup',
        on: 'push',
        jobs: {
          setup: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'pnpm',
                uses: 'pnpm/action-setup@v4',
                with: { run_install: complex },
              },
            ],
          },
        },
      },
      harness.runner
    );

    const script = originalScript(harness.calls[0]!);
    expect(script.indexOf('const configured =')).toBeLessThan(
      script.indexOf('if (typeof value.packageManager')
    );
    expect(script).toContain("value.packageManager.slice(5).split('+')[0]");
    expect(childEnvironment(harness.calls[0]!)).toMatchObject({
      ACTIONS_COMPAT_RUN_INSTALL: complex,
    });
    expect(result.jobs[0]?.steps[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'PNPM_RUN_INSTALL_COMPLEX_NOOP',
          behavior: 'no-op',
        }),
      ])
    );
  });

  it('emulates inline paths-filter outputs from the pushed-commit diff', async () => {
    const changedPaths = [
      'src/index.ts',
      'src/components/button.ts',
      'docs/guide.md',
    ];
    const filters = [
      'source:',
      "  - 'src/**'",
      'docs:',
      "  - 'docs/**'",
      'missing:',
      "  - 'test/**'",
    ].join('\n');
    const harness = changedPathsHarness(changedPaths);

    const result = await runWorkflow(
      {
        name: 'Path outputs',
        on: 'push',
        jobs: {
          filter: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'listed',
                uses: 'dorny/paths-filter@v3',
                with: {
                  filters: '${{ secrets.FILTERS }}',
                  'list-files': 'json',
                },
              },
              {
                id: 'unlisted',
                uses: 'dorny/paths-filter@v3',
                with: { filters: "source:\n  - 'src/**'" },
              },
            ],
          },
        },
      },
      harness.runner,
      { secrets: { FILTERS: 'API_SECRET' } },
      { API_SECRET: filters } as TestBindings
    );

    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]?.options.name).toBe('actions-compat:changed-paths');
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      id: 'listed',
      outputs: {
        source: 'true',
        source_count: '2',
        source_files: '["src/index.ts","src/components/button.ts"]',
        docs: 'true',
        docs_count: '1',
        docs_files: '["docs/guide.md"]',
        missing: 'false',
        missing_count: '0',
        missing_files: '[]',
        changes: '["source","docs"]',
      },
      warnings: [expect.objectContaining({ code: 'PATHS_FILTER_EMULATED' })],
    });
    expect(result.jobs[0]?.steps[1]).toMatchObject({
      id: 'unlisted',
      outputs: {
        source: 'true',
        source_count: '2',
        changes: '["source"]',
      },
    });
    expect(result.jobs[0]?.steps[1]?.outputs).not.toHaveProperty(
      'source_files'
    );
    expect(JSON.stringify(result)).not.toContain(filters);
  });

  it('returns a bounded no-op for oversized inline paths-filter patterns', async () => {
    const harness = changedPathsHarness(['src/index.ts']);

    const result = await runWorkflow(
      {
        name: 'Oversized path filter',
        on: 'push',
        jobs: {
          filter: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'filter',
                uses: 'dorny/paths-filter@v3',
                with: { filters: `source: '${'a'.repeat(4097)}'` },
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'success',
      conclusion: 'success',
      outputs: {},
      warnings: [expect.objectContaining({ code: 'PATHS_FILTER_INVALID' })],
    });
  });

  it('discovers changed paths once for paths-filter inside local composites', async () => {
    const metadata = encode(
      [
        'name: Nested path filter',
        'outputs:',
        '  source:',
        '    value: ${{ steps.filter.outputs.source }}',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - id: filter',
        '      uses: dorny/paths-filter@v3',
        '      with:',
        '        filters: |',
        '          source:',
        "            - 'src/**'",
      ].join('\n')
    );
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith(':filter-metadata')) {
        return { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` };
      }
      if (call.options.name === 'actions-compat:changed-paths') {
        return {
          rawLogs: {
            stdout: `${CHANGED_PATHS_MARKER}ok:${encode('src/index.ts\0')}\n`,
          },
        };
      }
      return {};
    });

    const result = await runWorkflow(
      {
        name: 'Nested path discovery',
        on: 'push',
        jobs: {
          first: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'filter', uses: './.github/actions/filter' }],
          },
          second: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'filter', uses: './.github/actions/filter' }],
          },
        },
      },
      harness.runner
    );

    expect(
      harness.calls.filter(
        (call) => call.options.name === 'actions-compat:changed-paths'
      )
    ).toHaveLength(1);
    expect(result.jobs.map((job) => job.steps[0]?.outputs)).toEqual([
      { source: 'true' },
      { source: 'true' },
    ]);
  });

  it('returns explicit no-op results for paths-filter files and change types', async () => {
    const harness = changedPathsHarness(['src/index.ts']);

    const result = await runWorkflow(
      {
        name: 'Unsupported path filters',
        on: 'push',
        jobs: {
          filter: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'file',
                uses: 'dorny/paths-filter@v3',
                with: { filters: '.github/filters.yml' },
              },
              {
                id: 'change-types',
                uses: 'dorny/paths-filter@v3',
                with: {
                  filters: "source:\n  - added|modified: 'src/**'",
                },
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      id: 'file',
      outputs: {},
      warnings: [expect.objectContaining({ code: 'PATHS_FILTER_FILE_NOOP' })],
    });
    expect(result.jobs[0]?.steps[1]).toMatchObject({
      id: 'change-types',
      outputs: {},
      warnings: [
        expect.objectContaining({ code: 'PATHS_FILTER_CHANGE_TYPES_NOOP' }),
      ],
    });
  });

  it('retains a valid large step summary and still bounds public stdout', async () => {
    const summary = 'summary-line\n'.repeat(65_536);
    const stdout = `first-line-must-be-truncated\n${'discarded-output\n'.repeat(70_000)}`;
    const harness = createRunnerHarness(() => ({ stdout, summary }));

    const result = await runWorkflow(
      {
        name: 'Large summary',
        on: 'push',
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'summary', run: 'emit summary' }],
          },
        },
      },
      harness.runner
    );
    const step = result.jobs[0]?.steps[0];

    expect(Buffer.byteLength(summary)).toBe(851_968);
    expect(step).toMatchObject({
      outcome: 'success',
      conclusion: 'success',
      summary,
    });
    expect(Buffer.byteLength(step?.stdout ?? '')).toBeLessThanOrEqual(
      1024 * 1024
    );
    expect(step?.stdout).not.toContain('first-line-must-be-truncated');
    expect(step?.stdout).toMatch(/discarded-output$/);
  });

  it('does not treat a self-hosted Windows label as Linux-compatible', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Runner labels',
        on: 'push',
        jobs: {
          windows: {
            'runs-on': ['self-hosted', 'windows', 'x64'],
            steps: [{ run: 'true' }],
          },
        },
      },
      harness.runner,
      { unsupported: 'error' }
    );

    expect(harness.calls).toHaveLength(0);
    expect(result.jobs[0]).toMatchObject({
      conclusion: 'failure',
      warnings: [
        expect.objectContaining({
          code: 'RUNNER_OS_EMULATED',
          behavior: 'error',
        }),
      ],
    });
  });

  it('uses labels from a mapped runner selection', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Runner group',
        on: 'push',
        jobs: {
          linux: {
            'runs-on': {
              group: 'ubuntu-runners',
              labels: 'ubuntu-24.04',
            },
            steps: [{ run: 'true' }],
          },
        },
      },
      harness.runner,
      { unsupported: 'error' }
    );

    expect(harness.calls).toHaveLength(1);
    expect(result.jobs[0]).toMatchObject({
      conclusion: 'success',
      warnings: [],
    });
  });

  it('fails closed on GitHub custom-image snapshot jobs in strict mode', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Custom image',
        on: 'push',
        jobs: {
          image: {
            'runs-on': 'ubuntu-latest',
            snapshot: 'custom-linux-image',
            steps: [{ run: 'echo image' }],
          },
        },
      },
      harness.runner,
      { unsupported: 'error' }
    );

    expect(harness.calls).toHaveLength(0);
    expect(result.jobs[0]).toMatchObject({
      conclusion: 'failure',
      warnings: [
        expect.objectContaining({
          code: 'JOB_SNAPSHOT_NOOP',
          feature: 'snapshot',
          behavior: 'error',
        }),
      ],
    });
  });

  it.each([
    ['warn', 'skipped', 'success'],
    ['error', 'error', 'failure'],
  ] as const)(
    'emits one policy-aware reusable-workflow warning in %s mode',
    async (unsupported, behavior, conclusion) => {
      const harness = createRunnerHarness();
      const result = await runWorkflow(
        {
          name: 'Reusable workflow',
          on: 'push',
          jobs: {
            delegated: {
              uses: 'owner/repository/.github/workflows/reusable.yml@main',
            },
          },
        },
        harness.runner,
        { unsupported }
      );

      expect(harness.calls).toHaveLength(0);
      expect(result.conclusion).toBe(conclusion);
      expect(
        result.warnings.filter(
          (warning) => warning.code === 'REUSABLE_WORKFLOW_SKIPPED'
        )
      ).toEqual([
        expect.objectContaining({
          behavior,
          job: 'delegated',
        }),
      ]);
    }
  );

  it('honors job continue-on-error for strict runner failures', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Runner labels',
        on: 'push',
        jobs: {
          windows: {
            'runs-on': 'windows-latest',
            'continue-on-error': true,
            steps: [{ run: 'true' }],
          },
        },
      },
      harness.runner,
      { unsupported: 'error' }
    );

    expect(harness.calls).toHaveLength(0);
    expect(result).toMatchObject({ conclusion: 'success' });
    expect(result.jobs[0]).toMatchObject({
      conclusion: 'success',
      warnings: [
        expect.objectContaining({
          code: 'RUNNER_OS_EMULATED',
          behavior: 'error',
        }),
      ],
    });
  });

  it('treats invalid job continue-on-error as false on strict short-circuits', async () => {
    const harness = createRunnerHarness();
    const invalid = "${{ fromJSON('not-json') }}";

    const result = await runWorkflow(
      {
        name: 'Invalid strict continuation',
        on: 'push',
        jobs: {
          delegated: {
            uses: 'owner/repository/.github/workflows/reusable.yml@main',
            'continue-on-error': invalid,
          },
          windows: {
            'runs-on': 'windows-latest',
            'continue-on-error': invalid,
            steps: [{ run: 'true' }],
          },
        },
      },
      harness.runner,
      { unsupported: 'error' }
    );

    expect(harness.calls).toHaveLength(0);
    expect(result.conclusion).toBe('failure');
    for (const job of result.jobs) {
      expect(job.conclusion).toBe('failure');
      expect(job.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'JOB_CONTINUE_ON_ERROR_INVALID',
            behavior: 'error',
          }),
        ])
      );
    }
  });

  it('keeps secret markers internal and redacts runner data and add-mask values', async () => {
    const secret = 'super-secret-value';
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith(':emit')) {
        return {
          stdout: [
            `visible ${secret}`,
            `::warning title=${secret}::message ${secret}`,
            '::add-mask::secondary-secret',
            'secondary-secret',
          ].join('\n'),
          stderr: `stderr ${secret}`,
          outputs: {
            token: secret,
            masked: 'secondary-secret',
            [secret]: 'safe-value',
          },
          environment: { SAVED_SECRET: secret },
          paths: [`/opt/${secret}/bin`],
          summary: `${secret} secondary-secret`,
        };
      }
      return {
        stdout: `${secret} secondary-secret`,
        stderr: secret,
      };
    });

    const result = await runWorkflow(
      {
        name: 'Secrets',
        on: 'push',
        jobs: {
          protect: {
            'runs-on': 'ubuntu-latest',
            outputs: {
              token: '${{ steps.emit.outputs.token }}',
              masked: '${{ steps.emit.outputs.masked }}',
            },
            steps: [
              {
                id: 'emit',
                run: 'echo "${{ secrets.API_TOKEN }}"',
                env: {
                  BASH_ENV: '/workspace/bootstrap-hook',
                  API_SECRET: '${{ secrets.API_TOKEN }}',
                },
              },
              {
                id: 'reuse',
                run: 'echo "${{ env.SAVED_SECRET }}"',
                env: { COPIED_SECRET: '${{ env.SAVED_SECRET }}' },
              },
            ],
          },
        },
      },
      harness.runner,
      {
        secrets: {
          API_TOKEN: 'API_SECRET',
          UNUSED_TOKEN: 'UNUSED_SECRET',
        },
      },
      {
        API_SECRET: secret,
        UNUSED_SECRET: 'must-not-be-injected',
      } as TestBindings
    );

    const firstEnvironment = harness.calls[0]?.options.env ?? {};
    const secretMap = controlJson(
      harness.calls[0]!,
      'ACTIONS_COMPAT_SECRET_MAP'
    ) as Record<string, string>;
    const marker = Object.keys(secretMap)[0];
    expect(marker).toMatch(/^__ACTIONS_COMPAT_SECRET_[0-9a-f]{64}__$/);
    expect(marker).not.toBe('__ACTIONS_COMPAT_SECRET_0_API_TOKEN__');
    expect(secretMap).toEqual({ [marker!]: 'API_SECRET' });
    expect(harness.calls[0]?.options.secrets).toEqual(['API_SECRET']);
    expect(firstEnvironment).not.toHaveProperty('BASH_ENV');
    expect(childEnvironment(harness.calls[0]!)).toMatchObject({
      BASH_ENV: '/workspace/bootstrap-hook',
      API_SECRET: marker,
    });
    const wrapper = wrapperScript(harness.calls[0]!);
    expect(wrapper.indexOf('delete env[binding]')).toBeLessThan(
      wrapper.indexOf('if (encodedChildEnvironment)')
    );
    expect(originalScript(harness.calls[0]!)).toContain(marker);
    expect(originalScript(harness.calls[0]!)).not.toContain(secret);

    expect(childEnvironment(harness.calls[1]!)).toMatchObject({
      SAVED_SECRET: marker,
      COPIED_SECRET: marker,
    });
    expect(
      controlJson(harness.calls[1]!, 'ACTIONS_COMPAT_PATH_ENTRIES')
    ).toEqual([`/opt/${marker}/bin`]);
    expect(originalScript(harness.calls[1]!)).toContain(marker);

    expect(result.jobs[0]?.outputs).toEqual({});
    expect(result.jobs[0]?.warnings).toEqual([
      expect.objectContaining({
        code: 'JOB_OUTPUT_SECRET_SUPPRESSED',
        message:
          'Job outputs were not sent to dependent jobs because they contain masked values: token, masked.',
      }),
    ]);
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outputs: { token: '***', masked: '***', '***': 'safe-value' },
      stderr: 'stderr ***',
      summary: '*** ***',
      annotations: [
        expect.objectContaining({
          level: 'warning',
          title: '***',
          message: 'message ***',
        }),
      ],
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(marker);
    expect(serialized).not.toContain('secondary-secret');
  });

  it('does not rewrite literal workflow text that matches an unused short secret', async () => {
    const script = `# ${'a'.repeat(30_000)}\necho done`;
    const harness = createRunnerHarness();

    await runWorkflow(
      {
        name: 'Literal secret collision',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ run: script }],
          },
        },
      },
      harness.runner,
      { secrets: { UNUSED: 'SHORT_SECRET' } },
      { SHORT_SECRET: 'a' } as TestBindings
    );

    expect(harness.calls).toHaveLength(1);
    expect(originalScript(harness.calls[0]!)).toBe(script);
    expect(harness.calls[0]?.options.secrets).toBeUndefined();
  });

  it('redacts configured secrets before bounding public names and warnings', async () => {
    const secret = `private-${'Z'.repeat(5000)}-finish`;
    const prefix = 'x'.repeat(4090);
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: `${prefix}${secret}`,
        on: 'push',
        jobs: {
          test: {
            name: `${prefix}${secret}`,
            'runs-on': secret,
            steps: [{ name: `${prefix}${secret}`, run: 'echo ok' }],
          },
        },
      },
      harness.runner,
      { secrets: { TOKEN: 'API_SECRET' } },
      { API_SECRET: secret } as TestBindings
    );

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain('Z'.repeat(32));
    expect(result.workflow.name).toBe(`${prefix}***`);
    expect(result.jobs[0]?.name).toBe(`${prefix}***`);
    expect(result.jobs[0]?.steps[0]?.name).toBe(`${prefix}***`);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'RUNNER_OS_EMULATED',
          message: expect.stringContaining('***'),
        }),
      ])
    );
  });

  it('redacts the full union of overlapping secrets from public data', async () => {
    const overlappingValue = 'prefixABASECRETLONG';
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: overlappingValue,
        on: 'push',
        jobs: {
          test: {
            name: overlappingValue,
            'runs-on': 'ubuntu-latest',
            steps: [{ name: overlappingValue, run: 'echo ok' }],
          },
        },
      },
      harness.runner,
      {
        secrets: {
          FIRST: 'API_SECRET',
          SECOND: 'UNUSED_SECRET',
        },
      },
      {
        API_SECRET: 'prefixAB',
        UNUSED_SECRET: 'BASECRETLONG',
      } as TestBindings
    );

    expect(result.workflow.name).toBe('***');
    expect(result.jobs[0]?.name).toBe('***');
    expect(result.jobs[0]?.steps[0]?.name).toBe('***');
    expect(JSON.stringify(result)).not.toContain('ASECRETLONG');
  });

  it('evaluates secret-backed step environment in conditions without exposing it', async () => {
    const harness = createRunnerHarness();
    const result = await runWorkflow(
      {
        name: 'Secret conditions',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'equality',
                env: { FLAG: '${{ secrets.FLAG }}' },
                if: "${{ env.FLAG == 'true' }}",
                run: 'echo equality',
              },
              {
                id: 'json',
                env: { FLAG: '${{ secrets.FLAG }}' },
                if: '${{ fromJSON(env.FLAG) }}',
                run: 'echo json',
              },
            ],
          },
        },
      },
      harness.runner,
      { secrets: { FLAG: 'API_SECRET' } },
      { API_SECRET: 'true' } as TestBindings
    );

    expect(harness.calls.map(originalScript)).toEqual([
      'echo equality',
      'echo json',
    ]);
    expect(result.jobs[0]?.steps.map((step) => step.conclusion)).toEqual([
      'success',
      'success',
    ]);
  });

  it('keeps Linux environment names case-sensitive in step expressions', async () => {
    const harness = createRunnerHarness();

    await runWorkflow(
      {
        name: 'Case-sensitive environment',
        on: 'push',
        env: { FOO: 'upper', foo: 'lower' },
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                run: 'echo "${{ env.FOO }}:${{ env.foo }}"',
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(originalScript(harness.calls[0]!)).toBe('echo "upper:lower"');
  });

  it('sanitizes expression errors raised while secrets are in scope', async () => {
    const secret = 'super-secret-not-json';
    const harness = createRunnerHarness();
    let caught: unknown;

    try {
      await runWorkflow(
        {
          name: 'Protected expression failure',
          on: 'push',
          jobs: {
            test: {
              if: '${{ fromJSON(secrets.BROKEN) }}',
              'runs-on': 'ubuntu-latest',
              steps: [{ run: 'true' }],
            },
          },
        },
        harness.runner,
        { secrets: { BROKEN: 'API_SECRET' } },
        { API_SECRET: secret } as TestBindings
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GitHubWorkflowValidationError);
    const validation = caught as GitHubWorkflowValidationError;
    expect(validation.message).toContain('Expression evaluation failed:');
    expect(validation.message).toContain(
      'Details were omitted because protected values were in scope.'
    );
    expect(validation.context).toMatchObject({
      job: 'test',
      feature: 'jobs.test.if',
    });
    expect(validation.phase).toBe('plan');
    expect(validation.issues[0]).toMatchObject({ job: 'test' });
    expect(validation).not.toHaveProperty('cause');
    expect(
      `${validation.message}\n${JSON.stringify(validation)}`
    ).not.toContain(secret);
    expect(harness.calls).toHaveLength(0);
  });

  it('omits expression diagnostics whenever protected values are in scope', async () => {
    const harness = createRunnerHarness();
    let caught: unknown;

    try {
      await runWorkflow(
        {
          name: 'Unrelated protected expression failure',
          on: 'push',
          jobs: {
            test: {
              if: "${{ fromJSON('not-json') }}",
              'runs-on': 'ubuntu-latest',
              steps: [{ run: 'true' }],
            },
          },
        },
        harness.runner,
        { secrets: { UNUSED: 'API_SECRET' } },
        { API_SECRET: 'unrelated-secret-value' } as TestBindings
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(GitHubWorkflowValidationError);
    expect((caught as GitHubWorkflowValidationError).message).toContain(
      'Details were omitted because protected values were in scope.'
    );
    expect(`${caught}`).not.toContain('unrelated-secret-value');
  });

  it('treats step display-name expressions as best effort', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Best effort display name',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'named',
                name: "${{ fromJSON('not-json') }}",
                run: 'echo ok',
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      conclusion: 'success',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'STEP_NAME_EVALUATION_FAILED' }),
      ]),
    });
    expect(originalScript(harness.calls[0]!)).toBe('echo ok');
  });

  it('applies continue-on-error to step preparation expressions', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Continued preparation failure',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'invalid',
                run: "echo ${{ fromJSON('not-json') }}",
                'continue-on-error': true,
              },
              { id: 'next', run: 'echo next' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'STEP_EXECUTION_ERROR' }),
      ]),
    });
    expect(result.jobs[0]?.conclusion).toBe('success');
    expect(harness.calls).toHaveLength(1);
    expect(originalScript(harness.calls[0]!)).toBe('echo next');
  });

  it.each([
    [
      'env',
      {
        env: { BROKEN: "${{ fromJSON('not-json') }}" },
        run: 'echo should-not-run',
      },
    ],
    [
      'if',
      {
        if: "${{ fromJSON('not-json') }}",
        run: 'echo should-not-run',
      },
    ],
  ] satisfies Array<[string, Record<string, unknown>]>)(
    'retains failed %s evaluation and runs always cleanup',
    async (_feature, invalidStep) => {
      const harness = createRunnerHarness();

      const result = await runWorkflow(
        {
          name: 'Failed pre-step evaluation',
          on: 'push',
          jobs: {
            test: {
              'runs-on': 'ubuntu-latest',
              steps: [
                {
                  id: 'invalid',
                  ...invalidStep,
                  'continue-on-error': true,
                },
                { id: 'cleanup', if: '${{ always() }}', run: 'echo cleanup' },
              ],
            },
          },
        },
        harness.runner
      );

      expect(result.jobs[0]).toMatchObject({
        conclusion: 'failure',
        steps: [
          {
            id: 'invalid',
            outcome: 'failure',
            conclusion: 'failure',
            warnings: expect.arrayContaining([
              expect.objectContaining({
                code: 'STEP_EXECUTION_ERROR',
                message: expect.stringContaining(
                  'Expression evaluation failed'
                ),
              }),
            ]),
          },
          { id: 'cleanup', conclusion: 'success' },
        ],
      });
      expect(harness.calls).toHaveLength(1);
      expect(originalScript(harness.calls[0]!)).toBe('echo cleanup');
    }
  );

  it('keeps the original failure when continue-on-error cannot be evaluated', async () => {
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith(':failed') ? { exitCode: 7 } : {}
    );

    const result = await runWorkflow(
      {
        name: 'Invalid continuation expression',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'failed',
                run: 'exit 7',
                'continue-on-error': "${{ fromJSON('not-json') }}",
              },
              { id: 'cleanup', if: '${{ always() }}', run: 'echo cleanup' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]).toMatchObject({
      conclusion: 'failure',
      steps: [
        {
          id: 'failed',
          outcome: 'failure',
          conclusion: 'failure',
          exitCode: 7,
          warnings: expect.arrayContaining([
            expect.objectContaining({
              code: 'STEP_CONTINUE_ON_ERROR_INVALID',
            }),
          ]),
        },
        { id: 'cleanup', conclusion: 'success' },
      ],
    });
    expect(harness.calls).toHaveLength(2);
  });

  it('falls back to the job timeout when a step timeout expression fails', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Invalid step timeout',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'timeout',
                run: 'echo ok',
                'timeout-minutes': "${{ fromJSON('not-json') }}",
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      conclusion: 'success',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'STEP_TIMEOUT_INVALID' }),
      ]),
    });
    expect(originalScript(harness.calls[0]!)).toBe('echo ok');
  });

  it('blocks protected workflow env before conditions are evaluated', async () => {
    const harness = createRunnerHarness();
    const result = await runWorkflow(
      {
        name: 'Protected expression environment',
        on: 'push',
        env: { GITHUB_SHA: 'fake-sha' },
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'guarded',
                if: "${{ env.GITHUB_SHA == 'fake-sha' }}",
                run: 'echo should-not-run',
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(0);
    expect(result.jobs[0]?.steps[0]?.conclusion).toBe('skipped');
    expect(result.jobs[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'JOB_ENV_BLOCKED',
          message: expect.stringContaining('GITHUB_SHA'),
        }),
      ])
    );
  });

  it('resolves secret-backed working directories only inside the child launcher', async () => {
    const harness = createRunnerHarness();
    await runWorkflow(
      {
        name: 'Protected working directory',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'cwd',
                run: 'pwd',
                'working-directory': '${{ secrets.DIRECTORY }}',
              },
            ],
          },
        },
      },
      harness.runner,
      { secrets: { DIRECTORY: 'API_SECRET' } },
      { API_SECRET: 'packages/example' } as TestBindings
    );

    const secretMap = controlJson(
      harness.calls[0]!,
      'ACTIONS_COMPAT_SECRET_MAP'
    ) as Record<string, string>;
    const marker = Object.keys(secretMap)[0];
    expect(harness.calls[0]?.options.cwd).toBe('.');
    expect(selectedCwd(harness.calls[0]!)).toBe(marker);
    expect(harness.calls[0]?.options.secrets).toEqual(['API_SECRET']);
    expect(JSON.stringify(harness.calls[0])).not.toContain('packages/example');
  });

  it('does not authorize a predictable secret marker written by the workflow', async () => {
    const harness = createRunnerHarness();
    await runWorkflow(
      {
        name: 'Marker forgery',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'forge',
                run: 'echo __ACTIONS_COMPAT_SECRET_0_API_TOKEN__',
              },
            ],
          },
        },
      },
      harness.runner,
      { secrets: { API_TOKEN: 'API_SECRET' } },
      { API_SECRET: 'unreferenced-secret' } as TestBindings
    );

    expect(harness.calls[0]?.options.secrets).toBeUndefined();
    expect(
      optionalTransportValue(harness.calls[0]!, 'ACTIONS_COMPAT_SECRET_MAP')
    ).toBeUndefined();
  });

  it('rejects secret bindings that collide with runner controls', async () => {
    const harness = createRunnerHarness();

    await expect(
      runWorkflow(
        {
          name: 'Binding collision',
          on: 'push',
          jobs: {
            test: {
              'runs-on': 'ubuntu-latest',
              steps: [{ run: 'true' }],
            },
          },
        },
        harness.runner,
        { secrets: { API_TOKEN: 'NODE_OPTIONS' } },
        { NODE_OPTIONS: '--require=/workspace/hook.cjs' } as TestBindings
      )
    ).rejects.toMatchObject({
      code: 'INVALID_OPTION',
      phase: 'configure',
      option: 'secrets.API_TOKEN',
      message:
        'Invalid actions-compat option secrets.API_TOKEN: NODE_OPTIONS conflicts with a protected runner environment variable',
    });
    expect(harness.calls).toHaveLength(0);
  });

  it('applies masks found before the retained log tail', async () => {
    const masked = 'masked-outside-tail';
    const harness = createRunnerHarness(() => ({
      stdout: `::add-mask::${masked}\n${'x'.repeat(2048)}\n${masked}`,
      stderr: masked,
    }));

    const result = await runWorkflow(
      {
        name: 'Full stream masks',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'masked', run: 'echo masked' }],
          },
        },
      },
      harness.runner,
      { maxLogBytes: 1024 }
    );

    expect(JSON.stringify(result)).not.toContain(masked);
    expect(result.jobs[0]?.steps[0]?.stdout).toContain('***');
    expect(result.jobs[0]?.steps[0]?.stderr).toBe('***');
  });

  it('fails closed when mask registration limits are exceeded', async () => {
    const values = Array.from(
      { length: 257 },
      (_, index) => `runtime-mask-${index.toString().padStart(4, '0')}`
    );
    const unregistered = values[256]!;
    const logged: unknown[] = [];
    const harness = createRunnerHarness((call) => {
      if (originalScript(call) === 'echo overflow') {
        return {
          stdout: [
            ...values.map((value) => `::add-mask::${value}`),
            unregistered,
          ].join('\n'),
          stderr: unregistered,
          outputs: { leaked: unregistered },
          summary: unregistered,
        };
      }
      return {
        stdout: unregistered,
        stderr: unregistered,
        outputs: { leaked: unregistered },
        summary: unregistered,
      };
    });

    const result = await runWorkflow(
      {
        name: 'Mask overflow',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'overflow', run: 'echo overflow' },
              { id: 'after', if: 'always()', run: 'echo after' },
            ],
          },
        },
      },
      harness.runner,
      {
        logger: {
          warn: (warning) => {
            logged.push(warning);
          },
        },
      }
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'failure',
      stdout: '',
      stderr: '',
      outputs: {},
      summary: '',
      annotations: [],
    });
    expect(result.jobs[0]?.steps[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'MASK_LIMIT_EXCEEDED' }),
      ])
    );
    expect(result.jobs[0]?.steps[1]).toMatchObject({
      stdout: '',
      stderr: '',
      outputs: {},
      summary: '',
      annotations: [],
    });
    expect(result.jobs[0]?.conclusion).toBe('failure');
    expect(JSON.stringify({ result, logged })).not.toContain(unregistered);
  });

  it('fails closed for invalid stop-command tokens', async () => {
    const harness = createRunnerHarness(() => ({
      stdout: '::stop-commands::add-mask\nunsafe output',
    }));

    const result = await runWorkflow(
      {
        name: 'Invalid stop token',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'invalid', run: 'echo invalid' }],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      stdout: '',
      stderr: '',
    });
    expect(result.jobs[0]?.steps[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'STOP_COMMAND_TOKEN_INVALID' }),
      ])
    );
    expect(JSON.stringify(result)).not.toContain('unsafe output');
  });

  it('blocks later sandbox runners after a dynamic mask is registered', async () => {
    const masked = 'dynamic-token';
    let call = 0;
    const harness = createRunnerHarness(() => {
      call += 1;
      return call === 1
        ? { stdout: '::add-mask::***', registeredMasks: true }
        : { stdout: masked, stderr: masked, outputs: { leaked: masked } };
    });

    const result = await runWorkflow(
      {
        name: 'Dynamic masks',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'mask', run: 'register mask' },
              {
                id: 'after',
                run: 'print masked value',
                'continue-on-error': true,
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(1);
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'success',
      stdout: '',
      stderr: '',
      outputs: {},
    });
    expect(result.jobs[0]?.steps[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DYNAMIC_MASK_DATA_BLOCKED' }),
      ])
    );
    expect(result.jobs[0]?.steps[1]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      stdout: '',
      stderr: '',
      outputs: {},
    });
    expect(result.jobs[0]?.steps[1]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DYNAMIC_MASK_RUNNER_BLOCKED' }),
      ])
    );
    expect(JSON.stringify(result)).not.toContain(masked);
  });

  it('does not expose dynamically masked values through later expression errors', async () => {
    const masked = 'dynamic-expression-token';
    const metadata = encode(
      [
        'name: Masked output action',
        'outputs:',
        '  parsed:',
        '    value: ${{ fromJSON(steps.seed.outputs.payload) }}',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - id: seed',
        '      run: echo seed',
        '      shell: bash',
      ].join('\n')
    );
    let command = 0;
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith('-metadata')) {
        return { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` };
      }
      command += 1;
      return command === 1
        ? { registeredMasks: true, outputs: { payload: masked } }
        : {};
    });

    const result = await runWorkflow(
      {
        name: 'Dynamic mask expression errors',
        on: 'push',
        jobs: {
          test: {
            name: "${{ fromJSON(steps.mask.outputs.payload || 'null') || 'fallback' }}",
            'runs-on': 'ubuntu-latest',
            'continue-on-error': '${{ fromJSON(steps.mask.outputs.payload) }}',
            outputs: {
              parsed: '${{ fromJSON(steps.mask.outputs.payload) }}',
            },
            steps: [
              { id: 'mask', run: 'register mask' },
              { id: 'emit', run: 'emit value' },
              {
                id: 'condition',
                if: '${{ always() && fromJSON(steps.mask.outputs.payload) }}',
                run: 'should not run',
              },
              {
                id: 'action',
                if: '${{ always() }}',
                uses: './action',
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(1);
    expect(result.jobs[0]?.steps[2]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'STEP_EXECUTION_ERROR',
          step: 'condition',
        }),
      ])
    );
    expect(result.jobs[0]?.steps[3]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'DYNAMIC_MASK_RUNNER_BLOCKED',
          step: 'action',
        }),
      ])
    );
    expect(result.jobs[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'JOB_OUTPUT_EVALUATION_FAILED',
          feature: 'job.outputs',
        }),
        expect.objectContaining({
          code: 'JOB_CONTINUE_ON_ERROR_INVALID',
        }),
        expect.objectContaining({
          code: 'JOB_NAME_EVALUATION_FAILED',
        }),
      ])
    );
    expect(result.jobs[0]?.name).toBe('fallback');
    expect(JSON.stringify(result)).not.toContain(masked);
  });

  it('does not load local action metadata after a dynamic mask', async () => {
    const masked = 'dynamic-action-runtime';
    const metadata = encode(
      ['name: Masked runtime', 'runs:', `  using: ${masked}`].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : { registeredMasks: true }
    );

    const result = await runWorkflow(
      {
        name: 'Dynamic action runtime',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'mask', run: 'register mask' },
              { id: 'action', uses: './action' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[1]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'DYNAMIC_MASK_RUNNER_BLOCKED',
          message:
            'The step requires a new Sandbox runner, but a prior dynamic mask cannot be transferred safely between runners.',
        }),
      ])
    );
    expect(harness.calls).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(masked);
  });

  it('keeps paths-filter outputs internal after public data is blocked', async () => {
    const masked = 'dynamicfiltertoken';
    const harness = createRunnerHarness((call) => {
      if (call.options.name === 'actions-compat:changed-paths') {
        return {
          rawLogs: {
            stdout: `${CHANGED_PATHS_MARKER}ok:${encode('src/index.ts\0')}\n`,
          },
        };
      }
      if (call.options.name.endsWith(':mask')) {
        return { registeredMasks: true };
      }
      return {};
    });

    const result = await runWorkflow(
      {
        name: 'Masked paths-filter outputs',
        on: { push: { paths: ['**'] } },
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'mask', run: 'register mask' },
              {
                id: 'filter',
                uses: 'dorny/paths-filter@v3',
                with: {
                  filters: `${masked}:\n  - '**'`,
                },
              },
              {
                id: 'consume',
                if: `\${{ steps.filter.outputs.${masked} == 'true' }}`,
                uses: 'example/worker-only@v1',
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(2);
    expect(result.jobs[0]?.steps[1]?.outputs).toEqual({});
    expect(result.jobs[0]?.steps[2]).toMatchObject({ outcome: 'success' });
    expect(result.jobs[0]?.steps[2]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'REMOTE_ACTION_UNSUPPORTED' }),
      ])
    );
    expect(JSON.stringify(result)).not.toContain(masked);
  });

  it('blocks an on-demand changed-path runner after a dynamic mask', async () => {
    const harness = createRunnerHarness(() => ({ registeredMasks: true }));

    const result = await runWorkflow(
      {
        name: 'Masked lazy paths filter',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              { id: 'mask', run: 'register mask' },
              {
                id: 'filter',
                uses: 'dorny/paths-filter@v3',
                with: { filters: "source:\n  - 'src/**'" },
              },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(1);
    expect(result.jobs[0]?.steps[1]).toMatchObject({
      outcome: 'failure',
      conclusion: 'failure',
      outputs: {},
    });
    expect(result.jobs[0]?.steps[1]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DYNAMIC_MASK_RUNNER_BLOCKED' }),
      ])
    );
  });

  it('suppresses later public data when a dynamically masked stream overflows', async () => {
    const masked = 'dynamic-overflow-token';
    let call = 0;
    const harness = createRunnerHarness(() => {
      call += 1;
      return call === 1
        ? { registeredMasks: true, truncatedLogs: ['STDOUT'] }
        : { stdout: masked, stderr: masked, outputs: { leaked: masked } };
    });

    const result = await runWorkflow(
      {
        name: 'Dynamic mask overflow',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'mask',
                run: 'register mask and overflow',
                'continue-on-error': true,
              },
              { id: 'after', run: 'print masked value' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(1);
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      stdout: '',
      stderr: '',
      outputs: {},
    });
    expect(result.jobs[0]?.steps[1]).toMatchObject({
      outcome: 'failure',
      stdout: '',
      stderr: '',
      outputs: {},
    });
    expect(result.jobs[0]?.steps[1]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'DYNAMIC_MASK_RUNNER_BLOCKED' }),
      ])
    );
    expect(JSON.stringify(result)).not.toContain(masked);
  });

  it('loads a composite action from the repository root', async () => {
    const metadata = encode(
      ['name: Root action', 'runs:', '  using: composite', '  steps: []'].join(
        '\n'
      )
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Root action',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'root', uses: './' }],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls[0]?.options.env?.ACTIONS_COMPAT_ACTION_PATH).toBe('.');
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'success',
      exitCode: 0,
    });
  });

  it('fails closed for concurrent syntax inside local action metadata', async () => {
    const metadata = encode(
      [
        'name: Concurrent action',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - parallel:',
        '        - run: exit 1',
      ].join('\n')
    );
    const harness = createRunnerHarness(() => ({
      stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}`,
    }));

    const result = await runWorkflow(
      {
        name: 'Concurrent local action',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ uses: './action' }],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'failure',
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'LOCAL_ACTION_METADATA_INVALID',
          message: expect.stringContaining(
            'uses unsupported background, wait, cancel, or parallel'
          ),
        }),
      ]),
    });
    expect(harness.calls).toHaveLength(1);
  });

  it('honors continue-on-error for missing local action metadata', async () => {
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}missing:` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Continued missing local action',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'local',
                uses: './action',
                'continue-on-error': true,
              },
              { id: 'next', run: 'echo next' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]).toMatchObject({
      conclusion: 'success',
      steps: [
        {
          id: 'local',
          outcome: 'failure',
          conclusion: 'success',
          warnings: expect.arrayContaining([
            expect.objectContaining({
              code: 'LOCAL_ACTION_METADATA_INVALID',
            }),
          ]),
        },
        { id: 'next', conclusion: 'success' },
      ],
    });
    expect(originalScript(harness.calls[1]!)).toBe('echo next');
    expect(harness.calls).toHaveLength(2);
  });

  it('honors continue-on-error for invalid local action paths', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Invalid local action path',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'local',
                uses: './../outside',
                'continue-on-error': true,
              },
              { id: 'next', run: 'echo next' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]).toMatchObject({
      conclusion: 'success',
      steps: [
        {
          id: 'local',
          outcome: 'failure',
          conclusion: 'success',
          warnings: expect.arrayContaining([
            expect.objectContaining({ code: 'LOCAL_ACTION_METADATA_INVALID' }),
          ]),
        },
        { id: 'next', conclusion: 'success' },
      ],
    });
    expect(harness.calls).toHaveLength(1);
    expect(originalScript(harness.calls[0]!)).toBe('echo next');
  });

  it('honors continue-on-error when the local action metadata runner rejects', async () => {
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith('-metadata')) {
        throw new Error('provider detail');
      }
      return {};
    });

    const result = await runWorkflow(
      {
        name: 'Local action provider failure',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'local',
                uses: './action',
                'continue-on-error': true,
              },
              { id: 'next', run: 'echo next' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'LOCAL_ACTION_METADATA_INVALID',
          message: 'Could not load local action action.',
        }),
      ]),
    });
    expect(result.jobs[0]?.conclusion).toBe('success');
    expect(originalScript(harness.calls[1]!)).toBe('echo next');
  });

  it('honors continue-on-error for an invalid working directory', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Invalid working directory',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'invalid',
                run: 'echo invalid',
                'working-directory': 'invalid\0directory',
                'continue-on-error': true,
              },
              { id: 'next', run: 'echo next' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      warnings: expect.arrayContaining([
        expect.objectContaining({
          code: 'STEP_WORKING_DIRECTORY_INVALID',
        }),
      ]),
    });
    expect(result.jobs[0]?.conclusion).toBe('success');
    expect(harness.calls).toHaveLength(1);
    expect(originalScript(harness.calls[0]!)).toBe('echo next');
  });

  it('releases runner reservations when command validation fails', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Invalid command reservations',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              ...Array.from({ length: 11 }, (_, index) => ({
                id: `invalid-${index}`,
                run: 'echo invalid',
                'working-directory': 'invalid\0directory',
                'continue-on-error': true,
              })),
              { id: 'next', run: 'echo next' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.conclusion).toBe('success');
    expect(harness.calls).toHaveLength(1);
    expect(originalScript(harness.calls[0]!)).toBe('echo next');
  });

  it('honors continue-on-error for invalid checkout inputs', async () => {
    const harness = createRunnerHarness();

    const result = await runWorkflow(
      {
        name: 'Invalid checkout path',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [
              {
                id: 'checkout',
                uses: 'actions/checkout@v4',
                with: { path: '../outside' },
                'continue-on-error': true,
              },
              { id: 'next', run: 'echo next' },
            ],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'success',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'STEP_ACTION_SETUP_INVALID' }),
      ]),
    });
    expect(result.jobs[0]?.conclusion).toBe('success');
    expect(harness.calls).toHaveLength(1);
    expect(originalScript(harness.calls[0]!)).toBe('echo next');
  });

  it('reports a successful composite exit code after a continued nested failure', async () => {
    const metadata = encode(
      [
        'name: Continued action',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - run: exit 7',
        '      shell: bash',
        '      continue-on-error: true',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : { exitCode: 7 }
    );

    const result = await runWorkflow(
      {
        name: 'Continued composite',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'action', uses: './action' }],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'success',
      conclusion: 'success',
      exitCode: 0,
    });
  });

  it('exposes the current composite action status to recovery steps', async () => {
    const metadata = encode(
      [
        'name: Recovering action',
        'outputs:',
        '  recovered:',
        '    value: ${{ steps.recover.outputs.recovered }}',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - id: fail',
        '      run: exit 7',
        '      shell: bash',
        '    - id: recover',
        "      if: ${{ always() && github.action_status == 'failure' && job.status == 'success' }}",
        '      run: echo recovered',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith('-metadata')) {
        return { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` };
      }
      if (call.options.name.endsWith(':action-fail')) {
        return { exitCode: 7 };
      }
      return { outputs: { recovered: 'yes' } };
    });

    const result = await runWorkflow(
      {
        name: 'Composite recovery',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'action', uses: './action' }],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(3);
    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      outputs: { recovered: 'yes' },
    });
  });

  it('does not inherit caller run defaults inside a composite action', async () => {
    const metadata = encode(
      [
        'name: Isolated defaults',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - id: pipeline',
        '      run: false | true',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    const result = await runWorkflow(
      {
        name: 'Composite defaults',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            defaults: {
              run: { shell: 'bash', 'working-directory': 'subdirectory' },
            },
            steps: [{ id: 'action', uses: './action' }],
          },
        },
      },
      harness.runner
    );

    expect(selectedShell(harness.calls[1]!)).toBe('');
    expect(selectedCwd(harness.calls[1]!)).toBe('.');
    expect(result.jobs[0]?.steps[0]).toMatchObject({ outcome: 'success' });
  });

  it('allows composite steps to use an absolute action working directory', async () => {
    const metadata = encode(
      [
        'name: Action path',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - run: pwd',
        '      working-directory: ${{ github.action_path }}',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : {}
    );

    await runWorkflow(
      {
        name: 'Absolute action path',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'action', uses: './action' }],
          },
        },
      },
      harness.runner
    );

    expect(selectedCwd(harness.calls[1]!)).toBe('/workspace/action');
  });

  it('applies an outer composite timeout across nested commands', async () => {
    const metadata = encode(
      [
        'name: Timed action',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - id: first',
        '      run: echo first',
        '    - id: second',
        '      run: echo second',
      ].join('\n')
    );
    let now = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith('-metadata')) {
        return { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` };
      }
      if (call.options.name.endsWith(':action-first')) {
        now = 30_000;
      }
      return {};
    });

    try {
      await runWorkflow(
        {
          name: 'Composite timeout',
          on: 'push',
          jobs: {
            test: {
              'runs-on': 'ubuntu-latest',
              steps: [
                {
                  id: 'action',
                  uses: './action',
                  'timeout-minutes': 1,
                },
              ],
            },
          },
        },
        harness.runner
      );
    } finally {
      nowSpy.mockRestore();
    }

    expect(
      harness.calls[1]?.options.config?.commandTimeoutMs
    ).toBeLessThanOrEqual(60_000);
    expect(
      harness.calls[2]?.options.config?.commandTimeoutMs
    ).toBeLessThanOrEqual(30_000);
  });

  it('does not let nested continue-on-error swallow a composite timeout', async () => {
    const metadata = encode(
      [
        'name: Timed continuation',
        'runs:',
        '  using: composite',
        '  steps:',
        '    - id: timed',
        '      run: sleep 60',
        '      continue-on-error: true',
      ].join('\n')
    );
    let now = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const harness = createRunnerHarness((call) => {
      if (call.options.name.endsWith('-metadata')) {
        return { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` };
      }
      now = 60_000;
      return { exitCode: 1 };
    });

    let result;
    try {
      result = await runWorkflow(
        {
          name: 'Composite timeout continuation',
          on: 'push',
          jobs: {
            test: {
              'runs-on': 'ubuntu-latest',
              steps: [
                {
                  id: 'action',
                  uses: './action',
                  'timeout-minutes': 1,
                },
              ],
            },
          },
        },
        harness.runner
      );
    } finally {
      nowSpy.mockRestore();
    }

    expect(result?.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'failure',
      warnings: expect.arrayContaining([
        expect.objectContaining({ code: 'STEP_TIMEOUT_EXCEEDED' }),
      ]),
    });
  });

  it('fails local action output amplification atomically', async () => {
    const outputs = Array.from(
      { length: 20 },
      (_, index) =>
        `  value_${index}:\n    value: \${{ steps.seed.outputs.payload }}`
    );
    const metadata = encode(
      [
        'name: Output amplification',
        'outputs:',
        ...outputs,
        'runs:',
        '  using: composite',
        '  steps:',
        '    - id: seed',
        '      run: echo seed',
        '      shell: bash',
      ].join('\n')
    );
    const harness = createRunnerHarness((call) =>
      call.options.name.endsWith('-metadata')
        ? { stdout: `${LOCAL_ACTION_MARKER}ok:${metadata}` }
        : { outputs: { payload: 'x'.repeat(120 * 1024) } }
    );

    const result = await runWorkflow(
      {
        name: 'Bounded local outputs',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'action', uses: './action' }],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]).toMatchObject({
      outcome: 'failure',
      conclusion: 'failure',
      outputs: {},
    });
    expect(result.jobs[0]?.steps[0]?.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'LOCAL_ACTION_OUTPUT_LIMIT_EXCEEDED',
        }),
      ])
    );
  });

  it('compacts matrix results as they are produced and bounds the final payload', async () => {
    const harness = createRunnerHarness();
    const result = await runWorkflow(
      {
        name: 'Bounded matrix results',
        on: 'push',
        jobs: {
          matrix: {
            'runs-on': 'ubuntu-latest',
            strategy: {
              matrix: {
                blob: ['x'.repeat(900_000)],
                index: Array.from({ length: 256 }, (_, index) => index),
              },
            },
            steps: [],
          },
        },
      },
      harness.runner
    );

    expect(harness.calls).toHaveLength(0);
    expect(result.jobs).toHaveLength(256);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      16 * 1024 * 1024
    );
    expect(result.jobs.every((job) => job.matrix === undefined)).toBe(true);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'MATRIX_METADATA_TRUNCATED' }),
      ])
    );
  });

  it('bounds long job identifiers before matrix results are retained', async () => {
    const jobId = 'a'.repeat(850_000);
    const harness = createRunnerHarness();
    const result = await runWorkflow(
      {
        name: 'Bounded matrix identifiers',
        on: 'push',
        jobs: {
          [jobId]: {
            'runs-on': 'ubuntu-latest',
            strategy: {
              matrix: {
                index: Array.from({ length: 256 }, (_, index) => index),
              },
            },
            steps: [],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs).toHaveLength(256);
    expect(result.jobs.every((job) => job.id.length < 600)).toBe(true);
    expect(result.jobs.every((job) => job.baseId.length <= 512)).toBe(true);
    expect(result.warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'JOB_IDENTIFIER_TRUNCATED' }),
      ])
    );
  });

  it('bounds a trigger-skipped result before returning it', async () => {
    const harness = createRunnerHarness();
    const result = await runWorkflow(
      {
        name: 'x'.repeat(17 * 1024 * 1024),
        on: { push: { branches: ['main'] } },
        jobs: {
          skipped: {
            'runs-on': 'ubuntu-latest',
            steps: [],
          },
        },
      },
      harness.runner
    );

    expect(result.conclusion).toBe('skipped');
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
      16 * 1024 * 1024
    );
    expect(result.warnings).toEqual([
      expect.objectContaining({ code: 'WORKFLOW_TRIGGER_SKIPPED' }),
    ]);
  });

  it('returns annotations parsed from stderr', async () => {
    const harness = createRunnerHarness(() => ({
      stderr: '::warning file=stderr.ts,line=7::stderr annotation',
    }));

    const result = await runWorkflow(
      {
        name: 'Stderr annotations',
        on: 'push',
        jobs: {
          test: {
            'runs-on': 'ubuntu-latest',
            steps: [{ id: 'annotate', run: 'echo annotate' }],
          },
        },
      },
      harness.runner
    );

    expect(result.jobs[0]?.steps[0]?.annotations).toEqual([
      expect.objectContaining({
        level: 'warning',
        message: 'stderr annotation',
        file: 'stderr.ts',
        line: 7,
      }),
    ]);
  });
});
