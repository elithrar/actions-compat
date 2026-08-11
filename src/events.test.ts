import type { CiParams, CloudflareArtifacts } from '@cloudflare/ci';
import { describe, expect, it } from 'vitest';
import { evaluatePushTrigger } from './events';
import type { GitHubWorkflow } from './types';

describe('evaluatePushTrigger', () => {
  it('matches only the first 3,000 changed files like GitHub path filters', () => {
    const workflow: GitHubWorkflow = {
      on: { push: { paths: ['src/**'] } },
      jobs: { build: { 'runs-on': 'ubuntu-latest', steps: [] } },
    };
    const docs = Array.from({ length: 3000 }, (_, index) => `docs/${index}.md`);

    expect(
      evaluatePushTrigger(workflow, pushEvent(), [
        ...docs,
        'src/outside-limit.ts',
      ])
    ).toMatchObject({ matches: false, needsChangedPaths: false });
    expect(
      evaluatePushTrigger(workflow, pushEvent(), [
        'src/inside-limit.ts',
        ...docs,
      ])
    ).toMatchObject({ matches: true, needsChangedPaths: false });
  });

  it('treats an empty paths include list as matching no changed paths', () => {
    const workflow: GitHubWorkflow = {
      on: { push: { paths: [] } },
      jobs: { build: { 'runs-on': 'ubuntu-latest', steps: [] } },
    };

    expect(
      evaluatePushTrigger(workflow, pushEvent(), ['src/index.ts'])
    ).toEqual({
      matches: false,
      needsChangedPaths: false,
      reason: 'No changed path matched the workflow push filters.',
    });
  });

  it('runs conservatively when branch and tag ignore filters are indeterminate', () => {
    const oversized = 'a'.repeat(4097);
    const branchWorkflow: GitHubWorkflow = {
      on: { push: { 'branches-ignore': [oversized] } },
      jobs: { build: { 'runs-on': 'ubuntu-latest', steps: [] } },
    };
    const tagWorkflow: GitHubWorkflow = {
      on: { push: { 'tags-ignore': [oversized] } },
      jobs: { build: { 'runs-on': 'ubuntu-latest', steps: [] } },
    };

    expect(evaluatePushTrigger(branchWorkflow, pushEvent())).toMatchObject({
      matches: true,
      warning: expect.stringContaining('running conservatively'),
    });
    expect(
      evaluatePushTrigger(tagWorkflow, {
        ...pushEvent(),
        trigger: 'tag',
        ref: 'refs/tags/v1',
        tag: 'v1',
        branch: undefined,
      })
    ).toMatchObject({
      matches: true,
      warning: expect.stringContaining('running conservatively'),
    });
  });

  it('reports conservative path-filter matching', () => {
    const workflow: GitHubWorkflow = {
      on: { push: { paths: ['a'.repeat(4097)] } },
      jobs: { build: { 'runs-on': 'ubuntu-latest', steps: [] } },
    };

    expect(
      evaluatePushTrigger(workflow, pushEvent(), ['src/index.ts'])
    ).toMatchObject({
      matches: true,
      needsChangedPaths: false,
      warning: expect.stringContaining('path filters'),
    });
  });
});

function pushEvent(): CiParams<CloudflareArtifacts> {
  return {
    provider: 'cloudflare-artifacts',
    providerData: { namespace: 'acme' },
    event: { type: 'push' },
    owner: 'acme',
    repo: 'widgets',
    sha: 'after-sha',
    trigger: 'push',
    ref: 'refs/heads/main',
    branch: 'main',
    beforeSha: 'before-sha',
  };
}
