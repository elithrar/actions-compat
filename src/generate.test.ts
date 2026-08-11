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
  it('emits a normalized editable definition from source or parsed input', () => {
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
      "import type { ParsedGitHubWorkflow } from 'actions-compat';"
    );
    expect(fromSource.code).toContain('export const generatedWorkflow = {');
    expect(fromSource.code).toContain('satisfies ParsedGitHubWorkflow;');
    expect(fromSource.code.endsWith('\n')).toBe(true);
    expectValidTypescript(fromSource.code);
  });

  it('quotes hostile values and emits __proto__ as a computed property', () => {
    const hostile = '";\nexport const injected = true;\n//';
    const parsed: ParsedGitHubWorkflow = {
      path: '.github/workflows/hostile.yml',
      workflow: {
        name: hostile,
        on: 'push',
        env: { ['__proto__']: hostile },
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

    expect(generated.code).toContain(
      `["__proto__"]: ${JSON.stringify(hostile)}`
    );
    expect(generated.code).toContain(JSON.stringify(hostile));
    expect(generated.code).not.toContain('\nexport const injected = true;\n');
    expectValidTypescript(generated.code);
  });

  it('preserves YAML special numeric scalar values in generated TypeScript', () => {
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
`);

    expect(generated.code).toContain('Number.NaN');
    expect(generated.code).toContain('Number.POSITIVE_INFINITY');
    expect(generated.code).toContain('Number.NEGATIVE_INFINITY');
    expect(generated.code).toContain('"NEGATIVE_ZERO": -0');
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
on: push
jobs:
  build:
    runs-on: custom-runner
    steps:
      - uses: example/remote-action@v1
`,
      { unsupported: 'error' }
    );

    expect(generated.report.status).toBe('blocked');
    expect(generated.report.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'RUNNER_OS_EMULATED',
          behavior: 'error',
          severity: 'error',
        }),
        expect.objectContaining({
          code: 'REMOTE_ACTION_UNSUPPORTED',
          behavior: 'error',
          severity: 'error',
        }),
      ])
    );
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
