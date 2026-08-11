import type { GitHubWorkflowRunResult } from './types';

export type WorkflowValidationIssue = {
  message: string;
  line?: number;
  column?: number;
};

const MAX_VALIDATION_ISSUES = 100;
const MAX_VALIDATION_MESSAGE_BYTES = 4096;
const MAX_VALIDATION_PATH_BYTES = 1024;

export class GitHubWorkflowValidationError extends Error {
  readonly path: string;
  readonly issues: WorkflowValidationIssue[];

  constructor(path: string, issues: WorkflowValidationIssue[]) {
    const safePath = boundedText(path, MAX_VALIDATION_PATH_BYTES);
    const safeIssues = issues.slice(0, MAX_VALIDATION_ISSUES).map((issue) => ({
      ...issue,
      message: boundedText(issue.message, MAX_VALIDATION_MESSAGE_BYTES),
    }));
    if (issues.length > MAX_VALIDATION_ISSUES) {
      safeIssues.push({
        message: `Additional validation issues were omitted after the first ${MAX_VALIDATION_ISSUES}`,
      });
    }
    super(
      `Invalid GitHub Actions workflow ${safePath}: ${safeIssues
        .map((issue) => issue.message)
        .join('; ')}`
    );
    this.name = 'GitHubWorkflowValidationError';
    this.path = safePath;
    this.issues = safeIssues;
  }
}

function boundedText(value: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (
    value.length <= maxBytes &&
    encoder.encode(value).byteLength <= maxBytes
  ) {
    return value;
  }
  return new TextDecoder().decode(
    encoder.encode(value.slice(0, maxBytes)).slice(0, maxBytes)
  );
}

export class GitHubWorkflowRunError extends Error {
  readonly result: GitHubWorkflowRunResult;

  constructor(result: GitHubWorkflowRunResult) {
    const failedJobs = result.jobs
      .filter((job) => job.conclusion === 'failure')
      .map((job) => job.id);
    super(
      `${result.workflow.name} failed${
        failedJobs.length > 0 ? `: ${failedJobs.join(', ')}` : ''
      }`
    );
    this.name = 'GitHubWorkflowRunError';
    this.result = result;
  }
}
