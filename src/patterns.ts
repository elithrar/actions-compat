import picomatch from 'picomatch';

const MATCH_OPTIONS = {
  dot: true,
} as const;

export type DornyPredicateQuantifier = 'some' | 'every' | 'some-with-excludes';
export const MAX_GITHUB_PATH_PATTERN_EVALUATIONS = 1_000_000;
const MAX_GITHUB_TRIGGER_PATTERNS = 10_000;
const MAX_GITHUB_PATTERN_CODE_UNITS = 4096;
const MAX_GITHUB_PATTERN_LIST_CODE_UNITS = 64 * 1024;
export const MAX_DORNY_PATTERN_CODE_UNITS = 4096;
export const MAX_DORNY_PATTERN_LIST_CODE_UNITS = 64 * 1024;

type PatternBudget = { remaining: number };
type BoundedMatch = boolean | undefined;
type GitHubMatcher = (value: string, budget?: PatternBudget) => BoundedMatch;
type GitHubPatternToken =
  | {
      kind: 'atom';
      matches: (character: string) => boolean;
      minimum: 0 | 1;
      maximum: 1 | typeof Infinity;
    }
  | { kind: 'star'; slash: boolean }
  | { kind: 'globstar-directory' };

/** Applies GitHub's ordered positive/negative pattern semantics. */
export function matchesPatternList(
  value: string,
  patterns: readonly string[]
): boolean {
  return evaluatePatternList(value, patterns) ?? true;
}

/** Treats an indeterminate ignore list as nonmatching so the workflow runs. */
export function matchesIgnorePatternList(
  value: string,
  patterns: readonly string[]
): boolean {
  return evaluatePatternList(value, patterns) ?? false;
}

/** Returns undefined when a trigger pattern cannot be evaluated safely. */
export function evaluatePatternList(
  value: string,
  patterns: readonly string[]
): BoundedMatch {
  if (!withinGitHubPatternListLimit(patterns)) {
    return undefined;
  }
  return compileGitHubPatternList(patterns)(value, {
    remaining: MAX_GITHUB_PATH_PATTERN_EVALUATIONS,
  });
}

function compileGitHubPatternList(
  patterns: readonly string[]
): (value: string, budget?: PatternBudget) => BoundedMatch {
  const rules = patterns.map((rawPattern) => {
    const negative = rawPattern.startsWith('!');
    const pattern = negative ? rawPattern.slice(1) : rawPattern;
    const matcher = pattern ? compileGitHubPattern(pattern) : undefined;
    return {
      negative,
      matcher,
      invalid: Boolean(pattern) && matcher === undefined,
    };
  });
  const sawPositive = rules.some((rule) => !rule.negative);
  return (value, budget) => {
    let matched = false;
    for (const rule of rules) {
      if (rule.invalid) {
        return undefined;
      }
      const ruleMatch = rule.matcher ? rule.matcher(value, budget) : false;
      if (ruleMatch === undefined) {
        return undefined;
      }
      if (ruleMatch) {
        matched = !rule.negative;
      }
    }
    return sawPositive && matched;
  };
}

export function matchesPathFilters(
  changedPaths: readonly string[],
  paths?: readonly string[],
  pathsIgnore?: readonly string[]
): boolean {
  return evaluatePathFilters(changedPaths, paths, pathsIgnore) ?? true;
}

/** Returns undefined when path filters cannot be evaluated safely. */
export function evaluatePathFilters(
  changedPaths: readonly string[],
  paths?: readonly string[],
  pathsIgnore?: readonly string[]
): BoundedMatch {
  const budget = { remaining: MAX_GITHUB_PATH_PATTERN_EVALUATIONS };
  if (paths !== undefined) {
    if (paths.length === 0) {
      return false;
    }
    if (
      !withinGitHubPatternListLimit(paths) ||
      paths.length * changedPaths.length > budget.remaining
    ) {
      return undefined;
    }
    const matches = compileGitHubPatternList(paths);
    for (const path of changedPaths) {
      const matched = matches(path, budget);
      if (matched === undefined) {
        return undefined;
      }
      if (matched) {
        return true;
      }
    }
    return false;
  }
  if (pathsIgnore && pathsIgnore.length > 0) {
    const patterns = pathsIgnore.filter(Boolean);
    if (
      !withinGitHubPatternListLimit(patterns) ||
      patterns.length * changedPaths.length > budget.remaining
    ) {
      return undefined;
    }
    const matchers = patterns.map(compileGitHubPattern);
    if (matchers.some((matcher) => matcher === undefined)) {
      return undefined;
    }
    for (const path of changedPaths) {
      let ignored = false;
      for (const matcher of matchers) {
        if (budget.remaining <= 0) {
          return undefined;
        }
        budget.remaining -= 1;
        const matched = matcher!(path, budget);
        if (matched === undefined) {
          return undefined;
        }
        if (matched) {
          ignored = true;
          break;
        }
      }
      if (!ignored) {
        return true;
      }
    }
    return false;
  }
  return true;
}

function withinGitHubPatternListLimit(patterns: readonly string[]): boolean {
  if (patterns.length > MAX_GITHUB_TRIGGER_PATTERNS) {
    return false;
  }
  let codeUnits = 0;
  for (const pattern of patterns) {
    codeUnits += pattern.length;
    if (codeUnits > MAX_GITHUB_PATTERN_LIST_CODE_UNITS) {
      return false;
    }
  }
  return true;
}

function compileGitHubPattern(pattern: string): GitHubMatcher | undefined {
  if (pattern.length > MAX_GITHUB_PATTERN_CODE_UNITS) {
    return undefined;
  }
  const tokens: GitHubPatternToken[] = [];
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === '\\') {
      const literal = pattern[index + 1];
      tokens.push(atom(literal ?? '\\'));
      if (literal !== undefined) {
        index += 1;
      }
      continue;
    }
    if (character === '*') {
      if (pattern[index + 1] === '*') {
        const globstarStart = index;
        index += 1;
        if (
          pattern[index + 1] === '/' &&
          (globstarStart === 0 || pattern[globstarStart - 1] === '/')
        ) {
          tokens.push({ kind: 'globstar-directory' });
          index += 1;
        } else {
          tokens.push({ kind: 'star', slash: true });
        }
      } else {
        tokens.push({ kind: 'star', slash: false });
      }
      continue;
    }
    if (character === '[') {
      const characterClass = readCharacterClass(pattern, index);
      if (characterClass) {
        let matcher: RegExp;
        try {
          matcher = new RegExp(`^(?:${characterClass.source})$`);
        } catch {
          return undefined;
        }
        tokens.push(atom((value) => matcher.test(value)));
        index = characterClass.end;
        continue;
      }
    }
    if (character === '?' || character === '+') {
      const previous = tokens.at(-1);
      if (
        previous?.kind === 'atom' &&
        previous.minimum === 1 &&
        previous.maximum === 1
      ) {
        previous.minimum = character === '?' ? 0 : 1;
        previous.maximum = character === '?' ? 1 : Infinity;
      } else {
        tokens.push(atom(character));
      }
      continue;
    }
    tokens.push(atom(character));
  }
  return (value, suppliedBudget) =>
    matchGitHubTokens(
      tokens,
      value,
      suppliedBudget ?? { remaining: MAX_GITHUB_PATH_PATTERN_EVALUATIONS }
    );
}

function atom(
  value: string | ((character: string) => boolean)
): Extract<GitHubPatternToken, { kind: 'atom' }> {
  return {
    kind: 'atom',
    matches:
      typeof value === 'string' ? (character) => character === value : value,
    minimum: 1,
    maximum: 1,
  };
}

function matchGitHubTokens(
  tokens: readonly GitHubPatternToken[],
  value: string,
  budget: PatternBudget
): BoundedMatch {
  let positions = new Set([0]);
  const consume = (): boolean => {
    if (budget.remaining <= 0) {
      return false;
    }
    budget.remaining -= 1;
    return true;
  };
  for (const token of tokens) {
    const next = new Set<number>();
    for (const position of positions) {
      if (!consume()) {
        return undefined;
      }
      if (token.kind === 'globstar-directory') {
        next.add(position);
        for (let index = position; index < value.length; index += 1) {
          if (!consume()) {
            return undefined;
          }
          if (value[index] === '/') {
            next.add(index + 1);
          }
        }
        continue;
      }
      if (token.kind === 'star') {
        next.add(position);
        for (let index = position; index < value.length; index += 1) {
          if (!consume()) {
            return undefined;
          }
          if (!token.slash && value[index] === '/') {
            break;
          }
          next.add(index + 1);
        }
        continue;
      }
      if (token.minimum === 0) {
        next.add(position);
      }
      let index = position;
      while (index < value.length && token.matches(value[index]!)) {
        if (!consume()) {
          return undefined;
        }
        index += 1;
        next.add(index);
        if (token.maximum === 1) {
          break;
        }
      }
    }
    positions = next;
    if (positions.size === 0) {
      return false;
    }
  }
  return positions.has(value.length);
}

function readCharacterClass(
  pattern: string,
  start: number
): { source: string; end: number } | undefined {
  let end = start + 1;
  while (end < pattern.length && pattern[end] !== ']') {
    end += pattern[end] === '\\' ? 2 : 1;
  }
  if (end >= pattern.length || end === start + 1) {
    return undefined;
  }
  const body = pattern
    .slice(start + 1, end)
    .replaceAll('\\', '\\\\')
    .replaceAll('^', '\\^');
  return { source: `[${body}]`, end };
}

/** Applies dorny/paths-filter's predicate quantifiers to one changed path. */
export function matchesDornyPatternList(
  value: string,
  patterns: readonly string[],
  quantifier: DornyPredicateQuantifier = 'some'
): boolean {
  return compileDornyPatternList(patterns, quantifier)(value);
}

export function compileDornyPatternList(
  patterns: readonly string[],
  quantifier: DornyPredicateQuantifier = 'some'
): (value: string) => boolean {
  const totalCodeUnits = patterns.reduce(
    (total, pattern) => total + pattern.length,
    0
  );
  if (
    patterns.some((pattern) => pattern.length > MAX_DORNY_PATTERN_CODE_UNITS) ||
    totalCodeUnits > MAX_DORNY_PATTERN_LIST_CODE_UNITS
  ) {
    throw new RangeError(
      `dorny/paths-filter patterns exceed the ${MAX_DORNY_PATTERN_CODE_UNITS.toLocaleString('en-US')}-character per-pattern or ${MAX_DORNY_PATTERN_LIST_CODE_UNITS.toLocaleString('en-US')}-character aggregate limit`
    );
  }
  const rules = patterns.map((rawPattern) => {
    let matcher: picomatch.MatcherWithState;
    try {
      matcher = picomatch(rawPattern, MATCH_OPTIONS, true);
    } catch {
      throw new TypeError('dorny/paths-filter contains an invalid pattern');
    }
    return {
      negative: matcher.state.negated,
      matcher,
    };
  });
  return (value) => {
    if (quantifier === 'every') {
      return rules.every((rule) => rule.matcher(value));
    }
    if (quantifier === 'some-with-excludes') {
      let included = false;
      for (const rule of rules) {
        const matches = rule.matcher(value);
        if (rule.negative && !matches) {
          return false;
        }
        included ||= !rule.negative && matches;
      }
      return included;
    }
    return rules.some((rule) => rule.matcher(value));
  };
}
