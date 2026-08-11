import { describe, expect, it } from 'vitest';
import {
  MAX_GITHUB_PATH_PATTERN_EVALUATIONS,
  matchesDornyPatternList,
  matchesIgnorePatternList,
  matchesPathFilters,
  matchesPatternList,
} from './patterns';

describe('matchesPatternList', () => {
  it('applies ordered positive and negative branch patterns', () => {
    const patterns = ['releases/**', '!releases/**-alpha'];

    expect(matchesPatternList('releases/10', patterns)).toBe(true);
    expect(matchesPatternList('releases/10-alpha', patterns)).toBe(false);
    expect(matchesPatternList('main', patterns)).toBe(false);
  });

  it('allows a later positive pattern to include a value again', () => {
    const patterns = ['**', '!releases/**', 'releases/supported/**'];

    expect(matchesPatternList('releases/unsupported/1', patterns)).toBe(false);
    expect(matchesPatternList('releases/supported/1', patterns)).toBe(true);
  });

  it('requires at least one positive pattern', () => {
    expect(matchesPatternList('main', ['!release/**'])).toBe(false);
  });

  it('implements GitHub repetition operators for branch and tag filters', () => {
    const patterns = ['v[12].[0-9]+.[0-9]+'];

    expect(matchesPatternList('v1.10.1', patterns)).toBe(true);
    expect(matchesPatternList('v2.0.0', patterns)).toBe(true);
    expect(matchesPatternList('v3.0.0', patterns)).toBe(false);
  });

  it('bounds ambiguous repetition conservatively without regex backtracking', () => {
    const optional = `${'a?'.repeat(200)}b`;
    const repeated = `${'a+'.repeat(200)}b`;
    const value = `${'a'.repeat(400)}c`;

    expect(matchesPatternList(value, [optional])).toBe(false);
    expect(matchesPatternList(value, [repeated])).toBe(true);
  });

  it('fails conservatively when an early rule exhausts the shared work budget', () => {
    const value = `${'a'.repeat(240)}c`;
    const expensive = `${'a+'.repeat(50)}b`;

    expect(matchesPatternList(value, [expensive, value])).toBe(true);
    expect(matchesPathFilters([value], [expensive, value])).toBe(true);
    expect(matchesIgnorePatternList(value, [expensive, value])).toBe(false);
  });

  it('keeps a slash after a non-segment globstar literal', () => {
    expect(matchesPatternList('foobar', ['foo**/bar'])).toBe(false);
    expect(matchesPatternList('foo/bar', ['foo**/bar'])).toBe(true);
    expect(matchesPatternList('fooZZ/bar', ['foo**/bar'])).toBe(true);
    expect(matchesPathFilters(['foobar'], ['**', '!foo**/bar'])).toBe(true);
  });

  it('fails open for indeterminate includes and fails closed for ignores', () => {
    const oversized = 'a'.repeat(4097);

    expect(matchesPatternList('main', [oversized])).toBe(true);
    expect(matchesIgnorePatternList('main', [oversized])).toBe(false);
  });

  it('bounds aggregate trigger-pattern compilation', () => {
    const patterns = Array.from({ length: 200 }, () => 'a'.repeat(4096));

    expect(matchesPatternList('main', patterns)).toBe(true);
    expect(matchesIgnorePatternList('main', patterns)).toBe(false);
  });
});

describe('matchesPathFilters', () => {
  it('applies ordered path patterns to every changed path', () => {
    const paths = ['src/**', '!src/generated/**', 'src/generated/keep.ts'];

    expect(matchesPathFilters(['src/index.ts'], paths)).toBe(true);
    expect(matchesPathFilters(['src/generated/client.ts'], paths)).toBe(false);
    expect(matchesPathFilters(['src/generated/keep.ts'], paths)).toBe(true);
    expect(matchesPathFilters(['docs/guide.md'], paths)).toBe(false);
  });

  it('runs when at least one changed path is not ignored', () => {
    const ignored = ['docs/**', '**/*.md'];

    expect(
      matchesPathFilters(['docs/guide.md', 'README.md'], undefined, ignored)
    ).toBe(false);
    expect(
      matchesPathFilters(['docs/guide.md', 'src/index.ts'], undefined, ignored)
    ).toBe(true);
  });

  it('implements GitHub optional-character path patterns', () => {
    expect(matchesPathFilters(['page.js'], ['*.jsx?'])).toBe(true);
    expect(matchesPathFilters(['page.jsx'], ['*.jsx?'])).toBe(true);
    expect(matchesPathFilters(['page.jsxx'], ['*.jsx?'])).toBe(false);
  });

  it('lets a double-star directory segment match zero directories', () => {
    expect(matchesPathFilters(['docs/README.md'], ['docs/**/*.md'])).toBe(true);
    expect(matchesPathFilters(['docs/guides/start.md'], ['docs/**/*.md'])).toBe(
      true
    );
  });

  it('runs conservatively when path-pattern evaluation reaches its work cap', () => {
    const patternCount = 1001;
    const pathCount =
      Math.floor(MAX_GITHUB_PATH_PATTERN_EVALUATIONS / patternCount) + 1;
    const patterns = Array.from(
      { length: patternCount },
      (_, index) => `unmatched-${index}/**`
    );
    const paths = Array.from(
      { length: pathCount },
      (_, index) => `docs/${index}.md`
    );

    expect(matchesPathFilters(paths, patterns)).toBe(true);
  });

  it('runs conservatively for oversized or malformed trigger patterns', () => {
    expect(matchesPathFilters(['x'], ['a'.repeat(100_000)])).toBe(true);
    expect(matchesPathFilters(['x'], ['[z-a]'])).toBe(true);
    expect(matchesPatternList('main', ['[z-a]'])).toBe(true);
  });
});

describe('matchesDornyPatternList', () => {
  const patterns = ['pkg/**', '!**/*.md'];

  it('matches any satisfied rule by default', () => {
    expect(matchesDornyPatternList('pkg/guide.md', patterns)).toBe(true);
  });

  it('supports every and some-with-excludes quantifiers', () => {
    expect(matchesDornyPatternList('pkg/guide.md', patterns, 'every')).toBe(
      false
    );
    expect(
      matchesDornyPatternList('pkg/guide.md', patterns, 'some-with-excludes')
    ).toBe(false);
    expect(
      matchesDornyPatternList('pkg/index.ts', patterns, 'some-with-excludes')
    ).toBe(true);
  });

  it('uses dorny paths-filter picomatch path semantics', () => {
    expect(matchesDornyPatternList('foo/a.js', ['./foo/**'])).toBe(true);
    expect(matchesDornyPatternList('a', ['a/**'])).toBe(true);
  });

  it('rejects oversized dorny patterns before picomatch compilation', () => {
    expect(() => matchesDornyPatternList('x', ['a'.repeat(4097)])).toThrow(
      'dorny/paths-filter patterns exceed'
    );
  });
});
