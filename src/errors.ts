import type { GitHubWorkflowRunResult } from './types';
import { utf8Prefix } from './text';

export type ActionsCompatErrorPhase =
  | 'configure'
  | 'load'
  | 'parse'
  | 'plan'
  | 'execute'
  | 'report';

export const ACTIONS_COMPAT_ERROR_CODES = [
  'EXPRESSION_EVALUATION_FAILED',
  'INVALID_OPTION',
  'JOB_DEPENDENCY_CYCLE',
  'JOB_DEPENDENCY_INVALID',
  'LOCAL_ACTION_METADATA_INVALID',
  'MATRIX_INVALID',
  'PROTECTED_VALUE_LIMIT_EXCEEDED',
  'STEP_ENVIRONMENT_LIMIT_EXCEEDED',
  'WORKFLOW_LOAD_FAILED',
  'WORKFLOW_RESOURCE_LIMIT',
  'WORKFLOW_RUN_FAILED',
  'WORKFLOW_VALIDATION_FAILED',
] as const;

export type ActionsCompatErrorCode =
  (typeof ACTIONS_COMPAT_ERROR_CODES)[number];

export type ActionsCompatErrorContext = {
  workflowPath?: string;
  job?: string;
  jobInstance?: string;
  step?: string;
  feature?: string;
  actionPath?: string;
};

export type WorkflowValidationIssue = ActionsCompatErrorContext & {
  code?: string;
  message: string;
  line?: number;
  column?: number;
};

export type ActionsCompatErrorOptions = {
  phase: ActionsCompatErrorPhase;
  context?: ActionsCompatErrorContext;
  cause?: unknown;
};

export type ActionsCompatErrorJson = {
  name: string;
  code: ActionsCompatErrorCode;
  phase: ActionsCompatErrorPhase;
  message: string;
  context: Readonly<ActionsCompatErrorContext>;
  [key: string]: unknown;
};

const MAX_VALIDATION_ISSUES = 100;
const MAX_VALIDATION_MESSAGE_BYTES = 4096;
const MAX_VALIDATION_PATH_BYTES = 1024;
const MAX_ERROR_MESSAGE_BYTES = 16 * 1024;
const MAX_ERROR_MESSAGE_ITEMS = 20;
const ACTIONS_COMPAT_ERROR_BRAND = Symbol.for(
  'actions-compat.ActionsCompatError'
);

export class ActionsCompatError extends Error {
  readonly code: ActionsCompatErrorCode;
  readonly phase: ActionsCompatErrorPhase;
  readonly context: Readonly<ActionsCompatErrorContext>;

  constructor(
    message: string,
    code: ActionsCompatErrorCode,
    options: ActionsCompatErrorOptions
  ) {
    super(boundedText(message, MAX_ERROR_MESSAGE_BYTES), {
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
    this.name = 'ActionsCompatError';
    Object.defineProperty(this, ACTIONS_COMPAT_ERROR_BRAND, { value: true });
    this.code = code;
    this.phase = options.phase;
    this.context = Object.freeze(boundedContext(options.context));
  }

  static [Symbol.hasInstance](value: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, value)) {
      return true;
    }
    if (typeof value !== 'object' || value === null) {
      return false;
    }
    const candidate = value as {
      name?: unknown;
      [ACTIONS_COMPAT_ERROR_BRAND]?: unknown;
    };
    return (
      candidate[ACTIONS_COMPAT_ERROR_BRAND] === true &&
      (this.name === 'ActionsCompatError' || candidate.name === this.name)
    );
  }

  toJSON(): ActionsCompatErrorJson {
    return {
      name: this.name,
      code: this.code,
      phase: this.phase,
      message: this.message,
      context: this.context,
    };
  }
}

export class ActionsCompatConfigurationError extends ActionsCompatError {
  readonly option: string;

  constructor(option: string, problem: string, options?: { cause?: unknown }) {
    const safeOption = boundedText(option, MAX_VALIDATION_PATH_BYTES);
    super(
      `Invalid actions-compat option ${safeOption}: ${problem}`,
      'INVALID_OPTION',
      {
        phase: 'configure',
        context: { feature: safeOption },
        cause: options?.cause,
      }
    );
    this.name = 'ActionsCompatConfigurationError';
    this.option = safeOption;
  }

  override toJSON(): ActionsCompatErrorJson {
    return { ...super.toJSON(), option: this.option };
  }
}

export class GitHubWorkflowValidationError extends ActionsCompatError {
  readonly path: string;
  readonly issues: WorkflowValidationIssue[];

  constructor(
    path: string,
    issues: WorkflowValidationIssue[],
    options: {
      code?: ActionsCompatErrorCode;
      phase?: ActionsCompatErrorPhase;
      context?: ActionsCompatErrorContext;
      cause?: unknown;
    } = {}
  ) {
    const safePath = boundedText(path, MAX_VALIDATION_PATH_BYTES);
    const safeIssues = issues.slice(0, MAX_VALIDATION_ISSUES).map(boundedIssue);
    if (issues.length > MAX_VALIDATION_ISSUES) {
      safeIssues.push({
        message: `Additional validation issues were omitted after the first ${MAX_VALIDATION_ISSUES}`,
      });
    }
    super(
      validationErrorMessage(safePath, safeIssues, issues.length),
      options.code ?? 'WORKFLOW_VALIDATION_FAILED',
      {
        phase: options.phase ?? 'parse',
        context: { ...options.context, workflowPath: safePath },
        cause: options.cause,
      }
    );
    this.name = 'GitHubWorkflowValidationError';
    this.path = safePath;
    this.issues = safeIssues;
  }

  override toJSON(): ActionsCompatErrorJson {
    return { ...super.toJSON(), path: this.path, issues: this.issues };
  }
}

export class GitHubWorkflowRunError extends ActionsCompatError {
  readonly result: GitHubWorkflowRunResult;

  constructor(result: GitHubWorkflowRunResult) {
    const failedJobs = result.jobs.filter(
      (job) => job.conclusion === 'failure'
    );
    const firstFailedStep = failedJobs
      .flatMap((job) =>
        job.steps
          .map((step) => ({
            job: job.baseId,
            jobInstance: job.id,
            step,
          }))
          .filter(({ step }) => step.conclusion === 'failure')
      )
      .at(0);
    const details = firstFailedStep
      ? `${firstFailedStep.jobInstance}/${firstFailedStep.step.id}${firstFailedStep.step.exitCode === null ? '' : ` exited ${firstFailedStep.step.exitCode}`}`
      : failedJobs.length > 0
        ? failedJobs
            .slice(0, MAX_ERROR_MESSAGE_ITEMS)
            .map((job) => job.id)
            .join(', ')
        : '';
    const hiddenFailedJobs = firstFailedStep
      ? Math.max(0, failedJobs.length - 1)
      : Math.max(0, failedJobs.length - MAX_ERROR_MESSAGE_ITEMS);
    super(
      `${result.workflow.name} failed${details ? `: ${details}` : ''}${hiddenFailedJobs > 0 ? ` and ${hiddenFailedJobs} more job${hiddenFailedJobs === 1 ? '' : 's'}` : ''}`,
      'WORKFLOW_RUN_FAILED',
      {
        phase: 'execute',
        context: {
          workflowPath: result.workflow.path,
          ...(firstFailedStep
            ? {
                job: firstFailedStep.job,
                jobInstance: firstFailedStep.jobInstance,
                step: firstFailedStep.step.id,
              }
            : {}),
        },
      }
    );
    this.name = 'GitHubWorkflowRunError';
    this.result = result;
  }

  override toJSON(): ActionsCompatErrorJson {
    const failedJobs = this.result.jobs.filter(
      (job) => job.conclusion === 'failure'
    );
    return {
      ...super.toJSON(),
      result: {
        workflowInstanceId: this.result.workflowInstanceId,
        workflow: this.result.workflow,
        event: this.result.event,
        conclusion: this.result.conclusion,
        failedJobs: failedJobs
          .slice(0, MAX_ERROR_MESSAGE_ITEMS)
          .map((job) => job.id),
        failedJobCount: failedJobs.length,
        failedJobsTruncated: failedJobs.length > MAX_ERROR_MESSAGE_ITEMS,
        warningCount: this.result.warnings.length,
      },
    };
  }
}

function formatIssue(path: string, issue: WorkflowValidationIssue): string {
  const location =
    issue.line === undefined
      ? path
      : `${path}:${issue.line}${issue.column === undefined ? '' : `:${issue.column}`}`;
  const context = [issue.job, issue.jobInstance, issue.step, issue.actionPath]
    .filter(Boolean)
    .join('/');
  return `${location}${context ? ` (${context})` : ''}: ${issue.message}`;
}

function validationErrorMessage(
  path: string,
  issues: WorkflowValidationIssue[],
  totalIssues: number
): string {
  const prefix = `Invalid GitHub Actions workflow ${path}: `;
  const rendered: string[] = [];
  const maximumItems = Math.min(MAX_ERROR_MESSAGE_ITEMS, issues.length);
  for (let index = 0; index < maximumItems; index += 1) {
    const item = formatIssue(path, issues[index]!);
    const included = rendered.length + 1;
    const omitted = totalIssues - included;
    const suffix = omittedIssueSuffix(omitted);
    const candidate = `${prefix}${[...rendered, item, ...(suffix ? [suffix] : [])].join('; ')}`;
    if (
      new TextEncoder().encode(candidate).byteLength > MAX_ERROR_MESSAGE_BYTES
    ) {
      break;
    }
    rendered.push(item);
  }
  const suffix = omittedIssueSuffix(totalIssues - rendered.length);
  return `${prefix}${[...rendered, ...(suffix ? [suffix] : [])].join('; ')}`;
}

function omittedIssueSuffix(count: number): string {
  return count > 0
    ? `and ${count} more validation issue${count === 1 ? '' : 's'}`
    : '';
}

function boundedIssue(issue: WorkflowValidationIssue): WorkflowValidationIssue {
  return {
    message: boundedText(issue.message, MAX_VALIDATION_MESSAGE_BYTES),
    ...(issue.code === undefined
      ? {}
      : { code: boundedText(issue.code, MAX_VALIDATION_PATH_BYTES) }),
    ...(issue.line === undefined ? {} : { line: issue.line }),
    ...(issue.column === undefined ? {} : { column: issue.column }),
    ...boundedContext(issue),
  };
}

function boundedContext(
  context: ActionsCompatErrorContext | undefined
): ActionsCompatErrorContext {
  if (!context) {
    return {};
  }
  return Object.fromEntries(
    (
      [
        'workflowPath',
        'job',
        'jobInstance',
        'step',
        'feature',
        'actionPath',
      ] as const
    ).flatMap((key) =>
      context[key] === undefined
        ? []
        : [[key, boundedText(context[key], MAX_VALIDATION_PATH_BYTES)] as const]
    )
  );
}

function boundedText(value: string, maxBytes: number): string {
  return utf8Prefix(value, maxBytes);
}
