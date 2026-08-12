import { ActionsCompatConfigurationError } from './errors';
import { containsExpressionFunctionCall } from './expression';
import {
  DERIVED_COMPATIBILITY_WARNING_CODES,
  deriveCompatibilityWarnings,
} from './compatibility-warnings';
import { MAX_WORKFLOW_SOURCE_BYTES, parseGitHubWorkflow } from './parse';
import type {
  CompatibilityWarning,
  CompatibilityWarningBehavior,
  CompatibilityWarningCode,
  GitHubWorkflow,
  ParsedGitHubWorkflow,
  WorkflowJob,
  WorkflowRunnerSelection,
  WorkflowStep,
} from './types';
import { COMPATIBILITY_WARNING_CODES } from './types';

const MAX_WORKFLOW_PATH_BYTES = 1024;
const MAX_WORKFLOW_NAME_BYTES = 4 * 1024;
const MAX_JOB_IDENTIFIER_BYTES = 512;
const MAX_STEP_IDENTIFIER_BYTES = 512;
const MAX_PARSE_JOBS = 1000;
const MAX_PARSE_STEPS = 5000;
const CONCURRENT_STEP_KEYS = [
  'background',
  'wait',
  'wait-all',
  'cancel',
  'parallel',
] as const;
const STRICT_UNSUPPORTED_CODES = new Set<CompatibilityWarningCode>([
  'JOB_CONTAINER_NOOP',
  'JOB_SERVICES_NOOP',
  'JOB_SNAPSHOT_NOOP',
  'REUSABLE_WORKFLOW_NOOP',
  'REUSABLE_WORKFLOW_SKIPPED',
]);
const HASH_FILES_FUNCTIONS = new Set(['hashfiles']);
const BARE_EXPRESSION_KEYS = new Set(['if']);

export type WorkflowSourceInput =
  | string
  | { source: string; path?: string }
  | { parsed: ParsedGitHubWorkflow }
  | ParsedGitHubWorkflow;

export type WorkflowCompatibilityBehavior =
  | CompatibilityWarningBehavior
  | 'runtime-dependent';

export type WorkflowCompatibilityFinding = {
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

export type WorkflowCompatibilityReport = {
  schemaVersion: 1;
  target: 'actions-compat';
  status: 'compatible' | 'compatible-with-warnings' | 'blocked';
  workflow: { name: string; path: string };
  findings: WorkflowCompatibilityFinding[];
  summary: Record<WorkflowCompatibilityBehavior, number>;
};

export type ReviewGitHubWorkflowOptions = {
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
export function reviewGitHubWorkflow(
  input: WorkflowSourceInput,
  options: ReviewGitHubWorkflowOptions = {}
): WorkflowCompatibilityReport {
  if (!isRecord(options)) {
    throw new ActionsCompatConfigurationError('options', 'must be an object');
  }
  if (options.path !== undefined && typeof options.path !== 'string') {
    throw new ActionsCompatConfigurationError('path', 'must be a string');
  }
  if (
    options.unsupported !== undefined &&
    options.unsupported !== 'warn' &&
    options.unsupported !== 'error'
  ) {
    throw new ActionsCompatConfigurationError(
      'unsupported',
      "must be 'warn' or 'error'"
    );
  }
  const parsed = normalizeWorkflowInput(input, options.path);
  const strict = options.unsupported === 'error';
  const findings = dedupeFindings([
    ...parsed.warnings.map((warning) =>
      warningFinding(warning, parsed.path, strict)
    ),
    ...staticFindings(parsed.workflow, parsed.path, strict),
  ]);
  const summary = emptySummary();
  for (const finding of findings) {
    summary[finding.behavior] += 1;
  }
  return {
    schemaVersion: 1,
    target: 'actions-compat',
    status: findings.some((finding) => finding.severity === 'error')
      ? 'blocked'
      : findings.length > 0
        ? 'compatible-with-warnings'
        : 'compatible',
    workflow: {
      name: scalarString(parsed.workflow.name, parsed.path),
      path: parsed.path,
    },
    findings,
    summary,
  };
}

export function normalizeWorkflowInput(
  input: WorkflowSourceInput,
  path?: string
): ParsedGitHubWorkflow {
  if (path !== undefined) {
    assertWorkflowPath(path, 'path');
  }
  if (typeof input === 'string') {
    return parseGitHubWorkflow(input, path);
  }
  if (!isRecord(input)) {
    throw new ActionsCompatConfigurationError(
      'workflow',
      'must be source text or a parsed workflow definition'
    );
  }
  if ('source' in input) {
    if (typeof input.source !== 'string') {
      throw new ActionsCompatConfigurationError(
        'workflow.source',
        'must be a string'
      );
    }
    if (input.path !== undefined) {
      assertWorkflowPath(input.path, 'workflow.path');
    }
    return parseGitHubWorkflow(input.source, path ?? input.path);
  }
  const parsed = 'parsed' in input ? input.parsed : input;
  const normalizedPath = path ?? (isRecord(parsed) ? parsed.path : undefined);
  assertWorkflowPath(normalizedPath, 'workflow.path');
  assertPortableParsedWorkflow(parsed);
  const workflow = structuredClone(parsed.workflow);
  removeUndefinedObjectProperties(workflow);
  const suppliedWarnings = parsed.warnings
    .filter((warning) => !DERIVED_COMPATIBILITY_WARNING_CODES.has(warning.code))
    .map((warning) => ({ ...warning }));
  return {
    path: normalizedPath,
    workflow,
    warnings: [
      ...deriveCompatibilityWarnings(workflow, normalizedPath),
      ...suppliedWarnings,
    ],
  };
}

export function generatedWorkflowDefinition(
  parsed: ParsedGitHubWorkflow
): ParsedGitHubWorkflow {
  return {
    ...parsed,
    warnings: parsed.warnings.filter(
      (warning) => !DERIVED_COMPATIBILITY_WARNING_CODES.has(warning.code)
    ),
  };
}

function warningFinding(
  warning: CompatibilityWarning,
  fallbackPath: string,
  strict: boolean
): WorkflowCompatibilityFinding {
  const finding: WorkflowCompatibilityFinding = {
    code: warning.code,
    severity: severityFor(warning.behavior),
    behavior: warning.behavior,
    feature: warning.feature,
    message: warning.message,
    location: {
      path: warning.path ?? fallbackPath,
      ...(warning.job ? { job: warning.job } : {}),
      ...(warning.step ? { step: warning.step } : {}),
    },
  };
  return strict && STRICT_UNSUPPORTED_CODES.has(finding.code)
    ? { ...finding, severity: 'error', behavior: 'error' }
    : finding;
}

function staticFindings(
  workflow: GitHubWorkflow,
  path: string,
  strict: boolean
): WorkflowCompatibilityFinding[] {
  const findings: WorkflowCompatibilityFinding[] = [];
  const triggerNames = workflowTriggerNames(workflow);
  if (!triggerNames.includes('push')) {
    findings.push({
      code: 'WORKFLOW_EVENT_UNSUPPORTED',
      severity: 'error',
      behavior: 'skipped',
      feature: 'on',
      message:
        'Only push events are executed; this workflow has no push trigger and will be skipped.',
      recommendation:
        'Import a push workflow or dispatch the non-push workflow through a purpose-built Cloudflare Workflow.',
      location: { path },
    });
  } else {
    const unsupportedEvents = triggerNames.filter((event) => event !== 'push');
    if (unsupportedEvents.length > 0) {
      findings.push({
        code: 'WORKFLOW_EVENT_UNSUPPORTED',
        severity: strict ? 'error' : 'warning',
        behavior: strict ? 'error' : 'skipped',
        feature: 'on',
        message: `Only push events are executed; ${unsupportedEvents.join(', ')} triggers are skipped.`,
        recommendation:
          'Dispatch non-push workflows through purpose-built Cloudflare Workflows.',
        location: { path },
      });
    }
  }

  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    if (!isRecord(job)) {
      continue;
    }
    const runner =
      job.uses === undefined ? runnerCompatibility(job['runs-on']) : undefined;
    if (runner === 'runtime-dependent') {
      findings.push({
        code: 'RUNNER_OS_EMULATED',
        severity: strict ? 'error' : 'warning',
        behavior: 'runtime-dependent',
        feature: 'runs-on',
        message:
          'This job uses an expression in runs-on; Linux compatibility can only be determined after the expression is evaluated.',
        recommendation:
          'Ensure every resolved runner label selects Linux, Ubuntu, or a compatible self-hosted runner.',
        location: { path, job: jobId },
      });
    } else if (runner === 'emulated') {
      findings.push({
        code: 'RUNNER_OS_EMULATED',
        severity: strict ? 'error' : 'warning',
        behavior: strict ? 'error' : 'emulated',
        feature: 'runs-on',
        message:
          'This job does not select a known-compatible Linux runner, but actions-compat executes it in the Cloudflare Sandbox Linux image.',
        recommendation:
          'Make the job Linux-compatible or use unsupported: error while migrating.',
        location: { path, job: jobId },
      });
    }
    if (
      containsExpressionFunctionCall(job.strategy?.matrix, HASH_FILES_FUNCTIONS)
    ) {
      findings.push(hashFilesFinding({ path, job: jobId }));
    }
    for (const [index, step] of (job.steps ?? []).entries()) {
      if (!isRecord(step)) {
        continue;
      }
      findings.push(
        ...stepFindings(
          step,
          path,
          jobId,
          step.id ?? `step-${index + 1}`,
          strict
        )
      );
    }
  }
  return findings;
}

function stepFindings(
  step: WorkflowStep,
  path: string,
  job: string,
  stepId: string,
  strict: boolean
): WorkflowCompatibilityFinding[] {
  const location = { path, job, step: stepId };
  const findings = containsExpressionFunctionCall(step, HASH_FILES_FUNCTIONS, {
    bareExpressionKeys: BARE_EXPRESSION_KEYS,
  })
    ? [hashFilesFinding(location)]
    : [];
  const uses = step.uses?.toLowerCase();
  if (!uses) {
    return findings;
  }
  if (uses.startsWith('./')) {
    findings.push({
      code: 'LOCAL_ACTION_REQUIRES_RUNTIME',
      severity: 'info',
      behavior: 'runtime-dependent',
      feature: 'local-actions',
      message:
        'Local action compatibility depends on action.yml from the pushed workspace; composite actions are evaluated at runtime.',
      recommendation:
        'Keep the local action composite and inspect runtime warnings for nested actions or unsupported runtimes.',
      location,
    });
    return findings;
  }

  const action = uses.split('@', 1)[0] ?? uses;
  if (action === 'actions/checkout') {
    findings.push(
      adapterFinding('CHECKOUT_ADAPTER_EMULATED', action, location),
      ...unsupportedInputFindings(
        step,
        action,
        ['ref', 'path', 'fetch-depth', 'fetch-tags', 'submodules', 'lfs'],
        'CHECKOUT_INPUT_NOOP',
        location
      )
    );
    return findings;
  }
  if (action === 'actions/setup-node') {
    findings.push(
      adapterFinding('SETUP_NODE_ADAPTER_EMULATED', action, location),
      ...unsupportedInputFindings(
        step,
        action,
        ['node-version', 'node-version-file', 'cache'],
        'SETUP_NODE_INPUT_NOOP',
        location
      )
    );
    if (
      step.with?.cache !== undefined &&
      step.with.cache !== null &&
      String(step.with.cache) !== ''
    ) {
      findings.push(
        noOpFinding(
          'SETUP_NODE_CACHE_NOOP',
          'actions/setup-node.cache',
          'setup-node cache inputs are accepted without using GitHub cache services.',
          location
        )
      );
    }
    return findings;
  }
  if (action === 'oven-sh/setup-bun') {
    findings.push(
      adapterFinding('SETUP_BUN_ADAPTER_EMULATED', action, location),
      ...unsupportedInputFindings(
        step,
        action,
        ['bun-version'],
        'SETUP_BUN_INPUT_NOOP',
        location
      )
    );
    return findings;
  }
  if (action === 'pnpm/action-setup') {
    findings.push(
      adapterFinding('PNPM_SETUP_ADAPTER_EMULATED', action, location),
      ...unsupportedInputFindings(
        step,
        action,
        ['version', 'run_install'],
        'PNPM_SETUP_INPUT_NOOP',
        location
      )
    );
    const runInstall = step.with?.run_install;
    if (
      runInstall !== undefined &&
      !String(runInstall).includes('${{') &&
      !['true', 'false', 'null'].includes(
        String(runInstall).trim().toLowerCase()
      )
    ) {
      findings.push(
        noOpFinding(
          'PNPM_RUN_INSTALL_COMPLEX_NOOP',
          'pnpm/action-setup.run_install',
          'Object and array run_install configurations do not run an install.',
          location
        )
      );
    }
    return findings;
  }
  if (action === 'dorny/paths-filter') {
    findings.push(
      adapterFinding('PATHS_FILTER_ADAPTER_EMULATED', action, location),
      ...unsupportedInputFindings(
        step,
        action,
        ['filters', 'list-files', 'predicate-quantifier'],
        'PATHS_FILTER_INPUT_NOOP',
        location
      )
    );
    return findings;
  }
  if (
    action === 'actions/cache' ||
    action === 'actions/upload-artifact' ||
    action === 'actions/download-artifact'
  ) {
    findings.push({
      code: 'GITHUB_SERVICE_ACTION_NOOP',
      severity: 'warning',
      behavior: 'no-op',
      feature: action,
      message: `${action} requires a GitHub service and is accepted as a no-op.`,
      recommendation:
        'Replace it with Cloudflare-native storage or remove it from the generated definition.',
      location,
    });
    return findings;
  }
  findings.push({
    code: 'REMOTE_ACTION_UNSUPPORTED',
    severity: strict ? 'error' : 'warning',
    behavior: strict ? 'error' : 'no-op',
    feature: action,
    message: `${action} is not downloaded or executed and is a no-op unless unsupported: error is enabled.`,
    recommendation:
      'Replace the action with a run step, a supported adapter, or a local composite action.',
    location,
  });
  return findings;
}

function adapterFinding(
  code: CompatibilityWarningCode,
  action: string,
  location: WorkflowCompatibilityFinding['location']
): WorkflowCompatibilityFinding {
  return {
    code,
    severity: 'info',
    behavior: 'emulated',
    feature: action,
    message: `${action} runs through the built-in provider-neutral adapter rather than the GitHub action implementation.`,
    location,
  };
}

function unsupportedInputFindings(
  step: WorkflowStep,
  action: string,
  supported: readonly string[],
  code: CompatibilityWarningCode,
  location: WorkflowCompatibilityFinding['location']
): WorkflowCompatibilityFinding[] {
  const allowed = new Set(supported);
  const unsupported = Object.keys(step.with ?? {}).filter(
    (name) => !allowed.has(name.toLowerCase())
  );
  return unsupported.length === 0
    ? []
    : [
        noOpFinding(
          code,
          action,
          `${action} inputs ${unsupported.join(', ')} are accepted but not emulated.`,
          location
        ),
      ];
}

function noOpFinding(
  code: CompatibilityWarningCode,
  feature: string,
  message: string,
  location: WorkflowCompatibilityFinding['location']
): WorkflowCompatibilityFinding {
  return {
    code,
    severity: 'warning',
    behavior: 'no-op',
    feature,
    message,
    location,
  };
}

function hashFilesFinding(
  location: WorkflowCompatibilityFinding['location']
): WorkflowCompatibilityFinding {
  return noOpFinding(
    'HASH_FILES_NOOP',
    'hashFiles',
    'hashFiles() returns an empty string because expressions run outside the Sandbox filesystem.',
    location
  );
}

function workflowTriggerNames(workflow: GitHubWorkflow): string[] {
  if (typeof workflow.on === 'string') {
    return [workflow.on.toLowerCase()];
  }
  if (Array.isArray(workflow.on)) {
    return workflow.on
      .filter((event): event is string => typeof event === 'string')
      .map((event) => event.toLowerCase());
  }
  return Object.keys(workflow.on).map((event) => event.toLowerCase());
}

function runnerCompatibility(
  selection: WorkflowJob['runs-on']
): 'compatible' | 'emulated' | 'runtime-dependent' {
  const labels = runnerLabels(selection);
  const literalLabels = labels.filter((label) => !isDynamicValue(label));
  if (literalLabels.some((label) => /windows|macos|darwin/i.test(label))) {
    return 'emulated';
  }
  if (literalLabels.length !== labels.length) {
    return 'runtime-dependent';
  }
  return labels.some((label) => /ubuntu|linux|self-hosted/i.test(label))
    ? 'compatible'
    : 'emulated';
}

function runnerLabels(selection: WorkflowJob['runs-on']): string[] {
  if (Array.isArray(selection)) {
    return selection.map(String);
  }
  if (isRecord(selection)) {
    const labels = (selection as WorkflowRunnerSelection).labels;
    return Array.isArray(labels)
      ? labels.map(String)
      : labels === undefined
        ? []
        : [String(labels)];
  }
  return selection === undefined ? [] : [String(selection)];
}

function isDynamicValue(value: string): boolean {
  return value.includes('${{');
}

function severityFor(
  behavior: CompatibilityWarningBehavior
): WorkflowCompatibilityFinding['severity'] {
  if (behavior === 'error') {
    return 'error';
  }
  return behavior === 'emulated' ? 'info' : 'warning';
}

function emptySummary(): Record<WorkflowCompatibilityBehavior, number> {
  return {
    emulated: 0,
    'no-op': 0,
    skipped: 0,
    error: 0,
    'runtime-dependent': 0,
  };
}

function dedupeFindings(
  findings: WorkflowCompatibilityFinding[]
): WorkflowCompatibilityFinding[] {
  const selected = new Map<
    string,
    { finding: WorkflowCompatibilityFinding; index: number }
  >();
  for (const [index, finding] of findings.entries()) {
    const key = [
      finding.code,
      finding.location.job,
      finding.location.step,
      finding.feature,
    ].join('\0');
    const existing = selected.get(key);
    if (
      !existing ||
      severityRank(finding.severity) > severityRank(existing.finding.severity)
    ) {
      selected.set(key, { finding, index: existing?.index ?? index });
    }
  }
  return [...selected.values()]
    .sort((left, right) => left.index - right.index)
    .map(({ finding }) => finding);
}

function severityRank(
  severity: WorkflowCompatibilityFinding['severity']
): number {
  return severity === 'error' ? 2 : severity === 'warning' ? 1 : 0;
}

function assertPortableParsedWorkflow(
  parsed: unknown
): asserts parsed is ParsedGitHubWorkflow {
  if (!isRecord(parsed)) {
    throw new ActionsCompatConfigurationError(
      'workflow',
      'must be a parsed workflow mapping'
    );
  }
  assertPortableValue(parsed);
  assertWorkflowPath(parsed.path, 'workflow.path');
  if (!isRecord(parsed.workflow)) {
    invalidParsedWorkflow('workflow', 'must be a mapping');
  }
  const trigger = parsed.workflow.on;
  if (
    typeof trigger !== 'string' &&
    !(
      Array.isArray(trigger) &&
      trigger.every((event) => typeof event === 'string')
    ) &&
    !isRecord(trigger)
  ) {
    invalidParsedWorkflow(
      'workflow.on',
      'must be an event name, event-name array, or event mapping'
    );
  }
  if (!isRecord(parsed.workflow.jobs)) {
    invalidParsedWorkflow('workflow.jobs', 'must be a job mapping');
  }
  if (Object.keys(parsed.workflow.jobs).length === 0) {
    invalidParsedWorkflow('workflow.jobs', 'must contain at least one job');
  }
  const workflowName = scalarString(parsed.workflow.name, '');
  if (!fitsUtf8Limit(workflowName, MAX_WORKFLOW_NAME_BYTES)) {
    invalidParsedWorkflow(
      'workflow.name',
      `must not exceed ${MAX_WORKFLOW_NAME_BYTES}-byte metadata limit`
    );
  }
  const jobs = Object.entries(parsed.workflow.jobs);
  if (jobs.length > MAX_PARSE_JOBS) {
    invalidParsedWorkflow(
      'workflow.jobs',
      `must not define more than ${MAX_PARSE_JOBS.toLocaleString('en-US')} jobs`
    );
  }
  let stepCount = 0;
  for (const [jobId, job] of jobs) {
    if (!fitsUtf8Limit(jobId, MAX_JOB_IDENTIFIER_BYTES)) {
      invalidParsedWorkflow(
        'workflow.jobs',
        `job identifiers must not exceed the ${MAX_JOB_IDENTIFIER_BYTES}-byte metadata limit`
      );
    }
    if (!isRecord(job)) {
      invalidParsedWorkflow(`workflow.jobs.${jobId}`, 'must be a mapping');
    }
    const reusable = job.uses !== undefined;
    if (reusable) {
      if (typeof job.uses !== 'string' || job.uses.length === 0) {
        invalidParsedWorkflow(
          `workflow.jobs.${jobId}.uses`,
          'must be a non-empty string'
        );
      }
      if (job['runs-on'] !== undefined || job.steps !== undefined) {
        invalidParsedWorkflow(
          `workflow.jobs.${jobId}`,
          'must not combine uses with runs-on or steps'
        );
      }
    } else if (job['runs-on'] === undefined) {
      invalidParsedWorkflow(
        `workflow.jobs.${jobId}.runs-on`,
        'is required for a non-reusable job'
      );
    }
    if (job.steps !== undefined) {
      if (!Array.isArray(job.steps)) {
        invalidParsedWorkflow(
          `workflow.jobs.${jobId}.steps`,
          'must be an array'
        );
      }
      stepCount += job.steps.length;
      if (stepCount > MAX_PARSE_STEPS) {
        invalidParsedWorkflow(
          'workflow.jobs',
          `must not define more than ${MAX_PARSE_STEPS.toLocaleString('en-US')} top-level steps`
        );
      }
      for (const [index, step] of job.steps.entries()) {
        if (!isRecord(step)) {
          invalidParsedWorkflow(
            `workflow.jobs.${jobId}.steps.${index}`,
            'must be a mapping'
          );
        }
        if (step.id !== undefined && typeof step.id !== 'string') {
          invalidParsedWorkflow(
            `workflow.jobs.${jobId}.steps.${index}.id`,
            'must be a string'
          );
        }
        if (
          typeof step.id === 'string' &&
          !fitsUtf8Limit(step.id, MAX_STEP_IDENTIFIER_BYTES)
        ) {
          invalidParsedWorkflow(
            `workflow.jobs.${jobId}.steps.${index}.id`,
            `must not exceed the ${MAX_STEP_IDENTIFIER_BYTES}-byte metadata limit`
          );
        }
        const concurrentKey = CONCURRENT_STEP_KEYS.find((key) => key in step);
        if (concurrentKey) {
          invalidParsedWorkflow(
            `workflow.jobs.${jobId}.steps.${index}.${concurrentKey}`,
            'is unsupported because live runner processes cannot cross Cloudflare Sandbox snapshots'
          );
        }
        const hasRun = step.run !== undefined;
        const hasUses = step.uses !== undefined;
        if (hasRun === hasUses) {
          invalidParsedWorkflow(
            `workflow.jobs.${jobId}.steps.${index}`,
            'must contain exactly one of run or uses'
          );
        }
        if (
          hasRun &&
          step.run !== null &&
          !['string', 'number', 'boolean'].includes(typeof step.run)
        ) {
          invalidParsedWorkflow(
            `workflow.jobs.${jobId}.steps.${index}.run`,
            'must be a scalar value'
          );
        }
        if (
          hasUses &&
          (typeof step.uses !== 'string' || step.uses.length === 0)
        ) {
          invalidParsedWorkflow(
            `workflow.jobs.${jobId}.steps.${index}.uses`,
            'must be a non-empty string'
          );
        }
      }
    }
  }
  if (!Array.isArray(parsed.warnings)) {
    throw new ActionsCompatConfigurationError(
      'workflow.warnings',
      'must be an array'
    );
  }
  for (const [index, warning] of parsed.warnings.entries()) {
    if (
      !isRecord(warning) ||
      !COMPATIBILITY_WARNING_CODES.includes(
        warning.code as (typeof COMPATIBILITY_WARNING_CODES)[number]
      ) ||
      typeof warning.message !== 'string' ||
      typeof warning.feature !== 'string' ||
      typeof warning.workflow !== 'string' ||
      !['emulated', 'no-op', 'skipped', 'error'].includes(
        String(warning.behavior)
      )
    ) {
      invalidParsedWorkflow(
        `workflow.warnings.${index}`,
        'must be a compatibility warning'
      );
    }
    for (const field of ['job', 'jobInstance', 'step', 'path'] as const) {
      if (warning[field] !== undefined && typeof warning[field] !== 'string') {
        invalidParsedWorkflow(
          `workflow.warnings.${index}.${field}`,
          'must be a string when provided'
        );
      }
    }
  }
}

function invalidParsedWorkflow(option: string, problem: string): never {
  throw new ActionsCompatConfigurationError(option, problem);
}

function assertPortableValue(root: unknown): void {
  const pending: Array<
    { value: unknown; depth: number } | { leave: object; depth: number }
  > = [{ value: root, depth: 0 }];
  const ancestors = new WeakSet<object>();
  let nodes = 0;
  let bytes = 0;
  const charge = (value: string): void => {
    bytes += new TextEncoder().encode(value).byteLength;
    if (bytes > MAX_WORKFLOW_SOURCE_BYTES) {
      throw new ActionsCompatConfigurationError(
        'workflow',
        `exceeds the ${MAX_WORKFLOW_SOURCE_BYTES}-byte programmatic definition limit`
      );
    }
  };
  while (pending.length > 0) {
    const entry = pending.pop()!;
    if ('leave' in entry) {
      ancestors.delete(entry.leave);
      continue;
    }
    const { value, depth } = entry;
    if (depth > 100) {
      throw new ActionsCompatConfigurationError(
        'workflow',
        'exceeds the 100-level programmatic definition depth limit'
      );
    }
    if (value === null) {
      charge('null');
      continue;
    }
    if (typeof value === 'string') {
      charge(value);
      continue;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      charge(String(value));
      continue;
    }
    if (typeof value !== 'object') {
      throw portableWorkflowError();
    }
    if (ancestors.has(value)) {
      throw new ActionsCompatConfigurationError(
        'workflow',
        'must not contain circular object references'
      );
    }
    ancestors.add(value);
    pending.push({ leave: value, depth });
    nodes += 1;
    if (nodes > 100_000) {
      throw new ActionsCompatConfigurationError(
        'workflow',
        'exceeds the 100,000-value programmatic definition limit'
      );
    }
    if (Array.isArray(value)) {
      charge('[]');
      const descriptors = Object.getOwnPropertyDescriptors(value);
      for (const key of Reflect.ownKeys(descriptors)) {
        if (key === 'length') {
          continue;
        }
        if (
          typeof key !== 'string' ||
          !/^(?:0|[1-9]\d*)$/.test(key) ||
          Number(key) >= value.length
        ) {
          throw portableWorkflowError();
        }
        const descriptor = descriptors[key];
        if (!descriptor || descriptor.get || descriptor.set) {
          throw portableWorkflowError();
        }
      }
      for (let index = value.length - 1; index >= 0; index -= 1) {
        const descriptor = descriptors[String(index)];
        if (!descriptor) {
          throw portableWorkflowError();
        }
        pending.push({ value: descriptor.value, depth: depth + 1 });
      }
      continue;
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw portableWorkflowError();
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== 'string') {
        throw portableWorkflowError();
      }
      charge(key);
      const descriptor = descriptors[key];
      if (!descriptor || descriptor.get || descriptor.set) {
        throw portableWorkflowError();
      }
      if (descriptor.value === undefined) {
        continue;
      }
      pending.push({ value: descriptor.value, depth: depth + 1 });
    }
  }
}

function removeUndefinedObjectProperties(root: object): void {
  const pending: object[] = [root];
  while (pending.length > 0) {
    const value = pending.pop()!;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'object' && item !== null) {
          pending.push(item);
        }
      }
      continue;
    }
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) {
        delete (value as Record<string, unknown>)[key];
      } else if (typeof item === 'object' && item !== null) {
        pending.push(item);
      }
    }
  }
}

function portableWorkflowError(): ActionsCompatConfigurationError {
  return new ActionsCompatConfigurationError(
    'workflow',
    'must contain only plain records, arrays, and scalar YAML values'
  );
}

function assertWorkflowPath(
  value: unknown,
  option: string
): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    !fitsUtf8Limit(value, MAX_WORKFLOW_PATH_BYTES)
  ) {
    throw new ActionsCompatConfigurationError(
      option,
      `must be a non-empty string no longer than ${MAX_WORKFLOW_PATH_BYTES} UTF-8 bytes`
    );
  }
}

function fitsUtf8Limit(value: string, maxBytes: number): boolean {
  return (
    value.length <= maxBytes &&
    new TextEncoder().encode(value).byteLength <= maxBytes
  );
}

function scalarString(value: unknown, fallback: string): string {
  return value === undefined || value === null ? fallback : String(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
