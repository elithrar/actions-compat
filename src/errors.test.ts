import { describe, expect, it } from 'vitest';
import {
  ActionsCompatConfigurationError,
  ActionsCompatError,
  GitHubWorkflowRunError,
  GitHubWorkflowValidationError,
} from './errors';
import type { GitHubWorkflowRunResult } from './types';

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function failedRunResult(): GitHubWorkflowRunResult {
  return {
    workflowInstanceId: 'workflow-instance-123',
    workflow: {
      name: 'CI',
      path: '.github/workflows/ci.yml',
    },
    event: {
      name: 'push',
      owner: 'acme',
      repository: 'widgets',
      ref: 'refs/heads/main',
      sha: '0123456789abcdef',
      branch: 'main',
    },
    conclusion: 'failure',
    jobs: [
      {
        id: 'test[1]',
        baseId: 'test',
        name: 'Test (Node 22)',
        conclusion: 'failure',
        outputs: {},
        steps: [
          {
            id: 'checkout',
            name: 'Checkout',
            outcome: 'success',
            conclusion: 'success',
            exitCode: 0,
            stdout: '',
            stderr: '',
            outputs: {},
            summary: '',
            annotations: [],
            warnings: [],
          },
          {
            id: 'unit',
            name: 'Unit tests',
            outcome: 'failure',
            conclusion: 'failure',
            exitCode: 7,
            stdout: 'test output',
            stderr: 'sensitive diagnostic payload',
            outputs: { diagnostic: 'sensitive output value' },
            summary: '',
            annotations: [],
            warnings: [],
          },
        ],
        warnings: [],
      },
      {
        id: 'lint',
        baseId: 'lint',
        name: 'Lint',
        conclusion: 'failure',
        outputs: {},
        steps: [
          {
            id: 'lint',
            name: 'Lint',
            outcome: 'failure',
            conclusion: 'failure',
            exitCode: 2,
            stdout: '',
            stderr: '',
            outputs: {},
            summary: '',
            annotations: [],
            warnings: [],
          },
        ],
        warnings: [],
      },
    ],
    warnings: [],
  };
}

describe('ActionsCompatError', () => {
  it('exposes stable machine-readable fields and a bounded JSON shape', () => {
    const cause = new Error('runner disconnected');
    const error = new ActionsCompatError(
      'Could not load the workflow',
      'WORKFLOW_LOAD_FAILED',
      {
        phase: 'load',
        context: {
          workflowPath: '.github/workflows/ci.yml',
          feature: 'workflow source',
        },
        cause,
      }
    );

    expect(error).toMatchObject({
      name: 'ActionsCompatError',
      code: 'WORKFLOW_LOAD_FAILED',
      phase: 'load',
      cause,
      context: {
        workflowPath: '.github/workflows/ci.yml',
        feature: 'workflow source',
      },
    });
    expect(error.toJSON()).toEqual({
      name: 'ActionsCompatError',
      code: 'WORKFLOW_LOAD_FAILED',
      phase: 'load',
      message: 'Could not load the workflow',
      context: {
        workflowPath: '.github/workflows/ci.yml',
        feature: 'workflow source',
      },
    });
    expect(JSON.parse(JSON.stringify(error))).toEqual(error.toJSON());
  });

  it('gives configuration errors a stable code, phase, option, and JSON shape', () => {
    const error = new ActionsCompatConfigurationError(
      'maxLogBytes',
      'must be at least 1024'
    );

    expect(error).toMatchObject({
      name: 'ActionsCompatConfigurationError',
      code: 'INVALID_OPTION',
      phase: 'configure',
      option: 'maxLogBytes',
      context: { feature: 'maxLogBytes' },
      message:
        'Invalid actions-compat option maxLogBytes: must be at least 1024',
    });
    expect(error.toJSON()).toEqual({
      name: 'ActionsCompatConfigurationError',
      code: 'INVALID_OPTION',
      phase: 'configure',
      message:
        'Invalid actions-compat option maxLogBytes: must be at least 1024',
      context: { feature: 'maxLogBytes' },
      option: 'maxLogBytes',
    });
  });

  it('preserves native instanceof behavior for custom subclasses', () => {
    class CustomActionsCompatError extends ActionsCompatError {}
    const error = new CustomActionsCompatError(
      'custom failure',
      'WORKFLOW_LOAD_FAILED',
      { phase: 'load' }
    );

    expect(error).toBeInstanceOf(CustomActionsCompatError);
    expect(error).toBeInstanceOf(ActionsCompatError);
  });
});

describe('GitHubWorkflowValidationError', () => {
  it('renders the source location and job, matrix, step, and action context', () => {
    const issue = {
      code: 'INVALID_STEP',
      message: 'run and uses cannot be specified together',
      line: 19,
      column: 9,
      job: 'test',
      jobInstance: 'test[1]',
      step: 'compile',
      actionPath: '.github/actions/build/action.yml',
    };
    const error = new GitHubWorkflowValidationError(
      '.github/workflows/ci.yml',
      [issue],
      { context: { feature: 'jobs.test.steps' } }
    );

    expect(error.message).toBe(
      'Invalid GitHub Actions workflow .github/workflows/ci.yml: ' +
        '.github/workflows/ci.yml:19:9 ' +
        '(test/test[1]/compile/.github/actions/build/action.yml): ' +
        'run and uses cannot be specified together'
    );
    expect(error).toMatchObject({
      name: 'GitHubWorkflowValidationError',
      code: 'WORKFLOW_VALIDATION_FAILED',
      phase: 'parse',
      path: '.github/workflows/ci.yml',
      context: {
        workflowPath: '.github/workflows/ci.yml',
        feature: 'jobs.test.steps',
      },
      issues: [issue],
    });
    expect(error.toJSON()).toEqual({
      name: 'GitHubWorkflowValidationError',
      code: 'WORKFLOW_VALIDATION_FAILED',
      phase: 'parse',
      message: error.message,
      context: {
        workflowPath: '.github/workflows/ci.yml',
        feature: 'jobs.test.steps',
      },
      path: '.github/workflows/ci.yml',
      issues: [issue],
    });
  });

  it('bounds worst-case human messages while retaining structured issues', () => {
    const issues = Array.from({ length: 150 }, (_, index) => ({
      code: `ISSUE_${index}`,
      message: `problem-${index}-${'💥'.repeat(5000)}`,
      line: index + 1,
      column: 7,
      job: `job-${index}`,
      step: `step-${index}`,
    }));
    const error = new GitHubWorkflowValidationError(
      `.github/workflows/${'💥'.repeat(2000)}.yml`,
      issues
    );

    expect(byteLength(error.message)).toBeLessThanOrEqual(16 * 1024);
    expect(error.message).toMatch(/and \d+ more validation issues$/);
    expect(byteLength(error.path)).toBeLessThanOrEqual(1024);
    expect(error.issues).toHaveLength(101);
    expect(error.issues[0]).toMatchObject({
      code: 'ISSUE_0',
      line: 1,
      column: 7,
      job: 'job-0',
      step: 'step-0',
    });
    expect(byteLength(error.issues[0]?.message ?? '')).toBeLessThanOrEqual(
      4096
    );
    expect(error.issues[99]).toMatchObject({
      code: 'ISSUE_99',
      line: 100,
      column: 7,
      job: 'job-99',
      step: 'step-99',
    });
    expect(error.issues[100]).toEqual({
      message: 'Additional validation issues were omitted after the first 100',
    });
    expect(error.toJSON()).toMatchObject({ issues: error.issues });
  });

  it('reports how many structured issues were omitted from the human message', () => {
    const error = new GitHubWorkflowValidationError(
      '.github/workflows/ci.yml',
      Array.from({ length: 25 }, (_, index) => ({
        message: `issue ${index + 1}`,
      }))
    );

    expect(error.message).toContain('and 5 more validation issues');
    expect(error.issues).toHaveLength(25);
  });
});

describe('GitHubWorkflowRunError', () => {
  it('identifies the first failed step and exit code without serializing logs', () => {
    const result = failedRunResult();
    const error = new GitHubWorkflowRunError(result);

    expect(error).toMatchObject({
      name: 'GitHubWorkflowRunError',
      code: 'WORKFLOW_RUN_FAILED',
      phase: 'execute',
      message: 'CI failed: test[1]/unit exited 7 and 1 more job',
      context: {
        workflowPath: '.github/workflows/ci.yml',
        job: 'test',
        jobInstance: 'test[1]',
        step: 'unit',
      },
      result,
    });
    expect(error.toJSON()).toEqual({
      name: 'GitHubWorkflowRunError',
      code: 'WORKFLOW_RUN_FAILED',
      phase: 'execute',
      message: 'CI failed: test[1]/unit exited 7 and 1 more job',
      context: {
        workflowPath: '.github/workflows/ci.yml',
        job: 'test',
        jobInstance: 'test[1]',
        step: 'unit',
      },
      result: {
        workflowInstanceId: 'workflow-instance-123',
        workflow: {
          name: 'CI',
          path: '.github/workflows/ci.yml',
        },
        event: result.event,
        conclusion: 'failure',
        failedJobs: ['test[1]', 'lint'],
        failedJobCount: 2,
        failedJobsTruncated: false,
        warningCount: 0,
      },
    });
    expect(JSON.stringify(error)).not.toContain('sensitive diagnostic payload');
    expect(JSON.stringify(error)).not.toContain('sensitive output value');
  });

  it('does not identify a continued failure as the step that failed the job', () => {
    const result = failedRunResult();
    result.jobs[0]!.steps.splice(1, 0, {
      ...result.jobs[0]!.steps[1]!,
      id: 'soft-failure',
      conclusion: 'success',
      exitCode: 7,
    });
    result.jobs[0]!.steps[2] = {
      ...result.jobs[0]!.steps[2]!,
      id: 'hard-failure',
      exitCode: 2,
    };

    const error = new GitHubWorkflowRunError(result);

    expect(error.message).toBe(
      'CI failed: test[1]/hard-failure exited 2 and 1 more job'
    );
    expect(error.context).toMatchObject({
      jobInstance: 'test[1]',
      step: 'hard-failure',
    });
  });

  it('bounds the human message without discarding the full structured result', () => {
    const result = failedRunResult();
    result.workflow.name = '💥'.repeat(10_000);
    result.jobs[0]!.id = '💥'.repeat(10_000);
    result.jobs[0]!.steps[1]!.id = '💥'.repeat(10_000);

    const error = new GitHubWorkflowRunError(result);

    expect(byteLength(error.message)).toBeLessThanOrEqual(16 * 1024);
    expect(error.result).toBe(result);
    expect(error.result.jobs[0]?.steps[1]?.exitCode).toBe(7);
  });

  it('bounds the serialized failed-job summary', () => {
    const result = failedRunResult();
    result.jobs = Array.from({ length: 25 }, (_, index) => ({
      id: `job-${index}`,
      baseId: `job-${index}`,
      name: `Job ${index}`,
      conclusion: 'failure' as const,
      outputs: {},
      steps: [],
      warnings: [],
    }));

    const serialized = new GitHubWorkflowRunError(result).toJSON();

    expect(serialized.result).toMatchObject({
      failedJobCount: 25,
      failedJobsTruncated: true,
      failedJobs: Array.from({ length: 20 }, (_, index) => `job-${index}`),
    });
  });

  it('counts every hidden failed job when rendering one failed step', () => {
    const result = failedRunResult();
    result.jobs.push(
      ...Array.from({ length: 20 }, (_, index) => ({
        id: `extra-${index}`,
        baseId: `extra-${index}`,
        name: `Extra ${index}`,
        conclusion: 'failure' as const,
        outputs: {},
        steps: [],
        warnings: [],
      }))
    );

    expect(new GitHubWorkflowRunError(result).message).toContain(
      'and 21 more jobs'
    );
  });
});
