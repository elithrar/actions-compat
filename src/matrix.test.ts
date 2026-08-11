import { describe, expect, it } from 'vitest';
import {
  expandMatrix,
  matrixSuffix,
  MAX_MATRIX_EXPANSION_WORK,
  MAX_MATRIX_JOBS,
} from './matrix';

describe('expandMatrix', () => {
  it('returns one empty combination when no matrix is configured', () => {
    expect(expandMatrix(undefined)).toEqual([{}]);
  });

  it('forms the Cartesian product and applies partial excludes', () => {
    expect(
      expandMatrix({
        os: ['ubuntu-latest', 'windows-latest'],
        node: [20, 22],
        exclude: [{ os: 'windows-latest', node: 20 }],
      })
    ).toEqual([
      { os: 'ubuntu-latest', node: 20 },
      { os: 'ubuntu-latest', node: 22 },
      { os: 'windows-latest', node: 22 },
    ]);
  });

  it('matches object-valued axes independent of object key order', () => {
    expect(
      expandMatrix({
        node: [
          { version: 20, env: 'test' },
          { version: 22, env: 'production' },
        ],
        exclude: [{ node: { env: 'test', version: 20 } }],
      })
    ).toEqual([{ node: { version: 22, env: 'production' } }]);
  });

  it('treats prototype-named axes and include keys as ordinary own keys', () => {
    const combinations = expandMatrix(
      JSON.parse('{"__proto__":["safe"],"toString":["own"]}') as Record<
        string,
        unknown
      >
    );

    expect(combinations).toHaveLength(1);
    expect(Object.hasOwn(combinations[0]!, '__proto__')).toBe(true);
    expect(combinations[0]?.['__proto__']).toBe('safe');
    expect(Object.hasOwn(combinations[0]!, 'toString')).toBe(true);
    expect(combinations[0]?.toString).toBe('own');

    expect(
      expandMatrix({ x: [1], include: [{ toString: 'included' }] })
    ).toEqual([{ x: 1, toString: 'included' }]);
  });

  it('merges compatible includes and adds conflicting combinations', () => {
    expect(
      expandMatrix({
        os: ['ubuntu-latest', 'windows-latest'],
        node: [20, 22],
        include: [
          { os: 'ubuntu-latest', color: 'green' },
          { os: 'macos-latest', node: 22, color: 'blue' },
        ],
      })
    ).toEqual([
      { os: 'ubuntu-latest', node: 20, color: 'green' },
      { os: 'ubuntu-latest', node: 22, color: 'green' },
      { os: 'windows-latest', node: 20 },
      { os: 'windows-latest', node: 22 },
      { os: 'macos-latest', node: 22, color: 'blue' },
    ]);
  });

  it('does not merge later includes into standalone include combinations', () => {
    expect(
      expandMatrix({
        fruit: ['apple', 'pear'],
        animal: ['cat', 'dog'],
        include: [
          { color: 'green' },
          { color: 'pink', animal: 'cat' },
          { fruit: 'apple', shape: 'circle' },
          { fruit: 'banana' },
          { fruit: 'banana', animal: 'cat' },
        ],
      })
    ).toEqual([
      { fruit: 'apple', animal: 'cat', color: 'pink', shape: 'circle' },
      { fruit: 'apple', animal: 'dog', color: 'green', shape: 'circle' },
      { fruit: 'pear', animal: 'cat', color: 'pink' },
      { fruit: 'pear', animal: 'dog', color: 'green' },
      { fruit: 'banana' },
      { fruit: 'banana', animal: 'cat' },
    ]);
  });

  it('treats include-only entries as standalone combinations', () => {
    expect(
      expandMatrix({
        include: [
          { os: 'ubuntu-latest', node: 20 },
          { os: 'windows-latest', node: 22 },
        ],
      })
    ).toEqual([
      { os: 'ubuntu-latest', node: 20 },
      { os: 'windows-latest', node: 22 },
    ]);
  });

  it('rejects empty axes and empty include-only matrices', () => {
    expect(() => expandMatrix({ node: [] })).toThrow(
      'Matrix axis node must contain at least one value'
    );
    expect(() => expandMatrix({ include: [] })).toThrow(
      'Matrix must define at least one axis or a non-empty include list'
    );
    expect(() => expandMatrix({})).toThrow(
      'Matrix must define at least one axis or a non-empty include list'
    );
  });

  it('enforces the limit after applying exclusions', () => {
    const values = Array.from({ length: 17 }, (_, index) => index);
    const exclude = [
      { left: 0 },
      ...Array.from({ length: 16 }, (_, right) => ({ left: 1, right })),
    ];

    expect(expandMatrix({ left: values, right: values, exclude })).toHaveLength(
      MAX_MATRIX_JOBS
    );

    expect(() =>
      expandMatrix({
        left: values,
        right: values,
        exclude: exclude.slice(0, -1),
      })
    ).toThrow(
      `Matrix expands to more than ${MAX_MATRIX_JOBS} jobs; GitHub's limit is ${MAX_MATRIX_JOBS}`
    );
  });

  it('indexes large exclude lists instead of scanning them per candidate', () => {
    const values = Array.from({ length: 10_000 }, (_, index) => index);

    expect(
      expandMatrix({
        value: values,
        exclude: values.slice(0, -1).map((value) => ({ value })),
      })
    ).toEqual([{ value: 9_999 }]);
  });

  it('bounds degenerate exclusion traversal even when no jobs survive', () => {
    const repeated = Array.from({ length: 2_000 }, () => 0);

    expect(() =>
      expandMatrix({ left: repeated, right: repeated, exclude: [{ right: 0 }] })
    ).toThrow(
      `Matrix exclusion evaluation exceeds the ${MAX_MATRIX_EXPANSION_WORK.toLocaleString('en-US')}-operation safety limit`
    );
  });

  it('expands deeply nested single-value axes without recursive stack growth', () => {
    const matrix = Object.fromEntries(
      Array.from({ length: 5_000 }, (_, index) => [`axis_${index}`, [0]])
    );

    expect(Object.keys(expandMatrix(matrix)[0]!)).toHaveLength(5_000);
  });

  it("enforces GitHub's maximum expanded job count", () => {
    expect(() =>
      expandMatrix({ value: Array.from({ length: MAX_MATRIX_JOBS + 1 }) })
    ).toThrow(
      `Matrix expands to ${MAX_MATRIX_JOBS + 1} jobs; GitHub's limit is ${MAX_MATRIX_JOBS}`
    );
    expect(() =>
      expandMatrix({
        left: Array.from({ length: 17 }),
        right: Array.from({ length: 17 }),
      })
    ).toThrow(
      `Matrix expands to 289 jobs; GitHub's limit is ${MAX_MATRIX_JOBS}`
    );
  });
});

describe('matrixSuffix', () => {
  it('formats matrix values in insertion order', () => {
    expect(matrixSuffix({ os: 'ubuntu-latest', node: 22 })).toBe(
      ' (os=ubuntu-latest, node=22)'
    );
    expect(matrixSuffix({})).toBe('');
  });
});
