import { Buffer } from 'node:buffer';
import type { CiContext, CiRunnerResult } from '@cloudflare/ci';
import type { RunnerOptions } from '@cloudflare/ci/worker';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadGitHubAction } from './load';

const parseWorkflow = vi.hoisted(() =>
  vi.fn<(...arguments_: unknown[]) => unknown>()
);

vi.mock('@actions/workflow-parser', () => ({
  NoOperationTraceWriter: vi.fn<() => void>(),
  parseWorkflow,
}));

const LOAD_MARKER = '__ACTIONS_COMPAT_WORKFLOW_V1__';

beforeEach(() => {
  parseWorkflow.mockReset().mockReturnValue({
    context: { errors: { getErrors: () => [] } },
    value: {},
  });
});

describe('loadGitHubAction', () => {
  it('loads independently of the public log limit and applies snapshot retention', async () => {
    const source = [
      'name: Loaded',
      'on: push',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: echo ok',
      '',
    ].join('\n');
    const encoded = Buffer.from(source).toString('base64');
    const calls: RunnerOptions[] = [];
    const child: CiRunnerResult = {
      exitCode: 0,
      logs: {
        stdout: `${'discarded\n'.repeat(10_000)}${LOAD_MARKER}ok:${encoded}\n`,
        stderr: '',
      },
      snapshot: { id: 'loaded', dir: '/workspace' },
      runner: async () => child,
    };
    const ci: CiContext = {
      runner: async (options) => {
        calls.push(options);
        return child;
      },
    };

    const loaded = await loadGitHubAction(
      ci,
      '.github/workflows/ci.yml',
      1024,
      86_400
    );

    expect(loaded.source).toBe(source);
    expect(loaded.workflow.name).toBe('Loaded');
    expect(calls[0]?.config).toEqual({
      retries: { limit: 0, delay: 1 },
      snapshotRetentionSeconds: 86_400,
    });
  });
});
