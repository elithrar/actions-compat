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
import { GitHubWorkflowRunError } from './errors';
import { executeGitHubAction } from './executor';
import { loadGitHubAction, validateWorkflowPath } from './load';
import type {
  CompatibilityWarning,
  GitHubWorkflowExecutionResult,
  GitHubWorkflowRunResult,
  ImportGitHubActionOptions,
} from './types';

export function importGitHubAction<TBindings extends CiBindings = CiBindings>(
  workflowPath: string,
  options: ImportGitHubActionOptions<TBindings> = {}
) {
  validateWorkflowPath(workflowPath);

  return class GitHubActionWorkflow extends CIWorkflow<
    CloudflareArtifacts,
    TBindings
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
      await super.run(event, step);
      return {
        conclusion: 'success',
        result:
          this.executionResult ??
          ignoredEventResult(workflowPath, options.name, event.payload),
      };
    }

    protected override async pipeline(
      event: WorkflowEvent<CiParams<CloudflareArtifacts>>,
      _step: WorkflowStep,
      ci: CiContext
    ): Promise<void> {
      const loaded = await loadGitHubAction(
        ci,
        workflowPath,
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
  };
}

export function ignoredEventResult(
  path: string,
  configuredName: string | undefined,
  payload: Readonly<CiWorkflowPayload<CloudflareArtifacts>>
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
  const bytes = new TextEncoder().encode(value);
  return bytes.byteLength <= 4096
    ? value
    : new TextDecoder().decode(bytes.slice(0, 4096));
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
