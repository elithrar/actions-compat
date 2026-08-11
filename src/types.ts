import type { CiContext, CiParams, CloudflareArtifacts } from '@cloudflare/ci';
import type { CiBindings } from '@cloudflare/ci/worker';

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

export type CompatibilityWarning = {
  code: string;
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

export type ActionsCompatLogger = {
  warn(warning: CompatibilityWarning): void;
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

export type SecretBindingMap<TBindings extends CiBindings> = Record<
  string,
  Extract<keyof TBindings, string>
>;

export type ImportGitHubActionOptions<
  TBindings extends CiBindings = CiBindings,
> = {
  /** Displayed when the workflow omits `name`. */
  name?: string;
  /** GitHub `vars` context values. */
  vars?: Record<string, string>;
  /** Maps GitHub secret names to Worker secret binding names. */
  secrets?: SecretBindingMap<TBindings>;
  logger?: ActionsCompatLogger;
  /** Maximum accepted bytes for each runner log stream. */
  maxLogBytes?: number;
  /** Run an explicitly imported workflow even when its `on` filters do not match. */
  ignoreTriggers?: boolean;
  /** Treat an execution-bearing unsupported feature as a logical failure. */
  unsupported?: 'warn' | 'error';
  /** Retention for intermediate workspace snapshots. */
  snapshotRetentionSeconds?: number;
};

export type ParsedGitHubAction = {
  path: string;
  workflow: GitHubWorkflow;
  warnings: CompatibilityWarning[];
};

export type GitHubActionPipelineInput<
  TBindings extends CiBindings = CiBindings,
> = {
  event: Readonly<CiParams<CloudflareArtifacts>>;
  ci: CiContext;
  env: TBindings;
};
