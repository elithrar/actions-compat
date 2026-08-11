import { describe, expect, it, vi } from 'vitest';
import {
  containsExpressionFunctionCall,
  evaluateExpression,
  interpolate,
  interpolateString,
} from './expression';

describe('containsExpressionFunctionCall', () => {
  const hashFiles = new Set(['hashfiles']);

  it('recognizes spaced calls in wrapped and bare workflow expressions', () => {
    expect(
      containsExpressionFunctionCall(
        { run: `echo "\${{ hashFiles ('**') }}"` },
        hashFiles
      )
    ).toBe(true);
    expect(
      containsExpressionFunctionCall(
        { if: "hashFiles ('**') != ''" },
        hashFiles,
        { bareExpressionKeys: new Set(['if']) }
      )
    ).toBe(true);
  });

  it('ignores function-like text outside workflow expressions', () => {
    expect(
      containsExpressionFunctionCall(
        { run: `echo "hashFiles ('**') is documented here"` },
        hashFiles
      )
    ).toBe(false);
  });
});

describe('evaluateExpression', () => {
  it('uses GitHub Actions coercion and logical operand semantics', () => {
    expect(evaluateExpression("'01' == 1", {})).toBe(true);
    expect(evaluateExpression('null == false', {})).toBe(true);
    expect(evaluateExpression("'MAIN' == 'main'", {})).toBe(true);
    expect(evaluateExpression("true && 'value' || 'fallback'", {})).toBe(
      'value'
    );
  });

  it('provides case-insensitive context and property access', () => {
    expect(
      evaluateExpression('github.ref', {
        GitHub: { REF: 'refs/heads/main' },
      })
    ).toBe('refs/heads/main');
  });

  it('preserves case-sensitive Linux environment keys', () => {
    const contexts = { env: { FOO: 'upper', foo: 'lower' } };

    expect(evaluateExpression('env.FOO', contexts)).toBe('upper');
    expect(evaluateExpression('env.foo', contexts)).toBe('lower');
    expect(evaluateExpression('ENV.FOO', contexts)).toBe('upper');
  });

  it('preserves object-prototype names in expression dictionaries', () => {
    const outputs = Object.fromEntries([
      ['__proto__', 'prototype-value'],
      ['constructor', 'constructor-value'],
    ]);

    expect(
      evaluateExpression("steps.seed.outputs['__proto__']", {
        steps: { seed: { outputs } },
      })
    ).toBe('prototype-value');
    expect(
      evaluateExpression("steps.seed.outputs['constructor']", {
        steps: { seed: { outputs } },
      })
    ).toBe('constructor-value');
  });

  it('returns object-filter results as plain arrays', () => {
    expect(
      evaluateExpression('github.event.issue.labels.*.name', {
        github: {
          event: {
            issue: {
              labels: [{ name: 'bug' }, { name: 'help wanted' }],
            },
          },
        },
      })
    ).toEqual(['bug', 'help wanted']);
  });

  it('delegates the official built-in functions', () => {
    expect(evaluateExpression("contains('Hello', 'ELL')", {})).toBe(true);
    expect(evaluateExpression("startsWith('Release', 'rel')", {})).toBe(true);
    expect(evaluateExpression("endsWith('report.JSON', '.json')", {})).toBe(
      true
    );
    expect(evaluateExpression("format('{0}-{1}', 'a', 2)", {})).toBe('a-2');
    expect(evaluateExpression("join(fromJSON('[1,2,3]'), '-')", {})).toBe(
      '1-2-3'
    );
    expect(evaluateExpression('fromJSON(\'{"enabled":true}\')', {})).toEqual({
      enabled: true,
    });
    expect(
      evaluateExpression('toJSON(fromJSON(\'{"enabled":true}\'))', {})
    ).toBe('{\n  "enabled": true\n}');
    expect(
      evaluateExpression("case(false, 'first', true, 'second', 'default')", {})
    ).toBe('second');
  });

  it('evaluates default and failed status functions', () => {
    expect(
      evaluateExpression(
        'success() && !failure() && !cancelled() && always()',
        {}
      )
    ).toBe(true);
    expect(
      evaluateExpression(
        'failure() && !success() && always()',
        {},
        {
          status: { failure: true },
        }
      )
    ).toBe(true);
    expect(
      evaluateExpression(
        'cancelled() && !success() && always()',
        {},
        {
          status: { cancelled: true },
        }
      )
    ).toBe(true);
  });

  it('treats extension function names case-insensitively', () => {
    expect(evaluateExpression('SUCCESS() && ALWAYS()', {})).toBe(true);
  });

  it('passes hashFiles patterns to the host callback', () => {
    const hashFiles = vi.fn<(...patterns: string[]) => string>((...patterns) =>
      patterns.join('|')
    );

    expect(
      evaluateExpression(
        "hashFiles('**/pnpm-lock.yaml', 'src/**')",
        {},
        {
          hashFiles,
        }
      )
    ).toBe('**/pnpm-lock.yaml|src/**');
    expect(hashFiles).toHaveBeenCalledWith('**/pnpm-lock.yaml', 'src/**');
    expect(evaluateExpression("hashFiles('missing/**')", {})).toBe('');
  });

  it('accepts a complete expression wrapper', () => {
    expect(
      evaluateExpression(' ${{ github.run_number }} ', {
        github: { run_number: 42 },
      })
    ).toBe(42);
  });
});

describe('interpolate', () => {
  it('preserves the type of a whole expression', () => {
    expect(interpolate("${{ fromJSON('true') }}", {})).toBe(true);
    expect(interpolate('${{ fromJSON(\'{"ok":true}\') }}', {})).toEqual({
      ok: true,
    });
    expect(
      interpolate('${{ matrix.versions }}', {
        matrix: { versions: [20, 22] },
      })
    ).toEqual([20, 22]);
  });

  it('interpolates nested workflow values', () => {
    expect(
      interpolate(
        {
          enabled: "${{ fromJSON('true') }}",
          labels: ['run-${{ github.run_number }}', '${{ github.ref }}'],
        },
        {
          github: { run_number: 7, ref: 'refs/heads/main' },
        }
      )
    ).toEqual({
      enabled: true,
      labels: ['run-7', 'refs/heads/main'],
    });
  });

  it('coerces multiple embedded expressions using Actions rules', () => {
    expect(
      interpolateString('run-${{ true }}-${{ null }}-${{ 1.2 }}', {})
    ).toBe('run-true--1.2');
  });

  it('transforms expression results without transforming literal text', () => {
    const transformExpressionResult = (value: string) => `[${value}]`;

    expect(
      interpolateString(
        'literal-${{ github.value }}-literal',
        {
          github: { value: 'result' },
        },
        { transformExpressionResult }
      )
    ).toBe('literal-[result]-literal');
    expect(
      interpolate(
        {
          literal: 'unchanged',
          result: '${{ github.value }}',
          nested: '${{ fromJSON(\'{"value":"result"}\') }}',
        },
        { github: { value: 'result' } },
        { transformExpressionResult }
      )
    ).toEqual({
      literal: 'unchanged',
      result: '[result]',
      nested: { value: '[result]' },
    });
  });

  it('does not mistake braces inside a quoted expression for its end', () => {
    expect(interpolateString("${{ format('{{{0}}}', 'value') }}", {})).toBe(
      '{value}'
    );
  });

  it('leaves strings without expressions unchanged', () => {
    expect(interpolateString('plain value', {})).toBe('plain value');
  });

  it('rejects an unclosed interpolation', () => {
    expect(() => interpolateString('value ${{ github.ref', {})).toThrow(
      'Unclosed expression'
    );
  });
});
