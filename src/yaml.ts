import {
  isMap,
  isScalar,
  isSeq,
  Lexer,
  LineCounter,
  parseDocument,
} from 'yaml';
import type { ParsedNode } from 'yaml';

export const MAX_YAML_ISSUES = 100;
export const MAX_YAML_STRUCTURE_TOKENS = 64_000;
export const MAX_YAML_VALUE_DEPTH = 100;

export type BoundedYamlIssue = {
  message: string;
  line?: number;
  column?: number;
};

export type BoundedYamlResult =
  | { value: unknown; issues: [] }
  | { value?: undefined; issues: BoundedYamlIssue[] };

export function parseBoundedYaml(source: string): BoundedYamlResult {
  if (exceedsStructureLimit(source)) {
    return {
      issues: [
        {
          message: `YAML exceeds the ${MAX_YAML_STRUCTURE_TOKENS.toLocaleString('en-US')}-token structural safety limit`,
        },
      ],
    };
  }

  const lineCounter = new LineCounter();
  const document = parseDocument(source, {
    lineCounter,
    prettyErrors: false,
    uniqueKeys: false,
    version: '1.2',
  });
  if (document.errors.length > 0) {
    return {
      issues: boundedIssues(
        document.errors.slice(0, MAX_YAML_ISSUES + 1).map((error) => {
          const position = lineCounter.linePos(error.pos[0]);
          return {
            message: boundedText(error.message, 4096),
            ...(position.line > 0
              ? { line: position.line, column: position.col }
              : {}),
          };
        })
      ),
    };
  }

  const duplicateIssues = duplicateKeyIssues(document.contents, lineCounter);
  if (duplicateIssues.length > 0) {
    return { issues: duplicateIssues };
  }
  try {
    const value: unknown = document.toJS({ mapAsMap: false });
    if (!hasBoundedAcyclicStructure(value)) {
      return {
        issues: [
          {
            message:
              'YAML aliases must not create cyclic or excessively deep values',
          },
        ],
      };
    }
    return { value, issues: [] };
  } catch {
    return {
      issues: [
        {
          message:
            'YAML could not be converted within the alias expansion safety limit',
        },
      ],
    };
  }
}

function exceedsStructureLimit(source: string): boolean {
  let count = 0;
  const flowStack: string[] = [];
  const tokens = new Lexer().lex(source);
  for (;;) {
    const token = tokens.next();
    if (token.done) {
      return false;
    }
    count += 1;
    if (count > MAX_YAML_STRUCTURE_TOKENS) {
      return true;
    }
    if (token.value === '[' || token.value === '{') {
      flowStack.push(token.value);
    } else if (token.value === ']' || token.value === '}') {
      const opening = flowStack.pop();
      if (
        opening === undefined ||
        (token.value === ']' ? opening !== '[' : opening !== '{')
      ) {
        return true;
      }
    }
  }
}

function hasBoundedAcyclicStructure(value: unknown): boolean {
  const ancestors = new WeakSet<object>();
  const pending: Array<{
    value: unknown;
    depth: number;
    leaving?: boolean;
  }> = [{ value, depth: 0 }];
  while (pending.length > 0) {
    const current = pending.pop()!;
    if (typeof current.value !== 'object' || current.value === null) {
      continue;
    }
    if (current.leaving) {
      ancestors.delete(current.value);
      continue;
    }
    if (current.depth > MAX_YAML_VALUE_DEPTH || ancestors.has(current.value)) {
      return false;
    }
    ancestors.add(current.value);
    pending.push({ ...current, leaving: true });
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value);
    for (let index = children.length - 1; index >= 0; index -= 1) {
      pending.push({ value: children[index], depth: current.depth + 1 });
    }
  }
  return true;
}

function duplicateKeyIssues(
  contents: ParsedNode | null,
  lineCounter: LineCounter
): BoundedYamlIssue[] {
  const issues: BoundedYamlIssue[] = [];
  const pending: Array<ParsedNode | null> = [contents];
  while (pending.length > 0 && issues.length <= MAX_YAML_ISSUES) {
    const node = pending.pop();
    if (isMap(node)) {
      const seen = new Set<string>();
      for (const pair of node.items) {
        if (isScalar(pair.key)) {
          const signature = scalarKeySignature(pair.key.value);
          if (seen.has(signature)) {
            const offset = pair.key.range?.[0];
            const position =
              offset === undefined ? undefined : lineCounter.linePos(offset);
            issues.push({
              message: 'Map keys must be unique',
              ...(position?.line
                ? { line: position.line, column: position.col }
                : {}),
            });
            if (issues.length > MAX_YAML_ISSUES) {
              break;
            }
          } else {
            seen.add(signature);
          }
        }
        if (isParsedNode(pair.key)) {
          pending.push(pair.key);
        }
        if (isParsedNode(pair.value)) {
          pending.push(pair.value);
        }
      }
    } else if (isSeq(node)) {
      for (const item of node.items) {
        if (isParsedNode(item)) {
          pending.push(item);
        }
      }
    }
  }
  return boundedIssues(issues);
}

function scalarKeySignature(value: unknown): string {
  if (typeof value === 'number') {
    return `number:${Object.is(value, -0) ? '-0' : String(value)}`;
  }
  return `${typeof value}:${String(value)}`;
}

function isParsedNode(value: unknown): value is ParsedNode {
  return isScalar(value) || isMap(value) || isSeq(value);
}

function boundedIssues(issues: BoundedYamlIssue[]): BoundedYamlIssue[] {
  if (issues.length <= MAX_YAML_ISSUES) {
    return issues;
  }
  return [
    ...issues.slice(0, MAX_YAML_ISSUES),
    {
      message: `Additional YAML issues were omitted after the first ${MAX_YAML_ISSUES}`,
    },
  ];
}

function boundedText(value: string, maxBytes: number): string {
  if (
    value.length <= maxBytes &&
    new TextEncoder().encode(value).byteLength <= maxBytes
  ) {
    return value;
  }
  return new TextDecoder().decode(
    new TextEncoder().encode(value.slice(0, maxBytes)).slice(0, maxBytes)
  );
}
