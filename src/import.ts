import {
  CIWorkflow,
  type CiContext,
  type CiParams,
  type CiWorkflowPayload,
  type CloudflareArtifacts,
} from '@cloudflare/ci';
import type { CiBindings } from '@cloudflare/ci/worker';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import { readPushedCommitRange, type PushedCommitRange } from './changed-paths';
import { normalizeWorkflowInput } from './compatibility';
import {
  ActionsCompatConfigurationError,
  GitHubWorkflowRunError,
} from './errors';
import { executeGitHubAction } from './executor';
import { loadGitHubAction, validateWorkflowPath } from './load';
import { reportWorkflowRun } from './logging';
import { validateImportOptions } from './options';
import { parseGitHubWorkflow } from './parse';
import { utf8Prefix } from './text';
import type {
  CompatibilityWarning,
  GitHubWorkflowExecutionResult,
  GitHubWorkflowRunResult,
  ImportGitHubWorkflowOptions,
  ParsedGitHubWorkflow,
} from './types';

type WorkflowLoader = (
  ci: CiContext,
  maxLogBytes: number,
  snapshotRetentionSeconds: number | undefined
) => Promise<Awaited<ReturnType<typeof loadGitHubAction>>>;

export type GitHubWorkflowInstance<TBindings extends object = CiBindings> =
  CIWorkflow<CloudflareArtifacts, CiBindings & TBindings> & {
    run(
      event: WorkflowEvent<CiWorkflowPayload<CloudflareArtifacts>>,
      step: WorkflowStep
    ): Promise<GitHubWorkflowExecutionResult>;
  };

export type GitHubWorkflowClass<TBindings extends object = CiBindings> = {
  readonly workflowPath: string;
  getProvider: typeof CIWorkflow.getProvider;
  new (
    ...args: ConstructorParameters<
      typeof CIWorkflow<CloudflareArtifacts, CiBindings & TBindings>
    >
  ): GitHubWorkflowInstance<TBindings>;
};

export type GenerateGitHubWorkflowOptions<
  TBindings extends object = CiBindings,
> = ImportGitHubWorkflowOptions<TBindings> & {
  /** Path used in validation errors, results, and logs. */
  path?: string;
};

export function importGitHubWorkflow<TBindings extends object = CiBindings>(
  workflowPath: string,
  options: ImportGitHubWorkflowOptions<TBindings> = {}
): GitHubWorkflowClass<TBindings> {
  validateWorkflowPath(workflowPath);
  const validatedOptions = validateImportOptions(options);
  return createWorkflowClass(
    workflowPath,
    validatedOptions,
    (ci, maxLogBytes, ttl) =>
      loadGitHubAction(ci, workflowPath, maxLogBytes, ttl)
  );
}

/** @deprecated Use `importGitHubWorkflow`. */
export const importGitHubAction = importGitHubWorkflow;

/**
 * Create a Worker workflow class from YAML source bundled with the Worker.
 * Unlike `importGitHubWorkflow`, this does not spend a Sandbox runner loading
 * the workflow file from the pushed repository.
 */
export function generateWorkflow<TBindings extends object = CiBindings>(
  source: string,
  options: GenerateGitHubWorkflowOptions<TBindings> = {}
): GitHubWorkflowClass<TBindings> {
  if (!isRecord(options)) {
    throw new ActionsCompatConfigurationError('options', 'must be an object');
  }
  const { path, ...runtimeOptions } = options;
  const validatedOptions = validateImportOptions(runtimeOptions);
  const normalized = parseGitHubWorkflow(source, path);
  return createEmbeddedWorkflowClass(normalized, validatedOptions);
}

/**
 * Define a workflow from a generated or programmatically constructed parsed
 * model. Unlike `importGitHubWorkflow`, this does not read the YAML file from
 * the pushed repository or spend a Sandbox runner on loading it.
 */
export function defineGitHubWorkflow<TBindings extends object = CiBindings>(
  definition: ParsedGitHubWorkflow,
  options: ImportGitHubWorkflowOptions<TBindings> = {}
): GitHubWorkflowClass<TBindings> {
  const validatedOptions = validateImportOptions(options);
  const normalized = normalizeWorkflowInput({ parsed: definition });
  return createEmbeddedWorkflowClass(normalized, validatedOptions);
}

function createEmbeddedWorkflowClass<TBindings extends object>(
  normalized: ParsedGitHubWorkflow,
  options: ImportGitHubWorkflowOptions<TBindings>
): GitHubWorkflowClass<TBindings> {
  return createWorkflowClass(normalized.path, options, async (ci) => ({
    ...normalized,
    source: '',
    runner: ci,
  }));
}

function createWorkflowClass<TBindings extends object>(
  workflowPath: string,
  options: ImportGitHubWorkflowOptions<TBindings>,
  load: WorkflowLoader
): GitHubWorkflowClass<TBindings> {
  return class GitHubWorkflow extends CIWorkflow<
    CloudflareArtifacts,
    CiBindings & TBindings
  > {
    static readonly workflowPath = workflowPath;
    private executionResult: GitHubWorkflowRunResult | undefined;
    private pushedCommitRange: PushedCommitRange | undefined;

    override async run(
      event: WorkflowEvent<CiWorkflowPayload<CloudflareArtifacts>>,
      step: WorkflowStep
    ): Promise<GitHubWorkflowExecutionResult> {
      this.executionResult = undefined;
      this.pushedCommitRange =
        'provider' in event.payload
          ? undefined
          : readPushedCommitRange(event.payload.payload);
      try {
        await super.run(event, step);
        const result =
          this.executionResult ??
          ignoredEventResult(
            workflowPath,
            options.name,
            event.payload,
            event.instanceId
          );
        await this.report(step, event, result);
        return { conclusion: 'success', result };
      } catch (error) {
        await this.report(step, event, this.executionResult, { value: error });
        throw error;
      }
    }

    protected override async pipeline(
      event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
      _step: WorkflowStep,
      ci: CiContext
    ): Promise<void> {
      const loaded = await load(
        ci,
        options.maxLogBytes ?? 1024 * 1024,
        options.snapshotRetentionSeconds
      );
      const result = await executeGitHubAction(
        loaded,
        event,
        this.env,
        options,
        this.pushedCommitRange
      );
      this.executionResult = result;
      if (result.conclusion === 'failure') {
        throw new GitHubWorkflowRunError(result);
      }
    }

    private async report(
      step: WorkflowStep,
      event: WorkflowEvent<CiWorkflowPayload<CloudflareArtifacts>>,
      result?: GitHubWorkflowRunResult,
      caughtError?: Readonly<{ value: unknown }>
    ): Promise<void> {
      const source = normalizedEventFields(event.payload);
      await reportWorkflowRun(step, options.logger, {
        workflowInstanceId: event.instanceId,
        cloudflareWorkflowName: event.workflowName,
        workflowName: options.name ?? workflowPath,
        workflowPath,
        owner: source.owner,
        repository: source.repository,
        ref: source.ref,
        sha: source.sha,
        durationMs: Date.now() - event.timestamp.getTime(),
        result,
        caughtError,
      });
    }
  };
}

export function ignoredEventResult(
  path: string,
  configuredName: string | undefined,
  payload: Readonly<CiWorkflowPayload<CloudflareArtifacts>>,
  workflowInstanceId = ''
): GitHubWorkflowRunResult {
  const normalized = normalizedEventFields(payload);
  const deletion = isArtifactsRefDeletion(payload);
  const requestedName = configuredName ?? path;
  const name = boundedMetadata(requestedName);
  const publicPath = boundedMetadata(path);
  const warning: CompatibilityWarning = {
    code: deletion
      ? 'ARTIFACTS_REF_DELETION_SKIPPED'
      : 'ARTIFACTS_EVENT_IGNORED',
    message: deletion
      ? 'Cloudflare Artifacts ref-deletion events do not identify the default-branch source needed to load the workflow, so this push was skipped.'
      : 'Cloudflare CI ignored this Artifacts event before the imported workflow was loaded.',
    feature: deletion ? 'on.push' : 'event',
    behavior: 'skipped',
    workflow: name,
    path: publicPath,
  };
  return {
    workflowInstanceId: boundedMetadata(workflowInstanceId),
    workflow: { name, path: publicPath },
    event: {
      name: 'push',
      owner: boundedMetadata(normalized.owner),
      repository: boundedMetadata(normalized.repository),
      ref: boundedMetadata(normalized.ref),
      sha: boundedMetadata(normalized.sha),
      ...(normalized.branch
        ? { branch: boundedMetadata(normalized.branch) }
        : {}),
      ...(normalized.tag ? { tag: boundedMetadata(normalized.tag) } : {}),
    },
    conclusion: 'skipped',
    skippedReason: warning.message,
    jobs: [],
    warnings: [warning],
  };
}

function isArtifactsRefDeletion(
  payload: Readonly<CiWorkflowPayload<CloudflareArtifacts>>
): boolean {
  return (
    !('provider' in payload) &&
    payload.payload.after === '0000000000000000000000000000000000000000'
  );
}

function boundedMetadata(value: string): string {
  return utf8Prefix(value, 4096);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizedEventFields(
  payload: Readonly<CiWorkflowPayload<CloudflareArtifacts>>
): {
  owner: string;
  repository: string;
  ref: string;
  sha: string;
  branch?: string;
  tag?: string;
} {
  if ('provider' in payload) {
    return {
      owner: payload.owner,
      repository: payload.repo,
      ref: payload.ref,
      sha: payload.sha,
      ...(payload.branch ? { branch: payload.branch } : {}),
      ...(payload.tag ? { tag: payload.tag } : {}),
    };
  }
  const ref = payload.payload.ref;
  return {
    owner: payload.source.namespace,
    repository: payload.source.repoName,
    ref,
    sha: payload.payload.after,
    ...(ref.startsWith('refs/heads/')
      ? { branch: ref.slice('refs/heads/'.length) }
      : {}),
    ...(ref.startsWith('refs/tags/')
      ? { tag: ref.slice('refs/tags/'.length) }
      : {}),
  };
}
