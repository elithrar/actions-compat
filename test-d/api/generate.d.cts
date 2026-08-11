type ActionsCompatErrorPhase = 'configure' | 'load' | 'parse' | 'plan' | 'execute' | 'report';
declare const ACTIONS_COMPAT_ERROR_CODES: readonly ["EXPRESSION_EVALUATION_FAILED", "INVALID_OPTION", "JOB_DEPENDENCY_CYCLE", "JOB_DEPENDENCY_INVALID", "LOCAL_ACTION_METADATA_INVALID", "MATRIX_INVALID", "PROTECTED_VALUE_LIMIT_EXCEEDED", "STEP_ENVIRONMENT_LIMIT_EXCEEDED", "WORKFLOW_LOAD_FAILED", "WORKFLOW_RESOURCE_LIMIT", "WORKFLOW_RUN_FAILED", "WORKFLOW_VALIDATION_FAILED"];
type ActionsCompatErrorCode = (typeof ACTIONS_COMPAT_ERROR_CODES)[number];
type ActionsCompatErrorContext = {
    workflowPath?: string;
    job?: string;
    jobInstance?: string;
    step?: string;
    feature?: string;
    actionPath?: string;
};
type WorkflowValidationIssue = ActionsCompatErrorContext & {
    code?: string;
    message: string;
    line?: number;
    column?: number;
};
type ActionsCompatErrorOptions = {
    phase: ActionsCompatErrorPhase;
    context?: ActionsCompatErrorContext;
    cause?: unknown;
};
type ActionsCompatErrorJson = {
    name: string;
    code: ActionsCompatErrorCode;
    phase: ActionsCompatErrorPhase;
    message: string;
    context: Readonly<ActionsCompatErrorContext>;
    [key: string]: unknown;
};
declare class ActionsCompatError extends Error {
    readonly code: ActionsCompatErrorCode;
    readonly phase: ActionsCompatErrorPhase;
    readonly context: Readonly<ActionsCompatErrorContext>;
    constructor(message: string, code: ActionsCompatErrorCode, options: ActionsCompatErrorOptions);
    static [Symbol.hasInstance](value: unknown): boolean;
    toJSON(): ActionsCompatErrorJson;
}
declare class ActionsCompatConfigurationError extends ActionsCompatError {
    readonly option: string;
    constructor(option: string, problem: string, options?: {
        cause?: unknown;
    });
    toJSON(): ActionsCompatErrorJson;
}
declare class GitHubWorkflowValidationError extends ActionsCompatError {
    readonly path: string;
    readonly issues: WorkflowValidationIssue[];
    constructor(path: string, issues: WorkflowValidationIssue[], options?: {
        code?: ActionsCompatErrorCode;
        phase?: ActionsCompatErrorPhase;
        context?: ActionsCompatErrorContext;
        cause?: unknown;
    });
    toJSON(): ActionsCompatErrorJson;
}

type WorkflowScalar = string | number | boolean | null;
type WorkflowEnvironment = Record<string, WorkflowScalar>;
type WorkflowSchedule = {
    cron: string;
    [key: string]: unknown;
};
type WorkflowTriggerEvent = WorkflowTriggerConfiguration | WorkflowSchedule[] | null;
type WorkflowTrigger = string | string[] | Record<string, WorkflowTriggerEvent>;
type WorkflowTriggerConfiguration = {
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
type RunDefaults = {
    shell?: string;
    'working-directory'?: string;
};
type WorkflowRunnerSelection = {
    group?: WorkflowScalar;
    labels?: WorkflowScalar | WorkflowScalar[];
    [key: string]: unknown;
};
type WorkflowStep = {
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
type MatrixConfiguration = Record<string, unknown> & {
    include?: Array<Record<string, unknown>>;
    exclude?: Array<Record<string, unknown>>;
};
type WorkflowJob = {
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
    defaults?: {
        run?: RunDefaults;
    };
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
type GitHubWorkflow = {
    name?: WorkflowScalar;
    'run-name'?: WorkflowScalar;
    on: WorkflowTrigger;
    permissions?: unknown;
    concurrency?: unknown;
    env?: WorkflowEnvironment;
    defaults?: {
        run?: RunDefaults;
    };
    jobs: Record<string, WorkflowJob>;
    [key: string]: unknown;
};
type CompatibilityWarningBehavior = 'emulated' | 'no-op' | 'skipped' | 'error';
declare const COMPATIBILITY_WARNING_CODES: readonly ["ARTIFACTS_EVENT_IGNORED", "ARTIFACTS_REF_DELETION_SKIPPED", "CHECKOUT_ADAPTER_EMULATED", "CHECKOUT_INPUT_NOOP", "CLOUDFLARE_RUNNER_FAILED", "COMMAND_ENV_BLOCKED", "COMMAND_FILE_TRUNCATED", "DYNAMIC_MASK_DATA_BLOCKED", "DYNAMIC_MASK_RUNNER_BLOCKED", "GITHUB_SERVICE_ACTION_NOOP", "HASH_FILES_NOOP", "JOB_CONCURRENCY_NOOP", "JOB_CONTINUE_ON_ERROR_INVALID", "JOB_CONTAINER_NOOP", "JOB_ENVIRONMENT_NOOP", "JOB_ENV_BLOCKED", "JOB_IDENTIFIER_TRUNCATED", "JOB_OUTPUT_LIMIT_EXCEEDED", "JOB_OUTPUT_EVALUATION_FAILED", "JOB_NAME_EVALUATION_FAILED", "JOB_OUTPUT_SECRET_SUPPRESSED", "JOB_PERMISSIONS_NOOP", "JOB_RUNTIME_FEATURE_UNSUPPORTED", "JOB_SERVICES_NOOP", "JOB_SNAPSHOT_NOOP", "JOB_TIMEOUT_CAPPED", "LOCAL_ACTION_FROM_PRELOADED_SOURCE", "LOCAL_ACTION_METADATA_INVALID", "LOCAL_ACTION_OUTPUT_LIMIT_EXCEEDED", "LOCAL_ACTION_RECURSION_BLOCKED", "LOCAL_ACTION_REQUIRES_RUNTIME", "LOCAL_ACTION_RUNTIME_UNSUPPORTED", "MASK_LIMIT_EXCEEDED", "MATRIX_METADATA_TRUNCATED", "PATHS_FILTER_ADAPTER_EMULATED", "PATHS_FILTER_CHANGE_TYPES_NOOP", "PATHS_FILTER_DIFF_FAILED", "PATHS_FILTER_DIFF_UNAVAILABLE", "PATHS_FILTER_EMULATED", "PATHS_FILTER_FILE_NOOP", "PATHS_FILTER_INPUT_NOOP", "PATHS_FILTER_INVALID", "PATHS_FILTER_LIST_FORMAT_INVALID", "PATHS_FILTER_QUANTIFIER_INVALID", "PATHS_FILTER_RESOURCE_LIMIT", "PATH_FILTER_COMMIT_LIMIT", "PATH_FILTER_DIFF_FAILED", "PNPM_RUN_INSTALL_COMPLEX_NOOP", "PNPM_SETUP_ADAPTER_EMULATED", "PNPM_SETUP_INPUT_NOOP", "REMOTE_ACTION_UNSUPPORTED", "RESULT_PAYLOAD_TRUNCATED", "REUSABLE_WORKFLOW_NOOP", "REUSABLE_WORKFLOW_SKIPPED", "RUNNER_LOG_LIMIT_EXCEEDED", "RUNNER_OS_EMULATED", "SECRET_BINDING_MISSING", "SETUP_NODE_ADAPTER_EMULATED", "SETUP_NODE_CACHE_NOOP", "SETUP_NODE_INPUT_NOOP", "SOURCE_PRELOADED_BEFORE_CHECKOUT", "STEP_ACTION_SETUP_INVALID", "STEP_CONTINUE_ON_ERROR_INVALID", "STEP_ENV_BLOCKED", "STEP_EXECUTION_ERROR", "STEP_NAME_EVALUATION_FAILED", "STEP_WORKING_DIRECTORY_INVALID", "STEP_OUTPUT_LIMIT_EXCEEDED", "STEP_PROTOCOL_ERROR", "STEP_SUMMARY_TRUNCATED", "STEP_TIMEOUT_CAPPED", "STEP_TIMEOUT_EXCEEDED", "STEP_TIMEOUT_INVALID", "STOP_COMMAND_TOKEN_INVALID", "TRIGGER_PATTERN_INDETERMINATE", "WORKFLOW_CONCURRENCY_NOOP", "WORKFLOW_EVENT_UNSUPPORTED", "WORKFLOW_PERMISSIONS_NOOP", "WORKFLOW_TRIGGERS_IGNORED", "WORKFLOW_TRIGGER_SKIPPED"];
type CompatibilityWarningCode = (typeof COMPATIBILITY_WARNING_CODES)[number];
type CompatibilityWarning = {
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
type ParsedGitHubWorkflow = {
    path: string;
    workflow: GitHubWorkflow;
    warnings: CompatibilityWarning[];
};

type WorkflowSourceInput = string | {
    source: string;
    path?: string;
} | {
    parsed: ParsedGitHubWorkflow;
} | ParsedGitHubWorkflow;
type WorkflowCompatibilityBehavior = CompatibilityWarningBehavior | 'runtime-dependent';
type WorkflowCompatibilityFinding = {
    code: CompatibilityWarningCode;
    severity: 'info' | 'warning' | 'error';
    behavior: WorkflowCompatibilityBehavior;
    feature: string;
    message: string;
    recommendation?: string;
    location: {
        path: string;
        line?: number;
        column?: number;
        job?: string;
        step?: string;
    };
};
type WorkflowCompatibilityReport = {
    schemaVersion: 1;
    target: 'actions-compat';
    status: 'compatible' | 'compatible-with-warnings' | 'blocked';
    workflow: {
        name: string;
        path: string;
    };
    findings: WorkflowCompatibilityFinding[];
    summary: Record<WorkflowCompatibilityBehavior, number>;
};
type ReviewGitHubWorkflowOptions = {
    /** Used when the input is a source string. */
    path?: string;
    /** Treat statically known execution-bearing incompatibilities as errors. */
    unsupported?: 'warn' | 'error';
};
/**
 * Statically review the compatibility surface visible in a workflow file.
 * Runtime-only facts, such as local action metadata and changed paths, are
 * reported as runtime-dependent and remain visible in execution warnings.
 */
declare function reviewGitHubWorkflow(input: WorkflowSourceInput, options?: ReviewGitHubWorkflowOptions): WorkflowCompatibilityReport;

type GenerateWorkflowOptions = {
    /** Used when the input is a source string. */
    path?: string;
    /** Name of the exported generated definition. Defaults to `workflow`. */
    exportName?: string;
    /** Treat statically known execution-bearing incompatibilities as errors. */
    unsupported?: 'warn' | 'error';
};
type GeneratedWorkflow = {
    /** Editable TypeScript source containing a normalized workflow definition. */
    code: string;
    /** The same normalized definition represented as data. */
    definition: ParsedGitHubWorkflow;
    /** Static compatibility findings to review before migration. */
    report: WorkflowCompatibilityReport;
};
/**
 * Convert a GitHub workflow source or parsed model into an editable TypeScript
 * definition for `defineGitHubWorkflow()`. This is an embedded compatibility
 * migration, not a lossy lowering to bare Cloudflare CI runner calls.
 */
declare function generateWorkflow(input: WorkflowSourceInput, options?: GenerateWorkflowOptions): GeneratedWorkflow;

export { ActionsCompatConfigurationError, ActionsCompatError, GitHubWorkflowValidationError, generateWorkflow, reviewGitHubWorkflow };
export type { ActionsCompatErrorCode, ActionsCompatErrorContext, ActionsCompatErrorJson, ActionsCompatErrorOptions, ActionsCompatErrorPhase, GenerateWorkflowOptions, GeneratedWorkflow, ReviewGitHubWorkflowOptions, WorkflowCompatibilityBehavior, WorkflowCompatibilityFinding, WorkflowCompatibilityReport, WorkflowSourceInput, WorkflowValidationIssue };
