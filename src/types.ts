import type { CiContext, CiParams, CloudflareArtifacts } from '@cloudflare/ci';
import type { CiBindings } from '@cloudflare/ci/worker';
import type {
  ActionsCompatErrorCode,
  ActionsCompatErrorContext,
  ActionsCompatErrorPhase,
} from './errors';

export type WorkflowScalar = string | number | boolean | null;

export type WorkflowEnvironment = Record<string, WorkflowScalar>;

export type WorkflowSchedule = {
  cron: string;
  [key: string]: unknown;
};

export type WorkflowTriggerEvent =
  | WorkflowTriggerConfiguration
  | WorkflowSchedule[]
  | null;

export type WorkflowTrigger =
  | string
  | string[]
  | Record<string, WorkflowTriggerEvent>;

export type WorkflowTriggerConfiguration = {
  branches?: string[];
  'branches-ignore'?: string[];
  tags?: string[];
  'tags-ignore'?: string[];
  paths?: string[];
  'paths-ignore'?: string[];
  types?: string[];
  versions?: string[];
  names?: string[];
  workflows?: string[];
  [key: string]: unknown;
};

export type RunDefaults = {
  shell?: string;
  'working-directory'?: string;
};

export type WorkflowRunnerSelection = {
  group?: WorkflowScalar;
  labels?: WorkflowScalar | WorkflowScalar[];
  [key: string]: unknown;
};

export type WorkflowStep = {
  id?: string;
  name?: WorkflowScalar;
  if?: WorkflowScalar;
  run?: WorkflowScalar;
  uses?: string;
  with?: Record<string, WorkflowScalar>;
  env?: WorkflowEnvironment;
  shell?: WorkflowScalar;
  'working-directory'?: WorkflowScalar;
  'timeout-minutes'?: WorkflowScalar;
  'continue-on-error'?: WorkflowScalar;
  [key: string]: unknown;
};

export type MatrixConfiguration = Record<string, unknown> & {
  include?: Array<Record<string, unknown>>;
  exclude?: Array<Record<string, unknown>>;
};

export type WorkflowJob = {
  name?: WorkflowScalar;
  if?: WorkflowScalar;
  needs?: string | string[];
  'runs-on'?: WorkflowScalar | WorkflowScalar[] | WorkflowRunnerSelection;
  uses?: string;
  with?: Record<string, WorkflowScalar>;
  secrets?: 'inherit' | Record<string, WorkflowScalar>;
  permissions?: unknown;
  concurrency?: unknown;
  container?: unknown;
  services?: unknown;
  snapshot?: unknown;
  environment?: unknown;
  env?: WorkflowEnvironment;
  defaults?: { run?: RunDefaults };
  strategy?: {
    matrix?: MatrixConfiguration | WorkflowScalar;
    'fail-fast'?: WorkflowScalar;
    'max-parallel'?: WorkflowScalar;
  };
  outputs?: Record<string, WorkflowScalar>;
  steps?: WorkflowStep[];
  'timeout-minutes'?: WorkflowScalar;
  'continue-on-error'?: WorkflowScalar;
  [key: string]: unknown;
};

export type GitHubWorkflow = {
  name?: WorkflowScalar;
  'run-name'?: WorkflowScalar;
  on: WorkflowTrigger;
  permissions?: unknown;
  concurrency?: unknown;
  env?: WorkflowEnvironment;
  defaults?: { run?: RunDefaults };
  jobs: Record<string, WorkflowJob>;
  [key: string]: unknown;
};

export type CompatibilityWarningBehavior =
  | 'emulated'
  | 'no-op'
  | 'skipped'
  | 'error';

export const COMPATIBILITY_WARNING_CODES = [
  'ARTIFACTS_EVENT_IGNORED',
  'ARTIFACTS_REF_DELETION_SKIPPED',
  'CHECKOUT_ADAPTER_EMULATED',
  'CHECKOUT_INPUT_NOOP',
  'CLOUDFLARE_RUNNER_FAILED',
  'COMMAND_ENV_BLOCKED',
  'COMMAND_FILE_TRUNCATED',
  'DYNAMIC_MASK_DATA_BLOCKED',
  'DYNAMIC_MASK_RUNNER_BLOCKED',
  'GITHUB_SERVICE_ACTION_NOOP',
  'HASH_FILES_NOOP',
  'JOB_CONCURRENCY_NOOP',
  'JOB_CONTINUE_ON_ERROR_INVALID',
  'JOB_CONTAINER_NOOP',
  'JOB_ENVIRONMENT_NOOP',
  'JOB_ENV_BLOCKED',
  'JOB_IDENTIFIER_TRUNCATED',
  'JOB_OUTPUT_LIMIT_EXCEEDED',
  'JOB_OUTPUT_EVALUATION_FAILED',
  'JOB_NAME_EVALUATION_FAILED',
  'JOB_OUTPUT_SECRET_SUPPRESSED',
  'JOB_PERMISSIONS_NOOP',
  'JOB_RUNTIME_FEATURE_UNSUPPORTED',
  'JOB_SERVICES_NOOP',
  'JOB_SNAPSHOT_NOOP',
  'JOB_TIMEOUT_CAPPED',
  'LOCAL_ACTION_FROM_PRELOADED_SOURCE',
  'LOCAL_ACTION_METADATA_INVALID',
  'LOCAL_ACTION_OUTPUT_LIMIT_EXCEEDED',
  'LOCAL_ACTION_RECURSION_BLOCKED',
  'LOCAL_ACTION_REQUIRES_RUNTIME',
  'LOCAL_ACTION_RUNTIME_UNSUPPORTED',
  'MASK_LIMIT_EXCEEDED',
  'MATRIX_METADATA_TRUNCATED',
  'PATHS_FILTER_ADAPTER_EMULATED',
  'PATHS_FILTER_CHANGE_TYPES_NOOP',
  'PATHS_FILTER_DIFF_FAILED',
  'PATHS_FILTER_DIFF_UNAVAILABLE',
  'PATHS_FILTER_EMULATED',
  'PATHS_FILTER_FILE_NOOP',
  'PATHS_FILTER_INPUT_NOOP',
  'PATHS_FILTER_INVALID',
  'PATHS_FILTER_LIST_FORMAT_INVALID',
  'PATHS_FILTER_QUANTIFIER_INVALID',
  'PATHS_FILTER_RESOURCE_LIMIT',
  'PATH_FILTER_COMMIT_LIMIT',
  'PATH_FILTER_DIFF_FAILED',
  'PNPM_RUN_INSTALL_COMPLEX_NOOP',
  'PNPM_SETUP_ADAPTER_EMULATED',
  'PNPM_SETUP_INPUT_NOOP',
  'REMOTE_ACTION_UNSUPPORTED',
  'RESULT_PAYLOAD_TRUNCATED',
  'REUSABLE_WORKFLOW_NOOP',
  'REUSABLE_WORKFLOW_SKIPPED',
  'RUNNER_LOG_LIMIT_EXCEEDED',
  'RUNNER_OS_EMULATED',
  'SECRET_BINDING_MISSING',
  'SETUP_BUN_ADAPTER_EMULATED',
  'SETUP_BUN_INPUT_NOOP',
  'SETUP_NODE_ADAPTER_EMULATED',
  'SETUP_NODE_CACHE_NOOP',
  'SETUP_NODE_INPUT_NOOP',
  'SOURCE_PRELOADED_BEFORE_CHECKOUT',
  'STEP_ACTION_SETUP_INVALID',
  'STEP_CONTINUE_ON_ERROR_INVALID',
  'STEP_ENV_BLOCKED',
  'STEP_EXECUTION_ERROR',
  'STEP_NAME_EVALUATION_FAILED',
  'STEP_WORKING_DIRECTORY_INVALID',
  'STEP_OUTPUT_LIMIT_EXCEEDED',
  'STEP_PROTOCOL_ERROR',
  'STEP_SUMMARY_TRUNCATED',
  'STEP_TIMEOUT_CAPPED',
  'STEP_TIMEOUT_EXCEEDED',
  'STEP_TIMEOUT_INVALID',
  'STOP_COMMAND_TOKEN_INVALID',
  'TRIGGER_PATTERN_INDETERMINATE',
  'WORKFLOW_CONCURRENCY_NOOP',
  'WORKFLOW_EVENT_UNSUPPORTED',
  'WORKFLOW_PERMISSIONS_NOOP',
  'WORKFLOW_TRIGGERS_IGNORED',
  'WORKFLOW_TRIGGER_SKIPPED',
] as const;

export type CompatibilityWarningCode =
  (typeof COMPATIBILITY_WARNING_CODES)[number];

export type CompatibilityWarning = {
  code: CompatibilityWarningCode;
  message: string;
  feature: string;
  behavior: CompatibilityWarningBehavior;
  workflow: string;
  job?: string;
  /** Concrete matrix job ID, such as `test[1]`. */
  jobInstance?: string;
  step?: string;
  path?: string;
};

export type ActionsCompatLogger =
  | {
      /** Receive one bounded lifecycle event after the logical run finishes. */
      log(event: Readonly<ActionsCompatLogEvent>): void | Promise<void>;
      /** @deprecated Prefer `log`; warning callbacks are bounded and delivered at run completion. */
      warn?(warning: Readonly<CompatibilityWarning>): void | Promise<void>;
    }
  | {
      log?: never;
      /** @deprecated Prefer `log`; warning callbacks are bounded and delivered at run completion. */
      warn(warning: Readonly<CompatibilityWarning>): void | Promise<void>;
    };

export type ActionsCompatLogEvent = {
  schemaVersion: 1;
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  event: 'github_workflow_run_finished';
  service: 'actions-compat';
  workflowInstanceId: string;
  cloudflareWorkflowName: string;
  workflow: { name: string; path: string };
  source: {
    owner: string;
    repository: string;
    ref: string;
    sha: string;
  };
  conclusion: WorkflowConclusion | 'error';
  durationMs: number;
  jobs: Record<WorkflowConclusion, number> & { total: number };
  steps: Record<WorkflowConclusion, number> & { total: number };
  failedSteps: Array<{ job: string; step: string; exitCode: number | null }>;
  failedStepsTruncated: boolean;
  warningCount: number;
  warningsByCode: Partial<Record<CompatibilityWarningCode, number>>;
  /** Whether deprecated per-warning callbacks were limited to the first 100 warnings. */
  warningCallbacksTruncated: boolean;
  error?: {
    code: ActionsCompatErrorCode | 'INTERNAL_ERROR';
    name: string;
    message: string;
    phase?: ActionsCompatErrorPhase;
    context?: Readonly<ActionsCompatErrorContext>;
  };
};

export type WorkflowConclusion = 'success' | 'failure' | 'skipped';
export type StepOutcome = 'success' | 'failure' | 'skipped';

export type GitHubAnnotation = {
  level: 'debug' | 'notice' | 'warning' | 'error';
  message: string;
  title?: string;
  file?: string;
  line?: number;
  column?: number;
};

export type GitHubStepResult = {
  id: string;
  name: string;
  outcome: StepOutcome;
  conclusion: WorkflowConclusion;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputs: Record<string, string>;
  summary: string;
  annotations: GitHubAnnotation[];
  warnings: CompatibilityWarning[];
};

export type GitHubJobResult = {
  id: string;
  baseId: string;
  name: string;
  matrix?: Record<string, unknown>;
  conclusion: WorkflowConclusion;
  skippedReason?: string;
  outputs: Record<string, string>;
  steps: GitHubStepResult[];
  warnings: CompatibilityWarning[];
};

export type GitHubWorkflowRunResult = {
  /** Correlates this result with the Cloudflare Workflow instance. */
  workflowInstanceId: string;
  workflow: {
    name: string;
    path: string;
  };
  event: {
    name: 'push';
    owner: string;
    repository: string;
    ref: string;
    sha: string;
    beforeSha?: string;
    branch?: string;
    tag?: string;
    actor?: string;
  };
  conclusion: WorkflowConclusion;
  skippedReason?: string;
  jobs: GitHubJobResult[];
  warnings: CompatibilityWarning[];
};

export type GitHubWorkflowExecutionResult = {
  /** The provider workflow succeeded. Logical GitHub failures throw with `result`. */
  conclusion: 'success';
  result: GitHubWorkflowRunResult;
};

export type SecretBindingMap<TBindings extends object> = Record<
  string,
  Extract<keyof TBindings, string>
>;

export type ImportGitHubWorkflowOptions<TBindings extends object = CiBindings> =
  {
    /** Displayed when the workflow omits `name`. */
    name?: string;
    /** GitHub `vars` context values. */
    vars?: Record<string, string>;
    /** Maps GitHub secret names to Worker secret binding names. */
    secrets?: SecretBindingMap<TBindings>;
    /** Structured lifecycle logger. Set false to disable library logging. */
    logger?: ActionsCompatLogger | false;
    /** Maximum accepted bytes for each runner log stream. */
    maxLogBytes?: number;
    /** Run an explicitly imported workflow even when its `on` filters do not match. */
    ignoreTriggers?: boolean;
    /** Treat an execution-bearing unsupported feature as a logical failure. */
    unsupported?: 'warn' | 'error';
    /** Retention for intermediate workspace snapshots. */
    snapshotRetentionSeconds?: number;
  };

/** @deprecated Use `ImportGitHubWorkflowOptions`. */
export type ImportGitHubActionOptions<TBindings extends object = CiBindings> =
  ImportGitHubWorkflowOptions<TBindings>;

export type ParsedGitHubWorkflow = {
  path: string;
  workflow: GitHubWorkflow;
  warnings: CompatibilityWarning[];
};

/** @deprecated Use `ParsedGitHubWorkflow`. */
export type ParsedGitHubAction = ParsedGitHubWorkflow;

export type GitHubWorkflowPipelineInput<TBindings extends object = {}> = {
  event: Readonly<CiParams<CloudflareArtifacts>>;
  ci: CiContext;
  env: CiBindings & TBindings;
};

/** @deprecated Use `GitHubWorkflowPipelineInput`. */
export type GitHubActionPipelineInput<TBindings extends object = {}> =
  GitHubWorkflowPipelineInput<TBindings>;
