import { parseWorkflow } from '@actions/workflow-parser';
import type { TraceWriter } from '@actions/workflow-parser';
import {
  ActionsCompatConfigurationError,
  GitHubWorkflowValidationError,
} from './errors';
import { deriveCompatibilityWarnings } from './compatibility-warnings';
import type {
  GitHubWorkflow,
  ParsedGitHubWorkflow,
  WorkflowTriggerConfiguration,
  WorkflowTriggerEvent,
} from './types';
import { parseBoundedYaml } from './yaml';
import { utf8Prefix } from './text';

const DEFAULT_WORKFLOW_PATH = '<workflow>';
export const MAX_WORKFLOW_SOURCE_BYTES = 1024 * 1024;
const MAX_WORKFLOW_NAME_BYTES = 4096;
const MAX_JOB_IDENTIFIER_BYTES = 512;
const MAX_STEP_IDENTIFIER_BYTES = 512;
const MAX_PARSE_JOBS = 1000;
const MAX_PARSE_STEPS = 5000;
const MAX_WORKFLOW_PARSER_ISSUES = 100;

export function parseGitHubWorkflow(
  source: string,
  path = DEFAULT_WORKFLOW_PATH
): ParsedGitHubWorkflow {
  if (typeof source !== 'string') {
    throw new ActionsCompatConfigurationError('source', 'must be a string');
  }
  if (
    typeof path !== 'string' ||
    path.length === 0 ||
    !fitsUtf8Limit(path, 1024)
  ) {
    throw new ActionsCompatConfigurationError(
      'path',
      'must be a non-empty string no longer than 1024 UTF-8 bytes'
    );
  }
  if (!fitsUtf8Limit(source, MAX_WORKFLOW_SOURCE_BYTES)) {
    throw new GitHubWorkflowValidationError(path, [
      {
        message: `Workflow exceeds the ${MAX_WORKFLOW_SOURCE_BYTES}-byte limit`,
      },
    ]);
  }
  const yaml = parseBoundedYaml(source);
  if (yaml.value === undefined) {
    throw new GitHubWorkflowValidationError(path, yaml.issues);
  }
  const rawValue = yaml.value;
  if (!isWorkflow(rawValue)) {
    throw new GitHubWorkflowValidationError(path, [
      { message: 'Workflow must contain an `on` trigger and a `jobs` mapping' },
    ]);
  }
  const value = normalizeTriggerFilters(rawValue);
  validateStructuralBounds(value, path);
  if (usesConcurrentSteps(value)) {
    throw new GitHubWorkflowValidationError(path, [
      {
        message:
          'Background, wait, cancel, and parallel steps are unsupported because live runner processes cannot cross Cloudflare Sandbox snapshots.',
      },
    ]);
  }

  const parserTrace = new BoundedWorkflowParserTrace();
  let parsed: ReturnType<typeof parseWorkflow>;
  try {
    parsed = parseWorkflow(
      { name: boundedText(path, 1024), content: source },
      parserTrace
    );
  } catch (error) {
    if (!(error instanceof WorkflowParserIssueLimitError)) {
      throw error;
    }
    throw new GitHubWorkflowValidationError(path, [
      ...parserTrace.messages.map((message) => ({ message })),
      {
        message: `Additional validation issues were omitted after the first ${MAX_WORKFLOW_PARSER_ISSUES}`,
      },
    ]);
  }
  const parserErrors = parsed.context.errors.getErrors();
  const issues = parserErrors
    .slice(0, MAX_WORKFLOW_PARSER_ISSUES)
    .map((error) => ({
      message: boundedText(error.message, 4096),
      line: error.range?.start.line,
      column: error.range?.start.column,
    }));
  if (parserErrors.length > MAX_WORKFLOW_PARSER_ISSUES) {
    issues.push({
      message: `Additional validation issues were omitted after the first ${MAX_WORKFLOW_PARSER_ISSUES}`,
      line: undefined,
      column: undefined,
    });
  }
  if (issues.length > 0 || !parsed.value) {
    throw new GitHubWorkflowValidationError(
      path,
      issues.length > 0 ? issues : [{ message: 'Workflow is empty' }]
    );
  }

  return {
    path,
    workflow: value,
    warnings: deriveCompatibilityWarnings(value, path),
  };
}

/** @deprecated Use `parseGitHubWorkflow`. */
export const parseGitHubAction = parseGitHubWorkflow;

class WorkflowParserIssueLimitError extends Error {}

class BoundedWorkflowParserTrace implements TraceWriter {
  readonly messages: string[] = [];

  error(message: string): void {
    this.messages.push(boundedText(message, 4096));
    if (this.messages.length >= MAX_WORKFLOW_PARSER_ISSUES) {
      throw new WorkflowParserIssueLimitError();
    }
  }

  info(): void {}

  verbose(): void {}
}

function validateStructuralBounds(
  workflow: GitHubWorkflow,
  path: string
): void {
  const issues: Array<{ message: string }> = [];
  const name = scalarString(workflow.name);
  if (!fitsUtf8Limit(name, MAX_WORKFLOW_NAME_BYTES)) {
    issues.push({
      message: `Workflow name exceeds the ${MAX_WORKFLOW_NAME_BYTES}-byte metadata limit`,
    });
  }
  const jobs = Object.entries(workflow.jobs);
  if (jobs.length > MAX_PARSE_JOBS) {
    issues.push({
      message: `Workflow defines more than ${MAX_PARSE_JOBS.toLocaleString('en-US')} jobs`,
    });
  }
  let stepCount = 0;
  for (const [jobId, job] of jobs) {
    if (!fitsUtf8Limit(jobId, MAX_JOB_IDENTIFIER_BYTES)) {
      issues.push({
        message: `A job identifier exceeds the ${MAX_JOB_IDENTIFIER_BYTES}-byte metadata limit`,
      });
      break;
    }
    if (!isRecord(job)) {
      issues.push({
        message: `Job ${boundedText(jobId, 512)} must be a mapping`,
      });
      continue;
    }
    stepCount += Array.isArray(job.steps) ? job.steps.length : 0;
    for (const step of Array.isArray(job.steps) ? job.steps : []) {
      if (
        isRecord(step) &&
        typeof step.id === 'string' &&
        !fitsUtf8Limit(step.id, MAX_STEP_IDENTIFIER_BYTES)
      ) {
        issues.push({
          message: `A step identifier exceeds the ${MAX_STEP_IDENTIFIER_BYTES}-byte metadata limit`,
        });
        break;
      }
    }
    if (stepCount > MAX_PARSE_STEPS) {
      issues.push({
        message: `Workflow defines more than ${MAX_PARSE_STEPS.toLocaleString('en-US')} top-level steps`,
      });
      break;
    }
  }
  if (issues.length > 0) {
    throw new GitHubWorkflowValidationError(path, issues);
  }
}

function normalizeTriggerFilters(workflow: GitHubWorkflow): GitHubWorkflow {
  if (!isRecord(workflow.on)) {
    return workflow;
  }
  let changed = false;
  const events = Object.entries(workflow.on).map(
    ([event, value]): [string, WorkflowTriggerEvent] => {
      if (!isRecord(value)) {
        return [event, value];
      }
      const configuration: WorkflowTriggerConfiguration = { ...value };
      let eventChanged = false;
      for (const field of TRIGGER_FILTER_FIELDS) {
        const normalized = normalizeTriggerFilter(configuration[field]);
        if (normalized !== undefined) {
          configuration[field] = normalized;
          eventChanged = true;
        }
      }
      changed ||= eventChanged;
      return [event, eventChanged ? configuration : value];
    }
  );
  return changed ? { ...workflow, on: Object.fromEntries(events) } : workflow;
}

const TRIGGER_FILTER_FIELDS = [
  'branches',
  'branches-ignore',
  'tags',
  'tags-ignore',
  'paths',
  'paths-ignore',
  'types',
  'versions',
  'names',
  'workflows',
] as const;

function normalizeTriggerFilter(value: unknown): string[] | undefined {
  if (isTriggerFilterScalar(value)) {
    return [String(value)];
  }
  if (
    Array.isArray(value) &&
    value.every((item) => isTriggerFilterScalar(item)) &&
    value.some((item) => typeof item !== 'string')
  ) {
    return value.map(String);
  }
  return undefined;
}

function isTriggerFilterScalar(
  value: unknown
): value is string | number | boolean {
  return (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  );
}

function usesConcurrentSteps(workflow: GitHubWorkflow): boolean {
  return Object.values(workflow.jobs).some(
    (job) =>
      isRecord(job) &&
      Array.isArray(job.steps) &&
      job.steps.some(concurrentStep)
  );
}

function concurrentStep(step: unknown): boolean {
  if (!isRecord(step)) {
    return false;
  }
  return (
    'background' in step ||
    'wait' in step ||
    'wait-all' in step ||
    'cancel' in step ||
    'parallel' in step
  );
}

function isWorkflow(value: unknown): value is GitHubWorkflow {
  return (
    isRecord(value) &&
    'on' in value &&
    isRecord(value.jobs) &&
    Object.keys(value.jobs).length > 0
  );
}

function fitsUtf8Limit(value: string, maxBytes: number): boolean {
  return (
    value.length <= maxBytes &&
    new TextEncoder().encode(value).byteLength <= maxBytes
  );
}

function scalarString(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

function boundedText(value: string, maxBytes: number): string {
  return utf8Prefix(value, maxBytes);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
