export const MAX_MATRIX_JOBS = 256;
export const MAX_MATRIX_EXPANSION_WORK = 1_000_000;

export function expandMatrix(
  matrix: Record<string, unknown> | undefined
): Array<Record<string, unknown>> {
  if (!matrix) {
    return [{}];
  }
  const include = arrayOfRecords(matrix.include);
  const exclude = arrayOfRecords(matrix.exclude);
  const axes = Object.entries(matrix).filter(
    ([key]) => key !== 'include' && key !== 'exclude'
  );
  for (const [key, values] of axes) {
    if (!Array.isArray(values)) {
      throw new Error(`Matrix axis ${key} must be an array`);
    }
    if (values.length === 0) {
      throw new Error(`Matrix axis ${key} must contain at least one value`);
    }
  }
  if (axes.length === 0 && include.length === 0) {
    throw new Error(
      'Matrix must define at least one axis or a non-empty include list'
    );
  }

  let combinations =
    axes.length === 0 && include.length > 0
      ? []
      : expandAxes(axes as Array<[string, unknown[]]>, exclude);

  const originalCombinations = combinations.map((combination) => ({
    ...combination,
  }));
  const standaloneIncludes: Array<Record<string, unknown>> = [];
  for (const entry of include) {
    let applied = false;
    combinations = combinations.map((combination, index) => {
      const original = originalCombinations[index] ?? {};
      const conflicts = Object.entries(entry).some(
        ([key, value]) =>
          Object.hasOwn(original, key) && !sameValue(original[key], value)
      );
      if (conflicts) {
        return combination;
      }
      applied = true;
      return { ...combination, ...entry };
    });
    if (!applied) {
      if (combinations.length + standaloneIncludes.length >= MAX_MATRIX_JOBS) {
        throw matrixLimitError(MAX_MATRIX_JOBS + 1, true);
      }
      standaloneIncludes.push({ ...entry });
    }
  }
  combinations.push(...standaloneIncludes);
  return combinations;
}

function expandAxes(
  axes: Array<[string, unknown[]]>,
  exclude: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  if (exclude.length === 0) {
    const count = axes.reduce((total, [, values]) => total * values.length, 1);
    if (count > MAX_MATRIX_JOBS) {
      throw matrixLimitError(count);
    }
  }

  const combinations: Array<Record<string, unknown>> = [];
  const combination = Object.create(null) as Record<string, unknown>;
  const excludeGroups = indexExcludes(axes, exclude);
  let work = 0;
  const consumeWork = (): void => {
    work += 1;
    if (work > MAX_MATRIX_EXPANSION_WORK) {
      throw new Error(
        `Matrix exclusion evaluation exceeds the ${MAX_MATRIX_EXPANSION_WORK.toLocaleString('en-US')}-operation safety limit`
      );
    }
  };
  const excludedAtDepth = (depth: number): boolean => {
    consumeWork();
    for (const group of excludeGroups[depth] ?? []) {
      consumeWork();
      if (group.values.has(projectValues(combination, group.keys))) {
        return true;
      }
    }
    return false;
  };

  if (excludedAtDepth(0)) {
    return combinations;
  }
  const nextValueIndexes = Array.from({ length: axes.length }, () => 0);
  let depth = 0;
  while (depth >= 0) {
    if (depth === axes.length) {
      if (combinations.length === MAX_MATRIX_JOBS) {
        throw matrixLimitError(MAX_MATRIX_JOBS + 1, true);
      }
      combinations.push({ ...combination });
      depth -= 1;
      continue;
    }

    const [key, values] = axes[depth];
    const valueIndex = nextValueIndexes[depth]!;
    if (valueIndex >= values.length) {
      nextValueIndexes[depth] = 0;
      delete combination[key];
      depth -= 1;
      continue;
    }
    Object.defineProperty(combination, key, {
      configurable: true,
      enumerable: true,
      value: values[valueIndex],
      writable: true,
    });
    nextValueIndexes[depth] = valueIndex + 1;
    if (excludedAtDepth(depth + 1)) {
      continue;
    }
    depth += 1;
  }

  return combinations;
}

type ExcludeGroup = {
  keys: string[];
  values: Set<string>;
};

function indexExcludes(
  axes: Array<[string, unknown[]]>,
  exclude: Array<Record<string, unknown>>
): ExcludeGroup[][] {
  const axisIndexes = new Map(
    axes.map(([name], index) => [name, index] as const)
  );
  const indexed = Array.from(
    { length: axes.length + 1 },
    () => new Map<string, ExcludeGroup>()
  );
  for (const entry of exclude) {
    const keys = Object.keys(entry);
    if (keys.some((key) => !axisIndexes.has(key))) {
      continue;
    }
    keys.sort(
      (left, right) => axisIndexes.get(left)! - axisIndexes.get(right)!
    );
    const depth = keys.length === 0 ? 0 : axisIndexes.get(keys.at(-1)!)! + 1;
    const signature = JSON.stringify(keys);
    let group = indexed[depth]!.get(signature);
    if (!group) {
      group = { keys, values: new Set() };
      indexed[depth]!.set(signature, group);
    }
    group.values.add(projectValues(entry, keys));
  }
  return indexed.map((groups) => [...groups.values()]);
}

function projectValues(value: Record<string, unknown>, keys: string[]): string {
  return JSON.stringify(keys.map((key) => stableValueKey(value[key])));
}

function stableValueKey(value: unknown): unknown {
  if (Array.isArray(value)) {
    return ['array', value.map(stableValueKey)];
  }
  if (isRecord(value)) {
    return [
      'object',
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValueKey(value[key])]),
    ];
  }
  if (typeof value === 'number') {
    return ['number', Object.is(value, -0) ? '-0' : String(value)];
  }
  return [typeof value, value];
}

function matrixLimitError(count: number, lowerBound = false): Error {
  return new Error(
    `Matrix expands to ${lowerBound ? 'more than ' : ''}${lowerBound ? MAX_MATRIX_JOBS : count} jobs; GitHub's limit is ${MAX_MATRIX_JOBS}`
  );
}

export function matrixSuffix(matrix: Record<string, unknown>): string {
  const entries = Object.entries(matrix);
  if (entries.length === 0) {
    return '';
  }
  return ` (${entries.map(([key, value]) => `${key}=${String(value)}`).join(', ')})`;
}

function arrayOfRecords(value: unknown): Array<Record<string, unknown>> {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((entry) => !isRecord(entry))) {
    throw new Error('Matrix include/exclude must be arrays of mappings');
  }
  return value;
}

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameValue(value, right[index]))
    );
  }
  if (!isRecord(left) || !isRecord(right)) {
    return false;
  }

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key) => Object.hasOwn(right, key) && sameValue(left[key], right[key])
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
