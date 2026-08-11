import { Buffer } from 'node:buffer';
import type {
  CiParams,
  CiRunnerResult,
  CloudflareArtifacts,
} from '@cloudflare/ci';
import type { RunnerOptions } from '@cloudflare/ci/worker';
import { describe, expect, it } from 'vitest';
import { findChangedPaths, readPushedCommitRange } from './changed-paths';

const RESULT_MARKER = '__ACTIONS_COMPAT_CHANGED_PATHS_V1__';

describe('findChangedPaths', () => {
  it('returns a conservative error when the changed-path runner rejects', async () => {
    const parent = {
      runner: async () => {
        throw new Error('provider detail');
      },
    } as unknown as CiRunnerResult;

    await expect(findChangedPaths(parent, pushEvent())).resolves.toEqual({
      paths: null,
      error:
        'The changed-path runner failed before a bounded diff was available.',
    });
  });

  it('returns a conservative error when changed-path logs reject', async () => {
    const parent = {
      runner: async () =>
        ({
          logs: {
            stdout: new ReadableStream({
              start(controller) {
                controller.error(new Error('stream detail'));
              },
            }),
            stderr: '',
          },
        }) as unknown as CiRunnerResult,
    } as unknown as CiRunnerResult;

    await expect(findChangedPaths(parent, pushEvent())).resolves.toEqual({
      paths: null,
      error:
        'The changed-path runner failed before a bounded diff was available.',
    });
  });
  it('retains and parses a changed-path payload larger than the step log limit', async () => {
    const longPath = `${'nested/'.repeat(130_000)}file.txt`;
    const payload = Buffer.from(`${longPath}\0`).toString('base64');
    const harness = createRunnerHarness(
      `${'discarded-log\n'.repeat(10_000)}${RESULT_MARKER}ok:${payload}\n`
    );

    await expect(
      findChangedPaths(harness.parent, pushEvent())
    ).resolves.toEqual({ paths: [longPath] });
  });

  it('returns an explicit conservative error for oversized results', async () => {
    const harness = createRunnerHarness(`${RESULT_MARKER}too-large:\n`);

    await expect(
      findChangedPaths(harness.parent, pushEvent(), 86_400)
    ).resolves.toEqual({
      paths: null,
      error: 'The changed-path runner result exceeded the 1 MiB payload limit.',
    });
    expect(harness.calls[0]?.config).toEqual({
      retries: { limit: 0, delay: 1 },
      snapshotRetentionSeconds: 86_400,
    });
    expect(harness.calls[0]?.command).toContain(
      `if [ "$ac_size" -gt ${1024 * 1024} ]`
    );
    expect(harness.calls[0]?.command).toContain(`${RESULT_MARKER}too-large:`);
    expect(harness.calls[0]?.command).toContain(
      'git -C "$ac_dir" diff --no-renames --name-only -z'
    );
  });

  it('uses the oldest pushed commit parent for new-branch diffs', async () => {
    const harness = createRunnerHarness(
      `${RESULT_MARKER}ok:${Buffer.from('docs/readme.md\0').toString('base64')}\n`
    );
    const range = readPushedCommitRange({
      commits: [
        { id: 'oldest-sha', parents: ['base-sha'] },
        { id: 'after-sha', parents: ['oldest-sha'] },
      ],
      totalCommitsCount: 2,
      commitsTruncated: false,
    });

    await expect(
      findChangedPaths(harness.parent, pushEvent(ZERO_SHA), 3600, range)
    ).resolves.toEqual({ paths: ['docs/readme.md'] });
    expect(harness.calls[0]?.env).toMatchObject({
      ACTIONS_COMPAT_OLDEST_PUSHED_SHA: 'oldest-sha',
      ACTIONS_COMPAT_NEW_BRANCH_BASE_SHA: 'base-sha',
      ACTIONS_COMPAT_NEW_BRANCH_ROOT: '0',
    });
    expect(harness.calls[0]?.command).toContain(
      'diff --no-renames --name-only -z "$ac_base" "$ACTIONS_COMPAT_AFTER_SHA"'
    );
  });

  it('runs conservatively when a new-branch commit range is unavailable', async () => {
    const harness = createRunnerHarness('');

    await expect(
      findChangedPaths(harness.parent, pushEvent(ZERO_SHA))
    ).resolves.toEqual({
      paths: null,
      error:
        'The new-branch push did not include a complete non-empty commit range.',
    });
    expect(harness.calls).toHaveLength(0);
  });

  it('rejects truncated or count-mismatched pushed commit metadata', () => {
    expect(
      readPushedCommitRange({
        commits: [{ id: 'after-sha', parents: ['base-sha'] }],
        totalCommitsCount: 2,
        commitsTruncated: true,
      })
    ).toEqual({
      commits: [{ id: 'after-sha', parents: ['base-sha'] }],
      totalCount: 2,
      truncated: true,
    });
  });
});

const ZERO_SHA = '0000000000000000000000000000000000000000';

function createRunnerHarness(stdout: string): {
  parent: CiRunnerResult;
  calls: RunnerOptions[];
} {
  const calls: RunnerOptions[] = [];
  const child: CiRunnerResult = {
    exitCode: 0,
    logs: { stdout, stderr: '' },
    snapshot: { id: 'changed-paths', dir: '/workspace' },
    runner: async () => child,
  };
  const parent: CiRunnerResult = {
    exitCode: 0,
    logs: { stdout: '', stderr: '' },
    snapshot: { id: 'loaded', dir: '/workspace' },
    runner: async (options) => {
      calls.push(options);
      return child;
    },
  };
  return { parent, calls };
}

function pushEvent(beforeSha = 'before-sha'): CiParams<CloudflareArtifacts> {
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
    beforeSha,
  };
}
