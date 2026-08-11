import type { CiContext, CiRunnerResult } from '@cloudflare/ci';
import { GitHubWorkflowValidationError } from './errors';
import { materializeRunnerLogs } from './logs';
import { MAX_WORKFLOW_SOURCE_BYTES, parseGitHubAction } from './parse';
import type { ParsedGitHubAction } from './types';

const LOAD_MARKER = '__ACTIONS_COMPAT_WORKFLOW_V1__';

export type LoadedGitHubAction = ParsedGitHubAction & {
  source: string;
  runner: CiRunnerResult;
};

export async function loadGitHubAction(
  ci: CiContext,
  path: string,
  maxLogBytes: number,
  snapshotRetentionSeconds?: number
): Promise<LoadedGitHubAction> {
  validateWorkflowPath(path);
  const runner = await ci.runner({
    name: `actions-compat:load:${stableName(path)}`,
    command: loadCommand(),
    env: { ACTIONS_COMPAT_WORKFLOW_PATH: path },
    config: noRetryConfig(snapshotRetentionSeconds),
  });
  const logs = await materializeRunnerLogs(
    runner.logs,
    Math.max(maxLogBytes, Math.ceil((MAX_WORKFLOW_SOURCE_BYTES * 4) / 3) + 4096)
  );
  const source = parseLoadedSource(logs.stdout, path);
  return { ...parseGitHubAction(source, path), source, runner };
}

export function validateWorkflowPath(path: string): void {
  if (!path || path.includes('\0') || path.startsWith('/')) {
    throw new TypeError('Workflow path must be a relative .yml or .yaml path');
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '..')) {
    throw new TypeError('Workflow path must stay inside the repository');
  }
  if (!/\.ya?ml$/i.test(path)) {
    throw new TypeError('Workflow path must end in .yml or .yaml');
  }
}

function loadCommand(): string {
  return `
set +e
ac_path="$ACTIONS_COMPAT_WORKFLOW_PATH"
if [ ! -f "$ac_path" ]; then
  printf '${LOAD_MARKER}missing:\n'
elif [ "$(wc -c < "$ac_path")" -gt ${MAX_WORKFLOW_SOURCE_BYTES} ]; then
  printf '${LOAD_MARKER}too-large:\n'
else
  printf '${LOAD_MARKER}ok:'
  base64 < "$ac_path" | tr -d '\\n'
  printf '\\n'
fi
exit 0
`.trim();
}

function parseLoadedSource(stdout: string, path: string): string {
  const offset = stdout.lastIndexOf(LOAD_MARKER);
  if (offset < 0) {
    throw new GitHubWorkflowValidationError(path, [
      { message: 'Workflow loader returned no result' },
    ]);
  }
  const line = stdout.slice(offset + LOAD_MARKER.length).split(/\r?\n/, 1)[0];
  const separator = line?.indexOf(':') ?? -1;
  const status = separator < 0 ? line : line?.slice(0, separator);
  const encoded = separator < 0 ? '' : (line?.slice(separator + 1) ?? '');
  if (status === 'missing') {
    throw new GitHubWorkflowValidationError(path, [
      { message: 'Workflow file does not exist in the pushed commit' },
    ]);
  }
  if (status === 'too-large') {
    throw new GitHubWorkflowValidationError(path, [
      {
        message: `Workflow exceeds the ${MAX_WORKFLOW_SOURCE_BYTES}-byte limit`,
      },
    ]);
  }
  if (status !== 'ok' || !encoded) {
    throw new GitHubWorkflowValidationError(path, [
      { message: 'Workflow loader returned a malformed result' },
    ]);
  }
  try {
    return new TextDecoder().decode(base64ToBytes(encoded));
  } catch {
    throw new GitHubWorkflowValidationError(path, [
      { message: 'Workflow loader returned invalid base64' },
    ]);
  }
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function stableName(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60);
}

function noRetryConfig(snapshotRetentionSeconds: number | undefined) {
  return {
    retries: { limit: 0, delay: 1 },
    ...(snapshotRetentionSeconds === undefined
      ? {}
      : { snapshotRetentionSeconds }),
  };
}
