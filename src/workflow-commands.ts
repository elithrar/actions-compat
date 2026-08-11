import type { GitHubAnnotation } from './types';

export type ParsedWorkflowCommands = {
  stdout: string;
  annotations: GitHubAnnotation[];
  masks: string[];
  maskOverflow: boolean;
  invalidStopToken: boolean;
};

export type WorkflowCommandMaskScanResult = {
  masks: string[];
  maskOverflow: boolean;
  invalidStopToken: boolean;
};

export const MAX_WORKFLOW_COMMAND_ANNOTATIONS = 100;

export const WORKFLOW_COMMAND_SCAN_LIMITS = {
  minimumBudgetCharacters: 1024,
  maxPendingLineCharacters: 64 * 1024,
  maxMasks: 256,
  maxMaskCharacters: 256 * 1024,
} as const;

export class WorkflowCommandMaskScanner {
  private pending = '';
  private discardingLine = false;
  private commandLineOverflow = false;
  private resumeToken: string | undefined;
  private invalidStopToken = false;
  private readonly lineLimit: number;
  private readonly collectedMasks: BoundedMaskCollection;

  constructor(
    memoryBudgetCharacters = WORKFLOW_COMMAND_SCAN_LIMITS.maxMaskCharacters
  ) {
    const budget = normalizedMemoryBudget(memoryBudgetCharacters);
    this.lineLimit = Math.min(
      budget,
      WORKFLOW_COMMAND_SCAN_LIMITS.maxPendingLineCharacters
    );
    this.collectedMasks = new BoundedMaskCollection(
      Math.min(budget, WORKFLOW_COMMAND_SCAN_LIMITS.maxMaskCharacters)
    );
  }

  write(chunk: string): void {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf('\n', offset);
      const end = newline < 0 ? chunk.length : newline;
      this.appendLinePart(chunk, offset, end);
      if (newline < 0) {
        break;
      }
      this.completeLine();
      offset = newline + 1;
    }
  }

  finish(): WorkflowCommandMaskScanResult {
    if (this.pending && !this.discardingLine) {
      this.scanLine(stripCarriageReturn(this.pending));
    }
    this.pending = '';
    this.discardingLine = false;
    return {
      masks: this.collectedMasks.values(),
      maskOverflow:
        this.commandLineOverflow || this.collectedMasks.overflowed(),
      invalidStopToken: this.invalidStopToken,
    };
  }

  private appendLinePart(source: string, start: number, end: number): void {
    if (this.discardingLine) {
      return;
    }
    if (this.pending.length + end - start > this.lineLimit) {
      const available = Math.max(0, this.lineLimit - this.pending.length);
      this.pending += source.slice(start, start + available);
      const prefix = this.pending.trimStart();
      if (!prefix || prefix.startsWith('::')) {
        this.commandLineOverflow = true;
      }
      this.pending = '';
      this.discardingLine = true;
      return;
    }
    this.pending += source.slice(start, end);
  }

  private completeLine(): void {
    if (!this.discardingLine) {
      this.scanLine(stripCarriageReturn(this.pending));
    }
    this.pending = '';
    this.discardingLine = false;
  }

  private scanLine(line: string): void {
    const command = parseCommandLine(line);
    if (!command) {
      return;
    }
    if (command.name === 'add-mask') {
      // stdout/stderr interleaving is unavailable, so local stop state cannot
      // safely suppress a mask that may follow a resume in the other stream.
      this.collectedMasks.addAll(expandMaskValues(command.message));
    }
    if (command.name === 'stop-commands') {
      if (invalidStopCommandToken(command.message)) {
        this.invalidStopToken = true;
      } else {
        if (command.message.length > 6) {
          this.collectedMasks.addAll([command.message]);
        }
        if (!this.resumeToken) {
          this.resumeToken = command.message;
        }
      }
    }
    if (this.resumeToken) {
      if (command.name === this.resumeToken.toLowerCase()) {
        this.resumeToken = undefined;
      }
      return;
    }
  }
}

export function mergeWorkflowCommandMasks(
  target: string[],
  additions: Iterable<string>,
  memoryBudgetCharacters: number
): boolean {
  const collection = new BoundedMaskCollection(
    maskCharacterLimit(memoryBudgetCharacters)
  );
  collection.addAll(target);
  collection.addAll(additions);
  target.splice(0, target.length, ...collection.values());
  return collection.overflowed();
}

export function parseWorkflowCommands(
  source: string,
  memoryBudgetCharacters = WORKFLOW_COMMAND_SCAN_LIMITS.maxMaskCharacters
): ParsedWorkflowCommands {
  const annotations: GitHubAnnotation[] = [];
  const maskCollection = new BoundedMaskCollection(
    maskCharacterLimit(memoryBudgetCharacters)
  );
  const lineLimit = maskLineLimit(memoryBudgetCharacters);
  const sanitizedLines: string[] = [];
  let resumeToken: string | undefined;
  let invalidStopToken = false;

  const lines = source.split(/(\r?\n)/);
  for (let index = 0; index < lines.length; index += 2) {
    const line = lines[index] ?? '';
    const lineEnding = lines[index + 1] ?? '';
    const command = parseCommandLine(line);
    if (!command) {
      sanitizedLines.push(line, lineEnding);
      continue;
    }
    if (command.name === 'add-mask') {
      if (line.trimStart().length > lineLimit) {
        maskCollection.markOverflow();
      } else {
        maskCollection.addAll(expandMaskValues(command.message));
      }
      sanitizedLines.push(sanitizeAddMaskLine(line), lineEnding);
      continue;
    }
    if (command.name === 'stop-commands') {
      if (invalidStopCommandToken(command.message)) {
        invalidStopToken = true;
      } else {
        if (command.message.length > 6) {
          maskCollection.addAll([command.message]);
        }
        if (!resumeToken) {
          resumeToken = command.message;
        }
      }
      sanitizedLines.push(line, lineEnding);
      continue;
    }
    if (resumeToken) {
      if (command.name === resumeToken.toLowerCase()) {
        resumeToken = undefined;
      }
      sanitizedLines.push(line, lineEnding);
      continue;
    }
    if (
      (command.name === 'debug' ||
        command.name === 'notice' ||
        command.name === 'warning' ||
        command.name === 'error') &&
      annotations.length < MAX_WORKFLOW_COMMAND_ANNOTATIONS
    ) {
      const properties = parseProperties(command.properties);
      annotations.push({
        level: command.name,
        message: command.message,
        ...(properties.title ? { title: properties.title } : {}),
        ...(properties.file ? { file: properties.file } : {}),
        ...numberProperty(properties.line, 'line'),
        ...numberProperty(properties.col ?? properties.column, 'column'),
      });
    }
    sanitizedLines.push(line, lineEnding);
  }

  const masks = maskCollection.values();
  const maskOverflow = maskCollection.overflowed();
  const unsafe = maskOverflow || invalidStopToken;
  const stdout = unsafe ? '' : redactValues(sanitizedLines.join(''), masks);
  return {
    stdout,
    annotations: unsafe
      ? []
      : annotations.map((annotation) => ({
          ...annotation,
          message: redactValues(annotation.message, masks),
        })),
    masks: uniqueValues(masks),
    maskOverflow,
    invalidStopToken,
  };
}

export function redactValues(
  source: string,
  values: readonly string[]
): string {
  let offset = 0;
  let redacted = '';
  for (const [start, end] of overlappingValueRanges(source, values)) {
    redacted +=
      source.slice(offset, start) + '*'.repeat(Math.min(3, end - start));
    offset = end;
  }
  return redacted + source.slice(offset);
}

export function* overlappingValueRanges(
  source: string,
  values: readonly string[]
): Generator<readonly [start: number, end: number]> {
  const candidates = [...new Set(values.filter(Boolean))].sort(
    (left, right) => right.length - left.length
  );
  let offset = 0;
  while (offset < source.length) {
    let start = source.length;
    let end = source.length;
    for (const candidate of candidates) {
      const index = source.indexOf(candidate, offset);
      if (index < 0 || index > start) {
        continue;
      }
      if (index < start) {
        start = index;
        end = index + candidate.length;
      } else {
        end = Math.max(end, index + candidate.length);
      }
    }
    if (start === source.length) {
      return;
    }

    let searchOffset = start + 1;
    while (searchOffset < end) {
      let nextStart = end;
      let nextEnd = end;
      for (const candidate of candidates) {
        const index = source.indexOf(candidate, searchOffset);
        if (index < 0 || index >= end || index > nextStart) {
          continue;
        }
        if (index < nextStart) {
          nextStart = index;
          nextEnd = index + candidate.length;
        } else {
          nextEnd = Math.max(nextEnd, index + candidate.length);
        }
      }
      if (nextStart === end) {
        break;
      }
      end = Math.max(end, nextEnd);
      searchOffset = nextStart + 1;
    }

    yield [start, end];
    offset = end;
  }
}

function parseProperties(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of source.split(',')) {
    const separator = entry.indexOf('=');
    if (separator > 0) {
      Object.defineProperty(
        result,
        entry.slice(0, separator).trim().toLowerCase(),
        {
          value: decodePropertyValue(entry.slice(separator + 1)),
          configurable: true,
          enumerable: true,
          writable: true,
        }
      );
    }
  }
  return result;
}

function parseCommandLine(
  line: string
): { name: string; properties: string; message: string } | undefined {
  const message = line.trimStart();
  if (!message.startsWith('::')) {
    return undefined;
  }
  const endIndex = message.indexOf('::', 2);
  if (endIndex < 0) {
    return undefined;
  }
  const commandInfo = message.slice(2, endIndex);
  const spaceIndex = commandInfo.indexOf(' ');
  const name = spaceIndex < 0 ? commandInfo : commandInfo.slice(0, spaceIndex);
  if (!name) {
    return undefined;
  }
  return {
    name: name.toLowerCase(),
    properties: spaceIndex < 0 ? '' : commandInfo.slice(spaceIndex + 1).trim(),
    message: decodeCommandValue(message.slice(endIndex + 2)),
  };
}

function sanitizeAddMaskLine(line: string): string {
  return `${line.slice(0, line.length - line.trimStart().length)}::add-mask::***`;
}

function expandMaskValues(value: string): string[] {
  if (!value.trim()) {
    return [];
  }
  return uniqueValues([
    value,
    ...value
      .split(/[\r\n]/)
      .map((line) => line.trim())
      .filter(Boolean),
  ]);
}

function stripCarriageReturn(value: string): string {
  return value.endsWith('\r') ? value.slice(0, -1) : value;
}

function uniqueValues(values: readonly string[]): string[] {
  return [...new Set(values)];
}

class BoundedMaskCollection {
  private readonly collected: string[] = [];
  private readonly seen = new Set<string>();
  private collectedCharacters = 0;
  private overflow = false;

  constructor(private readonly characterLimit: number) {}

  addAll(values: Iterable<string>): void {
    for (const value of values) {
      if (!value || this.seen.has(value)) {
        continue;
      }
      if (
        this.collected.length >= WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks ||
        this.collectedCharacters + value.length > this.characterLimit
      ) {
        this.overflow = true;
        continue;
      }
      this.seen.add(value);
      this.collected.push(value);
      this.collectedCharacters += value.length;
    }
  }

  values(): string[] {
    return [...this.collected];
  }

  markOverflow(): void {
    this.overflow = true;
  }

  overflowed(): boolean {
    return this.overflow;
  }
}

function maskCharacterLimit(memoryBudgetCharacters: number): number {
  return Math.min(
    normalizedMemoryBudget(memoryBudgetCharacters),
    WORKFLOW_COMMAND_SCAN_LIMITS.maxMaskCharacters
  );
}

function maskLineLimit(memoryBudgetCharacters: number): number {
  return Math.min(
    normalizedMemoryBudget(memoryBudgetCharacters),
    WORKFLOW_COMMAND_SCAN_LIMITS.maxPendingLineCharacters
  );
}

function normalizedMemoryBudget(memoryBudgetCharacters: number): number {
  return Number.isSafeInteger(memoryBudgetCharacters) &&
    memoryBudgetCharacters > 0
    ? Math.max(
        WORKFLOW_COMMAND_SCAN_LIMITS.minimumBudgetCharacters,
        memoryBudgetCharacters
      )
    : WORKFLOW_COMMAND_SCAN_LIMITS.minimumBudgetCharacters;
}

const REGISTERED_WORKFLOW_COMMANDS = new Set([
  'add-mask',
  'add-matcher',
  'add-path',
  'debug',
  'echo',
  'endgroup',
  'error',
  'group',
  'notice',
  'remove-matcher',
  'save-state',
  'set-env',
  'set-output',
  'stop-commands',
  'warning',
]);

function invalidStopCommandToken(value: string): boolean {
  const normalized = value.toLowerCase();
  return (
    !value ||
    normalized === 'pause-logging' ||
    REGISTERED_WORKFLOW_COMMANDS.has(normalized)
  );
}

function numberProperty(
  value: string | undefined,
  key: 'line' | 'column'
): Partial<Record<'line' | 'column', number>> {
  if (!value || !/^\d+$/.test(value)) {
    return {};
  }
  return { [key]: Number(value) };
}

function decodeCommandValue(value: string): string {
  return value
    .replaceAll(/%0D/gi, '\r')
    .replaceAll(/%0A/gi, '\n')
    .replaceAll(/%25/gi, '%');
}

function decodePropertyValue(value: string): string {
  return decodeCommandValue(value)
    .replaceAll(/%3A/gi, ':')
    .replaceAll(/%2C/gi, ',');
}
