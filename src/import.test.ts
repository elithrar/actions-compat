import type {
  CiWorkflowPayload,
  CloudflareArtifacts,
  CloudflareArtifactsPushEvent,
} from '@cloudflare/ci';
import { describe, expect, it, vi } from 'vitest';
import { ignoredEventResult } from './import';

vi.mock('@cloudflare/ci', () => ({
  CIWorkflow: class MockCIWorkflow {
    readonly mocked = true;
  },
}));
vi.mock('./executor', () => ({
  executeGitHubAction: vi.fn<(...arguments_: unknown[]) => unknown>(),
}));
vi.mock('./load', () => ({
  loadGitHubAction: vi.fn<(...arguments_: unknown[]) => unknown>(),
  validateWorkflowPath: vi.fn<(...arguments_: unknown[]) => unknown>(),
}));

describe('ignoredEventResult', () => {
  it('reports the Artifacts ref-deletion limitation explicitly', () => {
    const payload: CloudflareArtifactsPushEvent = {
      type: 'cf.artifacts.repo.pushed',
      source: { namespace: 'acme', repoName: 'widgets' },
      payload: {
        ref: 'refs/heads/feature',
        before: 'before-sha',
        after: '0000000000000000000000000000000000000000',
        commits: [],
      },
    };

    const result = ignoredEventResult(
      '.github/workflows/ci.yml',
      undefined,
      payload as CiWorkflowPayload<CloudflareArtifacts>
    );

    expect(result).toMatchObject({
      conclusion: 'skipped',
      event: {
        ref: 'refs/heads/feature',
        branch: 'feature',
        sha: '0000000000000000000000000000000000000000',
      },
      warnings: [
        {
          code: 'ARTIFACTS_REF_DELETION_SKIPPED',
          feature: 'on.push',
          behavior: 'skipped',
        },
      ],
    });
  });
});
