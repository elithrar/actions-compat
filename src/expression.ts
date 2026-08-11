import { data, Evaluator, Lexer, Parser } from '@actions/expressions';
import type { FunctionDefinition } from '@actions/expressions/funcs/info';
import { TokenType } from '@actions/expressions/lexer';

export type ExpressionContext = Record<string, unknown>;

export type ExpressionStatus = {
  success: boolean;
  failure: boolean;
  cancelled: boolean;
};

export type ExpressionEvaluationOptions = {
  status?: Partial<ExpressionStatus>;
  hashFiles?: (...patterns: string[]) => string;
};

export type InterpolationOptions = ExpressionEvaluationOptions & {
  maxOutputBytes?: number;
  transformExpressionResult?: (value: string) => string;
};

export class ExpressionOutputLimitError extends RangeError {}

const EXPRESSION_OPEN = '${{';

type ExpressionMatch = {
  start: number;
  end: number;
  expression: string;
};

type ExpressionPair = {
  key: string;
  value: data.ExpressionData;
};

// @actions/expressions stores dictionary indexes in a plain object, so names
// such as __proto__ and constructor disappear. GitHub contexts allow those
// externally supplied names, so keep the package's interface with a safe Map.
class SafeExpressionDictionary extends data.Dictionary {
  readonly #keys: string[] = [];
  readonly #values: data.ExpressionData[] = [];
  readonly #indexes = new Map<string, number>();
  readonly #caseSensitive: boolean;

  constructor(caseSensitive = false, ...pairs: ExpressionPair[]) {
    super();
    this.#caseSensitive = caseSensitive;
    for (const pair of pairs) {
      this.add(pair.key, pair.value);
    }
  }

  override add(key: string, value: data.ExpressionData): void {
    const normalized = this.#normalize(key);
    if (this.#indexes.has(normalized)) {
      return;
    }
    this.#indexes.set(normalized, this.#values.length);
    this.#keys.push(key);
    this.#values.push(value);
  }

  override get(key: string): data.ExpressionData | undefined {
    const index = this.#indexes.get(this.#normalize(key));
    return index === undefined ? undefined : this.#values[index];
  }

  override values(): data.ExpressionData[] {
    return [...this.#values];
  }

  override pairs(): ExpressionPair[] {
    return this.#keys.map((key, index) => ({
      key,
      value: this.#values[index]!,
    }));
  }

  #normalize(key: string): string {
    return this.#caseSensitive ? key : key.toLowerCase();
  }
}

/** Evaluate one GitHub Actions expression and return plain JavaScript data. */
export function evaluateExpression(
  expression: string,
  contexts: ExpressionContext,
  options: ExpressionEvaluationOptions = {}
): unknown {
  return fromExpressionData(
    evaluateExpressionData(unwrapExpression(expression), contexts, options)
  );
}

/**
 * Interpolate expressions recursively. A string containing only one expression
 * keeps the expression's boolean, number, object, array, or null type.
 */
export function interpolate(
  value: unknown,
  contexts: ExpressionContext,
  options: InterpolationOptions = {}
): unknown {
  if (typeof value === 'string') {
    const matches = findExpressions(value);
    const match = matches[0];
    if (
      matches.length === 1 &&
      match?.start === 0 &&
      match.end === value.length
    ) {
      const result = fromExpressionData(
        evaluateExpressionData(match.expression, contexts, options)
      );
      const transformed = transformExpressionStrings(
        result,
        options.transformExpressionResult
      );
      if (
        typeof transformed === 'string' &&
        options.maxOutputBytes !== undefined &&
        utf8Bytes(transformed) > options.maxOutputBytes
      ) {
        throw new ExpressionOutputLimitError(
          'Expression result exceeded its output limit'
        );
      }
      return transformed;
    }
    return interpolateMatches(value, matches, contexts, options);
  }

  if (Array.isArray(value)) {
    return value.map((item) => interpolate(item, contexts, options));
  }

  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        interpolate(item, contexts, options),
      ])
    );
  }

  return value;
}

/** Interpolate every expression and coerce each result using Actions rules. */
export function interpolateString(
  value: string,
  contexts: ExpressionContext,
  options: InterpolationOptions = {}
): string {
  return interpolateMatches(value, findExpressions(value), contexts, options);
}

/** Return whether an expression contains an actual call to a named function. */
export function hasFunctionCall(
  expression: string,
  names: ReadonlySet<string>
): boolean {
  const tokens = new Lexer(unwrapExpression(expression)).lex().tokens;
  return tokens.some(
    (token, index) =>
      token.type === TokenType.IDENTIFIER &&
      names.has(token.lexeme.toLowerCase()) &&
      tokens[index + 1]?.type === TokenType.LEFT_PAREN
  );
}

/** Find named function calls only inside workflow expression-bearing values. */
export function containsExpressionFunctionCall(
  value: unknown,
  names: ReadonlySet<string>,
  options: { bareExpressionKeys?: ReadonlySet<string> } = {}
): boolean {
  const visit = (candidate: unknown, bareExpression = false): boolean => {
    if (typeof candidate === 'string') {
      try {
        if (bareExpression && hasFunctionCall(candidate, names)) {
          return true;
        }
        return findExpressions(candidate).some((match) => {
          try {
            return hasFunctionCall(match.expression, names);
          } catch {
            return false;
          }
        });
      } catch {
        return false;
      }
    }
    if (Array.isArray(candidate)) {
      return candidate.some((item) => visit(item));
    }
    if (!isPlainRecord(candidate)) {
      return false;
    }
    return Object.entries(candidate).some(([key, item]) =>
      visit(item, options.bareExpressionKeys?.has(key) ?? false)
    );
  };

  return visit(value);
}

function evaluateExpressionData(
  expression: string,
  contexts: ExpressionContext,
  options: ExpressionEvaluationOptions
): data.ExpressionData {
  if (expression.trim() === '') {
    throw new SyntaxError('Expression must not be empty');
  }

  const context = new SafeExpressionDictionary();
  for (const [name, value] of Object.entries(contexts)) {
    context.add(
      name,
      toExpressionData(value, new WeakSet(), name.toLowerCase() === 'env')
    );
  }

  const functions = extensionFunctions(options);
  const lexer = new Lexer(expression);
  const parser = new Parser(
    lexer.lex().tokens,
    Object.keys(contexts),
    functions
  );
  const evaluatorFunctions = new Map<string, FunctionDefinition>();
  for (const definition of functions) {
    evaluatorFunctions.set(definition.name.toLowerCase(), definition);
  }

  return new Evaluator(parser.parse(), context, evaluatorFunctions).evaluate();
}

function extensionFunctions(
  options: ExpressionEvaluationOptions
): FunctionDefinition[] {
  const status = resolveStatus(options.status);

  return [
    {
      name: 'success',
      minArgs: 0,
      maxArgs: 0,
      call: () => new data.BooleanData(status.success),
    },
    {
      name: 'failure',
      minArgs: 0,
      maxArgs: 0,
      call: () => new data.BooleanData(status.failure),
    },
    {
      name: 'cancelled',
      minArgs: 0,
      maxArgs: 0,
      call: () => new data.BooleanData(status.cancelled),
    },
    {
      name: 'always',
      minArgs: 0,
      maxArgs: 0,
      call: () => new data.BooleanData(true),
    },
    {
      name: 'hashFiles',
      minArgs: 1,
      maxArgs: 255,
      call: (...args) => {
        const patterns = args.map((argument) => argument.coerceString());
        return new data.StringData(options.hashFiles?.(...patterns) ?? '');
      },
    },
  ];
}

function resolveStatus(
  status: Partial<ExpressionStatus> | undefined
): ExpressionStatus {
  const failure = status?.failure ?? false;
  const cancelled = status?.cancelled ?? false;
  return {
    success: status?.success ?? (!failure && !cancelled),
    failure,
    cancelled,
  };
}

function toExpressionData(
  value: unknown,
  ancestors: WeakSet<object>,
  caseSensitiveDictionary = false
): data.ExpressionData {
  if (value === null || value === undefined) {
    return new data.Null();
  }
  if (typeof value === 'string') {
    return new data.StringData(value);
  }
  if (typeof value === 'number') {
    return new data.NumberData(value);
  }
  if (typeof value === 'boolean') {
    return new data.BooleanData(value);
  }
  if (typeof value !== 'object') {
    throw new TypeError(`Unsupported expression value: ${typeof value}`);
  }
  if (ancestors.has(value)) {
    throw new TypeError('Expression contexts must not contain circular values');
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return new data.Array(
        ...Array.from(value, (item) => toExpressionData(item, ancestors))
      );
    }

    return new SafeExpressionDictionary(
      caseSensitiveDictionary,
      ...Object.entries(value).map(([key, item]) => ({
        key,
        value: toExpressionData(item, ancestors),
      }))
    );
  } finally {
    ancestors.delete(value);
  }
}

function fromExpressionData(value: data.ExpressionData): unknown {
  if (value instanceof data.Null) {
    return null;
  }
  if (value instanceof data.StringData) {
    return value.value;
  }
  if (value instanceof data.NumberData) {
    return value.value;
  }
  if (value instanceof data.BooleanData) {
    return value.value;
  }
  if (value instanceof data.Array) {
    return value.values().map(fromExpressionData);
  }
  if (value instanceof data.Dictionary) {
    return Object.fromEntries(
      value
        .pairs()
        .map(({ key, value: item }) => [key, fromExpressionData(item)])
    );
  }

  throw new TypeError('Unsupported expression result');
}

function interpolateMatches(
  value: string,
  matches: ExpressionMatch[],
  contexts: ExpressionContext,
  options: InterpolationOptions
): string {
  if (matches.length === 0) {
    return value;
  }

  const result: string[] = [];
  let resultBytes = 0;
  const append = (part: string): void => {
    resultBytes += utf8Bytes(part);
    if (
      options.maxOutputBytes !== undefined &&
      resultBytes > options.maxOutputBytes
    ) {
      throw new ExpressionOutputLimitError(
        'Expression result exceeded its output limit'
      );
    }
    result.push(part);
  };
  let offset = 0;
  for (const match of matches) {
    append(value.slice(offset, match.start));
    const evaluated = evaluateExpressionData(
      match.expression,
      contexts,
      options
    ).coerceString();
    append(options.transformExpressionResult?.(evaluated) ?? evaluated);
    offset = match.end;
  }
  append(value.slice(offset));
  return result.join('');
}

function transformExpressionStrings(
  value: unknown,
  transform: ((value: string) => string) | undefined
): unknown {
  if (!transform) {
    return value;
  }
  if (typeof value === 'string') {
    return transform(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => transformExpressionStrings(item, transform));
  }
  if (isPlainRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        transformExpressionStrings(item, transform),
      ])
    );
  }
  return value;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function unwrapExpression(value: string): string {
  const trimmed = value.trim();
  if (!trimmed.startsWith(EXPRESSION_OPEN)) {
    return value;
  }

  const matches = findExpressions(trimmed);
  const match = matches[0];
  if (
    matches.length === 1 &&
    match?.start === 0 &&
    match.end === trimmed.length
  ) {
    return match.expression;
  }
  return value;
}

function findExpressions(value: string): ExpressionMatch[] {
  const matches: ExpressionMatch[] = [];
  let searchFrom = 0;

  while (searchFrom < value.length) {
    const start = value.indexOf(EXPRESSION_OPEN, searchFrom);
    if (start === -1) {
      break;
    }

    let quoted = false;
    let end = -1;
    for (
      let index = start + EXPRESSION_OPEN.length;
      index < value.length - 1;
      index++
    ) {
      const current = value[index];
      const next = value[index + 1];
      if (current === "'") {
        if (quoted && next === "'") {
          index++;
          continue;
        }
        quoted = !quoted;
        continue;
      }
      if (!quoted && current === '}' && next === '}') {
        end = index;
        break;
      }
    }

    if (end === -1) {
      throw new SyntaxError(`Unclosed expression starting at offset ${start}`);
    }

    matches.push({
      start,
      end: end + 2,
      expression: value.slice(start + EXPRESSION_OPEN.length, end),
    });
    searchFrom = end + 2;
  }

  return matches;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
