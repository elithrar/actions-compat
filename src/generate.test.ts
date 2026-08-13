import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';
import { describe, expect, it, vi } from 'vitest';
import { reviewGitHubWorkflow } from './compatibility';
import { ActionsCompatConfigurationError } from './errors';
import * as generatorApi from './generate';
import { generateWorkflow } from './generate';
import { parseGitHubWorkflow } from './parse';
import type { ParsedGitHubWorkflow } from './types';

vi.mock('@actions/workflow-parser', () => ({
  parseWorkflow: () => ({
    context: { errors: { getErrors: () => [] } },
    value: {},
  }),
}));

const source = `
name: Generated workflow
on:
  push:
    branches: main
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test
`;

describe('generateWorkflow', () => {
  it('emits an explicit native CIWorkflow from source or parsed input', () => {
    const path = '.github/workflows/generated.yml';
    const parsed = parseGitHubWorkflow(source, path);
    const fromSource = generateWorkflow(
      { source, path },
      { exportName: 'generatedWorkflow' }
    );
    const fromParsed = generateWorkflow(
      { parsed },
      { exportName: 'generatedWorkflow' }
    );

    expect(fromSource).toEqual(fromParsed);
    expect(fromSource.definition.workflow.on).toEqual({
      push: { branches: ['main'] },
    });
    expect(fromSource.code).toContain(
      '  CIWorkflow,\n  type CiContext,\n  type CiParams,\n  type CloudflareArtifacts,'
    );
    expect(fromSource.code).toContain(
      "export { CiSandbox } from 'actions-compat/worker';"
    );
    expect(fromSource.code).not.toContain("from '@cloudflare/ci'");
    expect(fromSource.code).toContain(
      'export class generatedWorkflow extends CIWorkflow<CloudflareArtifacts>'
    );
    expect(fromSource.code).toContain("fetch: () => new Response('Not Found'");
    expect(fromSource.code).toContain('protected async pipeline(');
    expect(fromSource.code).toContain('await ci.runner({');
    expect(fromSource.code).toContain('pnpm test');
    expect(fromSource.code).not.toContain('ParsedGitHubWorkflow');
    expect(fromSource.code).not.toContain('defineGitHubWorkflow');
    expect(fromSource.code.endsWith('\n')).toBe(true);
    expectValidTypescript(fromSource.code);
  });

  it('quotes hostile values without injecting TypeScript declarations', () => {
    const hostile = '";\nexport const injected = true;\n//';
    const parsed: ParsedGitHubWorkflow = {
      path: '.github/workflows/hostile.yml',
      workflow: {
        name: hostile,
        on: 'push',
        env: { HOSTILE: hostile },
        jobs: {
          build: {
            'runs-on': 'ubuntu-latest',
            steps: [{ name: hostile, run: `printf '%s' ${hostile}` }],
          },
        },
      },
      warnings: [],
    };

    const generated = generateWorkflow({ parsed });

    expect(generated.code).toContain(JSON.stringify(hostile));
    expect(generated.code).not.toContain('\nexport const injected = true;\n');
    expectValidTypescript(generated.code);
  });

  it('converts YAML environment scalars to runner environment strings', () => {
    const generated = generateWorkflow(`
on: push
env:
  NAN: .nan
  POSITIVE: .inf
  NEGATIVE: -.inf
  NEGATIVE_ZERO: -0
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - run: printenv NAN POSITIVE NEGATIVE NEGATIVE_ZERO
`);

    expect(generated.code).toContain('"NAN": "NaN"');
    expect(generated.code).toContain('"POSITIVE": "Infinity"');
    expect(generated.code).toContain('"NEGATIVE": "-Infinity"');
    expect(generated.code).toContain('"NEGATIVE_ZERO": "0"');
    expectValidTypescript(generated.code);
  });

  it.each([
    ['function', () => undefined],
    ['date', new Date(0)],
  ])(
    'rejects programmatic %s values with a configuration error',
    (_name, value) => {
      const parsed = parseGitHubWorkflow(source);
      parsed.workflow.extension = value;

      expect(() => generateWorkflow({ parsed })).toThrow(
        expect.objectContaining({
          code: 'INVALID_OPTION',
          phase: 'configure',
          option: 'workflow',
        })
      );
    }
  );

  it('rejects circular programmatic definitions with a configuration error', () => {
    const parsed = parseGitHubWorkflow(source);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    parsed.workflow.extension = circular;

    expect(() => generateWorkflow({ parsed })).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        phase: 'configure',
        option: 'workflow',
      })
    );
  });

  it('expands valid YAML aliases into the generated definition', () => {
    const generated = generateWorkflow(`
on: push
env: &shared
  NODE_ENV: test
jobs:
  build:
    runs-on: ubuntu-latest
    env: *shared
`);

    expect(generated.definition.workflow.env).toEqual({ NODE_ENV: 'test' });
    expect(generated.definition.workflow.jobs.build?.env).toEqual({
      NODE_ENV: 'test',
    });
    expect(generated.report.status).toBe('compatible');
    expectValidTypescript(generated.code);
  });

  it('rejects deeply nested programmatic definitions before serialization', () => {
    const parsed = parseGitHubWorkflow(source);
    let nested: Record<string, unknown> = {};
    parsed.workflow.extension = nested;
    for (let depth = 0; depth < 101; depth += 1) {
      const child: Record<string, unknown> = {};
      nested.child = child;
      nested = child;
    }

    expect(() => generateWorkflow({ parsed })).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'workflow',
      })
    );
  });

  it('rejects sparse and extended programmatic arrays contextually', () => {
    for (const extension of [
      new Array(1),
      Object.assign([], { extra: () => undefined }),
    ]) {
      const parsed = parseGitHubWorkflow(source);
      parsed.workflow.extension = extension;

      for (const inspect of [reviewGitHubWorkflow, generateWorkflow]) {
        expect(() => inspect({ parsed })).toThrow(
          expect.objectContaining({
            code: 'INVALID_OPTION',
            phase: 'configure',
            option: 'workflow',
          })
        );
      }
    }
  });

  it('rejects malformed parsed workflow shapes with a configuration error', () => {
    expect(() =>
      generateWorkflow({
        parsed: {
          path: '.github/workflows/invalid.yml',
          workflow: { on: null, jobs: {} },
          warnings: [],
        } as unknown as ParsedGitHubWorkflow,
      })
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'workflow.on',
      })
    );
  });

  it('normalizes explicit undefined optional fields consistently', () => {
    const parsed = parseGitHubWorkflow(source);
    parsed.workflow.permissions = undefined;

    const generated = generateWorkflow({ parsed });

    expect(Object.hasOwn(generated.definition.workflow, 'permissions')).toBe(
      false
    );
    expect(generated.code).not.toContain('"permissions"');
  });

  it('includes the requested unsupported policy in the generated report', () => {
    const generated = generateWorkflow(
      `
on: [push, pull_request]
jobs:
  build:
    runs-on: ubuntu-latest
`,
      { unsupported: 'error' }
    );

    expect(generated.report.status).toBe('blocked');
    expect(generated.report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'WORKFLOW_EVENT_UNSUPPORTED',
          behavior: 'error',
          severity: 'error',
        }),
      ])
    );
  });

  it('rejects constructs that cannot be lowered to native CI code', () => {
    expect(() =>
      generateWorkflow(`
on: push
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: example/remote-action@v1
`)
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'workflow.jobs.build.steps.0.uses',
      })
    );
  });

  it('preserves job dependencies while parallelizing root jobs', () => {
    const generated = generateWorkflow(`
on: push
jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm lint
  test:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test
  deploy:
    needs: [lint, test]
    runs-on: ubuntu-latest
    steps:
      - run: pnpm deploy
`);

    expect(generated.code).toContain('const job0 = runJob0();');
    expect(generated.code).toContain('const job1 = runJob1();');
    expect(generated.code).toContain(
      'const job2 = Promise.all([job0, job1]).then(() => runJob2());'
    );
    expectValidTypescript(generated.code);
  });

  it('chains executable steps through durable workspace snapshots', () => {
    const generated = generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: latest
      - name: Install dependencies
        run: bun install --frozen-lockfile
      - name: Run tests
        run: bun test
`);
    const commands = generatedCommands(generated.code);

    expect(generated.code.match(/\bci\.runner\(\{/g)).toHaveLength(1);
    expect(generated.code.match(/\bworkspace\.runner\(\{/g)).toHaveLength(2);
    expect(generated.code).toContain('let workspace = await ci.runner({');
    expect(generated.code).toContain('workspace = await workspace.runner({');
    expect(generated.code).toContain('await workspace.runner({');
    expect(commands).toHaveLength(3);
    expect(commands[0]).toContain('bun@latest');
    expect(commands[0]).not.toContain('bun install --frozen-lockfile');
    expect(commands[1]).toContain('bun install --frozen-lockfile');
    expect(commands[1]).not.toContain('bun test');
    expect(commands[2]).toContain('bun test');
    expect(commands[1]).toContain(
      '/workspace/.actions-compat/tools/bun/node_modules/.bin'
    );
    expect(generated.code).toContain(
      '// Step 1: actions/checkout@v4. Source checkout is provided by Cloudflare CI.'
    );
    expectValidTypescript(generated.code);
  });

  it('rejects checkout after an executable step', () => {
    expect(() =>
      generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo before-checkout
      - uses: actions/checkout@v4
`)
    ).toThrow(
      expect.objectContaining({
        option: 'workflow.jobs.test.steps.1.uses',
      })
    );
  });

  it('maps a static working directory and per-step timeout to its runner', () => {
    const generated = generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: Package tests
        working-directory: packages/example
        timeout-minutes: 5
        run: npm test
`);

    expect(generated.code).toContain('cwd: "packages/example"');
    expect(generated.code).toContain('"timeout": 310000');
    expect(generated.code).toContain('"commandTimeoutMs": 300000');
    expect(generated.code).not.toContain('"retries"');
  });

  it.each([
    ['workflow.jobs.test.steps.0.working-directory', '../outside'],
    ['workflow.jobs.test.steps.0.working-directory', 'packages/../../outside'],
    ['workflow.jobs.test.steps.0.working-directory', '/tmp'],
  ])(
    'rejects a native runner path outside the workspace at %s',
    (option, cwd) => {
      expect(() =>
        generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - working-directory: ${cwd}
        run: npm test
`)
      ).toThrow(expect.objectContaining({ option }));
    }
  );

  it('rejects nonnumeric static step timeouts without coercion', () => {
    expect(() =>
      generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - timeout-minutes: true
        run: npm test
`)
    ).toThrow(
      expect.objectContaining({
        option: 'workflow.jobs.test.steps.0.timeout-minutes',
      })
    );
  });

  it('keeps branch and tag filters independent when both are present', () => {
    const generated = generateWorkflow(`
on:
  push:
    branches: [main]
    tags: [stable]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
`);

    expect(generated.code).not.toContain(
      "if (event.payload.trigger === 'tag') return;"
    );
    expect(generated.code).not.toContain(
      "if (event.payload.trigger === 'push') return;"
    );
    expect(generated.code).toContain(
      "event.payload.trigger === 'push' && (event.payload.branch"
    );
    expect(generated.code).toContain(
      "event.payload.trigger === 'tag' && (event.payload.tag"
    );
  });

  it('uses GitHub-compatible implicit and explicit Bash pipeline semantics', () => {
    const implicit = generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: |
          false | true
          echo implicit-reached
`);
    const explicit = generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - shell: bash
        run: |
          false | true
          echo explicit-unreachable
`);

    expect(runGeneratedCommand(implicit.code)).toContain('implicit-reached');
    expect(() => runGeneratedCommand(explicit.code)).toThrow(
      'Command failed: bash'
    );
    expect(generatedCommand(implicit.code)).toContain('bash -e -c');
    expect(generatedCommand(implicit.code)).not.toContain('-eo pipefail');
    expect(generatedCommand(explicit.code)).toContain(
      'bash --noprofile --norc -eo pipefail -c'
    );
  });

  it('continues after a failed explicit Bash step when configured', () => {
    const generated = generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - shell: bash
        run: |
          false | true
          echo unreachable
        continue-on-error: true
      - run: echo next
`);

    const commands = generatedCommands(generated.code);

    expect(commands).toHaveLength(2);
    expect(runCommand(commands[0] ?? '')).toBe('');
    expect(runCommand(commands[1] ?? '')).toContain('next');
    expect(commands[0]).toContain('} || true');
  });

  it('collapses multiline step names before emitting shell comments', () => {
    const generated = generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - name: |-
          label
          echo injected
        run: echo actual
`);
    expect(generated.code).toContain('// Step 1: label echo injected');
    expect(generated.code).not.toContain('// Step 1: label\necho injected');
    expect(runGeneratedCommand(generated.code).trim()).toBe('actual');
  });

  it.each([
    'GITHUB_ENV',
    'GITHUB_PATH',
    'GITHUB_OUTPUT',
    'GITHUB_STEP_SUMMARY',
  ])('rejects unsupported %s command-file semantics', (commandFile) => {
    expect(() =>
      generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo value >> "$${commandFile}"
`)
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'workflow.jobs.test.steps.0.run',
      })
    );
  });

  it('rejects command-file names passed through environment indirection', () => {
    expect(() =>
      generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - env:
          COMMAND_FILE_NAME: GITHUB_ENV
        run: echo value >> "\${!COMMAND_FILE_NAME}"
`)
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'workflow.jobs.test.steps.0.env.COMMAND_FILE_NAME',
      })
    );
  });

  it('rejects setup-node selectors that npm cannot resolve', () => {
    expect(() =>
      generateWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: lts/*
`)
    ).toThrow(
      expect.objectContaining({
        code: 'INVALID_OPTION',
        option: 'workflow.jobs.test.steps.0.with.node-version',
      })
    );
  });

  it.each([
    ['workflow.jobs.build.runs-on', 'runs-on: windows-latest'],
    [
      'workflow.jobs.build.timeout-minutes',
      'runs-on: ubuntu-latest\ntimeout-minutes: 30',
    ],
    [
      'workflow.jobs.build.steps.0.shell',
      'runs-on: ubuntu-latest\nsteps:\n  - run: echo ok\n    shell: sh',
    ],
  ])('rejects a lossy native lowering at %s', (option, jobConfiguration) => {
    const indented = jobConfiguration
      .split('\n')
      .map((line) => `    ${line}`)
      .join('\n');
    expect(() =>
      generateWorkflow(`on: push\njobs:\n  build:\n${indented}\n`)
    ).toThrow(expect.objectContaining({ option }));
  });

  it.each([
    [source, { path: '' }, 'path'],
    [{ source, path: '' }, {}, 'workflow.path'],
  ])('rejects empty source paths %#', (input, options, option) => {
    expect(() => generateWorkflow(input as string, options)).toThrow(
      expect.objectContaining({ code: 'INVALID_OPTION', option })
    );
  });

  it.each([
    [{ path: 42 as unknown as string }, 'path'],
    [{ exportName: ['workflow'] as unknown as string }, 'exportName'],
    [{ unsupported: 'ignore' as 'warn' }, 'unsupported'],
  ])('rejects malformed generator options %#', (options, option) => {
    expect(() => generateWorkflow(source, options)).toThrow(
      expect.objectContaining({ code: 'INVALID_OPTION', option })
    );
  });

  it.each([
    '',
    'not-valid',
    '1workflow',
    'workflow.name',
    'class',
    'arguments',
    'eval',
  ])('rejects invalid export name %j', (exportName) => {
    expect(() => generateWorkflow(source, { exportName })).toThrow(
      expect.objectContaining<Partial<ActionsCompatConfigurationError>>({
        code: 'INVALID_OPTION',
        phase: 'configure',
        option: 'exportName',
      })
    );
  });

  it('exposes only the canonical runtime API from the generator entry point', () => {
    expect(Object.keys(generatorApi).sort()).toEqual([
      'ActionsCompatConfigurationError',
      'ActionsCompatError',
      'GitHubWorkflowValidationError',
      'generateWorkflow',
      'reviewGitHubWorkflow',
    ]);
  });

  const bundlePath = fileURLToPath(
    new URL('../dist/generate/index.cjs', import.meta.url)
  );
  it('exposes the canonical API from the built Node bundle', () => {
    const bundled = createRequire(import.meta.url)(bundlePath) as Record<
      string,
      unknown
    >;

    expect(Object.keys(bundled).sort()).toEqual([
      'ActionsCompatConfigurationError',
      'ActionsCompatError',
      'GitHubWorkflowValidationError',
      'generateWorkflow',
      'reviewGitHubWorkflow',
    ]);
    expect(bundled.generateWorkflow).toBeTypeOf('function');
    expect(bundled.reviewGitHubWorkflow).toBeTypeOf('function');
  });
});

function expectValidTypescript(code: string): void {
  expect(() =>
    transformSync(code, { loader: 'ts', format: 'esm', target: 'es2022' })
  ).not.toThrow();
}

function generatedCommand(code: string): string {
  const command = generatedCommands(code)[0];
  if (command === undefined) {
    throw new Error('Generated workflow does not contain a runner command');
  }
  return command;
}

function generatedCommands(code: string): string[] {
  return [...code.matchAll(/\n        command: ("(?:\\.|[^"\\])*")/g)].map(
    (match) => JSON.parse(match[1] ?? '""') as string
  );
}

function runGeneratedCommand(code: string): string {
  return runCommand(generatedCommand(code));
}

function runCommand(command: string): string {
  return execFileSync('bash', ['-c', command], {
    encoding: 'utf8',
  });
}
