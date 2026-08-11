import { GitHubWorkflowValidationError } from './errors';

export const MAX_WORKFLOW_JOB_INSTANCES = 1000;
export const MAX_WORKFLOW_RUNNERS = 1000;
export const MAX_CONCURRENT_RUNNERS = 10;
export const MAX_DURABLE_RUNNER_OUTPUT_BYTES = 64 * 1024 * 1024;
export const MAX_WORKFLOW_RESULT_BYTES = 16 * 1024 * 1024;
export const RETAINED_WORKFLOW_RESULT_BYTES = 12 * 1024 * 1024;

export type RunnerOutputReservation = {
  release(actualBytes: number): void;
};

export type ReserveRunnerOutput = (
  maximumBytes: number
) => Promise<RunnerOutputReservation>;

export class WorkflowRunnerBudget {
  private runners = 0;
  private committedBytes = 0;
  private reservedBytes = 0;
  private activeRunners = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly workflowPath: string) {}

  readonly reserve: ReserveRunnerOutput = async (maximumBytes) => {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes <= 0) {
      throw new RangeError('Runner output reservation must be positive');
    }
    while (
      this.activeRunners >= MAX_CONCURRENT_RUNNERS ||
      this.committedBytes + this.reservedBytes + maximumBytes >
        MAX_DURABLE_RUNNER_OUTPUT_BYTES
    ) {
      if (
        this.committedBytes + maximumBytes >
        MAX_DURABLE_RUNNER_OUTPUT_BYTES
      ) {
        throw this.limitError(
          `Runner output exceeds the ${formatMiB(MAX_DURABLE_RUNNER_OUTPUT_BYTES)} durable workflow-state safety budget`
        );
      }
      // Reservations wait on shared runner-count and durable-state capacity.
      // oxlint-disable-next-line eslint/no-await-in-loop
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    if (this.runners >= MAX_WORKFLOW_RUNNERS) {
      throw this.limitError(
        `Workflow requires more than ${MAX_WORKFLOW_RUNNERS.toLocaleString('en-US')} post-load runner invocations`
      );
    }
    this.runners += 1;
    this.activeRunners += 1;
    this.reservedBytes += maximumBytes;
    let released = false;
    return {
      release: (actualBytes) => {
        if (released) {
          return;
        }
        released = true;
        this.activeRunners -= 1;
        this.reservedBytes -= maximumBytes;
        this.committedBytes += Math.min(
          maximumBytes,
          Math.max(0, Math.floor(actualBytes))
        );
        for (const resolve of this.waiters.splice(0)) {
          resolve();
        }
      },
    };
  };

  private limitError(message: string): GitHubWorkflowValidationError {
    return new GitHubWorkflowValidationError(this.workflowPath, [{ message }]);
  }
}

export function materializedLogBytes(logs: {
  stdout: string;
  stderr: string;
}): number {
  return utf8Bytes(logs.stdout) + utf8Bytes(logs.stderr);
}

export function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function formatMiB(bytes: number): string {
  return `${bytes / (1024 * 1024)} MiB`;
}
