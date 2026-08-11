import { parseWorkflow } from '@actions/workflow-parser';
import type { TraceWriter } from '@actions/workflow-parser';
import { GitHubWorkflowValidationError } from './errors';
import type {
  CompatibilityWarning,
  GitHubWorkflow,
  ParsedGitHubAction,
  WorkflowTriggerConfiguration,
  WorkflowTriggerEvent,
} from './types';
import { parseBoundedYaml } from './yaml';

const DEFAULT_WORKFLOW_PATH = '<workflow>';
export const MAX_WORKFLOW_SOURCE_BYTES = 1024 * 1024;
const MAX_WORKFLOW_NAME_BYTES = 4096;
const MAX_JOB_IDENTIFIER_BYTES = 512;
const MAX_STEP_IDENTIFIER_BYTES = 512;
const MAX_PARSE_JOBS = 1000;
const MAX_PARSE_STEPS = 5000;
const MAX_WORKFLOW_PARSER_ISSUES = 100;

export function parseGitHubAction(
  source: string,
  path = DEFAULT_WORKFLOW_PATH
): ParsedGitHubAction {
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
    warnings: compatibilityWarnings(value, path),
  };
}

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

function compatibilityWarnings(
  workflow: GitHubWorkflow,
  path: string
): CompatibilityWarning[] {
  const name = scalarString(workflow.name) || path;
  const warnings: CompatibilityWarning[] = [];
  if (workflow.permissions !== undefined) {
    warnings.push(
      warning(name, path, 'permissions', 'WORKFLOW_PERMISSIONS_NOOP', {
        message:
          '`permissions` is a GitHub token policy and has no effect without GitHub Actions.',
        behavior: 'no-op',
      })
    );
  }
  if (workflow.concurrency !== undefined) {
    warnings.push(
      warning(name, path, 'concurrency', 'WORKFLOW_CONCURRENCY_NOOP', {
        message:
          '`concurrency` does not cancel or serialize Cloudflare Workflow instances.',
        behavior: 'no-op',
      })
    );
  }

  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    for (const [field, code, message] of [
      [
        'permissions',
        'JOB_PERMISSIONS_NOOP',
        'Job permissions have no effect without a GitHub token.',
      ],
      [
        'concurrency',
        'JOB_CONCURRENCY_NOOP',
        'Job concurrency does not cancel or serialize Cloudflare runners.',
      ],
      [
        'container',
        'JOB_CONTAINER_NOOP',
        'Job containers are not nested inside the Cloudflare Sandbox container.',
      ],
      [
        'services',
        'JOB_SERVICES_NOOP',
        'Service containers are not started in the Cloudflare Sandbox.',
      ],
      [
        'snapshot',
        'JOB_SNAPSHOT_NOOP',
        'GitHub custom runner images are not generated from Cloudflare Sandbox snapshots.',
      ],
      [
        'environment',
        'JOB_ENVIRONMENT_NOOP',
        'GitHub environments, approvals, and deployments are not contacted.',
      ],
    ] as const) {
      if (job[field] !== undefined) {
        warnings.push(
          warning(name, path, field, code, {
            message,
            behavior: 'no-op',
            job: jobId,
          })
        );
      }
    }
    if (job.uses !== undefined) {
      warnings.push(
        warning(name, path, 'reusable-workflows', 'REUSABLE_WORKFLOW_NOOP', {
          message:
            'Reusable workflow jobs are accepted but skipped; import the called workflow directly.',
          behavior: 'no-op',
          job: jobId,
        })
      );
    }
  }
  return warnings;
}

function warning(
  workflow: string,
  path: string,
  feature: string,
  code: string,
  details: Pick<CompatibilityWarning, 'message' | 'behavior'> & {
    job?: string;
  }
): CompatibilityWarning {
  return {
    workflow: boundedText(workflow, 1024),
    path: boundedText(path, 1024),
    feature: boundedText(feature, 256),
    code: boundedText(code, 256),
    message: boundedText(details.message, 4096),
    behavior: details.behavior,
    ...(details.job ? { job: boundedText(details.job, 512) } : {}),
  };
}

function scalarString(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

function fitsUtf8Limit(value: string, maxBytes: number): boolean {
  return (
    value.length <= maxBytes &&
    new TextEncoder().encode(value).byteLength <= maxBytes
  );
}

function boundedText(value: string, maxBytes: number): string {
  if (fitsUtf8Limit(value, maxBytes)) {
    return value;
  }
  const candidate = value.slice(0, maxBytes);
  return new TextDecoder().decode(
    new TextEncoder().encode(candidate).slice(0, maxBytes)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
