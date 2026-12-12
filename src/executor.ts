import type {
  CiParams,
  CiRunnerResult,
  CloudflareArtifacts,
} from '@cloudflare/ci';
import type { CiBindings } from '@cloudflare/ci/worker';
import type { WorkflowEvent } from 'cloudflare:workers';
import {
  materializedLogBytes,
  MAX_WORKFLOW_RESULT_BYTES,
  MAX_WORKFLOW_JOB_INSTANCES,
  RETAINED_WORKFLOW_RESULT_BYTES,
  type RunnerOutputReservation,
  utf8Bytes,
  WorkflowRunnerBudget,
} from './budgets';
import { findChangedPaths, type PushedCommitRange } from './changed-paths';
import {
  createStepRunnerTransport,
  MAX_STEP_LOG_BYTES,
  MAX_STEP_TRANSPORT_BYTES,
  parseStepCommandResult,
  runtimeStatePrelude,
  STEP_SUMMARY_LIMIT_BYTES,
  stepResultEnvelopeReserve,
  stepRunnerOutputReserve,
  stripStepCommandResult,
  workspaceRestoreScript,
} from './command-files';
import {
  containsExpressionFunctionCall,
  evaluateExpression,
  ExpressionOutputLimitError,
  hasFunctionCall,
  interpolate,
  interpolateString,
  type ExpressionContext,
  type ExpressionStatus,
  type InterpolationOptions,
} from './expression';
import {
  ActionsCompatConfigurationError,
  GitHubWorkflowValidationError,
  type WorkflowValidationIssue,
} from './errors';
import { evaluatePushTrigger } from './events';
import type { LoadedGitHubAction } from './load';
import { materializeRunnerLogs, retainLogTail } from './logs';
import { expandMatrix, matrixSuffix } from './matrix';
import { reservedSecretBindingName } from './options';
import {
  compileDornyPatternList,
  type DornyPredicateQuantifier,
} from './patterns';
import type {
  CompatibilityWarning,
  CompatibilityWarningCode,
  GitHubAnnotation,
  GitHubJobResult,
  GitHubStepResult,
  GitHubWorkflowRunResult,
  ImportGitHubActionOptions,
  WorkflowEnvironment,
  WorkflowJob,
  WorkflowScalar,
  WorkflowStep,
} from './types';
import { parseBoundedYaml } from './yaml';
import { deriveCompatibilityWarnings } from './compatibility-warnings';
import { WarningCollector } from './warnings';
import type { CiRunnerParent } from './runner-parent';
import { utf8Prefix } from './text';
import {
  mergeWorkflowCommandMasks,
  MAX_WORKFLOW_COMMAND_ANNOTATIONS,
  overlappingValueRanges,
  parseWorkflowCommands,
  redactValues,
} from './workflow-commands';

const DEFAULT_MAX_LOG_BYTES = MAX_STEP_LOG_BYTES;
const HASH_FILES_FUNCTIONS = new Set(['hashfiles']);
const BARE_EXPRESSION_KEYS = new Set(['if']);
const RUNNER_TIMEOUT_MARGIN_MS = 10_000;
const MAX_WORKFLOW_STEP_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_COMMAND_TIMEOUT_MINUTES =
  (MAX_WORKFLOW_STEP_TIMEOUT_MS - RUNNER_TIMEOUT_MARGIN_MS) / 60_000;
const DEFAULT_COMMAND_TIMEOUT_MINUTES = MAX_COMMAND_TIMEOUT_MINUTES;
const LOCAL_ACTION_MARKER = '__ACTIONS_COMPAT_LOCAL_ACTION_V1__';
const MAX_LOCAL_ACTION_DEPTH = 10;
const MAX_LOCAL_ACTION_BYTES = 1024 * 1024;
const MAX_LOCAL_ACTION_STEP_IDENTIFIER_BYTES = 512;
const LOCAL_ACTION_LOG_BYTES =
  Math.ceil((MAX_LOCAL_ACTION_BYTES * 4) / 3) + 4096;
const GITHUB_PUSH_COMMIT_FILTER_LIMIT = 1000;
const MAX_LOGICAL_STEPS = 5000;
const MAX_PATH_FILTER_EVALUATIONS = 1_000_000;
const MAX_JOB_OUTPUT_BYTES = 1024 * 1024;
const MAX_WORKFLOW_OUTPUT_BYTES = 50 * 1024 * 1024;
const MAX_RETAINED_JOB_OUTPUT_BYTES = 1024 * 1024;
const MAX_STEP_ENVIRONMENT_BYTES = 1024 * 1024;
const MAX_PROTECTED_VALUE_BYTES = 2 * 1024 * 1024;
const MAX_PUBLIC_MATRIX_BYTES = 8 * 1024;
const MAX_PUBLIC_JOB_NAME_BYTES = 4 * 1024;

type NeedResult = {
  result: 'success' | 'failure' | 'skipped';
  success: boolean;
  failure: boolean;
  cancelled: boolean;
  outputs: Record<string, string>;
  jobs: GitHubJobResult[];
};

type SecretRuntime = {
  workflowPath: string;
  stateDirectory: string;
  context: Record<string, string>;
  markerToBinding: Record<string, string>;
  markerToValue: Record<string, string>;
  missing: string[];
};

type JobRuntime = {
  baseId: string;
  instanceId: string;
  matrix: Record<string, unknown>;
  parent: CiRunnerParent;
  environment: Record<string, string>;
  inheritedStepEnvironment: Record<string, string>;
  pathEntries: string[];
  steps: Record<string, InternalStepContext>;
  inputs: Record<string, string>;
  actionStack: string[];
  needs: Record<string, NeedResult>;
  failed: boolean;
  jobFailed?: boolean;
  actionPath?: string;
  actionStatus?: 'success' | 'failure';
  runnerCounter: { value: number };
  masks: string[];
  workflowCommandSafety: { publicDataBlocked: boolean };
  outputBytes: { value: number };
  checkedOut: boolean;
  timeoutMinutes: number;
  defaultShell?: string;
  defaultWorkingDirectory?: string;
  matrixIndex: number;
  matrixTotal: number;
  maxParallel: number;
  failFast: boolean;
};

type InternalStepContext = {
  outputs: Record<string, string>;
  outcome: 'success' | 'failure' | 'skipped';
  conclusion: 'success' | 'failure' | 'skipped';
};

type ExecutedStep = {
  result: GitHubStepResult;
  internal: InternalStepContext;
};

type CommandPlan = {
  script: string;
  shell?: string;
  cwd?: string;
  env?: Record<string, string>;
  sourceControlCredentials?: boolean;
  trustedAdapter?: boolean;
};

type LocalActionMetadata = {
  name?: string;
  inputs?: Record<
    string,
    { default?: WorkflowScalar; required?: boolean; description?: string }
  >;
  outputs?: Record<string, { value?: WorkflowScalar; description?: string }>;
  runs?: {
    using?: string;
    steps?: WorkflowStep[];
  };
};

export async function executeGitHubAction<TBindings extends object = {}>(
  loaded: LoadedGitHubAction,
  event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
  env: CiBindings & TBindings,
  options: ImportGitHubActionOptions<TBindings> = {},
  pushedCommitRange?: Readonly<PushedCommitRange>
): Promise<GitHubWorkflowRunResult> {
  const maxLogBytes = options.maxLogBytes ?? DEFAULT_MAX_LOG_BYTES;
  if (
    !Number.isSafeInteger(maxLogBytes) ||
    maxLogBytes < 1024 ||
    maxLogBytes > MAX_STEP_LOG_BYTES
  ) {
    throw new RangeError(
      `maxLogBytes must be an integer from 1024 through ${MAX_STEP_LOG_BYTES}`
    );
  }
  const runnerBudget = new WorkflowRunnerBudget(loaded.path);
  const secretRuntime = await createSecretRuntime(
    options,
    env,
    event.instanceId,
    loaded.path
  );
  const sanitizePublicText = (value: string, maxBytes: number): string =>
    redactPublicTextWithinLimit(value, secretRuntime, maxBytes);
  const workflowName = sanitizePublicText(
    scalarString(loaded.workflow.name, options.name ?? loaded.path),
    MAX_PUBLIC_JOB_NAME_BYTES
  );
  const collector = new WarningCollector(workflowName, sanitizePublicText);
  collector.include(
    executionPolicyWarnings(
      [
        ...deriveCompatibilityWarnings(loaded.workflow, loaded.path),
        ...loaded.warnings,
      ],
      options.unsupported ?? 'warn'
    )
  );
  for (const name of secretRuntime.missing) {
    collector.add({
      code: 'SECRET_BINDING_MISSING',
      message: `Configured secret ${name} is missing or is not a string; the GitHub secrets context uses an empty string.`,
      feature: 'secrets',
      behavior: 'emulated',
      path: loaded.path,
    });
  }
  let changedPaths: string[] | null | undefined;

  if (!options.ignoreTriggers) {
    let decision = evaluatePushTrigger(loaded.workflow, event.payload);
    if (decision.needsChangedPaths) {
      if (
        pushedCommitRange &&
        pushedCommitRange.totalCount > GITHUB_PUSH_COMMIT_FILTER_LIMIT
      ) {
        collector.add({
          code: 'PATH_FILTER_COMMIT_LIMIT',
          message:
            'The push contained more than 1,000 commits; running conservatively like GitHub Actions.',
          feature: 'on.push.paths',
          behavior: 'emulated',
          path: loaded.path,
        });
      } else {
        const changed = await findChangedPaths(
          loaded.runner,
          event.payload,
          options.snapshotRetentionSeconds,
          pushedCommitRange,
          runnerBudget.reserve
        );
        changedPaths = changed.paths;
        if (changed.error) {
          collector.add({
            code: 'PATH_FILTER_DIFF_FAILED',
            message: `Could not evaluate changed paths; running conservatively. ${changed.error}`,
            feature: 'on.push.paths',
            behavior: 'emulated',
            path: loaded.path,
          });
        } else {
          decision = evaluatePushTrigger(
            loaded.workflow,
            event.payload,
            changed.paths ?? []
          );
        }
      }
    }
    if (decision.warning) {
      collector.add({
        code: 'TRIGGER_PATTERN_INDETERMINATE',
        message: decision.warning,
        feature: 'on.push',
        behavior: 'emulated',
        path: loaded.path,
      });
    }
    if (!decision.matches && !decision.needsChangedPaths) {
      collector.add({
        code: 'WORKFLOW_TRIGGER_SKIPPED',
        message: decision.reason ?? 'The push did not match this workflow.',
        feature: 'on',
        behavior: 'skipped',
        path: loaded.path,
      });
      return finalizeWorkflowResultPayload(
        workflowResult(
          loaded,
          event.payload,
          event.instanceId,
          workflowName,
          'skipped',
          [],
          collector.warnings,
          decision.reason
        ),
        collector,
        loaded.path
      );
    }
  } else {
    collector.add({
      code: 'WORKFLOW_TRIGGERS_IGNORED',
      message:
        'The workflow was explicitly imported with trigger checks disabled.',
      feature: 'on',
      behavior: 'emulated',
      path: loaded.path,
    });
  }

  const executor = new WorkflowExecutor(
    loaded,
    event,
    options,
    collector,
    secretRuntime,
    maxLogBytes,
    changedPaths,
    pushedCommitRange,
    runnerBudget,
    workflowName
  );
  return executor.run();
}

class WorkflowExecutor<TBindings extends object> {
  private readonly completed = new Map<string, NeedResult>();
  private readonly internalJobOutputs = new Map<
    string,
    Record<string, string>
  >();
  private changedPathsPromise?: Promise<string[] | null>;
  private jobInstanceCount = 0;
  private logicalStepCount = 0;
  private pathFilterEvaluations = 0;
  private workflowOutputBytes = 0;
  private retainedPublicResultBytes = 0;
  private resultPayloadTruncated = false;
  private readonly publicJobIds = new Map<string, string>();
  private readonly runtimeStepWarnings = new Map<
    string,
    Map<string, CompatibilityWarning[]>
  >();

  constructor(
    private readonly loaded: LoadedGitHubAction,
    private readonly event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
    private readonly options: ImportGitHubActionOptions<TBindings>,
    private readonly warnings: WarningCollector,
    private readonly secrets: SecretRuntime,
    private readonly maxLogBytes: number,
    private changedPaths: string[] | null | undefined,
    private readonly pushedCommitRange: Readonly<PushedCommitRange> | undefined,
    private readonly runnerBudget: WorkflowRunnerBudget,
    private readonly workflowName: string
  ) {}

  async run(): Promise<GitHubWorkflowRunResult> {
    const entries = Object.entries(this.loaded.workflow.jobs);
    if (entries.length > MAX_WORKFLOW_JOB_INSTANCES) {
      throw this.workflowLimitError(
        `Workflow defines more than ${MAX_WORKFLOW_JOB_INSTANCES.toLocaleString('en-US')} jobs`
      );
    }
    this.jobInstanceCount = entries.length;
    this.validateNeeds(entries);
    const jobsById = new Map(entries);
    const executions = new Map<string, Promise<void>>();
    const schedule = (jobId: string): Promise<void> => {
      const running = executions.get(jobId);
      if (running) {
        return running;
      }
      const job = jobsById.get(jobId)!;
      const execution = Promise.resolve().then(async () => {
        await Promise.all(needsList(job.needs).map(schedule));
        let results: GitHubJobResult[];
        try {
          results = await this.runJob(jobId, job);
        } catch (error) {
          throw contextualizeValidationError(error, { job: jobId });
        }
        const dependencies = needsList(job.needs).map((need) =>
          this.completed.get(need)!
        );
        this.completed.set(
          jobId,
          aggregateJobResults(results, this.internalJobOutputs, dependencies)
        );
        return undefined;
      });
      executions.set(jobId, execution);
      return execution;
    };

    await Promise.all(entries.map(([jobId]) => schedule(jobId)));

    const jobs = entries.flatMap(
      ([jobId]) => this.completed.get(jobId)?.jobs ?? []
    );
    const conclusion = jobs.some((job) => job.conclusion === 'failure')
      ? 'failure'
      : 'success';
    return this.finalizeWorkflowResult(
      workflowResult(
        this.loaded,
        this.event.payload,
        this.event.instanceId,
        this.workflowName,
        conclusion,
        jobs,
        this.warnings.warnings
      )
    );
  }

  private validateNeeds(entries: Array<[string, WorkflowJob]>): void {
    const jobIds = new Set(entries.map(([jobId]) => jobId));
    const issues = entries.flatMap(([jobId, job]) =>
      needsList(job.needs)
        .filter((need) => !jobIds.has(need))
        .map((need) => ({
          message: `Job ${jobId} needs unknown job ${need}`,
          job: jobId,
        }))
    );
    if (issues.length > 0) {
      throw new GitHubWorkflowValidationError(this.loaded.path, issues, {
        code: 'JOB_DEPENDENCY_INVALID',
        phase: 'plan',
        context: { feature: 'needs' },
      });
    }

    const remainingNeeds = new Map(
      entries.map(([jobId, job]) => [jobId, needsList(job.needs).length])
    );
    const dependents = new Map<string, string[]>();
    for (const [jobId, job] of entries) {
      for (const need of needsList(job.needs)) {
        const jobs = dependents.get(need) ?? [];
        jobs.push(jobId);
        dependents.set(need, jobs);
      }
    }
    const ready = entries
      .map(([jobId]) => jobId)
      .filter((jobId) => remainingNeeds.get(jobId) === 0);
    let visited = 0;
    for (let index = 0; index < ready.length; index += 1) {
      const jobId = ready[index]!;
      visited += 1;
      for (const dependent of dependents.get(jobId) ?? []) {
        const remaining = (remainingNeeds.get(dependent) ?? 0) - 1;
        remainingNeeds.set(dependent, remaining);
        if (remaining === 0) {
          ready.push(dependent);
        }
      }
    }
    if (visited !== entries.length) {
      throw new GitHubWorkflowValidationError(
        this.loaded.path,
        [{ message: 'The job dependency graph contains a cycle' }],
        {
          code: 'JOB_DEPENDENCY_CYCLE',
          phase: 'plan',
          context: { feature: 'needs' },
        }
      );
    }
  }

  private reserveJobInstances(additional: number, jobId: string): void {
    if (additional <= 0) {
      return;
    }
    if (this.jobInstanceCount + additional > MAX_WORKFLOW_JOB_INSTANCES) {
      throw this.workflowLimitError(
        `Expanding job ${jobId} would exceed the ${MAX_WORKFLOW_JOB_INSTANCES.toLocaleString('en-US')} concrete-job workflow limit`
      );
    }
    this.jobInstanceCount += additional;
  }

  private workflowLimitError(
    message: string,
    options: {
      phase?: 'plan' | 'execute';
      context?: {
        job?: string;
        jobInstance?: string;
        step?: string;
      };
    } = {}
  ): GitHubWorkflowValidationError {
    const context = { ...options.context, feature: 'workflow budget' };
    return new GitHubWorkflowValidationError(
      this.loaded.path,
      [{ message, ...options.context }],
      {
        code: 'WORKFLOW_RESOURCE_LIMIT',
        phase: options.phase ?? 'plan',
        context,
      }
    );
  }

  private publicJobId(jobId: string): string {
    const existing = this.publicJobIds.get(jobId);
    if (existing) {
      return existing;
    }
    const bounded = boundedIdentifier(jobId, 512);
    this.publicJobIds.set(jobId, bounded);
    if (bounded !== jobId) {
      this.warnings.add({
        code: 'JOB_IDENTIFIER_TRUNCATED',
        message:
          'A job identifier exceeded the 512-byte public-result safety limit and was shortened with a stable suffix.',
        feature: 'jobs.<job_id>',
        behavior: 'no-op',
        job: bounded,
        path: this.loaded.path,
      });
    }
    return bounded;
  }

  private retainStepResult(result: GitHubStepResult): GitHubStepResult {
    if (this.resultPayloadTruncated) {
      return compactStepResult(result);
    }
    const bytes = utf8Bytes(JSON.stringify(result));
    if (
      bytes >
      RETAINED_WORKFLOW_RESULT_BYTES - this.retainedPublicResultBytes
    ) {
      this.resultPayloadTruncated = true;
      return compactStepResult(result);
    }
    this.retainedPublicResultBytes += bytes;
    return result;
  }

  private retainJobResult(result: GitHubJobResult): GitHubJobResult {
    if (this.resultPayloadTruncated) {
      return compactJobResult(result);
    }
    const metadataBytes = utf8Bytes(
      JSON.stringify({ ...result, steps: [] satisfies GitHubStepResult[] })
    );
    if (
      metadataBytes >
      RETAINED_WORKFLOW_RESULT_BYTES - this.retainedPublicResultBytes
    ) {
      this.resultPayloadTruncated = true;
      return compactJobResult(result);
    }
    this.retainedPublicResultBytes += metadataBytes;
    return result;
  }

  private finalizeWorkflowResult(
    result: GitHubWorkflowRunResult
  ): GitHubWorkflowRunResult {
    return finalizeWorkflowResultPayload(
      result,
      this.warnings,
      this.loaded.path,
      this.resultPayloadTruncated
    );
  }

  private async runJob(
    jobId: string,
    job: WorkflowJob
  ): Promise<GitHubJobResult[]> {
    const needs = Object.fromEntries(
      needsList(job.needs).map((need) => [need, this.completed.get(need)!])
    );
    const status = statusFromNeeds(needs);
    const planningContexts = this.contexts({
      jobId,
      matrix: {},
      needs,
      steps: {},
      environment: {},
      inputs: {},
      failed: status.failure,
    });

    let jobConditionMatches: boolean;
    try {
      jobConditionMatches = conditionMatches(
        job.if,
        planningContexts,
        status,
        this.secrets
      );
    } catch (error) {
      throw contextualizeValidationError(
        error,
        { job: jobId },
        { phase: 'plan', feature: `jobs.${jobId}.if` }
      );
    }
    if (!jobConditionMatches) {
      return [
        this.retainJobResult(
          this.skippedJob(
            jobId,
            job,
            {},
            'The job condition was false.',
            undefined,
            needs
          )
        ),
      ];
    }
    if (job.uses) {
      const continued =
        this.options.unsupported === 'error' &&
        this.jobContinuesOnError(job, planningContexts, jobId);
      const result = this.skippedJob(
        jobId,
        job,
        {},
        'Reusable workflows are unsupported.',
        undefined,
        needs
      );
      if (this.options.unsupported === 'error') {
        result.conclusion = continued ? 'success' : 'failure';
      }
      return [this.retainJobResult(result)];
    }

    const matrixValue = job.strategy?.matrix;
    let matrix: Record<string, unknown> | undefined;
    if (matrixValue !== undefined) {
      let evaluated: unknown;
      try {
        evaluated = interpolateProtected(
          matrixValue,
          planningContexts,
          this.secrets,
          {
            status,
            hashFiles: () => '',
          }
        );
      } catch (error) {
        throw contextualizeValidationError(
          error,
          { job: jobId },
          { phase: 'plan', feature: `jobs.${jobId}.strategy.matrix` }
        );
      }
      if (!isRecord(evaluated)) {
        throw new GitHubWorkflowValidationError(
          this.loaded.path,
          [
            {
              message: `Job ${jobId} strategy.matrix must evaluate to a mapping`,
              job: jobId,
            },
          ],
          {
            code: 'MATRIX_INVALID',
            phase: 'plan',
            context: { job: jobId, feature: 'strategy.matrix' },
          }
        );
      }
      matrix = evaluated;
      if (containsExpressionFunctionCall(matrixValue, HASH_FILES_FUNCTIONS)) {
        this.hashFilesWarning(jobId);
      }
    }
    let combinations: Record<string, unknown>[];
    try {
      combinations = expandMatrix(matrix);
    } catch (error) {
      throw new GitHubWorkflowValidationError(
        this.loaded.path,
        [
          {
            message: error instanceof Error ? error.message : String(error),
            job: jobId,
          },
        ],
        {
          code: 'MATRIX_INVALID',
          phase: 'plan',
          context: { job: jobId, feature: 'strategy.matrix' },
          cause: error,
        }
      );
    }
    this.reserveJobInstances(Math.max(0, combinations.length - 1), jobId);
    if (combinations.length === 0) {
      return [
        this.retainJobResult(
          this.skippedJob(
            jobId,
            job,
            {},
            'The matrix produced no job combinations.',
            undefined,
            needs
          )
        ),
      ];
    }
    let maxParallel: number;
    try {
      maxParallel = positiveInteger(
        interpolateControl(
          job.strategy?.['max-parallel'],
          planningContexts,
          this.secrets,
          { status }
        ),
        combinations.length
      );
    } catch (error) {
      throw contextualizeValidationError(
        error,
        { job: jobId },
        { phase: 'plan', feature: `jobs.${jobId}.strategy.max-parallel` }
      );
    }
    let failFast: boolean;
    try {
      failFast = booleanValue(
        interpolateControl(
          job.strategy?.['fail-fast'],
          planningContexts,
          this.secrets,
          { status }
        ),
        true
      );
    } catch (error) {
      throw contextualizeValidationError(
        error,
        { job: jobId },
        { phase: 'plan', feature: `jobs.${jobId}.strategy.fail-fast` }
      );
    }
    const results: Array<GitHubJobResult | undefined> = Array.from({
      length: combinations.length,
    });
    let nextIndex = 0;
    let stopped = false;
    const worker = async (): Promise<void> => {
      while (!stopped) {
        const index = nextIndex;
        if (index >= combinations.length) {
          return;
        }
        nextIndex += 1;
        const value = combinations[index] ?? {};
        let result: GitHubJobResult;
        try {
          // Each worker serializes its own matrix queue while workers run together.
          // oxlint-disable-next-line eslint/no-await-in-loop
          result = await this.runJobInstance(
            jobId,
            job,
            value,
            index,
            combinations.length,
            maxParallel,
            failFast,
            needs
          );
        } catch (error) {
          throw contextualizeValidationError(error, {
            job: jobId,
            jobInstance:
              Object.keys(value).length === 0 && combinations.length === 1
                ? this.publicJobId(jobId)
                : `${this.publicJobId(jobId)}[${index}]`,
          });
        }
        results[index] = this.retainJobResult(result);
        if (failFast && result.conclusion === 'failure') {
          stopped = true;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(maxParallel, combinations.length) }, worker)
    );
    return results.map(
      (result, index) =>
        result ??
        this.retainJobResult(
          this.skippedJob(
            jobId,
            job,
            combinations[index] ?? {},
            'Matrix fail-fast stopped this job.',
            index,
            needs,
            combinations.length,
            maxParallel,
            failFast
          )
        )
    );
  }

  private async runJobInstance(
    jobId: string,
    job: WorkflowJob,
    matrix: Record<string, unknown>,
    matrixIndex: number,
    matrixTotal: number,
    maxParallel: number,
    failFast: boolean,
    needs: Record<string, NeedResult>
  ): Promise<GitHubJobResult> {
    const publicBaseId = this.publicJobId(jobId);
    const instanceId =
      Object.keys(matrix).length === 0 && matrixTotal === 1
        ? publicBaseId
        : `${publicBaseId}[${matrixIndex}]`;
    const baseContext = this.contexts({
      jobId,
      matrix,
      needs,
      steps: {},
      environment: {},
      inputs: {},
      failed: false,
      matrixIndex,
      matrixTotal,
      maxParallel,
      failFast,
    });
    const blockedJobEnvironment: string[] = [];
    let environment = resolveEnvironment(
      {},
      this.loaded.workflow.env,
      baseContext,
      this.secrets,
      (name) => blockedJobEnvironment.push(name)
    );
    environment = resolveEnvironment(
      environment,
      job.env,
      {
        ...baseContext,
        env: environment,
      },
      this.secrets,
      (name) => blockedJobEnvironment.push(name)
    );
    const requestedTimeoutMinutes = positiveNumber(
      interpolateControl(
        job['timeout-minutes'],
        { ...baseContext, env: environment },
        this.secrets
      ),
      DEFAULT_COMMAND_TIMEOUT_MINUTES
    );
    const timeoutMinutes = Math.min(
      requestedTimeoutMinutes,
      MAX_COMMAND_TIMEOUT_MINUTES
    );
    if (requestedTimeoutMinutes > MAX_COMMAND_TIMEOUT_MINUTES) {
      this.warnings.add({
        code: 'JOB_TIMEOUT_CAPPED',
        message:
          'Job timeout-minutes was capped just below 30 minutes so the enclosing Cloudflare Workflow step stays within 30 minutes.',
        feature: 'timeout-minutes',
        behavior: 'emulated',
        job: jobId,
        jobInstance: instanceId,
        path: this.loaded.path,
      });
    }
    const runtime: JobRuntime = {
      baseId: jobId,
      instanceId,
      matrix,
      parent: this.loaded.runner,
      environment,
      inheritedStepEnvironment: {},
      pathEntries: [],
      steps: {},
      inputs: {},
      actionStack: [],
      needs,
      failed: false,
      runnerCounter: { value: 0 },
      masks: [],
      workflowCommandSafety: { publicDataBlocked: false },
      outputBytes: { value: 0 },
      checkedOut: false,
      timeoutMinutes,
      defaultShell:
        job.defaults?.run?.shell === undefined &&
        this.loaded.workflow.defaults?.run?.shell === undefined
          ? undefined
          : scalarString(
              job.defaults?.run?.shell ??
                this.loaded.workflow.defaults?.run?.shell,
              ''
            ),
      defaultWorkingDirectory: scalarString(
        job.defaults?.run?.['working-directory'] ??
          this.loaded.workflow.defaults?.run?.['working-directory'],
        '.'
      ),
      matrixIndex,
      matrixTotal,
      maxParallel,
      failFast,
    };
    if (blockedJobEnvironment.length > 0) {
      this.warnings.add({
        code: 'JOB_ENV_BLOCKED',
        message: `Job environment cannot overwrite protected runner variables: ${blockedJobEnvironment.map((name) => this.publicControlValue(name)).join(', ')}.`,
        feature: 'env',
        behavior: 'no-op',
        job: jobId,
        jobInstance: instanceId,
        path: this.loaded.path,
      });
    }

    const runsOn = interpolateProtected(
      job['runs-on'],
      this.runtimeContexts(runtime),
      this.secrets
    );
    const runnerWarning = this.checkRunner(jobId, instanceId, runsOn);
    const hasUnsupportedJobFeature = this.hasUnsupportedJobFeature(job);
    const publicMatrix = publicObjectWithinLimit(
      matrix,
      this.secrets,
      MAX_PUBLIC_MATRIX_BYTES
    );
    if (publicMatrix === undefined) {
      this.warnings.add({
        code: 'MATRIX_METADATA_TRUNCATED',
        message:
          'Public matrix metadata and its generated job-name suffix were omitted because they exceeded the 8 KiB per-job safety limit.',
        feature: 'strategy.matrix',
        behavior: 'no-op',
        job: jobId,
        path: this.loaded.path,
      });
    }
    const jobNameTemplate = scalarString(job.name, publicBaseId);
    const displayName = boundedPublicString(
      publicMatrix === undefined
        ? publicBaseId
        : this.publicValue(
            interpolateStringProtected(
              jobNameTemplate,
              this.runtimeContexts(runtime),
              this.secrets,
              {
                status: statusFromRuntime(runtime),
                maxOutputBytes: MAX_PUBLIC_JOB_NAME_BYTES,
              }
            ),
            runtime
          ) + matrixSuffix(publicMatrix),
      MAX_PUBLIC_JOB_NAME_BYTES
    );
    if (
      this.options.unsupported === 'error' &&
      (runnerWarning?.behavior === 'error' || hasUnsupportedJobFeature)
    ) {
      const continued = this.jobContinuesOnError(
        job,
        this.runtimeContexts(runtime),
        jobId,
        instanceId,
        runtime
      );
      return {
        id: instanceId,
        baseId: jobId,
        name: displayName,
        ...(Object.keys(matrix).length > 0 && publicMatrix !== undefined
          ? { matrix: publicMatrix }
          : {}),
        conclusion: continued ? 'success' : 'failure',
        outputs: {},
        steps: [],
        warnings: this.jobWarnings(jobId, instanceId),
      };
    }

    const steps: GitHubStepResult[] = [];
    for (const [index, step] of (job.steps ?? []).entries()) {
      let executed: ExecutedStep;
      try {
        // GitHub steps share ordered environment, outputs, paths, and status.
        // oxlint-disable-next-line eslint/no-await-in-loop
        executed = await this.executeStep(runtime, step, index, '');
      } catch (error) {
        throw contextualizeValidationError(error, {
          job: jobId,
          jobInstance: instanceId,
          step: step.id ?? `step-${index + 1}`,
        });
      }
      steps.push(this.retainStepResult(executed.result));
      if (step.id) {
        setDataProperty(runtime.steps, step.id, executed.internal);
      }
    }

    const outputContexts = this.runtimeContexts(runtime);
    const internalOutputs: Record<string, string> = {};
    const suppressedOutputs: string[] = [];
    let jobOutputBytes = 0;
    let jobOutputLimitExceeded = false;
    let jobOutputEvaluationFailed = false;
    let jobOutputEvaluationError: unknown;
    for (const [name, value] of Object.entries(job.outputs ?? {})) {
      const remainingOutputBytes = Math.min(
        MAX_JOB_OUTPUT_BYTES - jobOutputBytes,
        MAX_WORKFLOW_OUTPUT_BYTES - this.workflowOutputBytes - jobOutputBytes
      );
      if (remainingOutputBytes <= 0) {
        jobOutputLimitExceeded = true;
        break;
      }
      const outputName = protectWithSecretsWithinLimit(
        name,
        this.secrets,
        remainingOutputBytes
      );
      let evaluatedOutput: string;
      try {
        evaluatedOutput = scalarString(
          interpolateControl(value, outputContexts, this.secrets, {
            status: statusFromRuntime(runtime),
            hashFiles: () => '',
            maxOutputBytes: remainingOutputBytes,
          }),
          ''
        );
      } catch (error) {
        if (error instanceof ExpressionOutputLimitError) {
          jobOutputLimitExceeded = true;
          break;
        }
        jobOutputEvaluationFailed = true;
        jobOutputEvaluationError = error;
        break;
      }
      const outputValue = protectWithSecretsWithinLimit(
        evaluatedOutput,
        this.secrets,
        remainingOutputBytes
      );
      if (outputName === undefined || outputValue === undefined) {
        jobOutputLimitExceeded = true;
        break;
      }
      if (
        this.isSensitiveValue(outputName, runtime) ||
        this.isSensitiveValue(outputValue, runtime)
      ) {
        suppressedOutputs.push(this.publicValue(outputName, runtime));
      } else {
        const entryBytes = githubOutputBytes(outputName, outputValue);
        if (entryBytes > remainingOutputBytes) {
          jobOutputLimitExceeded = true;
          break;
        }
        setDataProperty(internalOutputs, outputName, outputValue);
        jobOutputBytes += entryBytes;
      }
    }
    if (jobOutputLimitExceeded || jobOutputEvaluationFailed) {
      for (const outputName of Object.keys(internalOutputs)) {
        delete internalOutputs[outputName];
      }
      runtime.failed = true;
      this.warnings.add(
        !jobOutputEvaluationFailed
          ? {
              code: 'JOB_OUTPUT_LIMIT_EXCEEDED',
              message:
                'Job outputs exceeded the 1 MiB per-job or 50 MiB per-workflow output budget and were discarded.',
              feature: 'job.outputs',
              behavior: 'error',
              job: jobId,
              jobInstance: instanceId,
              path: this.loaded.path,
            }
          : {
              code: 'JOB_OUTPUT_EVALUATION_FAILED',
              message: `Job outputs could not be evaluated and were discarded: ${this.publicRuntimeMessage(
                runtime,
                errorMessage(jobOutputEvaluationError),
                'Details were omitted because public job data is suppressed.'
              )}`,
              feature: 'job.outputs',
              behavior: 'error',
              job: jobId,
              jobInstance: instanceId,
              path: this.loaded.path,
            }
      );
    } else {
      this.workflowOutputBytes += jobOutputBytes;
    }
    if (suppressedOutputs.length > 0) {
      this.warnings.add({
        code: 'JOB_OUTPUT_SECRET_SUPPRESSED',
        message: `Job outputs were not sent to dependent jobs because they contain masked values: ${suppressedOutputs.join(', ')}.`,
        feature: 'job.outputs',
        behavior: 'no-op',
        job: jobId,
        jobInstance: instanceId,
        path: this.loaded.path,
      });
    }
    let conclusion: 'success' | 'failure' = runtime.failed
      ? 'failure'
      : 'success';
    if (
      runtime.failed &&
      this.jobContinuesOnError(job, outputContexts, jobId, instanceId, runtime)
    ) {
      conclusion = 'success';
    }
    let finalDisplayName = displayName;
    if (publicMatrix !== undefined) {
      try {
        const resolvedName = this.publicValue(
          interpolateStringProtected(
            jobNameTemplate,
            outputContexts,
            this.secrets,
            {
              status: statusFromRuntime(runtime),
              maxOutputBytes: MAX_PUBLIC_JOB_NAME_BYTES,
            }
          ),
          runtime
        );
        finalDisplayName = boundedPublicString(
          resolvedName + matrixSuffix(publicMatrix),
          MAX_PUBLIC_JOB_NAME_BYTES
        );
      } catch {
        this.runtimeJobWarning(
          runtime,
          'JOB_NAME_EVALUATION_FAILED',
          'The final job display name could not be evaluated; the pre-execution name was retained.',
          'name',
          'emulated'
        );
      }
    }
    const result: GitHubJobResult = {
      id: instanceId,
      baseId: publicBaseId,
      name: finalDisplayName,
      ...(Object.keys(matrix).length > 0 && publicMatrix !== undefined
        ? { matrix: publicMatrix }
        : {}),
      conclusion,
      outputs: this.publicRecord(internalOutputs, runtime),
      steps,
      warnings: this.jobWarnings(jobId, instanceId),
    };
    this.internalJobOutputs.set(instanceId, internalOutputs);
    return result;
  }

  private async executeStep(
    runtime: JobRuntime,
    step: WorkflowStep,
    index: number,
    prefix: string
  ): Promise<ExecutedStep> {
    const generatedId = `${prefix}step-${index + 1}`;
    const stepId = step.id ? `${prefix}${step.id}` : generatedId;
    this.logicalStepCount += 1;
    if (this.logicalStepCount > MAX_LOGICAL_STEPS) {
      throw this.workflowLimitError(
        `Workflow evaluates more than ${MAX_LOGICAL_STEPS.toLocaleString('en-US')} logical steps, including composite and synthetic steps`,
        {
          phase: 'execute',
          context: {
            job: runtime.baseId,
            jobInstance: runtime.instanceId,
            step: stepId,
          },
        }
      );
    }
    if (
      containsExpressionFunctionCall(step, HASH_FILES_FUNCTIONS, {
        bareExpressionKeys: BARE_EXPRESSION_KEYS,
      })
    ) {
      this.hashFilesWarning(runtime.baseId, { runtime, stepId });
    }
    const rawNameTemplate = scalarString(
      step.name,
      step.uses ?? firstLine(scalarString(step.run, stepId))
    );
    const fallbackName = redactPublicTextWithinLimit(
      rawNameTemplate,
      this.secrets,
      MAX_PUBLIC_JOB_NAME_BYTES,
      runtime.masks
    );
    const baseContexts = this.runtimeContexts(runtime);
    const blockedStepEnvironment: string[] = [];
    let stepEnvironment: Record<string, string>;
    try {
      stepEnvironment = resolveEnvironment(
        { ...runtime.environment, ...runtime.inheritedStepEnvironment },
        step.env,
        baseContexts,
        this.secrets,
        (variable) => blockedStepEnvironment.push(variable)
      );
    } catch (error) {
      return this.preStepEvaluationFailure(
        runtime,
        stepId,
        fallbackName,
        'env',
        error
      );
    }
    const contexts = { ...baseContexts, env: stepEnvironment };
    if (blockedStepEnvironment.length > 0) {
      this.stepWarning(
        runtime,
        stepId,
        'STEP_ENV_BLOCKED',
        `Step environment cannot overwrite protected runner variables: ${blockedStepEnvironment.map((variable) => this.publicValue(variable, runtime)).join(', ')}.`,
        'env',
        'no-op'
      );
    }
    let name: string;
    try {
      name = boundedPublicString(
        this.publicValue(
          interpolateStringProtected(rawNameTemplate, contexts, this.secrets, {
            status: statusFromRuntime(runtime),
            maxOutputBytes: MAX_PUBLIC_JOB_NAME_BYTES,
          }),
          runtime
        ),
        MAX_PUBLIC_JOB_NAME_BYTES
      );
    } catch {
      name = redactPublicTextWithinLimit(
        rawNameTemplate,
        this.secrets,
        MAX_PUBLIC_JOB_NAME_BYTES,
        runtime.masks
      );
      this.stepWarning(
        runtime,
        stepId,
        'STEP_NAME_EVALUATION_FAILED',
        'The step display name could not be evaluated and the source text was retained.',
        'name',
        'emulated'
      );
    }
    let conditionMatched: boolean;
    try {
      conditionMatched = conditionMatches(
        step.if,
        contexts,
        statusFromRuntime(runtime),
        this.secrets
      );
    } catch (error) {
      return this.preStepEvaluationFailure(runtime, stepId, name, 'if', error);
    }
    if (!conditionMatched) {
      return syntheticStep(
        stepId,
        name,
        'skipped',
        this.stepWarnings(runtime, stepId),
        {}
      );
    }
    if (step.run !== undefined) {
      const blocked = this.dynamicMaskRunnerFailure(
        runtime,
        step,
        stepId,
        name,
        contexts
      );
      if (blocked) {
        return blocked;
      }
      if (!runtime.checkedOut) {
        this.stepWarning(
          runtime,
          stepId,
          'SOURCE_PRELOADED_BEFORE_CHECKOUT',
          'Cloudflare CI preloads source before the first command; add actions/checkout to reconstruct Git metadata.',
          'workspace',
          'emulated'
        );
      }
      const captureBytes = commandCaptureBytes(this.maxLogBytes);
      const maximumRunnerOutput = stepRunnerOutputReserve(
        this.maxLogBytes,
        captureBytes
      );
      const reservation = await this.runnerBudget.reserve(maximumRunnerOutput);
      let executed: ExecutedStep;
      try {
        const script = interpolateStringProtected(
          String(step.run),
          contexts,
          this.secrets,
          {
            status: statusFromRuntime(runtime),
            hashFiles: () => '',
            maxOutputBytes: MAX_STEP_TRANSPORT_BYTES,
          }
        );
        executed = await this.executeCommand(
          runtime,
          step,
          stepId,
          name,
          { script },
          contexts,
          stepEnvironment,
          reservation
        );
      } catch (error) {
        reservation.cancel();
        if (isWorkflowResourceError(error)) {
          throw error;
        }
        return this.stepExecutionFailure(
          runtime,
          step,
          stepId,
          name,
          contexts,
          error
        );
      }
      executed.result.warnings = this.mergeStepWarnings(
        runtime,
        stepId,
        executed.result.warnings
      );
      return executed;
    }
    if (step.uses) {
      let executed: ExecutedStep;
      try {
        executed = await this.executeAction(
          runtime,
          step,
          stepId,
          name,
          index,
          prefix,
          contexts,
          stepEnvironment
        );
      } catch (error) {
        if (isWorkflowResourceError(error)) {
          throw error;
        }
        return this.stepExecutionFailure(
          runtime,
          step,
          stepId,
          name,
          contexts,
          error
        );
      }
      executed.result.warnings = this.mergeStepWarnings(
        runtime,
        stepId,
        executed.result.warnings
      );
      return executed;
    }
    return syntheticStep(
      stepId,
      name,
      'success',
      this.stepWarnings(runtime, stepId),
      {}
    );
  }

  private async executeAction(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    name: string,
    index: number,
    prefix: string,
    contexts: ExpressionContext,
    stepEnvironment: Record<string, string>
  ): Promise<ExecutedStep> {
    const uses = step.uses ?? '';
    if (uses.startsWith('./')) {
      if (!runtime.checkedOut) {
        this.stepWarning(
          runtime,
          stepId,
          'LOCAL_ACTION_FROM_PRELOADED_SOURCE',
          'The local action is available from Cloudflare CI’s preloaded source before checkout.',
          'local-actions',
          'emulated'
        );
      }
      return this.executeCompositeAction(
        runtime,
        step,
        stepId,
        name,
        index,
        prefix,
        uses,
        contexts,
        stepEnvironment
      );
    }

    const action = uses.toLowerCase().split('@', 1)[0] ?? '';
    const inputs = resolveInputs(step.with, contexts, this.secrets);
    if (action === 'actions/checkout') {
      this.warnUnsupportedInputs(
        runtime,
        stepId,
        action,
        inputs,
        ['ref', 'path', 'fetch-depth', 'fetch-tags', 'submodules', 'lfs'],
        'CHECKOUT_INPUT_NOOP'
      );
      let plan: CommandPlan;
      try {
        plan = checkoutPlan(inputs, this.event.payload);
      } catch {
        return this.actionSetupFailure(
          runtime,
          step,
          stepId,
          name,
          contexts,
          action
        );
      }
      const executed = await this.executeCommand(
        runtime,
        step,
        stepId,
        name,
        plan,
        contexts,
        stepEnvironment
      );
      if (executed.result.conclusion === 'success') {
        runtime.checkedOut = true;
      }
      return executed;
    }
    if (action === 'actions/setup-node') {
      this.warnUnsupportedInputs(
        runtime,
        stepId,
        action,
        inputs,
        ['node-version', 'node-version-file', 'cache'],
        'SETUP_NODE_INPUT_NOOP'
      );
      if (inputs.cache) {
        this.stepWarning(
          runtime,
          stepId,
          'SETUP_NODE_CACHE_NOOP',
          'setup-node cache inputs are accepted without using GitHub cache services.',
          'actions/setup-node',
          'no-op'
        );
      }
      return this.executeCommand(
        runtime,
        step,
        stepId,
        name,
        setupNodePlan(inputs),
        contexts,
        stepEnvironment
      );
    }
    if (action === 'oven-sh/setup-bun') {
      this.warnUnsupportedInputs(
        runtime,
        stepId,
        action,
        inputs,
        ['bun-version'],
        'SETUP_BUN_INPUT_NOOP'
      );
      return this.executeCommand(
        runtime,
        step,
        stepId,
        name,
        setupBunPlan(inputs),
        contexts,
        stepEnvironment
      );
    }
    if (action === 'pnpm/action-setup') {
      this.warnUnsupportedInputs(
        runtime,
        stepId,
        action,
        inputs,
        ['version', 'run_install'],
        'PNPM_SETUP_INPUT_NOOP'
      );
      const runInstall = inputs.run_install?.trim().toLowerCase();
      if (
        runInstall &&
        runInstall !== 'true' &&
        runInstall !== 'false' &&
        runInstall !== 'null'
      ) {
        this.stepWarning(
          runtime,
          stepId,
          'PNPM_RUN_INSTALL_COMPLEX_NOOP',
          'pnpm/action-setup object and array run_install configurations are accepted without running an install. Use a following run step instead.',
          'pnpm/action-setup.run_install',
          'no-op'
        );
      }
      return this.executeCommand(
        runtime,
        step,
        stepId,
        name,
        pnpmSetupPlan(inputs),
        contexts,
        stepEnvironment
      );
    }
    if (action === 'dorny/paths-filter') {
      this.warnUnsupportedInputs(
        runtime,
        stepId,
        action,
        inputs,
        ['filters', 'list-files', 'predicate-quantifier'],
        'PATHS_FILTER_INPUT_NOOP'
      );
      return this.pathsFilterStep(
        runtime,
        step,
        contexts,
        stepId,
        name,
        inputs
      );
    }
    if (
      action === 'actions/cache' ||
      action === 'actions/upload-artifact' ||
      action === 'actions/download-artifact'
    ) {
      const warning = this.stepWarning(
        runtime,
        stepId,
        'GITHUB_SERVICE_ACTION_NOOP',
        `${uses} requires a GitHub-hosted cache or artifact service and was not contacted.`,
        action,
        'no-op'
      );
      return syntheticStep(stepId, name, 'success', [warning], {});
    }

    const behavior = this.options.unsupported === 'error' ? 'error' : 'no-op';
    const warning = this.stepWarning(
      runtime,
      stepId,
      'REMOTE_ACTION_UNSUPPORTED',
      `${uses} is not a built-in provider-neutral adapter; no GitHub action service or source was contacted.`,
      'uses',
      behavior
    );
    if (behavior === 'error') {
      const continued = this.stepContinuesOnError(
        runtime,
        step,
        stepId,
        contexts
      );
      if (!continued) {
        runtime.failed = true;
      }
      return syntheticStep(
        stepId,
        name,
        'failure',
        [warning],
        {},
        continued ? 'success' : 'failure'
      );
    }
    return syntheticStep(stepId, name, 'success', [warning], {});
  }

  private stepTimeoutMinutes(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    contexts: ExpressionContext
  ): number {
    let requestedTimeoutMinutes: number;
    try {
      requestedTimeoutMinutes = positiveNumber(
        interpolateControl(step['timeout-minutes'], contexts, this.secrets),
        runtime.timeoutMinutes
      );
    } catch {
      this.stepWarning(
        runtime,
        stepId,
        'STEP_TIMEOUT_INVALID',
        'timeout-minutes could not be evaluated; the remaining job timeout was used.',
        'timeout-minutes',
        'emulated'
      );
      return Math.min(runtime.timeoutMinutes, MAX_COMMAND_TIMEOUT_MINUTES);
    }
    const timeoutMinutes = Math.min(
      requestedTimeoutMinutes,
      runtime.timeoutMinutes,
      MAX_COMMAND_TIMEOUT_MINUTES
    );
    if (
      step['timeout-minutes'] !== undefined &&
      requestedTimeoutMinutes > timeoutMinutes
    ) {
      this.stepWarning(
        runtime,
        stepId,
        'STEP_TIMEOUT_CAPPED',
        `Step timeout-minutes was capped at ${formatMinutes(timeoutMinutes)} by the job or Cloudflare Workflow limit.`,
        'timeout-minutes',
        'emulated'
      );
    }
    return timeoutMinutes;
  }

  private async executeCommand(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    name: string,
    plan: CommandPlan,
    contexts: ExpressionContext,
    stepEnvironment: Record<string, string>,
    preparedReservation?: RunnerOutputReservation
  ): Promise<ExecutedStep> {
    const blocked = this.dynamicMaskRunnerFailure(
      runtime,
      step,
      stepId,
      name,
      contexts,
      preparedReservation
    );
    if (blocked) {
      return blocked;
    }
    const shell = plan.trustedAdapter
      ? (plan.shell ?? 'bash')
      : interpolateStringProtected(
          scalarString(step.shell, plan.shell ?? runtime.defaultShell ?? ''),
          contexts,
          this.secrets,
          { status: statusFromRuntime(runtime) }
        );
    const cwd = plan.trustedAdapter
      ? (plan.cwd ?? '.')
      : interpolateStringProtected(
          scalarString(
            step['working-directory'],
            plan.cwd ?? runtime.defaultWorkingDirectory ?? '.'
          ),
          contexts,
          this.secrets,
          { status: statusFromRuntime(runtime) }
        );
    try {
      validateWorkingDirectory(revealWithSecrets(cwd, this.secrets));
    } catch {
      preparedReservation?.cancel();
      const warning = this.stepWarning(
        runtime,
        stepId,
        'STEP_WORKING_DIRECTORY_INVALID',
        'working-directory must be a valid path contained by /workspace.',
        'working-directory',
        'error'
      );
      const continued = this.stepContinuesOnError(
        runtime,
        step,
        stepId,
        contexts
      );
      if (!continued) {
        runtime.failed = true;
      }
      return syntheticStep(
        stepId,
        name,
        'failure',
        [warning],
        {},
        continued ? 'success' : 'failure'
      );
    }
    const timeoutMinutes = this.stepTimeoutMinutes(
      runtime,
      step,
      stepId,
      contexts
    );
    const captureBytes = commandCaptureBytes(this.maxLogBytes);
    const inheritedEnvironment = plan.trustedAdapter
      ? {}
      : Object.fromEntries(
          Object.entries(stepEnvironment).filter(
            ([variable]) => !protectedRunnerControlName(variable)
          )
        );
    const blockedEnvironment = plan.trustedAdapter
      ? []
      : Object.keys(stepEnvironment).filter(protectedRunnerControlName);
    if (blockedEnvironment.length > 0) {
      this.stepWarning(
        runtime,
        stepId,
        'STEP_ENV_BLOCKED',
        `Step environment cannot overwrite protected runner controls: ${blockedEnvironment.join(', ')}.`,
        'env',
        'no-op'
      );
    }
    const childEnvironment = stringRecord({
      ...this.defaultEnvironment(runtime, stepId),
      ...inheritedEnvironment,
      ...plan.env,
    });
    const pathEntries = plan.trustedAdapter ? [] : runtime.pathEntries;
    const stepSecrets = selectStepSecrets(this.secrets, [
      plan.script,
      shell,
      cwd,
      ...Object.keys(childEnvironment),
      ...Object.values(childEnvironment),
      ...pathEntries,
    ]);
    const transport = createStepRunnerTransport({
      script: plan.script,
      shell,
      cwd,
      trustedAdapter: plan.trustedAdapter,
      captureBytes,
      maxLogBytes: this.maxLogBytes,
      controlPayloads: {
        childEnvironment: encodeJson(childEnvironment),
        pathEntries: encodeJson(pathEntries),
        eventJson: encodeJson(this.githubEvent()),
        ...(stepSecrets.encodedMap
          ? { secretMap: stepSecrets.encodedMap }
          : {}),
      },
    });
    const runnerEnvironment = {
      ...transport.environment,
      ACTIONS_COMPAT_STATE_DIR: this.secrets.stateDirectory,
    };
    const maximumRunnerOutput = stepRunnerOutputReserve(
      this.maxLogBytes,
      captureBytes
    );
    const reservation =
      preparedReservation ??
      (await this.runnerBudget.reserve(maximumRunnerOutput));
    let runner: CiRunnerResult;
    try {
      runner = await runtime.parent.runner({
        name: nextRunnerName(runtime, stepId, this.secrets),
        command: transport.command,
        cwd: '.',
        env: stringRecord(runnerEnvironment),
        ...(stepSecrets.bindingNames.length > 0
          ? { secrets: stepSecrets.bindingNames }
          : {}),
        ...(plan.sourceControlCredentials
          ? { sourceControlCredentials: true }
          : {}),
        config: runnerConfig(
          timeoutMinutes,
          this.options.snapshotRetentionSeconds
        ),
      });
    } catch (error) {
      reservation.release(maximumRunnerOutput);
      const message = this.publicValue(
        error instanceof Error ? error.message : String(error),
        runtime
      );
      const warning = this.stepWarning(
        runtime,
        stepId,
        'CLOUDFLARE_RUNNER_FAILED',
        'The Cloudflare runner failed before actions-compat could preserve its workspace.',
        'runner',
        'error'
      );
      const continued = this.stepContinuesOnError(
        runtime,
        step,
        stepId,
        contexts
      );
      if (!continued) {
        runtime.failed = true;
      }
      return {
        result: {
          id: stepId,
          name,
          outcome: 'failure',
          conclusion: continued ? 'success' : 'failure',
          exitCode: null,
          stdout: '',
          stderr: message,
          outputs: {},
          summary: '',
          annotations: [],
          warnings: [warning],
        },
        internal: {
          outputs: {},
          outcome: 'failure',
          conclusion: continued ? 'success' : 'failure',
        },
      };
    }

    runtime.parent = runner;
    let logs;
    try {
      logs = await materializeRunnerLogs(
        runner.logs,
        this.maxLogBytes,
        stepResultEnvelopeReserve(captureBytes)
      );
      reservation.release(
        logs.stdoutTruncated || logs.stderrTruncated
          ? maximumRunnerOutput
          : materializedLogBytes(logs)
      );
    } catch (error) {
      reservation.release(maximumRunnerOutput);
      throw error;
    }
    const logMergeOverflow = mergeWorkflowCommandMasks(
      runtime.masks,
      logs.masks.map((mask) => this.protectValue(mask)),
      this.maxLogBytes
    );
    const logSafetyFailure = this.workflowCommandSafetyFailure(
      runtime,
      step,
      contexts,
      stepId,
      name,
      logs.maskOverflow || logMergeOverflow,
      logs.invalidStopToken
    );
    if (logSafetyFailure) {
      return logSafetyFailure;
    }
    let commandResult;
    try {
      commandResult = parseStepCommandResult(logs.stdout);
    } catch (error) {
      const protectedStdout = this.protectValue(
        retainLogTail(stripStepCommandResult(logs.stdout), this.maxLogBytes)
      );
      const protectedStderr = this.protectValue(logs.stderr);
      const commands = parseWorkflowCommands(protectedStdout, this.maxLogBytes);
      const stderrCommands = parseWorkflowCommands(
        protectedStderr,
        this.maxLogBytes
      );
      const commandMergeOverflow = mergeWorkflowCommandMasks(
        runtime.masks,
        [...commands.masks, ...stderrCommands.masks],
        this.maxLogBytes
      );
      const commandSafetyFailure = this.workflowCommandSafetyFailure(
        runtime,
        step,
        contexts,
        stepId,
        name,
        commands.maskOverflow ||
          stderrCommands.maskOverflow ||
          commandMergeOverflow,
        commands.invalidStopToken || stderrCommands.invalidStopToken
      );
      if (commandSafetyFailure) {
        return commandSafetyFailure;
      }
      const message = this.publicValue(
        error instanceof Error ? error.message : String(error),
        runtime
      );
      const warning = this.stepWarning(
        runtime,
        stepId,
        'STEP_PROTOCOL_ERROR',
        message,
        'workflow-commands',
        'error'
      );
      const continued = this.stepContinuesOnError(
        runtime,
        step,
        stepId,
        contexts
      );
      if (!continued) {
        runtime.failed = true;
      }
      return {
        result: {
          id: stepId,
          name,
          outcome: 'failure',
          conclusion: continued ? 'success' : 'failure',
          exitCode: null,
          stdout: this.publicValue(commands.stdout, runtime),
          stderr: this.publicValue(stderrCommands.stdout, runtime),
          outputs: {},
          summary: '',
          annotations: this.publicAnnotations(
            [...commands.annotations, ...stderrCommands.annotations],
            runtime
          ),
          warnings: [warning],
        },
        internal: {
          outputs: {},
          outcome: 'failure',
          conclusion: continued ? 'success' : 'failure',
        },
      };
    }

    if (commandResult.registeredMasks) {
      runtime.workflowCommandSafety.publicDataBlocked = true;
      this.stepWarning(
        runtime,
        stepId,
        'DYNAMIC_MASK_DATA_BLOCKED',
        'The step registered a dynamic mask. Later runner-backed steps will be blocked and public data will remain suppressed because the raw mask cannot be persisted safely between Cloudflare runners.',
        'add-mask',
        'emulated'
      );
    }
    if (commandResult.truncatedLogs.length > 0) {
      return this.runnerLogLimitFailure(
        runtime,
        step,
        contexts,
        stepId,
        name,
        commandResult.exitCode,
        commandResult.truncatedLogs
      );
    }

    const protectedStdout = this.protectValue(
      retainLogTail(commandResult.stdout, this.maxLogBytes)
    );
    const protectedStderr = this.protectValue(logs.stderr);
    const commands = parseWorkflowCommands(protectedStdout, this.maxLogBytes);
    const stderrCommands = parseWorkflowCommands(
      protectedStderr,
      this.maxLogBytes
    );
    const commandMergeOverflow = mergeWorkflowCommandMasks(
      runtime.masks,
      [...commands.masks, ...stderrCommands.masks],
      this.maxLogBytes
    );
    const commandSafetyFailure = this.workflowCommandSafetyFailure(
      runtime,
      step,
      contexts,
      stepId,
      name,
      commands.maskOverflow ||
        stderrCommands.maskOverflow ||
        commandMergeOverflow,
      commands.invalidStopToken || stderrCommands.invalidStopToken
    );
    if (commandSafetyFailure) {
      return commandSafetyFailure;
    }
    const truncated = new Set(commandResult.truncatedFiles);
    const protocolTruncated = new Set(
      [...truncated].filter(
        (commandFile) => commandFile !== 'GITHUB_STEP_SUMMARY'
      )
    );
    if (protocolTruncated.size > 0) {
      this.stepWarning(
        runtime,
        stepId,
        'COMMAND_FILE_TRUNCATED',
        `Command files exceeded the capture limit: ${[...protocolTruncated].join(', ')}. Their partial values were discarded.`,
        'workflow-commands',
        'error'
      );
    }
    if (truncated.has('GITHUB_STEP_SUMMARY')) {
      this.stepWarning(
        runtime,
        stepId,
        'STEP_SUMMARY_TRUNCATED',
        'GITHUB_STEP_SUMMARY exceeded 1 MiB and was discarded without changing the step conclusion.',
        'GITHUB_STEP_SUMMARY',
        'no-op'
      );
    }
    let internalOutputs: Record<string, string> = {};
    if (!truncated.has('GITHUB_OUTPUT')) {
      const protectedOutputs = this.protectAndChargeOutputs(
        commandResult.outputs,
        runtime
      );
      if (protectedOutputs === undefined) {
        protocolTruncated.add('GITHUB_OUTPUT');
        this.stepWarning(
          runtime,
          stepId,
          'STEP_OUTPUT_LIMIT_EXCEEDED',
          'Retained step outputs exceeded the 1 MiB per-job safety budget and were discarded.',
          'GITHUB_OUTPUT',
          'error'
        );
      } else {
        internalOutputs = protectedOutputs;
      }
    }
    if (!truncated.has('GITHUB_ENV')) {
      const blockedNames = Object.keys(commandResult.environment).filter(
        (variable) =>
          blockedCommandEnvironmentName(
            revealWithSecrets(variable, this.secrets)
          )
      );
      const allowedEnvironment = Object.fromEntries(
        Object.entries(commandResult.environment).filter(
          ([variable]) =>
            !blockedCommandEnvironmentName(
              revealWithSecrets(variable, this.secrets)
            )
        )
      );
      const environmentUpdates = protectRecord(
        allowedEnvironment,
        this.secrets
      );
      if (blockedNames.length > 0) {
        this.stepWarning(
          runtime,
          stepId,
          'COMMAND_ENV_BLOCKED',
          `GITHUB_ENV cannot overwrite protected variables: ${blockedNames.map((variable) => this.publicValue(variable, runtime)).join(', ')}.`,
          'GITHUB_ENV',
          'no-op'
        );
      }
      for (const [variable, value] of Object.entries(environmentUpdates)) {
        setDataProperty(runtime.environment, variable, value);
      }
    }
    if (!truncated.has('GITHUB_PATH')) {
      runtime.pathEntries.unshift(
        ...commandResult.paths
          .slice()
          .reverse()
          .map((path) => this.protectValue(path))
      );
    }
    const outcome =
      commandResult.exitCode === 0 && protocolTruncated.size === 0
        ? 'success'
        : 'failure';
    const continued =
      outcome === 'failure' &&
      this.stepContinuesOnError(runtime, step, stepId, contexts);
    const conclusion = continued ? 'success' : outcome;
    if (outcome === 'failure' && !continued) {
      runtime.failed = true;
    }
    const warnings = this.stepWarnings(runtime, stepId);
    return {
      result: {
        id: stepId,
        name,
        outcome,
        conclusion,
        exitCode: commandResult.exitCode,
        stdout: this.publicValue(commands.stdout, runtime),
        stderr: this.publicValue(stderrCommands.stdout, runtime),
        outputs: this.publicRecord(internalOutputs, runtime),
        summary: truncated.has('GITHUB_STEP_SUMMARY')
          ? ''
          : this.publicValue(this.protectValue(commandResult.summary), runtime),
        annotations: this.publicAnnotations(
          [
            ...commands.annotations,
            ...stderrCommands.annotations,
            ...(truncated.has('GITHUB_STEP_SUMMARY')
              ? [
                  {
                    level: 'error' as const,
                    message:
                      'GITHUB_STEP_SUMMARY exceeded the 1 MiB per-step limit and was discarded.',
                  },
                ]
              : []),
          ],
          runtime
        ),
        warnings,
      },
      internal: { outputs: internalOutputs, outcome, conclusion },
    };
  }

  private async executeCompositeAction(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    name: string,
    _index: number,
    _prefix: string,
    uses: string,
    callerContexts: ExpressionContext,
    stepEnvironment: Record<string, string>
  ): Promise<ExecutedStep> {
    let actionPath: string;
    try {
      actionPath = normalizeLocalActionPath(uses);
    } catch (error) {
      return this.localActionFailure(
        runtime,
        step,
        stepId,
        name,
        callerContexts,
        this.localActionError(
          runtime,
          stepId,
          '<invalid>',
          'Local action path must stay inside the repository.',
          error
        )
      );
    }
    if (
      runtime.actionStack.includes(actionPath) ||
      runtime.actionStack.length >= MAX_LOCAL_ACTION_DEPTH
    ) {
      const warning = this.stepWarning(
        runtime,
        stepId,
        'LOCAL_ACTION_RECURSION_BLOCKED',
        runtime.actionStack.includes(actionPath)
          ? `Local action ${uses} recursively invokes itself.`
          : `Local action nesting exceeds the ${MAX_LOCAL_ACTION_DEPTH}-action limit.`,
        'local-actions',
        'error'
      );
      const continued = this.stepContinuesOnError(
        runtime,
        step,
        stepId,
        callerContexts
      );
      if (!continued) {
        runtime.failed = true;
      }
      return syntheticStep(
        stepId,
        name,
        'failure',
        [warning],
        {},
        continued ? 'success' : 'failure'
      );
    }
    const blocked = this.dynamicMaskRunnerFailure(
      runtime,
      step,
      stepId,
      name,
      callerContexts
    );
    if (blocked) {
      return blocked;
    }
    let metadata: LocalActionMetadata;
    try {
      metadata = await this.loadLocalAction(runtime, actionPath, stepId);
    } catch (error) {
      if (
        error instanceof GitHubWorkflowValidationError &&
        error.code === 'WORKFLOW_RESOURCE_LIMIT'
      ) {
        throw error;
      }
      const validation =
        error instanceof GitHubWorkflowValidationError &&
        error.code === 'LOCAL_ACTION_METADATA_INVALID'
          ? error
          : this.localActionError(
              runtime,
              stepId,
              actionPath,
              `Could not load local action ${actionPath}.`,
              error
            );
      return this.localActionFailure(
        runtime,
        step,
        stepId,
        name,
        callerContexts,
        validation
      );
    }
    if (metadata.runs?.using?.toLowerCase() !== 'composite') {
      const warning = this.stepWarning(
        runtime,
        stepId,
        'LOCAL_ACTION_RUNTIME_UNSUPPORTED',
        this.publicRuntimeMessage(
          runtime,
          `Local action ${uses} uses ${metadata.runs?.using ?? 'an unknown runtime'}; only composite actions run locally.`,
          'The local action uses an unsupported runtime; only composite actions run locally.'
        ),
        'local-actions',
        this.options.unsupported === 'error' ? 'error' : 'no-op'
      );
      if (this.options.unsupported === 'error') {
        const continued = this.stepContinuesOnError(
          runtime,
          step,
          stepId,
          callerContexts
        );
        if (!continued) {
          runtime.failed = true;
        }
        return syntheticStep(
          stepId,
          name,
          'failure',
          [warning],
          {},
          continued ? 'success' : 'failure'
        );
      }
      return syntheticStep(stepId, name, 'success', [warning], {});
    }

    const supplied = resolveInputs(step.with, callerContexts, this.secrets);
    const inputs: Record<string, string> = {};
    for (const [inputName, definition] of Object.entries(
      metadata.inputs ?? {}
    )) {
      const key = inputName.toLowerCase();
      if (supplied[key] !== undefined) {
        setDataProperty(inputs, key, supplied[key]);
        continue;
      }
      if (
        containsExpressionFunctionCall(definition.default, HASH_FILES_FUNCTIONS)
      ) {
        this.hashFilesWarning(runtime.baseId, { runtime, stepId });
      }
      setDataProperty(
        inputs,
        key,
        interpolateStringProtected(
          scalarString(definition.default, ''),
          actionInputDefaultContexts(callerContexts),
          this.secrets,
          { hashFiles: () => '' }
        )
      );
    }
    for (const [inputName, inputValue] of Object.entries(supplied)) {
      setDataProperty(inputs, inputName, inputValue);
    }
    const nested: JobRuntime = {
      ...runtime,
      environment: { ...runtime.environment },
      inheritedStepEnvironment: { ...stepEnvironment },
      pathEntries: [...runtime.pathEntries],
      steps: {},
      inputs,
      actionStack: [...runtime.actionStack, actionPath],
      failed: false,
      jobFailed: runtime.jobFailed ?? runtime.failed,
      actionPath,
      actionStatus: 'success',
      defaultShell: undefined,
      defaultWorkingDirectory: '.',
      masks: runtime.masks,
    };
    let nestedStdout = '';
    let nestedStderr = '';
    let nestedSummary = '';
    let nestedSummaryOverflow = false;
    let nestedFailureExitCode: number | null = 0;
    const compositeTimeoutMinutes = this.stepTimeoutMinutes(
      runtime,
      step,
      stepId,
      callerContexts
    );
    const compositeDeadline = Date.now() + compositeTimeoutMinutes * 60 * 1000;
    nested.timeoutMinutes = compositeTimeoutMinutes;
    const nestedAnnotations: GitHubAnnotation[] = [];
    let compositeTimedOut = false;
    const failCompositeTimeout = (): void => {
      if (compositeTimedOut) {
        return;
      }
      compositeTimedOut = true;
      nested.failed = true;
      nested.actionStatus = 'failure';
      nestedFailureExitCode = null;
      this.stepWarning(
        runtime,
        stepId,
        'STEP_TIMEOUT_EXCEEDED',
        'The local composite action exceeded its aggregate timeout-minutes limit.',
        'timeout-minutes',
        'error'
      );
    };
    for (const [nestedIndex, nestedStep] of (
      metadata.runs.steps ?? []
    ).entries()) {
      const remainingTimeoutMs = compositeDeadline - Date.now();
      if (remainingTimeoutMs <= 0) {
        failCompositeTimeout();
        break;
      }
      nested.timeoutMinutes = Math.min(
        compositeTimeoutMinutes,
        remainingTimeoutMs / 60_000
      );
      let executed: ExecutedStep;
      try {
        // Composite steps use the same ordered state contract as job steps.
        // oxlint-disable-next-line eslint/no-await-in-loop
        executed = await this.executeStep(
          nested,
          nestedStep,
          nestedIndex,
          `${stepId}/`
        );
      } catch (error) {
        throw contextualizeValidationError(error, {
          job: runtime.baseId,
          jobInstance: runtime.instanceId,
          step: `${stepId}/${nestedStep.id ?? `step-${nestedIndex + 1}`}`,
          actionPath,
        });
      }
      nested.actionStatus = nested.failed ? 'failure' : 'success';
      nestedStdout = appendJoinedTail(
        nestedStdout,
        executed.result.stdout,
        this.maxLogBytes
      );
      nestedStderr = appendJoinedTail(
        nestedStderr,
        executed.result.stderr,
        this.maxLogBytes
      );
      if (!nestedSummaryOverflow) {
        const combinedSummary = appendWithinLimit(
          nestedSummary,
          executed.result.summary,
          STEP_SUMMARY_LIMIT_BYTES
        );
        if (combinedSummary === undefined) {
          nestedSummary = '';
          nestedSummaryOverflow = true;
        } else {
          nestedSummary = combinedSummary;
        }
      }
      nestedAnnotations.push(
        ...executed.result.annotations.slice(
          0,
          Math.max(
            0,
            MAX_WORKFLOW_COMMAND_ANNOTATIONS - nestedAnnotations.length
          )
        )
      );
      if (executed.result.outcome === 'failure') {
        nestedFailureExitCode = executed.result.exitCode;
      }
      if (nestedStep.id) {
        setDataProperty(nested.steps, nestedStep.id, executed.internal);
      }
      if (Date.now() >= compositeDeadline) {
        failCompositeTimeout();
        break;
      }
    }
    runtime.parent = nested.parent;
    runtime.environment = nested.environment;
    runtime.pathEntries = nested.pathEntries;
    runtime.checkedOut = nested.checkedOut;
    const outputContexts = this.runtimeContexts(nested);
    const internalOutputs: Record<string, string> = {};
    let outputBytes = 0;
    let outputLimitExceeded = false;
    for (const [outputName, definition] of Object.entries(
      metadata.outputs ?? {}
    )) {
      const remainingOutputBytes = Math.min(
        MAX_RETAINED_JOB_OUTPUT_BYTES - runtime.outputBytes.value - outputBytes
      );
      if (remainingOutputBytes <= 0) {
        outputLimitExceeded = true;
        break;
      }
      const protectedName = protectWithSecretsWithinLimit(
        outputName,
        this.secrets,
        remainingOutputBytes
      );
      let evaluatedOutput: string;
      try {
        evaluatedOutput = scalarString(
          interpolateControl(definition.value, outputContexts, this.secrets, {
            status: statusFromRuntime(nested),
            maxOutputBytes: remainingOutputBytes,
          }),
          ''
        );
      } catch (error) {
        if (error instanceof ExpressionOutputLimitError) {
          outputLimitExceeded = true;
          break;
        }
        throw error;
      }
      const protectedOutput = protectWithSecretsWithinLimit(
        evaluatedOutput,
        this.secrets,
        remainingOutputBytes
      );
      if (protectedName === undefined || protectedOutput === undefined) {
        outputLimitExceeded = true;
        break;
      }
      const entryBytes = utf8Bytes(
        JSON.stringify({ [protectedName]: protectedOutput })
      );
      if (entryBytes > remainingOutputBytes) {
        outputLimitExceeded = true;
        break;
      }
      setDataProperty(internalOutputs, protectedName, protectedOutput);
      outputBytes += entryBytes;
    }
    if (outputLimitExceeded) {
      for (const outputName of Object.keys(internalOutputs)) {
        delete internalOutputs[outputName];
      }
      nested.failed = true;
      nestedFailureExitCode = null;
      this.stepWarning(
        runtime,
        stepId,
        'LOCAL_ACTION_OUTPUT_LIMIT_EXCEEDED',
        'Retained local action outputs exceeded the 1 MiB per-job safety budget and were discarded.',
        'local-actions.outputs',
        'error'
      );
    } else {
      runtime.outputBytes.value += outputBytes;
    }
    const outcome = nested.failed ? 'failure' : 'success';
    const continued =
      nested.failed &&
      this.stepContinuesOnError(runtime, step, stepId, callerContexts);
    if (nested.failed && !continued) {
      runtime.failed = true;
    }
    if (nestedSummaryOverflow) {
      nestedAnnotations.splice(MAX_WORKFLOW_COMMAND_ANNOTATIONS - 1);
      nestedAnnotations.push({
        level: 'error',
        message:
          'GITHUB_STEP_SUMMARY exceeded the 1 MiB per-step limit and was discarded.',
      });
    }
    return {
      result: {
        id: stepId,
        name,
        outcome,
        conclusion: continued ? 'success' : outcome,
        exitCode: outcome === 'success' ? 0 : nestedFailureExitCode,
        stdout: nestedStdout,
        stderr: nestedStderr,
        outputs: this.publicRecord(internalOutputs, runtime),
        summary: nestedSummary,
        annotations: nestedAnnotations,
        warnings: this.compositeStepWarnings(runtime, stepId),
      },
      internal: {
        outputs: internalOutputs,
        outcome,
        conclusion: continued ? 'success' : outcome,
      },
    };
  }

  private async loadLocalAction(
    runtime: JobRuntime,
    actionPath: string,
    stepId: string
  ): Promise<LocalActionMetadata> {
    const logLimit = Math.max(this.maxLogBytes, LOCAL_ACTION_LOG_BYTES);
    const maximumRunnerOutput = 2 * logLimit;
    const reservation = await this.runnerBudget.reserve(maximumRunnerOutput);
    let runner: CiRunnerResult;
    let logs;
    try {
      runner = await runtime.parent.runner({
        name: nextRunnerName(runtime, `${stepId}-metadata`, this.secrets),
        command: 'bash -c "$ACTIONS_COMPAT_LOCAL_ACTION_SCRIPT"',
        env: {
          ACTIONS_COMPAT_ACTION_PATH: actionPath,
          ACTIONS_COMPAT_STATE_DIR: this.secrets.stateDirectory,
          ACTIONS_COMPAT_LOCAL_ACTION_SCRIPT: localActionLoadCommand(),
        },
        config: {
          retries: { limit: 0, delay: 1 },
          ...(this.options.snapshotRetentionSeconds === undefined
            ? {}
            : {
                snapshotRetentionSeconds: this.options.snapshotRetentionSeconds,
              }),
        },
      });
      logs = await materializeRunnerLogs(runner.logs, logLimit);
      reservation.release(
        logs.stdoutTruncated || logs.stderrTruncated
          ? maximumRunnerOutput
          : materializedLogBytes(logs)
      );
    } catch (error) {
      reservation.release(maximumRunnerOutput);
      if (error instanceof GitHubWorkflowValidationError) {
        throw error;
      }
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        `Could not load local action ${actionPath}.`,
        error
      );
    }
    runtime.parent = runner;
    const offset = logs.stdout.lastIndexOf(LOCAL_ACTION_MARKER);
    if (offset < 0) {
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        `Local action ${actionPath} returned no metadata`
      );
    }
    const line = logs.stdout
      .slice(offset + LOCAL_ACTION_MARKER.length)
      .split(/\r?\n/, 1)[0];
    const separator = line?.indexOf(':') ?? -1;
    const status = separator < 0 ? line : line?.slice(0, separator);
    const encoded = separator < 0 ? '' : (line?.slice(separator + 1) ?? '');
    if (status === 'restore-error') {
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        `Could not restore workspace changes before loading local action ${actionPath}`
      );
    }
    if (status === 'too-large') {
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        `Local action ${actionPath} metadata exceeds the ${MAX_LOCAL_ACTION_BYTES}-byte limit`
      );
    }
    if (status !== 'ok' || !encoded) {
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        `Local action ${actionPath} has no action.yml or action.yaml`
      );
    }
    const source = decodeBase64(encoded);
    const yaml = parseBoundedYaml(source);
    if (yaml.value === undefined) {
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        yaml.issues.map((issue) => ({
          ...issue,
          message: `Local action ${actionPath}: ${redactPublicTextWithinLimit(
            issue.message,
            this.secrets,
            4096,
            runtime.masks
          )}`,
        }))
      );
    }
    const metadata = yaml.value;
    if (!isRecord(metadata)) {
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        `Local action ${actionPath} metadata must be a mapping`
      );
    }
    const metadataIssues = localActionMetadataIssues(metadata, actionPath);
    if (metadataIssues.length > 0) {
      throw this.localActionError(runtime, stepId, actionPath, metadataIssues);
    }
    const action = metadata as LocalActionMetadata;
    const oversizedStepIdentifier = action.runs?.steps?.some(
      (step) =>
        typeof step.id === 'string' &&
        !fitsUtf8Limit(step.id, MAX_LOCAL_ACTION_STEP_IDENTIFIER_BYTES)
    );
    if (oversizedStepIdentifier) {
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        `Local action ${actionPath} has a step identifier exceeding the ${MAX_LOCAL_ACTION_STEP_IDENTIFIER_BYTES}-byte metadata limit`
      );
    }
    if (
      Array.isArray(action.runs?.steps) &&
      action.runs.steps.some(hasConcurrentStepSyntax)
    ) {
      throw this.localActionError(
        runtime,
        stepId,
        actionPath,
        `Local action ${actionPath} uses unsupported background, wait, cancel, or parallel step syntax`
      );
    }
    return action;
  }

  private localActionError(
    runtime: JobRuntime,
    stepId: string,
    actionPath: string,
    messages: string | string[] | WorkflowValidationIssue[],
    cause?: unknown
  ): GitHubWorkflowValidationError {
    const context = {
      job: runtime.baseId,
      jobInstance: runtime.instanceId,
      step: stepId,
      actionPath,
      feature: 'local action metadata',
    };
    const issues: WorkflowValidationIssue[] = Array.isArray(messages)
      ? messages.map((message) =>
          typeof message === 'string' ? { message } : message
        )
      : [{ message: messages }];
    return new GitHubWorkflowValidationError(
      this.loaded.path,
      issues.map((issue) => ({
        ...issue,
        ...context,
      })),
      {
        code: 'LOCAL_ACTION_METADATA_INVALID',
        phase: 'execute',
        context,
        cause,
      }
    );
  }

  private localActionFailure(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    name: string,
    contexts: ExpressionContext,
    error: GitHubWorkflowValidationError
  ): ExecutedStep {
    const continued = this.stepContinuesOnError(
      runtime,
      step,
      stepId,
      contexts
    );
    if (!continued) {
      runtime.failed = true;
    }
    const warning = this.stepWarning(
      runtime,
      stepId,
      'LOCAL_ACTION_METADATA_INVALID',
      this.publicRuntimeMessage(
        runtime,
        error.issues[0]?.message,
        'Could not load the local action.'
      ),
      'local-actions',
      'error'
    );
    const failure = syntheticStep(
      stepId,
      name,
      'failure',
      [warning],
      {},
      continued ? 'success' : 'failure'
    );
    failure.result.stderr = this.publicRuntimeMessage(
      runtime,
      error.message,
      'Local action diagnostics were omitted because public job data is suppressed.',
      this.maxLogBytes
    );
    return failure;
  }

  private actionSetupFailure(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    name: string,
    contexts: ExpressionContext,
    action: string
  ): ExecutedStep {
    const warning = this.stepWarning(
      runtime,
      stepId,
      'STEP_ACTION_SETUP_INVALID',
      `${action} inputs could not be prepared safely.`,
      action,
      'error'
    );
    const continued = this.stepContinuesOnError(
      runtime,
      step,
      stepId,
      contexts
    );
    if (!continued) {
      runtime.failed = true;
    }
    return syntheticStep(
      stepId,
      name,
      'failure',
      [warning],
      {},
      continued ? 'success' : 'failure'
    );
  }

  private stepExecutionFailure(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    name: string,
    contexts: ExpressionContext,
    error: unknown
  ): ExecutedStep {
    const message = this.publicRuntimeMessage(
      runtime,
      error instanceof GitHubWorkflowValidationError
        ? error.issues[0]?.message
        : undefined,
      error instanceof GitHubWorkflowValidationError
        ? 'Step preparation failed.'
        : 'Step preparation or execution failed before a command result was available.'
    );
    const warning = this.stepWarning(
      runtime,
      stepId,
      'STEP_EXECUTION_ERROR',
      message,
      error instanceof GitHubWorkflowValidationError
        ? (error.context.feature ?? 'step')
        : 'step',
      'error'
    );
    const continued = this.stepContinuesOnError(
      runtime,
      step,
      stepId,
      contexts
    );
    if (!continued) {
      runtime.failed = true;
    }
    const executed = syntheticStep(
      stepId,
      name,
      'failure',
      [warning],
      {},
      continued ? 'success' : 'failure'
    );
    executed.result.warnings = this.mergeStepWarnings(
      runtime,
      stepId,
      executed.result.warnings
    );
    return executed;
  }

  private preStepEvaluationFailure(
    runtime: JobRuntime,
    stepId: string,
    name: string,
    feature: 'env' | 'if',
    error: unknown
  ): ExecutedStep {
    runtime.failed = true;
    const message = this.publicRuntimeMessage(
      runtime,
      error instanceof GitHubWorkflowValidationError
        ? error.issues[0]?.message
        : undefined,
      `Step ${feature} could not be evaluated before execution.`
    );
    const warning = this.stepWarning(
      runtime,
      stepId,
      'STEP_EXECUTION_ERROR',
      message,
      feature,
      'error'
    );
    const executed = syntheticStep(
      stepId,
      name,
      'failure',
      [warning],
      {},
      'failure'
    );
    executed.result.warnings = this.mergeStepWarnings(
      runtime,
      stepId,
      executed.result.warnings
    );
    return executed;
  }

  private stepContinuesOnError(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    contexts: ExpressionContext
  ): boolean {
    try {
      return conditionValue(
        step['continue-on-error'],
        contexts,
        false,
        this.secrets
      );
    } catch {
      this.stepWarning(
        runtime,
        stepId,
        'STEP_CONTINUE_ON_ERROR_INVALID',
        'continue-on-error could not be evaluated and was treated as false.',
        'continue-on-error',
        'emulated'
      );
      return false;
    }
  }

  private async pathsFilterStep(
    runtime: JobRuntime,
    step: WorkflowStep,
    contexts: ExpressionContext,
    stepId: string,
    name: string,
    inputs: Record<string, string>
  ): Promise<ExecutedStep> {
    if (
      this.changedPaths === undefined &&
      this.changedPathsPromise === undefined
    ) {
      const blocked = this.dynamicMaskRunnerFailure(
        runtime,
        step,
        stepId,
        name,
        contexts
      );
      if (blocked) {
        return blocked;
      }
    }
    const changedPaths = await this.ensureChangedPaths();
    if (!changedPaths) {
      const warning = this.stepWarning(
        runtime,
        stepId,
        'PATHS_FILTER_DIFF_UNAVAILABLE',
        'dorny/paths-filter outputs were omitted because the pushed-commit diff was unavailable.',
        'dorny/paths-filter',
        'no-op'
      );
      return syntheticStep(stepId, name, 'success', [warning], {}, 'success');
    }
    const filterSource = revealWithSecrets(inputs.filters ?? '', this.secrets);
    const yaml = parseBoundedYaml(filterSource);
    if (yaml.value === undefined) {
      const warning = this.stepWarning(
        runtime,
        stepId,
        'PATHS_FILTER_INVALID',
        'dorny/paths-filter filters must be valid inline YAML.',
        'dorny/paths-filter.filters',
        'no-op'
      );
      return syntheticStep(stepId, name, 'success', [warning], {});
    }
    const definition = yaml.value;
    if (
      typeof definition === 'string' &&
      /(?:^|\/)\.?[^\r\n/]+\.ya?ml$/i.test(definition.trim())
    ) {
      const warning = this.stepWarning(
        runtime,
        stepId,
        'PATHS_FILTER_FILE_NOOP',
        'dorny/paths-filter filter files are not loaded by the Worker-side adapter. Use an inline YAML mapping.',
        'dorny/paths-filter.filters',
        'no-op'
      );
      return syntheticStep(stepId, name, 'success', [warning], {});
    }
    if (!isRecord(definition)) {
      const warning = this.stepWarning(
        runtime,
        stepId,
        'PATHS_FILTER_INVALID',
        'dorny/paths-filter filters must be an inline YAML mapping.',
        'dorny/paths-filter.filters',
        'no-op'
      );
      return syntheticStep(stepId, name, 'success', [warning], {});
    }
    if (Object.values(definition).some(hasChangeTypeFilter)) {
      const warning = this.stepWarning(
        runtime,
        stepId,
        'PATHS_FILTER_CHANGE_TYPES_NOOP',
        'dorny/paths-filter change-type rules were not evaluated because Cloudflare Artifacts provides changed paths without added, modified, or deleted status.',
        'dorny/paths-filter.filters',
        'no-op'
      );
      return syntheticStep(stepId, name, 'success', [warning], {});
    }
    const outputs: Record<string, string> = {};
    let outputBytes = 0;
    const stageOutput = (outputName: string, outputValue: string): boolean => {
      const remaining =
        MAX_RETAINED_JOB_OUTPUT_BYTES - runtime.outputBytes.value - outputBytes;
      if (remaining <= 0) {
        return false;
      }
      const protectedName = protectWithSecretsWithinLimit(
        outputName,
        this.secrets,
        remaining
      );
      if (protectedName === undefined) {
        return false;
      }
      const protectedValue = protectWithSecretsWithinLimit(
        outputValue,
        this.secrets,
        remaining
      );
      if (protectedValue === undefined) {
        return false;
      }
      const entryBytes = utf8Bytes(
        JSON.stringify({ [protectedName]: protectedValue })
      );
      if (entryBytes > remaining) {
        return false;
      }
      setDataProperty(outputs, protectedName, protectedValue);
      outputBytes += entryBytes;
      return true;
    };
    const changedFilters: string[] = [];
    const listFormat = revealWithSecrets(
      inputs['list-files'] ?? '',
      this.secrets
    ).toLowerCase();
    const quantifier = revealWithSecrets(
      inputs['predicate-quantifier'] ?? 'some',
      this.secrets
    ).toLowerCase();
    if (!isDornyPredicateQuantifier(quantifier)) {
      const invalid = this.stepWarning(
        runtime,
        stepId,
        'PATHS_FILTER_QUANTIFIER_INVALID',
        'dorny/paths-filter predicate-quantifier must be some, every, or some-with-excludes.',
        'dorny/paths-filter.predicate-quantifier',
        'no-op'
      );
      return syntheticStep(stepId, name, 'success', [invalid], {});
    }
    if (!isDornyListFormat(listFormat)) {
      const invalid = this.stepWarning(
        runtime,
        stepId,
        'PATHS_FILTER_LIST_FORMAT_INVALID',
        'dorny/paths-filter list-files must be none, csv, json, shell, or escape.',
        'dorny/paths-filter.list-files',
        'no-op'
      );
      return syntheticStep(stepId, name, 'success', [invalid], {});
    }
    for (const [filter, rawPatterns] of Object.entries(definition)) {
      const patterns = normalizeFilterPatterns(rawPatterns);
      const evaluationCost =
        1 +
        patterns.length +
        changedPaths.length * Math.max(1, patterns.length);
      if (
        !Number.isSafeInteger(evaluationCost) ||
        evaluationCost >
          MAX_PATH_FILTER_EVALUATIONS - this.pathFilterEvaluations
      ) {
        this.pathFilterEvaluations = MAX_PATH_FILTER_EVALUATIONS;
        return this.pathsFilterResourceFailure(
          runtime,
          step,
          contexts,
          stepId,
          name,
          `dorny/paths-filter exceeded the ${MAX_PATH_FILTER_EVALUATIONS.toLocaleString('en-US')} path-pattern evaluation budget.`
        );
      }
      this.pathFilterEvaluations += evaluationCost;
      let matcher: (value: string) => boolean;
      try {
        matcher = compileDornyPatternList(patterns, quantifier);
      } catch {
        const warning = this.stepWarning(
          runtime,
          stepId,
          'PATHS_FILTER_INVALID',
          'dorny/paths-filter contains an invalid or oversized inline pattern.',
          'dorny/paths-filter.filters',
          'no-op'
        );
        return syntheticStep(stepId, name, 'success', [warning], {});
      }
      const files = changedPaths.filter(matcher);
      const matched = files.length > 0;
      if (
        !stageOutput(filter, String(matched)) ||
        !stageOutput(`${filter}_count`, String(files.length))
      ) {
        return this.pathsFilterResourceFailure(
          runtime,
          step,
          contexts,
          stepId,
          name,
          'dorny/paths-filter outputs exceeded the 1 MiB retained-output budget for this job.'
        );
      }
      if (listFormat !== '' && listFormat !== 'none') {
        if (
          !stageOutput(`${filter}_files`, formatFileList(files, listFormat))
        ) {
          return this.pathsFilterResourceFailure(
            runtime,
            step,
            contexts,
            stepId,
            name,
            'dorny/paths-filter outputs exceeded the 1 MiB retained-output budget for this job.'
          );
        }
      }
      if (matched) {
        changedFilters.push(filter);
      }
    }
    if (
      !Object.hasOwn(outputs, 'changes') &&
      !stageOutput('changes', JSON.stringify(changedFilters))
    ) {
      return this.pathsFilterResourceFailure(
        runtime,
        step,
        contexts,
        stepId,
        name,
        'dorny/paths-filter outputs exceeded the 1 MiB retained-output budget for this job.'
      );
    }
    runtime.outputBytes.value += outputBytes;
    const warning = this.stepWarning(
      runtime,
      stepId,
      'PATHS_FILTER_EMULATED',
      'dorny/paths-filter outputs were calculated from the Cloudflare Artifacts push diff.',
      'dorny/paths-filter',
      'emulated'
    );
    const executed = syntheticStep(stepId, name, 'success', [warning], outputs);
    executed.result.outputs = this.publicRecord(outputs, runtime);
    return executed;
  }

  private pathsFilterResourceFailure(
    runtime: JobRuntime,
    step: WorkflowStep,
    contexts: ExpressionContext,
    stepId: string,
    name: string,
    message: string
  ): ExecutedStep {
    const warning = this.stepWarning(
      runtime,
      stepId,
      'PATHS_FILTER_RESOURCE_LIMIT',
      message,
      'dorny/paths-filter',
      'error'
    );
    const continued = this.stepContinuesOnError(
      runtime,
      step,
      stepId,
      contexts
    );
    if (!continued) {
      runtime.failed = true;
    }
    return syntheticStep(
      stepId,
      name,
      'failure',
      [warning],
      {},
      continued ? 'success' : 'failure'
    );
  }

  private async ensureChangedPaths(): Promise<string[] | null> {
    if (this.changedPaths !== undefined) {
      return this.changedPaths;
    }
    this.changedPathsPromise ??= findChangedPaths(
      this.loaded.runner,
      this.event.payload,
      this.options.snapshotRetentionSeconds,
      this.pushedCommitRange,
      this.runnerBudget.reserve
    ).then((changed) => {
      this.changedPaths = changed.paths;
      if (changed.error) {
        this.warnings.add({
          code: 'PATHS_FILTER_DIFF_FAILED',
          message: `Could not calculate paths-filter outputs. ${changed.error}`,
          feature: 'dorny/paths-filter',
          behavior: 'no-op',
          path: this.loaded.path,
        });
      }
      return changed.paths;
    });
    return this.changedPathsPromise;
  }

  private contexts(input: {
    jobId: string;
    matrix: Record<string, unknown>;
    needs: Record<string, NeedResult>;
    steps: Record<string, InternalStepContext>;
    environment: Record<string, string>;
    inputs: Record<string, string>;
    failed: boolean;
    jobFailed?: boolean;
    actionPath?: string;
    actionStatus?: 'success' | 'failure';
    matrixIndex?: number;
    matrixTotal?: number;
    maxParallel?: number;
    failFast?: boolean;
  }): ExpressionContext {
    const payload = this.event.payload;
    return {
      github: {
        action: '',
        action_path:
          input.actionPath === undefined
            ? ''
            : input.actionPath === '.'
              ? '/workspace'
              : `/workspace/${input.actionPath}`,
        action_status: input.actionStatus ?? '',
        actor: payload.actor ?? '',
        event: this.githubEvent(),
        event_name: 'push',
        job: input.jobId,
        ref: payload.ref,
        ref_name: payload.branch ?? payload.tag ?? '',
        ref_type: payload.tag ? 'tag' : 'branch',
        repository: `${payload.owner}/${payload.repo}`,
        repository_owner: payload.owner,
        run_attempt: 1,
        run_id: this.event.instanceId,
        run_number: 1,
        server_url: '',
        api_url: '',
        graphql_url: '',
        sha: payload.sha,
        token: '',
        workspace: '/workspace',
        workflow: scalarString(
          this.loaded.workflow.name,
          this.options.name ?? this.loaded.path
        ),
      },
      env: input.environment,
      vars: this.options.vars ?? {},
      secrets: input.actionPath ? {} : this.secrets.context,
      job: {
        status: (input.jobFailed ?? input.failed) ? 'failure' : 'success',
      },
      steps: input.steps,
      runner: {
        name: 'Cloudflare Sandbox',
        os: 'Linux',
        arch: 'X64',
        temp: '/tmp',
        tool_cache: `${this.secrets.stateDirectory}/tool-cache`,
        debug: '0',
      },
      strategy: {
        'job-index': input.matrixIndex ?? 0,
        'job-total': input.matrixTotal ?? 1,
        'max-parallel': input.maxParallel ?? 1,
        'fail-fast': input.failFast ?? true,
      },
      matrix: input.matrix,
      needs: Object.fromEntries(
        Object.entries(input.needs).map(([jobId, need]) => [
          jobId,
          { result: need.result, outputs: need.outputs },
        ])
      ),
      inputs: input.inputs,
    };
  }

  private runtimeContexts(runtime: JobRuntime): ExpressionContext {
    return this.contexts({
      jobId: runtime.baseId,
      matrix: runtime.matrix,
      needs: runtime.needs,
      steps: runtime.steps,
      environment: runtime.environment,
      inputs: runtime.inputs,
      failed: runtime.failed,
      jobFailed: runtime.jobFailed,
      actionPath: runtime.actionPath,
      actionStatus: runtime.actionStatus,
      matrixIndex: runtime.matrixIndex,
      matrixTotal: runtime.matrixTotal,
      maxParallel: runtime.maxParallel,
      failFast: runtime.failFast,
    });
  }

  private githubEvent(): Record<string, unknown> {
    const payload = this.event.payload;
    return {
      before: payload.beforeSha ?? '',
      after: payload.sha,
      ref: payload.ref,
      repository: {
        full_name: `${payload.owner}/${payload.repo}`,
        name: payload.repo,
        owner: { login: payload.owner },
      },
      head_commit: payload.headCommitMessage
        ? { id: payload.sha, message: payload.headCommitMessage }
        : null,
      pusher: { name: payload.actor ?? '' },
      sender: { login: payload.actor ?? '' },
    };
  }

  private defaultEnvironment(
    runtime: JobRuntime,
    stepId: string
  ): Record<string, string> {
    const payload = this.event.payload;
    return {
      CI: 'true',
      GITHUB_ACTION: stepId.replace(/[^A-Za-z0-9_-]/g, '_'),
      GITHUB_ACTIONS: 'true',
      GITHUB_ACTOR: payload.actor ?? '',
      GITHUB_JOB: runtime.baseId,
      GITHUB_REF: payload.ref,
      GITHUB_REF_NAME: payload.branch ?? payload.tag ?? '',
      GITHUB_REF_TYPE: payload.tag ? 'tag' : 'branch',
      GITHUB_REPOSITORY: `${payload.owner}/${payload.repo}`,
      GITHUB_REPOSITORY_OWNER: payload.owner,
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_RUN_ID: this.event.instanceId,
      GITHUB_RUN_NUMBER: '1',
      GITHUB_SHA: payload.sha,
      GITHUB_WORKFLOW: scalarString(
        this.loaded.workflow.name,
        this.options.name ?? this.loaded.path
      ),
      GITHUB_WORKSPACE: '/workspace',
      RUNNER_ARCH: 'X64',
      RUNNER_OS: 'Linux',
      RUNNER_TEMP: '/tmp',
      RUNNER_TOOL_CACHE: `${this.secrets.stateDirectory}/tool-cache`,
      ...(runtime.actionPath
        ? { GITHUB_ACTION_PATH: `/workspace/${runtime.actionPath}` }
        : {}),
    };
  }

  private checkRunner(
    jobId: string,
    instanceId: string,
    runsOn: unknown
  ): CompatibilityWarning | undefined {
    const selection = runnerSelection(runsOn);
    const labels = selection.labels;
    const explicitlyNonLinux = labels.some((label) =>
      /windows|macos|darwin/i.test(label)
    );
    const compatible = labels.some((label) =>
      /ubuntu|linux|self-hosted/i.test(label)
    );
    if (compatible && !explicitlyNonLinux) {
      return undefined;
    }
    return this.warnings.add({
      code: 'RUNNER_OS_EMULATED',
      message: `runs-on ${selection.description} is executing on Cloudflare Sandbox Linux.`,
      feature: 'runs-on',
      behavior: this.options.unsupported === 'error' ? 'error' : 'emulated',
      job: jobId,
      jobInstance: instanceId,
      path: this.loaded.path,
    });
  }

  private hasUnsupportedJobFeature(job: WorkflowJob): boolean {
    return (
      job.snapshot !== undefined ||
      job.services !== undefined ||
      job.container !== undefined
    );
  }

  private skippedJob(
    jobId: string,
    job: WorkflowJob,
    matrix: Record<string, unknown>,
    reason: string,
    matrixIndex?: number,
    needs: Record<string, NeedResult> = {},
    matrixTotal = 1,
    maxParallel = 1,
    failFast = true
  ): GitHubJobResult {
    const publicBaseId = this.publicJobId(jobId);
    const publicMatrix = publicObjectWithinLimit(
      matrix,
      this.secrets,
      MAX_PUBLIC_MATRIX_BYTES
    );
    if (publicMatrix === undefined) {
      this.warnings.add({
        code: 'MATRIX_METADATA_TRUNCATED',
        message:
          'Public matrix metadata and its generated job-name suffix were omitted because they exceeded the 8 KiB per-job safety limit.',
        feature: 'strategy.matrix',
        behavior: 'no-op',
        job: jobId,
        path: this.loaded.path,
      });
    }
    const id =
      matrixIndex !== undefined &&
      (Object.keys(matrix).length > 0 || matrixTotal > 1)
        ? `${publicBaseId}[${matrixIndex}]`
        : Object.keys(matrix).length === 0
          ? publicBaseId
          : `${publicBaseId}${matrixSuffix(publicMatrix ?? {})}`;
    const status = statusFromNeeds(needs);
    const contexts = this.contexts({
      jobId,
      matrix,
      needs,
      steps: {},
      environment: {},
      inputs: {},
      failed: status.failure,
      matrixIndex: matrixIndex ?? 0,
      matrixTotal,
      maxParallel,
      failFast,
    });
    const name =
      publicMatrix === undefined
        ? publicBaseId
        : this.publicControlValue(
            interpolateStringProtected(
              boundedJobNameTemplate(job.name, publicBaseId),
              contexts,
              this.secrets,
              { status, maxOutputBytes: MAX_PUBLIC_JOB_NAME_BYTES }
            )
          );
    const result: GitHubJobResult = {
      id,
      baseId: publicBaseId,
      name: boundedPublicString(
        name + matrixSuffix(publicMatrix ?? {}),
        MAX_PUBLIC_JOB_NAME_BYTES
      ),
      ...(Object.keys(matrix).length > 0 && publicMatrix !== undefined
        ? { matrix: publicMatrix }
        : {}),
      conclusion: 'skipped',
      skippedReason: reason,
      outputs: {},
      steps: [],
      warnings: this.jobWarnings(jobId, id),
    };
    this.internalJobOutputs.set(id, {});
    return result;
  }

  private stepWarning(
    runtime: JobRuntime,
    stepId: string,
    code: CompatibilityWarningCode,
    message: string,
    feature: string,
    behavior: CompatibilityWarning['behavior']
  ): CompatibilityWarning {
    const blocked = runtime.workflowCommandSafety.publicDataBlocked;
    const safeBlockedDetail =
      code === 'DYNAMIC_MASK_DATA_BLOCKED' ||
      code === 'DYNAMIC_MASK_RUNNER_BLOCKED';
    const warning = this.warnings.add({
      code,
      message:
        blocked && !safeBlockedDetail
          ? 'Warning details were omitted because public job data is suppressed after a dynamic mask.'
          : redactPublicTextWithinLimit(
              message,
              this.secrets,
              4096,
              runtime.masks
            ),
      feature:
        blocked && !safeBlockedDetail
          ? 'runtime'
          : redactPublicTextWithinLimit(
              feature,
              this.secrets,
              1024,
              runtime.masks
            ),
      behavior,
      job: runtime.baseId,
      jobInstance: runtime.instanceId,
      step:
        blocked && runtime.actionPath
          ? '<suppressed>'
          : redactPublicTextWithinLimit(
              stepId,
              this.secrets,
              1024,
              runtime.masks
            ),
      path: this.loaded.path,
    });
    const instanceWarnings =
      this.runtimeStepWarnings.get(runtime.instanceId) ?? new Map();
    const stepWarnings = instanceWarnings.get(stepId) ?? [];
    stepWarnings.push(warning);
    instanceWarnings.set(stepId, stepWarnings);
    this.runtimeStepWarnings.set(runtime.instanceId, instanceWarnings);
    return warning;
  }

  private runtimeJobWarning(
    runtime: JobRuntime,
    code: CompatibilityWarningCode,
    message: string,
    feature: string,
    behavior: CompatibilityWarning['behavior']
  ): CompatibilityWarning {
    const blocked = runtime.workflowCommandSafety.publicDataBlocked;
    return this.warnings.add({
      code,
      message: blocked
        ? 'Warning details were omitted because public job data is suppressed after a dynamic mask.'
        : redactPublicTextWithinLimit(
            message,
            this.secrets,
            4096,
            runtime.masks
          ),
      feature: blocked
        ? 'runtime'
        : redactPublicTextWithinLimit(
            feature,
            this.secrets,
            1024,
            runtime.masks
          ),
      behavior,
      job: runtime.baseId,
      jobInstance: runtime.instanceId,
      path: this.loaded.path,
    });
  }

  private jobContinuesOnError(
    job: WorkflowJob,
    contexts: ExpressionContext,
    jobId: string,
    jobInstance?: string,
    runtime?: JobRuntime
  ): boolean {
    try {
      return conditionValue(
        job['continue-on-error'],
        contexts,
        false,
        this.secrets
      );
    } catch {
      const message =
        'Job continue-on-error could not be evaluated and was treated as false.';
      if (runtime) {
        this.runtimeJobWarning(
          runtime,
          'JOB_CONTINUE_ON_ERROR_INVALID',
          message,
          'continue-on-error',
          'error'
        );
      } else {
        this.warnings.add({
          code: 'JOB_CONTINUE_ON_ERROR_INVALID',
          message,
          feature: 'continue-on-error',
          behavior: 'error',
          job: jobId,
          ...(jobInstance ? { jobInstance } : {}),
          path: this.loaded.path,
        });
      }
      return false;
    }
  }

  private jobWarnings(
    jobId: string,
    instanceId: string
  ): CompatibilityWarning[] {
    const warningJobId = boundedPublicPrefix(jobId, 1024);
    const publicJobId = this.publicJobId(jobId);
    return this.warnings.warnings.filter(
      (warning) =>
        warning.step === undefined &&
        (warning.jobInstance === instanceId ||
          (warning.jobInstance === undefined &&
            (warning.job === jobId ||
              warning.job === warningJobId ||
              warning.job === publicJobId)))
    );
  }

  private stepWarnings(
    runtime: JobRuntime,
    stepId: string
  ): CompatibilityWarning[] {
    return this.dedupeWarnings(
      this.runtimeStepWarnings.get(runtime.instanceId)?.get(stepId) ?? []
    );
  }

  private compositeStepWarnings(
    runtime: JobRuntime,
    stepId: string
  ): CompatibilityWarning[] {
    const warnings: CompatibilityWarning[] = [];
    for (const [rawStepId, stepWarnings] of this.runtimeStepWarnings.get(
      runtime.instanceId
    ) ?? []) {
      if (rawStepId === stepId || rawStepId.startsWith(`${stepId}/`)) {
        warnings.push(...stepWarnings);
      }
    }
    return this.dedupeWarnings(warnings);
  }

  private dedupeWarnings(
    warnings: CompatibilityWarning[]
  ): CompatibilityWarning[] {
    return [
      ...new Map(
        warnings.map((warning) => [
          `${warning.code}\0${warning.jobInstance ?? ''}\0${warning.step ?? ''}\0${warning.feature}`,
          warning,
        ])
      ).values(),
    ];
  }

  private mergeStepWarnings(
    runtime: JobRuntime,
    stepId: string,
    current: CompatibilityWarning[]
  ): CompatibilityWarning[] {
    return [
      ...new Map(
        [...current, ...this.stepWarnings(runtime, stepId)].map((warning) => [
          `${warning.code}\0${warning.jobInstance ?? ''}\0${warning.step ?? ''}`,
          warning,
        ])
      ).values(),
    ];
  }

  private publicControlValue(value: string): string {
    return redactPublicTextWithinLimit(value, this.secrets, 4096);
  }

  private publicRuntimeMessage(
    runtime: JobRuntime,
    value: string | undefined,
    fallback: string,
    maxBytes = 4096
  ): string {
    if (runtime.workflowCommandSafety.publicDataBlocked) {
      return fallback;
    }
    return redactPublicTextWithinLimit(
      value ?? fallback,
      this.secrets,
      maxBytes,
      runtime.masks
    );
  }

  private dynamicMaskRunnerFailure(
    runtime: JobRuntime,
    step: WorkflowStep,
    stepId: string,
    name: string,
    contexts: ExpressionContext,
    reservation?: RunnerOutputReservation
  ): ExecutedStep | undefined {
    if (!runtime.workflowCommandSafety.publicDataBlocked) {
      return undefined;
    }
    reservation?.cancel();
    const warning = this.stepWarning(
      runtime,
      stepId,
      'DYNAMIC_MASK_RUNNER_BLOCKED',
      'The step requires a new Sandbox runner, but a prior dynamic mask cannot be transferred safely between runners.',
      'add-mask',
      'error'
    );
    const continued = this.stepContinuesOnError(
      runtime,
      step,
      stepId,
      contexts
    );
    if (!continued) {
      runtime.failed = true;
    }
    return syntheticStep(
      stepId,
      name,
      'failure',
      this.mergeStepWarnings(runtime, stepId, [warning]),
      {},
      continued ? 'success' : 'failure'
    );
  }

  private workflowCommandSafetyFailure(
    runtime: JobRuntime,
    step: WorkflowStep,
    contexts: ExpressionContext,
    stepId: string,
    name: string,
    maskOverflow: boolean,
    invalidStopToken: boolean
  ): ExecutedStep | undefined {
    if (!maskOverflow && !invalidStopToken) {
      return undefined;
    }
    runtime.workflowCommandSafety.publicDataBlocked = true;
    const continued = this.stepContinuesOnError(
      runtime,
      step,
      stepId,
      contexts
    );
    if (!continued) {
      runtime.failed = true;
    }
    const warnings: CompatibilityWarning[] = [];
    if (maskOverflow) {
      warnings.push(
        this.stepWarning(
          runtime,
          stepId,
          'MASK_LIMIT_EXCEEDED',
          'Mask registration limits were exceeded. Public step data was discarded to avoid exposing unmasked values.',
          'add-mask',
          'error'
        )
      );
    }
    if (invalidStopToken) {
      warnings.push(
        this.stepWarning(
          runtime,
          stepId,
          'STOP_COMMAND_TOKEN_INVALID',
          'A stop-commands token was empty, reserved, or collided with a registered workflow command. Public step data was discarded.',
          'stop-commands',
          'error'
        )
      );
    }
    return syntheticStep(
      stepId,
      name,
      'failure',
      warnings,
      {},
      continued ? 'success' : 'failure'
    );
  }

  private runnerLogLimitFailure(
    runtime: JobRuntime,
    step: WorkflowStep,
    contexts: ExpressionContext,
    stepId: string,
    name: string,
    exitCode: number,
    streams: readonly string[]
  ): ExecutedStep {
    runtime.workflowCommandSafety.publicDataBlocked = true;
    const continued = this.stepContinuesOnError(
      runtime,
      step,
      stepId,
      contexts
    );
    if (!continued) {
      runtime.failed = true;
    }
    const warning = this.stepWarning(
      runtime,
      stepId,
      'RUNNER_LOG_LIMIT_EXCEEDED',
      `Runner output could not be retained safely (${streams.join(', ')}). Both streams and all command-file data were discarded.`,
      'runner.logs',
      'error'
    );
    return {
      result: {
        id: stepId,
        name,
        outcome: 'failure',
        conclusion: continued ? 'success' : 'failure',
        exitCode,
        stdout: '',
        stderr: '',
        outputs: {},
        summary: '',
        annotations: [],
        warnings: [warning],
      },
      internal: {
        outputs: {},
        outcome: 'failure',
        conclusion: continued ? 'success' : 'failure',
      },
    };
  }

  private warnUnsupportedInputs(
    runtime: JobRuntime,
    stepId: string,
    action: string,
    inputs: Record<string, string>,
    supported: readonly string[],
    code: CompatibilityWarningCode
  ): void {
    const allowed = new Set(supported);
    const unsupported = Object.keys(inputs).filter(
      (name) => !allowed.has(name)
    );
    if (unsupported.length === 0) {
      return;
    }
    this.stepWarning(
      runtime,
      stepId,
      code,
      `${action} inputs ${unsupported.join(', ')} are accepted but not emulated.`,
      action,
      'no-op'
    );
  }

  private hashFilesWarning(
    jobId: string,
    step?: { runtime: JobRuntime; stepId: string }
  ): void {
    if (step) {
      this.stepWarning(
        step.runtime,
        step.stepId,
        'HASH_FILES_NOOP',
        'hashFiles() currently returns an empty string because expressions run in the Worker, outside the Sandbox filesystem.',
        'hashFiles',
        'no-op'
      );
      return;
    }
    this.warnings.add({
      code: 'HASH_FILES_NOOP',
      message:
        'hashFiles() currently returns an empty string because expressions run in the Worker, outside the Sandbox filesystem.',
      feature: 'hashFiles',
      behavior: 'no-op',
      job: jobId,
      path: this.loaded.path,
    });
  }

  private protectValue(value: string): string {
    return protectWithSecrets(value, this.secrets);
  }

  private publicValue(value: string, runtime: JobRuntime): string {
    if (runtime.workflowCommandSafety.publicDataBlocked) {
      return '';
    }
    return redactValues(value, [
      ...Object.values(this.secrets.markerToValue),
      ...Object.keys(this.secrets.markerToBinding),
      ...runtime.masks,
    ]);
  }

  private isSensitiveValue(value: string, runtime: JobRuntime): boolean {
    return (
      runtime.workflowCommandSafety.publicDataBlocked ||
      Object.keys(this.secrets.markerToBinding).some((marker) =>
        value.includes(marker)
      ) ||
      runtime.masks.some((mask) => Boolean(mask) && value.includes(mask))
    );
  }

  private publicRecord(
    value: Record<string, string>,
    runtime: JobRuntime
  ): Record<string, string> {
    if (runtime.workflowCommandSafety.publicDataBlocked) {
      return {};
    }
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        this.publicValue(name, runtime),
        this.publicValue(item, runtime),
      ])
    );
  }

  private protectAndChargeOutputs(
    value: Record<string, string>,
    runtime: JobRuntime
  ): Record<string, string> | undefined {
    const outputs: Record<string, string> = {};
    let bytes = 0;
    for (const [name, item] of Object.entries(value)) {
      const remaining =
        MAX_RETAINED_JOB_OUTPUT_BYTES - runtime.outputBytes.value - bytes;
      if (remaining <= 0) {
        return undefined;
      }
      const protectedName = protectWithSecretsWithinLimit(
        name,
        this.secrets,
        remaining
      );
      const protectedValue = protectWithSecretsWithinLimit(
        item,
        this.secrets,
        remaining
      );
      if (protectedName === undefined || protectedValue === undefined) {
        return undefined;
      }
      const entryBytes = utf8Bytes(
        JSON.stringify({ [protectedName]: protectedValue })
      );
      if (entryBytes > remaining) {
        return undefined;
      }
      setDataProperty(outputs, protectedName, protectedValue);
      bytes += entryBytes;
    }
    runtime.outputBytes.value += bytes;
    return outputs;
  }

  private publicAnnotations(
    annotations: GitHubAnnotation[],
    runtime: JobRuntime
  ): GitHubAnnotation[] {
    if (runtime.workflowCommandSafety.publicDataBlocked) {
      return [];
    }
    return annotations.map((annotation) => ({
      ...annotation,
      message: this.publicValue(annotation.message, runtime),
      ...(annotation.title
        ? { title: this.publicValue(annotation.title, runtime) }
        : {}),
      ...(annotation.file
        ? { file: this.publicValue(annotation.file, runtime) }
        : {}),
    }));
  }
}

function checkoutPlan(
  inputs: Record<string, string>,
  event: Readonly<CiParams<CloudflareArtifacts>>
): CommandPlan {
  const checkoutPath = normalizeCheckoutPath(inputs.path ?? '.');
  return {
    script: `
set -e
ac_target="$ACTIONS_COMPAT_CHECKOUT_PATH"
ac_workspace="$(realpath -e /workspace)"
ac_state_dir="$(realpath -e -- "$ACTIONS_COMPAT_STATE_DIR")" || {
  printf 'Invalid actions-compat state directory.\n' >&2
  exit 2
}
ac_dir="$(realpath -m -- "$ac_workspace/$ac_target")"
case "$ac_dir" in
  "$ac_workspace"|"$ac_workspace"/*) ;;
  *) printf 'Checkout path must stay within /workspace.\n' >&2; exit 2 ;;
esac
if [ "$ac_dir" != "$ac_workspace" ]; then
  case "$ac_dir" in
    "$ac_state_dir"|"$ac_state_dir"/*)
      printf 'Checkout path overlaps protected actions-compat state.\n' >&2
      exit 2
      ;;
  esac
  case "$ac_state_dir" in
    "$ac_dir"|"$ac_dir"/*)
      printf 'Checkout path overlaps protected actions-compat state.\n' >&2
      exit 2
      ;;
  esac
  rm -rf -- "$ac_dir"
  mkdir -p "$ac_dir"
fi
rm -rf "$ac_dir/.git"
git -C "$ac_dir" init -q
git -C "$ac_dir" remote add origin "$ARTIFACTS_REMOTE"
ac_header="Authorization: Bearer $ARTIFACTS_TOKEN"
ac_header_key="http.$ARTIFACTS_REMOTE.extraHeader"
ac_depth="$ACTIONS_COMPAT_FETCH_DEPTH"
if [ -z "$ac_depth" ]; then ac_depth=1; fi
case "$ac_depth" in
  *[!0-9]*) printf 'fetch-depth must be a non-negative integer.\n' >&2; exit 2 ;;
esac
if [ "$ac_depth" = "0" ]; then
  git -c "$ac_header_key=$ac_header" -C "$ac_dir" fetch --prune -- origin '+refs/heads/*:refs/remotes/origin/*' '+refs/tags/*:refs/tags/*'
  git -c "$ac_header_key=$ac_header" -C "$ac_dir" fetch --no-tags -- origin "$ACTIONS_COMPAT_CHECKOUT_REF"
else
  git -c "$ac_header_key=$ac_header" -C "$ac_dir" fetch --no-tags --depth="$ac_depth" -- origin "$ACTIONS_COMPAT_CHECKOUT_REF"
fi
git -C "$ac_dir" checkout --force --detach FETCH_HEAD
git config --global --add safe.directory "$ac_dir"
ac_roots_file="$ac_state_dir/git-roots"
ac_root_seen=0
while IFS= read -r -d '' ac_existing_root; do
  if [ "$ac_existing_root" = "$ac_dir" ]; then ac_root_seen=1; fi
done < "$ac_roots_file"
if [ "$ac_root_seen" -eq 0 ]; then
  printf '%s\\0' "$ac_dir" >> "$ac_roots_file"
  sort -zu "$ac_roots_file" -o "$ac_roots_file"
fi
if [ "$ACTIONS_COMPAT_FETCH_TAGS" = "true" ]; then
  git -c "$ac_header_key=$ac_header" -C "$ac_dir" fetch --tags -- origin
fi
case "$ACTIONS_COMPAT_SUBMODULES" in
  true|True|TRUE) git -C "$ac_dir" submodule update --init ;;
  recursive|Recursive|RECURSIVE) git -C "$ac_dir" submodule update --init --recursive ;;
esac
if [ "$ACTIONS_COMPAT_LFS" = "true" ]; then
  git -c "$ac_header_key=$ac_header" -C "$ac_dir" lfs pull
fi
`.trim(),
    env: {
      ACTIONS_COMPAT_CHECKOUT_PATH: checkoutPath,
      ACTIONS_COMPAT_CHECKOUT_REF: inputs.ref || event.sha,
      ACTIONS_COMPAT_FETCH_DEPTH: inputs['fetch-depth'] ?? '1',
      ACTIONS_COMPAT_FETCH_TAGS: inputs['fetch-tags'] ?? 'false',
      ACTIONS_COMPAT_SUBMODULES: inputs.submodules ?? 'false',
      ACTIONS_COMPAT_LFS: inputs.lfs ?? 'false',
    },
    cwd: '.',
    sourceControlCredentials: true,
    trustedAdapter: true,
  };
}

function setupNodePlan(inputs: Record<string, string>): CommandPlan {
  return {
    script: `
set -e
ac_version="$ACTIONS_COMPAT_NODE_VERSION"
if [ -z "$ac_version" ] && [ -n "$ACTIONS_COMPAT_NODE_VERSION_FILE" ]; then
  ac_workspace="$(realpath -e /workspace)"
  ac_file="$(realpath -e -- "$ACTIONS_COMPAT_NODE_VERSION_FILE")" || {
    printf 'node-version-file was not found.\n' >&2
    exit 2
  }
  case "$ac_file" in
    "$ac_workspace"/*) ;;
    *) printf 'node-version-file must stay within /workspace.\n' >&2; exit 2 ;;
  esac
  case "$(basename "$ac_file")" in
    package.json)
      ac_version="$(node - "$ac_file" "$ac_workspace" <<'ACTIONS_COMPAT_NODE'
const fs = require('node:fs');
const path = require('node:path');
const [file, workspace] = process.argv.slice(2);
const seen = new Set();
function contained(candidate) {
  const relative = path.relative(workspace, candidate);
  return relative !== '..' && !relative.startsWith('../') && !path.isAbsolute(relative);
}
function versionFrom(fileName) {
  const real = fs.realpathSync(fileName);
  if (!contained(real) || seen.has(real)) return '';
  seen.add(real);
  const value = JSON.parse(fs.readFileSync(real, 'utf8'));
  const runtimes = Array.isArray(value.devEngines?.runtime)
    ? value.devEngines.runtime
    : [value.devEngines?.runtime];
  const runtime = runtimes.find(
    (entry) => entry?.name?.toLowerCase() === 'node'
  );
  const direct = value.volta?.node ?? runtime?.version ?? value.engines?.node;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const extended = value.volta?.extends;
  return typeof extended === 'string'
    ? versionFrom(path.resolve(path.dirname(real), extended))
    : '';
}
process.stdout.write(versionFrom(file));
ACTIONS_COMPAT_NODE
)"
      ;;
    .tool-versions)
      ac_version="$(awk '$1 == "nodejs" || $1 == "node" { print $2; exit }' "$ac_file")"
      ;;
    *)
      ac_version="$(sed -e 's/#.*//' -e '/^[[:space:]]*$/d' "$ac_file" | head -n 1 | awk '{$1=$1; sub(/^(nodejs|node)[[:space:]]+v?/, ""); sub(/^v/, ""); print}')"
      ;;
  esac
fi
if [ -n "$ACTIONS_COMPAT_NODE_VERSION_FILE" ] && [ -z "$ac_version" ]; then
  printf 'node-version-file did not contain a supported Node.js version.\n' >&2
  exit 2
fi
case "$(printf '%s' "$ac_version" | tr '[:upper:]' '[:lower:]')" in
  node|current|latest|'*') ac_version=latest ;;
  lts/*)
    ac_selector="\${ac_version#*/}"
    ac_releases="$(mktemp)"
    curl --connect-timeout 10 --max-time 120 --fail --silent --show-error \
      https://nodejs.org/dist/index.json > "$ac_releases"
    ac_version="$(node - "$ac_releases" "$ac_selector" <<'ACTIONS_COMPAT_LTS'
const fs = require('node:fs');
const [file, rawSelector] = process.argv.slice(2);
const releases = JSON.parse(fs.readFileSync(file, 'utf8'));
const selector = rawSelector.toLowerCase();
const ltsReleases = releases.filter((release) => release.lts);
let match;
if (selector === '*') {
  match = ltsReleases[0];
} else if (/^-[1-9]\\d*$/.test(selector)) {
  const names = [...new Set(ltsReleases.map((release) => String(release.lts)))];
  const name = names[Math.abs(Number(selector))];
  match = ltsReleases.find((release) => release.lts === name);
} else {
  match = ltsReleases.find(
    (release) => String(release.lts).toLowerCase() === selector
  );
}
if (match) process.stdout.write(String(match.version).replace(/^v/, ''));
ACTIONS_COMPAT_LTS
)"
    rm -f "$ac_releases"
    if [ -z "$ac_version" ]; then
      printf 'The requested Node.js LTS selector was not found.\n' >&2
      exit 2
    fi
    ;;
  nightly*|canary*|rc/*)
    printf 'Nightly, canary, and release-candidate Node.js builds are not emulated.\n' >&2
    exit 2
    ;;
esac
if [ -n "$ac_version" ]; then
  ac_slug="$(printf '%s' "$ac_version" | tr -c 'A-Za-z0-9._-' '-')"
  ac_prefix="$ACTIONS_COMPAT_STATE_DIR/tools/node-$ac_slug"
  if [ -L "$ac_prefix" ]; then
    printf 'Invalid actions-compat Node.js tool directory.\n' >&2
    exit 2
  fi
  mkdir -p "$ac_prefix"
  if [ "$(realpath -e -- "$ac_prefix")" != "$ac_prefix" ]; then
    printf 'Invalid actions-compat Node.js tool directory.\n' >&2
    exit 2
  fi
  if [ ! -x "$ac_prefix/node_modules/.bin/node" ]; then
    npm install --no-audit --no-fund --prefix "$ac_prefix" "node@$ac_version"
  fi
  printf '%s\\n' "$ac_prefix/node_modules/.bin" >> "$GITHUB_PATH"
  export PATH="$ac_prefix/node_modules/.bin:$PATH"
fi
node --version
printf 'node-version=%s\\n' "$(node -p 'process.versions.node')" >> "$GITHUB_OUTPUT"
`.trim(),
    env: {
      ACTIONS_COMPAT_NODE_VERSION: inputs['node-version'] ?? '',
      ACTIONS_COMPAT_NODE_VERSION_FILE: inputs['node-version-file'] ?? '',
    },
    cwd: '.',
    trustedAdapter: true,
  };
}

function setupBunPlan(inputs: Record<string, string>): CommandPlan {
  return {
    script: `
set -e
ac_version="$ACTIONS_COMPAT_BUN_VERSION"
if [ -z "$ac_version" ]; then
  ac_version=latest
fi
ac_slug="$(printf '%s' "$ac_version" | tr -c 'A-Za-z0-9._-' '-')"
ac_prefix="$ACTIONS_COMPAT_STATE_DIR/tools/bun-$ac_slug"
if [ -L "$ac_prefix" ]; then
  printf 'Invalid actions-compat Bun tool directory.\\n' >&2
  exit 2
fi
mkdir -p "$ac_prefix"
if [ "$(realpath -e -- "$ac_prefix")" != "$ac_prefix" ]; then
  printf 'Invalid actions-compat Bun tool directory.\\n' >&2
  exit 2
fi
if [ ! -x "$ac_prefix/node_modules/.bin/bun" ]; then
  npm install --no-audit --no-fund --prefix "$ac_prefix" "bun@$ac_version"
fi
printf '%s\\n' "$ac_prefix/node_modules/.bin" >> "$GITHUB_PATH"
export PATH="$ac_prefix/node_modules/.bin:$PATH"
bun --version
printf 'bun-version=%s\\n' "$(bun --version)" >> "$GITHUB_OUTPUT"
`.trim(),
    env: {
      ACTIONS_COMPAT_BUN_VERSION: inputs['bun-version'] ?? 'latest',
    },
    cwd: '.',
    trustedAdapter: true,
  };
}

function pnpmSetupPlan(inputs: Record<string, string>): CommandPlan {
  return {
    script: `
set -e
ac_version="$ACTIONS_COMPAT_PNPM_VERSION"
if [ -z "$ac_version" ] && [ -f package.json ]; then
  ac_version="$(node <<'ACTIONS_COMPAT_PNPM'
const value = require('./package.json');
const configured = Array.isArray(value.devEngines?.packageManager)
  ? value.devEngines.packageManager
  : [value.devEngines?.packageManager];
const pnpm = configured.find(
  (entry) => entry?.name?.toLowerCase() === 'pnpm' && entry.version
);
if (typeof pnpm?.version === 'string') {
  process.stdout.write(pnpm.version);
  process.exit(0);
}
if (typeof value.packageManager === 'string' && value.packageManager.startsWith('pnpm@')) {
  process.stdout.write(value.packageManager.slice(5).split('+')[0]);
}
ACTIONS_COMPAT_PNPM
)"
fi
if [ -z "$ac_version" ]; then
  printf 'pnpm/action-setup requires version or a pnpm packageManager declaration.\n' >&2
  exit 2
fi
ac_prefix="$ACTIONS_COMPAT_STATE_DIR/tools/pnpm"
if [ -L "$ac_prefix" ]; then
  printf 'Invalid actions-compat pnpm tool directory.\n' >&2
  exit 2
fi
mkdir -p "$ac_prefix"
if [ "$(realpath -e -- "$ac_prefix")" != "$ac_prefix" ]; then
  printf 'Invalid actions-compat pnpm tool directory.\n' >&2
  exit 2
fi
npm install --no-audit --no-fund --prefix "$ac_prefix" "pnpm@$ac_version"
printf '%s\\n' "$ac_prefix/node_modules/.bin" >> "$GITHUB_PATH"
export PATH="$ac_prefix/node_modules/.bin:$PATH"
pnpm --version
printf 'dest=%s\\n' "$ac_prefix" >> "$GITHUB_OUTPUT"
case "$(printf '%s' "$ACTIONS_COMPAT_RUN_INSTALL" | tr '[:upper:]' '[:lower:]')" in
  true) pnpm install ;;
esac
`.trim(),
    env: {
      ACTIONS_COMPAT_PNPM_VERSION: inputs.version ?? '',
      ACTIONS_COMPAT_RUN_INSTALL: inputs.run_install ?? 'false',
    },
    cwd: '.',
    trustedAdapter: true,
  };
}

function localActionLoadCommand(): string {
  return `
set +e
${runtimeStatePrelude()}
${workspaceRestoreScript()}
if [ "$ac_workspace_restore_failed" -ne 0 ]; then
  printf '${LOCAL_ACTION_MARKER}restore-error:\n'
  exit 0
fi
ac_dir="$ACTIONS_COMPAT_ACTION_PATH"
if [ -f "$ac_dir/action.yml" ]; then ac_file="$ac_dir/action.yml";
elif [ -f "$ac_dir/action.yaml" ]; then ac_file="$ac_dir/action.yaml";
else ac_file=""; fi
if [ -n "$ac_file" ]; then
  if [ "$(wc -c < "$ac_file")" -gt ${MAX_LOCAL_ACTION_BYTES} ]; then
    printf '${LOCAL_ACTION_MARKER}too-large:'
  else
    printf '${LOCAL_ACTION_MARKER}ok:'
    base64 < "$ac_file" | tr -d '\\n'
  fi
else
  printf '${LOCAL_ACTION_MARKER}missing:'
fi
printf '\\n'
exit 0
`.trim();
}

function localActionMetadataIssues(
  metadata: Record<string, unknown>,
  actionPath: string
): WorkflowValidationIssue[] {
  const issues: WorkflowValidationIssue[] = [];
  const add = (message: string, feature: string): void => {
    issues.push({ message: `Local action ${actionPath}: ${message}`, feature });
  };
  const runs = metadata.runs;
  if (!isRecord(runs)) {
    add('runs must be a mapping', 'runs');
    return issues;
  }
  if (typeof runs.using !== 'string' || runs.using.trim() === '') {
    add('runs.using must be a non-empty string', 'runs.using');
  }
  for (const field of ['inputs', 'outputs'] as const) {
    const definitions = metadata[field];
    if (definitions === undefined) {
      continue;
    }
    if (!isRecord(definitions)) {
      add(`${field} must be a mapping`, field);
      continue;
    }
    for (const [name, definition] of Object.entries(definitions)) {
      if (!isRecord(definition)) {
        add(`${field}.${name} must be a mapping`, `${field}.${name}`);
      }
    }
  }
  if (
    typeof runs.using !== 'string' ||
    runs.using.toLowerCase() !== 'composite'
  ) {
    return issues;
  }
  if (!Array.isArray(runs.steps)) {
    add('runs.steps must be an array', 'runs.steps');
    return issues;
  }
  for (const [index, step] of runs.steps.entries()) {
    const feature = `runs.steps.${index}`;
    if (!isRecord(step)) {
      add(`${feature} must be a mapping`, feature);
      continue;
    }
    if (hasConcurrentStepSyntax(step as WorkflowStep)) {
      continue;
    }
    const hasRun = step.run !== undefined;
    const hasUses = step.uses !== undefined;
    if (hasRun === hasUses) {
      add(`${feature} must define exactly one of run or uses`, feature);
      continue;
    }
    if (
      hasRun &&
      typeof step.run !== 'string' &&
      typeof step.run !== 'number' &&
      typeof step.run !== 'boolean'
    ) {
      add(`${feature}.run must be a scalar`, `${feature}.run`);
    }
    if (hasUses && (typeof step.uses !== 'string' || step.uses.trim() === '')) {
      add(`${feature}.uses must be a non-empty string`, `${feature}.uses`);
    }
  }
  return issues;
}

function workflowResult(
  loaded: LoadedGitHubAction,
  event: Readonly<CiParams<CloudflareArtifacts>>,
  workflowInstanceId: string,
  name: string,
  conclusion: 'success' | 'failure' | 'skipped',
  jobs: GitHubJobResult[],
  warnings: CompatibilityWarning[],
  skippedReason?: string
): GitHubWorkflowRunResult {
  return {
    workflowInstanceId,
    workflow: { name, path: loaded.path },
    event: {
      name: 'push',
      owner: event.owner,
      repository: event.repo,
      ref: event.ref,
      sha: event.sha,
      ...(event.beforeSha ? { beforeSha: event.beforeSha } : {}),
      ...(event.branch ? { branch: event.branch } : {}),
      ...(event.tag ? { tag: event.tag } : {}),
      ...(event.actor ? { actor: event.actor } : {}),
    },
    conclusion,
    ...(skippedReason ? { skippedReason } : {}),
    jobs,
    warnings,
  };
}

function finalizeWorkflowResultPayload(
  result: GitHubWorkflowRunResult,
  warnings: WarningCollector,
  path: string,
  forceCompaction = false
): GitHubWorkflowRunResult {
  if (
    !forceCompaction &&
    utf8Bytes(JSON.stringify(result)) <= MAX_WORKFLOW_RESULT_BYTES
  ) {
    return result;
  }
  const warning = warnings.add({
    code: 'RESULT_PAYLOAD_TRUNCATED',
    message:
      'Bulky public logs, summaries, outputs, annotations, and warnings were discarded after the workflow reached its 16 MiB result safety limit. IDs and conclusions were preserved.',
    feature: 'result',
    behavior: 'no-op',
    path,
  });
  const partiallyCompacted: GitHubWorkflowRunResult = {
    ...result,
    warnings: [warning],
  };
  if (
    utf8Bytes(JSON.stringify(partiallyCompacted)) <= MAX_WORKFLOW_RESULT_BYTES
  ) {
    return partiallyCompacted;
  }
  const compacted: GitHubWorkflowRunResult = {
    ...partiallyCompacted,
    jobs: result.jobs.map(compactJobResult),
  };
  if (utf8Bytes(JSON.stringify(compacted)) <= MAX_WORKFLOW_RESULT_BYTES) {
    return compacted;
  }
  const minimal: GitHubWorkflowRunResult = {
    ...compacted,
    workflow: {
      name: boundedPublicString(compacted.workflow.name),
      path: boundedPublicString(compacted.workflow.path),
    },
    event: {
      name: 'push',
      owner: boundedPublicString(compacted.event.owner),
      repository: boundedPublicString(compacted.event.repository),
      ref: boundedPublicString(compacted.event.ref),
      sha: boundedPublicString(compacted.event.sha),
      ...(compacted.event.beforeSha
        ? { beforeSha: boundedPublicString(compacted.event.beforeSha) }
        : {}),
      ...(compacted.event.branch
        ? { branch: boundedPublicString(compacted.event.branch) }
        : {}),
      ...(compacted.event.tag
        ? { tag: boundedPublicString(compacted.event.tag) }
        : {}),
      ...(compacted.event.actor
        ? { actor: boundedPublicString(compacted.event.actor) }
        : {}),
    },
    jobs: result.jobs.map(minimalJobResult),
  };
  return utf8Bytes(JSON.stringify(minimal)) <= MAX_WORKFLOW_RESULT_BYTES
    ? minimal
    : { ...minimal, jobs: [] };
}

function syntheticStep(
  id: string,
  name: string,
  outcome: 'success' | 'failure' | 'skipped',
  warnings: CompatibilityWarning[],
  outputs: Record<string, string>,
  conclusion: 'success' | 'failure' | 'skipped' = outcome
): ExecutedStep {
  return {
    result: {
      id,
      name,
      outcome,
      conclusion,
      exitCode: outcome === 'success' ? 0 : null,
      stdout: '',
      stderr: '',
      outputs,
      summary: '',
      annotations: [],
      warnings,
    },
    internal: { outputs, outcome, conclusion },
  };
}

function compactStepResult(result: GitHubStepResult): GitHubStepResult {
  return {
    id: result.id,
    name: '',
    outcome: result.outcome,
    conclusion: result.conclusion,
    exitCode: result.exitCode,
    stdout: '',
    stderr: '',
    outputs: {},
    summary: '',
    annotations: [],
    warnings: [],
  };
}

function compactJobResult(result: GitHubJobResult): GitHubJobResult {
  return {
    id: result.id,
    baseId: result.baseId,
    name: '',
    conclusion: result.conclusion,
    ...(result.skippedReason ? { skippedReason: result.skippedReason } : {}),
    outputs: {},
    steps: result.steps.map(compactStepResult),
    warnings: [],
  };
}

function minimalJobResult(result: GitHubJobResult): GitHubJobResult {
  return {
    id: boundedPublicString(result.id),
    baseId: boundedPublicString(result.baseId),
    name: '',
    conclusion: result.conclusion,
    outputs: {},
    steps: [],
    warnings: [],
  };
}

function boundedPublicString(value: string, maxBytes = 1024): string {
  const candidate = value.length > maxBytes ? value.slice(-maxBytes) : value;
  return retainLogTail(candidate, maxBytes);
}

function boundedPublicPrefix(value: string, maxBytes: number): string {
  return utf8Prefix(value, maxBytes);
}

function fitsUtf8Limit(value: string, maxBytes: number): boolean {
  return value.length <= maxBytes && utf8Bytes(value) <= maxBytes;
}

function boundedJobNameTemplate(
  value: WorkflowScalar | undefined,
  fallback: string
): string {
  return scalarString(value, fallback);
}

function boundedIdentifier(value: string, maxBytes: number): string {
  if (value.length <= maxBytes && utf8Bytes(value) <= maxBytes) {
    return value;
  }
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193);
    right = Math.imul(right ^ code, 0x85ebca6b);
  }
  const suffix = `~${(left >>> 0).toString(16).padStart(8, '0')}${(right >>> 0).toString(16).padStart(8, '0')}`;
  const prefixBytes = maxBytes - suffix.length;
  const prefix = utf8Prefix(value, prefixBytes);
  return `${prefix}${suffix}`;
}

function githubOutputBytes(name: string, value: string): number {
  return 2 * (name.length + value.length);
}

function aggregateJobResults(
  results: GitHubJobResult[],
  internalOutputs: ReadonlyMap<string, Record<string, string>>,
  dependencies: readonly NeedResult[]
): NeedResult {
  const result = results.some((job) => job.conclusion === 'failure')
    ? 'failure'
    : results.some((job) => job.conclusion === 'success')
      ? 'success'
      : 'skipped';
  const jobIds = new Set(results.map((job) => job.id));
  const completedOutputs = new Map(
    [...internalOutputs].filter(([jobId]) => jobIds.has(jobId))
  );
  return {
    result,
    success:
      result === 'success' &&
      dependencies.every((dependency) => dependency.success),
    failure:
      result === 'failure' ||
      dependencies.some((dependency) => dependency.failure),
    cancelled: dependencies.some((dependency) => dependency.cancelled),
    outputs: Object.fromEntries(
      [
        ...completedOutputs.values(),
        ...results
          .filter((job) => !completedOutputs.has(job.id))
          .map((job) => job.outputs),
      ].flatMap((outputs) => Object.entries(outputs))
    ),
    jobs: results,
  };
}

async function createSecretRuntime<TBindings extends object>(
  options: ImportGitHubActionOptions<TBindings>,
  env: CiBindings & TBindings,
  instanceId: string,
  workflowPath: string
): Promise<SecretRuntime> {
  const stateDirectory = `/workspace/.actions-compat-${crypto.randomUUID()}`;
  const context: Record<string, string> = {};
  const markerToBinding: Record<string, string> = {};
  const markerToValue: Record<string, string> = {};
  const missing: string[] = [];
  const entries = Object.entries(options.secrets ?? {}).map(
    ([name, binding]) => {
      const bindingName = String(binding);
      if (reservedSecretBindingName(bindingName)) {
        throw new ActionsCompatConfigurationError(
          `secrets.${name}`,
          `${bindingName} conflicts with a protected runner environment variable`
        );
      }
      const value = env[bindingName];
      const marker = typeof value === 'string' ? secretMarker() : '';
      return { name, bindingName, value, marker };
    }
  );
  for (const { name, bindingName, value, marker } of entries) {
    if (typeof value === 'string') {
      setDataProperty(context, name, marker);
      setDataProperty(markerToBinding, marker, bindingName);
      setDataProperty(markerToValue, marker, value);
    } else {
      setDataProperty(context, name, '');
      missing.push(name);
    }
  }
  return {
    workflowPath,
    stateDirectory,
    context,
    markerToBinding,
    markerToValue,
    missing,
  };
}

function secretMarker(): string {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
  return `__ACTIONS_COMPAT_SECRET_${hex}__`;
}

function selectStepSecrets(
  secrets: SecretRuntime,
  values: readonly string[]
): { bindingNames: string[]; encodedMap: string } {
  const markerToBinding = Object.fromEntries(
    Object.entries(secrets.markerToBinding).filter(([marker]) =>
      values.some((value) => value.includes(marker))
    )
  );
  const bindingNames = [...new Set(Object.values(markerToBinding))];
  return {
    bindingNames,
    encodedMap: bindingNames.length > 0 ? encodeJson(markerToBinding) : '',
  };
}

function interpolateProtected(
  value: unknown,
  contexts: ExpressionContext,
  secrets: SecretRuntime,
  options: InterpolationOptions = {}
): unknown {
  try {
    return interpolate(value, revealContexts(contexts, secrets), {
      ...options,
      maxOutputBytes: options.maxOutputBytes ?? MAX_PROTECTED_VALUE_BYTES,
      transformExpressionResult: (result) =>
        protectWithSecrets(result, secrets),
    });
  } catch (error) {
    throwExpressionError(error, secrets);
  }
}

function interpolateStringProtected(
  value: string,
  contexts: ExpressionContext,
  secrets: SecretRuntime,
  options: InterpolationOptions = {}
): string {
  try {
    return interpolateString(value, revealContexts(contexts, secrets), {
      ...options,
      maxOutputBytes: options.maxOutputBytes ?? MAX_PROTECTED_VALUE_BYTES,
      transformExpressionResult: (result) =>
        protectWithSecrets(result, secrets),
    });
  } catch (error) {
    throwExpressionError(error, secrets);
  }
}

function interpolateControl(
  value: unknown,
  contexts: ExpressionContext,
  secrets: SecretRuntime,
  options: InterpolationOptions = {}
): unknown {
  try {
    return interpolate(value, revealContexts(contexts, secrets), {
      ...options,
      maxOutputBytes: options.maxOutputBytes ?? MAX_PROTECTED_VALUE_BYTES,
    });
  } catch (error) {
    if (error instanceof ExpressionOutputLimitError) {
      throw error;
    }
    throwExpressionError(error, secrets);
  }
}

function revealContexts(
  contexts: ExpressionContext,
  secrets: SecretRuntime
): ExpressionContext {
  return revealUnknown(contexts, secrets) as ExpressionContext;
}

function revealUnknown(value: unknown, secrets: SecretRuntime): unknown {
  if (typeof value === 'string') {
    return revealWithSecrets(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => revealUnknown(item, secrets));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [
        revealWithSecrets(name, secrets),
        revealUnknown(item, secrets),
      ])
    );
  }
  return value;
}

function revealWithSecrets(value: string, secrets: SecretRuntime): string {
  let result = value;
  for (const [marker, secret] of Object.entries(secrets.markerToValue)) {
    result = result.split(marker).join(secret);
  }
  return result;
}

function resolveEnvironment(
  base: Record<string, string>,
  layer: WorkflowEnvironment | undefined,
  contexts: ExpressionContext,
  secrets: SecretRuntime,
  onBlocked?: (name: string) => void
): Record<string, string> {
  const result = { ...base };
  let resolvedBytes = Object.entries(result).reduce(
    (total, [name, value]) => total + environmentEntryBytes(name, value),
    0
  );
  if (resolvedBytes > MAX_STEP_ENVIRONMENT_BYTES) {
    throw environmentLimitError(secrets);
  }
  const layerContexts = { ...contexts, env: base };
  for (const [name, value] of Object.entries(layer ?? {})) {
    if (protectedRunnerControlName(revealWithSecrets(name, secrets))) {
      onBlocked?.(name);
      continue;
    }
    const previous = Object.hasOwn(result, name)
      ? environmentEntryBytes(name, result[name] ?? '')
      : 0;
    const remaining =
      MAX_STEP_ENVIRONMENT_BYTES -
      (resolvedBytes - previous) -
      environmentEntryBytes(name, '');
    if (remaining < 0) {
      throw environmentLimitError(secrets);
    }
    let resolved: string;
    try {
      resolved = scalarString(
        interpolateProtectedPreservingOutputLimit(
          value,
          layerContexts,
          secrets,
          { maxOutputBytes: remaining }
        ),
        ''
      );
    } catch (error) {
      if (error instanceof ExpressionOutputLimitError) {
        throw environmentLimitError(secrets);
      }
      throw error;
    }
    resolvedBytes =
      resolvedBytes - previous + environmentEntryBytes(name, resolved);
    if (resolvedBytes > MAX_STEP_ENVIRONMENT_BYTES) {
      throw environmentLimitError(secrets);
    }
    setDataProperty(result, name, resolved);
  }
  return result;
}

function runnerSelection(runsOn: unknown): {
  labels: string[];
  description: string;
} {
  if (isRecord(runsOn)) {
    const labels = Array.isArray(runsOn.labels)
      ? runsOn.labels.map(String)
      : runsOn.labels === undefined
        ? []
        : [String(runsOn.labels)];
    const group = runsOn.group === undefined ? undefined : String(runsOn.group);
    const parts = [
      ...(group ? [`group=${group}`] : []),
      ...(labels.length > 0 ? [`labels=${labels.join(', ')}`] : []),
    ];
    return {
      labels,
      description: parts.length > 0 ? parts.join('; ') : '[empty mapping]',
    };
  }
  const labels = Array.isArray(runsOn) ? runsOn.map(String) : [String(runsOn)];
  return { labels, description: labels.join(', ') };
}

function environmentEntryBytes(name: string, value: string): number {
  return utf8Bytes(name) + utf8Bytes(value) + 2;
}

function environmentLimitError(
  secrets: SecretRuntime
): GitHubWorkflowValidationError {
  return new GitHubWorkflowValidationError(
    secrets.workflowPath,
    [
      {
        message: `Resolved workflow environment exceeds the ${MAX_STEP_ENVIRONMENT_BYTES}-byte safety limit`,
      },
    ],
    {
      code: 'STEP_ENVIRONMENT_LIMIT_EXCEEDED',
      phase: 'execute',
      context: { feature: 'env' },
    }
  );
}

function interpolateProtectedPreservingOutputLimit(
  value: unknown,
  contexts: ExpressionContext,
  secrets: SecretRuntime,
  options: InterpolationOptions
): unknown {
  try {
    return interpolate(value, revealContexts(contexts, secrets), {
      ...options,
      transformExpressionResult: (result) =>
        protectWithSecrets(result, secrets),
    });
  } catch (error) {
    if (error instanceof ExpressionOutputLimitError) {
      throw error;
    }
    throwExpressionError(error, secrets);
  }
}

function resolveInputs(
  inputs: Record<string, WorkflowScalar> | undefined,
  contexts: ExpressionContext,
  secrets: SecretRuntime
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(inputs ?? {}).map(([name, value]) => [
      name.toLowerCase(),
      scalarString(interpolateProtected(value, contexts, secrets), ''),
    ])
  );
}

function actionInputDefaultContexts(
  contexts: ExpressionContext
): ExpressionContext {
  return Object.fromEntries(
    ['github', 'strategy', 'matrix', 'job', 'runner'].map((name) => [
      name,
      contexts[name],
    ])
  );
}

function conditionMatches(
  condition: WorkflowScalar | undefined,
  contexts: ExpressionContext,
  status: Partial<ExpressionStatus>,
  secrets: SecretRuntime
): boolean {
  try {
    if (condition === undefined || condition === null || condition === '') {
      return status.success ?? (!status.failure && !status.cancelled);
    }
    if (typeof condition === 'boolean') {
      return (
        condition && (status.success ?? (!status.failure && !status.cancelled))
      );
    }
    const raw = String(condition).trim();
    const expression = hasFunctionCall(raw, STATUS_FUNCTIONS)
      ? raw
      : `success() && (${unwrapExpression(raw)})`;
    return truthy(
      evaluateExpression(expression, revealContexts(contexts, secrets), {
        status,
      })
    );
  } catch (error) {
    throwExpressionError(error, secrets);
  }
}

function conditionValue(
  condition: WorkflowScalar | undefined,
  contexts: ExpressionContext,
  fallback: boolean,
  secrets: SecretRuntime
): boolean {
  try {
    if (condition === undefined || condition === null || condition === '') {
      return fallback;
    }
    if (typeof condition === 'boolean') {
      return condition;
    }
    return truthy(
      evaluateExpression(String(condition), revealContexts(contexts, secrets))
    );
  } catch (error) {
    throwExpressionError(error, secrets);
  }
}

function throwExpressionError(error: unknown, secrets: SecretRuntime): never {
  const hasProtectedValues = Object.keys(secrets.markerToValue).length > 0;
  const detail = hasProtectedValues
    ? 'Details were omitted because protected values were in scope.'
    : boundedPublicPrefix(
        error instanceof Error ? error.message : String(error),
        4096
      );
  const message = `Expression evaluation failed: ${detail}`;
  throw new GitHubWorkflowValidationError(secrets.workflowPath, [{ message }], {
    code: 'EXPRESSION_EVALUATION_FAILED',
    phase: 'execute',
    context: { feature: 'expression' },
    cause: hasProtectedValues ? undefined : error,
  });
}

function redactPublicTextWithinLimit(
  value: string,
  secrets: SecretRuntime,
  maxBytes: number,
  masks: readonly string[] = []
): string {
  const replacements = [
    ...Object.keys(secrets.markerToBinding),
    ...Object.values(secrets.markerToValue),
    ...masks,
  ];
  let result = '';
  let resultBytes = 0;
  let offset = 0;
  const appendPrefix = (part: string): boolean => {
    const remaining = maxBytes - resultBytes;
    if (remaining <= 0) {
      return false;
    }
    const prefix = boundedPublicPrefix(part, remaining);
    result += prefix;
    resultBytes += utf8Bytes(prefix);
    return prefix.length === part.length;
  };

  for (const [start, end] of overlappingValueRanges(value, replacements)) {
    if (!appendPrefix(value.slice(offset, start))) {
      return result;
    }
    if (resultBytes + 3 > maxBytes) {
      return result;
    }
    result += '***';
    resultBytes += 3;
    offset = end;
  }
  appendPrefix(value.slice(offset));
  return result;
}

function contextualizeValidationError(
  error: unknown,
  context: {
    job?: string;
    jobInstance?: string;
    step?: string;
    actionPath?: string;
  },
  overrides: {
    phase?: 'plan' | 'execute';
    feature?: string;
  } = {}
): unknown {
  if (!(error instanceof GitHubWorkflowValidationError)) {
    return error;
  }
  const mergedContext = {
    ...context,
    ...error.context,
    ...(overrides.feature ? { feature: overrides.feature } : {}),
  };
  return new GitHubWorkflowValidationError(
    error.path,
    error.issues.map((issue) => ({
      ...context,
      ...issue,
      ...(overrides.feature ? { feature: overrides.feature } : {}),
    })),
    {
      code: error.code,
      phase: overrides.phase ?? error.phase,
      context: mergedContext,
      cause: error.cause,
    }
  );
}

function isWorkflowResourceError(error: unknown): boolean {
  return (
    error instanceof GitHubWorkflowValidationError &&
    error.code === 'WORKFLOW_RESOURCE_LIMIT'
  );
}

function unwrapExpression(value: string): string {
  const match = /^\$\{\{([\s\S]*)\}\}$/.exec(value);
  return match?.[1]?.trim() ?? value;
}

const STATUS_FUNCTIONS = new Set(['success', 'failure', 'cancelled', 'always']);

function statusFromNeeds(needs: Record<string, NeedResult>): ExpressionStatus {
  const values = Object.values(needs);
  return {
    success: values.every((need) => need.success),
    failure: values.some((need) => need.failure),
    cancelled: values.some((need) => need.cancelled),
  };
}

function statusFromRuntime(runtime: JobRuntime): ExpressionStatus {
  return {
    success: !runtime.failed,
    failure: runtime.failed,
    cancelled: false,
  };
}

function needsList(value: string | string[] | undefined): string[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function runnerConfig(
  timeoutMinutes: number,
  snapshotRetentionSeconds: number | undefined
) {
  const commandTimeoutMs = Math.max(
    1000,
    Math.floor(timeoutMinutes * 60 * 1000)
  );
  return {
    retries: { limit: 0, delay: 1 },
    timeout: commandTimeoutMs + RUNNER_TIMEOUT_MARGIN_MS,
    commandTimeoutMs,
    ...(snapshotRetentionSeconds === undefined
      ? {}
      : { snapshotRetentionSeconds }),
  };
}

function nextRunnerName(
  runtime: JobRuntime,
  stepId: string,
  secrets: SecretRuntime
): string {
  runtime.runnerCounter.value += 1;
  const raw = runtime.workflowCommandSafety.publicDataBlocked
    ? `actions-compat:${runtime.runnerCounter.value}-${stepId.endsWith('-metadata') ? 'metadata' : 'step'}`
    : redactPublicTextWithinLimit(
        `actions-compat:${runtime.instanceId}:${runtime.runnerCounter.value}:${stepId}`,
        secrets,
        120,
        runtime.masks
      );
  return raw.replace(/[^A-Za-z0-9:_-]/g, '-').slice(0, 120);
}

function validateWorkingDirectory(value: string): void {
  if (/[\0\r\n]/.test(value)) {
    throw new TypeError('working-directory must stay in /workspace');
  }
}

function normalizeLocalActionPath(value: string): string {
  const path = value.replace(/^\.\//, '').replace(/\/$/, '') || '.';
  if (
    /[\0\r\n]/.test(path) ||
    path.startsWith('/') ||
    path.split('/').some((segment) => segment === '..' || segment === '')
  ) {
    throw new TypeError(
      `Local action path must stay in the repository: ${value}`
    );
  }
  return path;
}

function normalizeCheckoutPath(value: string): string {
  const path = value.replace(/^\.\//, '').replace(/\/$/, '') || '.';
  if (
    /[\0\r\n]/.test(path) ||
    path.startsWith('/') ||
    path.split('/').some((segment) => segment === '..')
  ) {
    throw new TypeError('Checkout path must stay in /workspace');
  }
  return path;
}

function normalizeFilterPatterns(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap((entry) => normalizeFilterPatterns(entry));
  }
  if (isRecord(value)) {
    return Object.values(value).flatMap((entry) =>
      normalizeFilterPatterns(entry)
    );
  }
  return [];
}

function isDornyPredicateQuantifier(
  value: string
): value is DornyPredicateQuantifier {
  return ['some', 'every', 'some-with-excludes'].includes(value);
}

function isDornyListFormat(
  value: string
): value is '' | 'none' | 'csv' | 'json' | 'shell' | 'escape' {
  return ['', 'none', 'csv', 'json', 'shell', 'escape'].includes(value);
}

function hasChangeTypeFilter(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  return value.some(
    (entry) =>
      isRecord(entry) &&
      Object.keys(entry).some((key) =>
        key
          .toLowerCase()
          .split('|')
          .every((part) =>
            ['added', 'modified', 'deleted'].includes(part.trim())
          )
      )
  );
}

function formatFileList(files: string[], format = 'none'): string {
  switch (format) {
    case 'json':
      return JSON.stringify(files);
    case 'csv':
      return files.map(csvEscape).join(',');
    case 'shell':
      return files.map(shellEscape).join(' ');
    case 'escape':
      return files.map(backslashEscape).join(' ');
    default:
      return '';
  }
}

function csvEscape(value: string): string {
  return /^[a-zA-Z0-9._+:@%/-]+$/.test(value)
    ? value
    : `"${value.replaceAll('"', '""')}"`;
}

function backslashEscape(value: string): string {
  return value.replace(/([^a-zA-Z0-9,._+:@%/-])/gm, '\\$1');
}

function shellEscape(value: string): string {
  if (!value || /^[a-zA-Z0-9,._+:@%/-]+$/.test(value)) {
    return value;
  }
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  if (/^[a-zA-Z0-9,._+:@%/'\s-]+$/.test(value)) {
    return `"${value}"`;
  }
  return value.split("'").map(shellEscape).join("\\'");
}

function hasConcurrentStepSyntax(step: unknown): boolean {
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

function scalarString(value: unknown, fallback: string): string {
  if (value === undefined || value === null) {
    return fallback;
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'object') {
    return JSON.stringify(value);
  }
  return String(value);
}

function firstLine(value: string): string {
  const lineEnd = value.search(/[\r\n]/);
  return lineEnd < 0 ? value : value.slice(0, lineEnd);
}

function commandCaptureBytes(maxLogBytes: number): number {
  return Math.max(64, Math.min(128 * 1024, Math.floor(maxLogBytes / 8)));
}

function positiveInteger(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : fallback;
}

function positiveNumber(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
}

function formatMinutes(value: number): string {
  return Number.isInteger(value)
    ? `${value} minutes`
    : `${Math.round(value * 60)} seconds`;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  return truthy(value);
}

function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) {
    return false;
  }
  if (typeof value === 'number') {
    return value !== 0 && !Number.isNaN(value);
  }
  if (typeof value === 'string') {
    return value.length > 0;
  }
  return true;
}

function stringRecord(value: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, scalarString(item, '')])
  );
}

function blockedCommandEnvironmentName(name: string): boolean {
  const normalized = name.toUpperCase();
  return (
    normalized === 'NODE_OPTIONS' ||
    normalized.startsWith('ARTIFACTS_') ||
    normalized.startsWith('GITHUB_') ||
    normalized.startsWith('RUNNER_') ||
    normalized.startsWith('ACTIONS_COMPAT_')
  );
}

function protectedRunnerControlName(name: string): boolean {
  const normalized = name.toUpperCase();
  return (
    normalized.startsWith('ACTIONS_COMPAT_') ||
    normalized.startsWith('ARTIFACTS_') ||
    normalized.startsWith('GITHUB_') ||
    normalized.startsWith('RUNNER_')
  );
}

function protectRecord(
  value: Record<string, string>,
  secrets: SecretRuntime
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [
      protectWithSecrets(name, secrets),
      protectWithSecrets(item, secrets),
    ])
  );
}

function protectWithSecrets(value: string, secrets: SecretRuntime): string {
  const protectedValue = protectWithSecretsWithinLimit(
    value,
    secrets,
    MAX_PROTECTED_VALUE_BYTES
  );
  if (protectedValue === undefined) {
    throw new GitHubWorkflowValidationError(
      secrets.workflowPath,
      [
        {
          message:
            'A protected value exceeded the 2 MiB internal representation limit.',
        },
      ],
      {
        code: 'PROTECTED_VALUE_LIMIT_EXCEEDED',
        phase: 'execute',
        context: { feature: 'secrets' },
      }
    );
  }
  return protectedValue;
}

function protectWithSecretsWithinLimit(
  value: string,
  secrets: SecretRuntime,
  maxBytes: number
): string | undefined {
  const secretEntries = Object.entries(secrets.markerToValue)
    .filter(([, secret]) => Boolean(secret))
    .sort(([, left], [, right]) => right.length - left.length);
  const markers = Object.keys(secrets.markerToBinding).sort(
    (left, right) => right.length - left.length
  );
  let offset = 0;
  let result = '';
  let resultBytes = 0;
  const append = (part: string): boolean => {
    resultBytes += utf8Bytes(part);
    if (resultBytes > maxBytes) {
      return false;
    }
    result += part;
    return true;
  };
  while (offset < value.length) {
    let markerMatch: string | undefined;
    let markerIndex = value.length;
    for (const marker of markers) {
      const index = value.indexOf(marker, offset);
      if (index >= 0 && index < markerIndex) {
        markerIndex = index;
        markerMatch = marker;
      }
    }

    let secretMatch: [string, string] | undefined;
    let secretIndex = value.length;
    for (const entry of secretEntries) {
      const index = value.indexOf(entry[1], offset);
      if (index >= 0 && index < secretIndex) {
        secretIndex = index;
        secretMatch = entry;
      }
    }

    if (markerMatch && markerIndex <= secretIndex) {
      if (!append(value.slice(offset, markerIndex + markerMatch.length))) {
        return undefined;
      }
      offset = markerIndex + markerMatch.length;
      continue;
    }
    if (secretMatch) {
      if (
        !append(value.slice(offset, secretIndex)) ||
        !append(secretMatch[0])
      ) {
        return undefined;
      }
      offset = secretIndex + secretMatch[1].length;
      continue;
    }
    if (!append(value.slice(offset))) {
      return undefined;
    }
    break;
  }
  return result;
}

function redactMarkers(value: string, secrets: SecretRuntime): string {
  let result = value;
  for (const marker of Object.keys(secrets.markerToBinding)) {
    result = result.split(marker).join('***');
  }
  return result;
}

function publicObjectWithinLimit(
  value: Record<string, unknown>,
  secrets: SecretRuntime,
  maxBytes: number
): Record<string, unknown> | undefined {
  const budget = { remaining: maxBytes };
  const omitted = Symbol('omitted');
  const charge = (bytes: number): boolean => {
    if (bytes > budget.remaining) {
      return false;
    }
    budget.remaining -= bytes;
    return true;
  };
  const visit = (item: unknown, depth: number): unknown | typeof omitted => {
    if (depth > 64) {
      return omitted;
    }
    if (typeof item === 'string') {
      if (item.length + 2 > budget.remaining) {
        return omitted;
      }
      const protectedValue = protectWithSecretsWithinLimit(
        item,
        secrets,
        budget.remaining - 2
      );
      if (protectedValue === undefined) {
        return omitted;
      }
      const result = redactMarkers(protectedValue, secrets);
      return charge(utf8Bytes(JSON.stringify(result))) ? result : omitted;
    }
    if (
      item === null ||
      typeof item === 'number' ||
      typeof item === 'boolean'
    ) {
      const encoded = JSON.stringify(item);
      return charge(utf8Bytes(encoded)) ? item : omitted;
    }
    if (Array.isArray(item)) {
      if (!charge(2 + Math.max(0, item.length - 1))) {
        return omitted;
      }
      const result: unknown[] = [];
      for (const entry of item) {
        const publicEntry = visit(entry, depth + 1);
        if (publicEntry === omitted) {
          return omitted;
        }
        result.push(publicEntry);
      }
      return result;
    }
    if (isRecord(item)) {
      const entries = Object.entries(item);
      if (!charge(2 + Math.max(0, entries.length - 1))) {
        return omitted;
      }
      const result: Record<string, unknown> = {};
      for (const [name, entry] of entries) {
        if (name.length + 3 > budget.remaining) {
          return omitted;
        }
        const protectedName = protectWithSecretsWithinLimit(
          name,
          secrets,
          budget.remaining - 3
        );
        if (protectedName === undefined) {
          return omitted;
        }
        const publicName = redactMarkers(protectedName, secrets);
        if (!charge(utf8Bytes(JSON.stringify(publicName)) + 1)) {
          return omitted;
        }
        const publicEntry = visit(entry, depth + 1);
        if (publicEntry === omitted) {
          return omitted;
        }
        setDataProperty(result, publicName, publicEntry);
      }
      return result;
    }
    return charge(4) ? null : omitted;
  };
  const result = visit(value, 0);
  return result === omitted || !isRecord(result) ? undefined : result;
}

function appendJoinedTail(
  current: string,
  addition: string,
  maxBytes: number
): string {
  if (!addition) {
    return current;
  }
  return retainLogTail(
    current ? `${current}\n${addition}` : addition,
    maxBytes
  );
}

function executionPolicyWarnings(
  warnings: CompatibilityWarning[],
  unsupported: 'warn' | 'error'
): CompatibilityWarning[] {
  return warnings.map((warning) => {
    if (
      warning.code === 'REUSABLE_WORKFLOW_NOOP' ||
      warning.code === 'REUSABLE_WORKFLOW_SKIPPED'
    ) {
      return {
        ...warning,
        code: 'REUSABLE_WORKFLOW_SKIPPED',
        behavior: unsupported === 'error' ? 'error' : 'skipped',
      };
    }
    if (
      unsupported === 'error' &&
      (warning.code === 'JOB_CONTAINER_NOOP' ||
        warning.code === 'JOB_SERVICES_NOOP' ||
        warning.code === 'JOB_SNAPSHOT_NOOP')
    ) {
      return { ...warning, behavior: 'error' };
    }
    return warning;
  });
}

function appendWithinLimit(
  current: string,
  addition: string,
  maxBytes: number
): string | undefined {
  if (!addition) {
    return current;
  }
  const combined = current ? `${current}\n${addition}` : addition;
  return new TextEncoder().encode(combined).byteLength <= maxBytes
    ? combined
    : undefined;
}

function encodeJson(value: unknown): string {
  return encodeBase64(JSON.stringify(value));
}

function encodeBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function decodeBase64(value: string): string {
  const binary = atob(value);
  return new TextDecoder().decode(
    Uint8Array.from(binary, (character) => character.charCodeAt(0))
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function setDataProperty<T>(
  record: Record<string, T>,
  name: string,
  value: T
): void {
  Object.defineProperty(record, name, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
}
