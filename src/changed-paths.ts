import type { CiParams, CloudflareArtifacts } from '@cloudflare/ci';
import { materializedLogBytes, type ReserveRunnerOutput } from './budgets';
import { materializeRunnerLogs } from './logs';
import type { CiRunnerParent } from './runner-parent';

const CHANGED_PATHS_MARKER = '__ACTIONS_COMPAT_CHANGED_PATHS_V1__';
const MAX_CHANGED_PATH_PAYLOAD_BYTES = 1024 * 1024;
export const CHANGED_PATH_RESULT_LOG_BYTES =
  Math.ceil(MAX_CHANGED_PATH_PAYLOAD_BYTES / 3) * 4 + 1024;
export const CHANGED_PATH_RUNNER_OUTPUT_BYTES =
  2 * CHANGED_PATH_RESULT_LOG_BYTES;
const ZERO_SHA = /^0+$/;

export type ChangedPathsResult = {
  paths: string[] | null;
  error?: string;
};

export type PushedCommitRange = {
  commits: Array<{ id: string; parents?: string[] }>;
  totalCount: number;
  truncated: boolean;
};

export function readPushedCommitRange(
  value: unknown
): PushedCommitRange | undefined {
  if (!isRecord(value) || !Array.isArray(value.commits)) {
    return undefined;
  }
  const commits: PushedCommitRange['commits'] = [];
  for (const entry of value.commits) {
    if (!isRecord(entry) || typeof entry.id !== 'string') {
      return undefined;
    }
    const parents = Array.isArray(entry.parents)
      ? entry.parents.filter(
          (parent): parent is string => typeof parent === 'string'
        )
      : undefined;
    if (
      Array.isArray(entry.parents) &&
      parents?.length !== entry.parents.length
    ) {
      return undefined;
    }
    commits.push({ id: entry.id, ...(parents ? { parents } : {}) });
  }
  const totalCount =
    typeof value.totalCommitsCount === 'number' &&
    Number.isSafeInteger(value.totalCommitsCount) &&
    value.totalCommitsCount >= 0
      ? value.totalCommitsCount
      : commits.length;
  return {
    commits,
    totalCount,
    truncated: value.commitsTruncated === true,
  };
}

export async function findChangedPaths(
  parent: CiRunnerParent,
  event: Readonly<CiParams<CloudflareArtifacts>>,
  snapshotRetentionSeconds?: number,
  pushedCommitRange?: Readonly<PushedCommitRange>,
  reserveRunnerOutput?: ReserveRunnerOutput
): Promise<ChangedPathsResult> {
  if (!event.beforeSha) {
    return {
      paths: null,
      error: 'The push event did not include a before SHA.',
    };
  }
  const newBranch = isNewBranchPush(event.beforeSha);
  if (
    newBranch &&
    (!pushedCommitRange ||
      pushedCommitRange.truncated ||
      pushedCommitRange.totalCount !== pushedCommitRange.commits.length ||
      pushedCommitRange.commits.length === 0)
  ) {
    return {
      paths: null,
      error:
        'The new-branch push did not include a complete non-empty commit range.',
    };
  }
  const oldestCommit = newBranch ? pushedCommitRange!.commits[0]! : undefined;
  const oldestParent = oldestCommit?.parents?.[0];
  const oldestIsRoot = oldestCommit?.parents?.length === 0;
  const reservation = await reserveRunnerOutput?.(
    CHANGED_PATH_RUNNER_OUTPUT_BYTES
  );
  try {
    const runner = await parent.runner({
      name: 'actions-compat:changed-paths',
      command: changedPathsCommand(),
      env: {
        ACTIONS_COMPAT_AFTER_SHA: event.sha,
        ACTIONS_COMPAT_BEFORE_SHA: event.beforeSha,
        ACTIONS_COMPAT_OLDEST_PUSHED_SHA: oldestCommit?.id ?? '',
        ACTIONS_COMPAT_NEW_BRANCH_BASE_SHA: oldestParent ?? '',
        ACTIONS_COMPAT_NEW_BRANCH_ROOT: oldestIsRoot ? '1' : '0',
      },
      sourceControlCredentials: true,
      config: {
        retries: { limit: 0, delay: 1 },
        ...(snapshotRetentionSeconds === undefined
          ? {}
          : { snapshotRetentionSeconds }),
      },
    });
    const logs = await materializeRunnerLogs(
      runner.logs,
      CHANGED_PATH_RESULT_LOG_BYTES
    );
    reservation?.release(
      logs.stdoutTruncated || logs.stderrTruncated
        ? CHANGED_PATH_RUNNER_OUTPUT_BYTES
        : materializedLogBytes(logs)
    );
    return parseChangedPaths(logs.stdout);
  } catch {
    reservation?.release(CHANGED_PATH_RUNNER_OUTPUT_BYTES);
    return {
      paths: null,
      error:
        'The changed-path runner failed before a bounded diff was available.',
    };
  }
}

function changedPathsCommand(): string {
  return `
set +e
ac_dir=/tmp/actions-compat-diff
rm -rf "$ac_dir"
mkdir -p "$ac_dir"
git -C "$ac_dir" init -q
git -C "$ac_dir" remote add origin "$ARTIFACTS_REMOTE"
ac_header="Authorization: Bearer $ARTIFACTS_TOKEN"
ac_header_key="http.$ARTIFACTS_REMOTE.extraHeader"
git -c "$ac_header_key=$ac_header" -C "$ac_dir" fetch -q --no-tags --depth=1 origin "$ACTIONS_COMPAT_AFTER_SHA" 2> "$ac_dir/error"
ac_status=$?
if [ "$ac_status" -eq 0 ]; then
  if printf '%s' "$ACTIONS_COMPAT_BEFORE_SHA" | grep -Eq '^0+$'; then
    if [ -n "$ACTIONS_COMPAT_NEW_BRANCH_BASE_SHA" ]; then
      git -c "$ac_header_key=$ac_header" -C "$ac_dir" fetch -q --no-tags --depth=1 origin "$ACTIONS_COMPAT_NEW_BRANCH_BASE_SHA" 2>> "$ac_dir/error"
      ac_status=$?
    elif [ "$ACTIONS_COMPAT_NEW_BRANCH_ROOT" != 1 ]; then
      git -c "$ac_header_key=$ac_header" -C "$ac_dir" fetch -q --no-tags --depth=2 origin "$ACTIONS_COMPAT_OLDEST_PUSHED_SHA" 2>> "$ac_dir/error"
      ac_status=$?
    fi
  else
    git -c "$ac_header_key=$ac_header" -C "$ac_dir" fetch -q --no-tags --depth=1 origin "$ACTIONS_COMPAT_BEFORE_SHA" 2>> "$ac_dir/error"
    ac_status=$?
  fi
fi
if [ "$ac_status" -eq 0 ]; then
  if printf '%s' "$ACTIONS_COMPAT_BEFORE_SHA" | grep -Eq '^0+$'; then
    ac_base="$ACTIONS_COMPAT_NEW_BRANCH_BASE_SHA"
    if [ -z "$ac_base" ] && [ "$ACTIONS_COMPAT_NEW_BRANCH_ROOT" != 1 ]; then
      ac_base=$(git -C "$ac_dir" rev-parse --verify "$ACTIONS_COMPAT_OLDEST_PUSHED_SHA^" 2>> "$ac_dir/error")
      ac_status=$?
    fi
    if [ "$ac_status" -eq 0 ] && [ -n "$ac_base" ]; then
      git -C "$ac_dir" diff --no-renames --name-only -z "$ac_base" "$ACTIONS_COMPAT_AFTER_SHA" > "$ac_dir/paths" 2>> "$ac_dir/error"
      ac_status=$?
    elif [ "$ac_status" -eq 0 ] && [ "$ACTIONS_COMPAT_NEW_BRANCH_ROOT" = 1 ]; then
      git -C "$ac_dir" ls-tree -rz --name-only "$ACTIONS_COMPAT_AFTER_SHA" > "$ac_dir/paths" 2>> "$ac_dir/error"
      ac_status=$?
    fi
  else
    git -C "$ac_dir" diff --no-renames --name-only -z "$ACTIONS_COMPAT_BEFORE_SHA" "$ACTIONS_COMPAT_AFTER_SHA" > "$ac_dir/paths" 2>> "$ac_dir/error"
    ac_status=$?
  fi
fi
if [ "$ac_status" -eq 0 ]; then
  ac_result=ok
  ac_payload="$ac_dir/paths"
else
  ac_result=error
  ac_payload="$ac_dir/error"
fi
ac_size=$(wc -c < "$ac_payload" | tr -d ' ')
if [ "$ac_size" -gt ${MAX_CHANGED_PATH_PAYLOAD_BYTES} ]; then
  printf '${CHANGED_PATHS_MARKER}too-large:'
else
  printf '${CHANGED_PATHS_MARKER}%s:' "$ac_result"
  base64 < "$ac_payload" | tr -d '\\n'
fi
printf '\\n'
exit 0
`.trim();
}

function parseChangedPaths(stdout: string): ChangedPathsResult {
  const offset = stdout.lastIndexOf(CHANGED_PATHS_MARKER);
  if (offset < 0) {
    return {
      paths: null,
      error: 'The changed-path runner returned no result.',
    };
  }
  const line = stdout
    .slice(offset + CHANGED_PATHS_MARKER.length)
    .split(/\r?\n/, 1)[0];
  const separator = line?.indexOf(':') ?? -1;
  if (separator < 0) {
    return {
      paths: null,
      error: 'The changed-path runner returned a malformed result.',
    };
  }
  const status = line?.slice(0, separator);
  const encoded = line?.slice(separator + 1) ?? '';
  if (status === 'too-large') {
    return {
      paths: null,
      error: 'The changed-path runner result exceeded the 1 MiB payload limit.',
    };
  }
  if (status !== 'ok' && status !== 'error') {
    return {
      paths: null,
      error: 'The changed-path runner returned an unknown status.',
    };
  }
  let decoded: Uint8Array;
  try {
    decoded = base64ToBytes(encoded);
  } catch {
    return {
      paths: null,
      error: 'The changed-path runner returned invalid base64.',
    };
  }
  if (status === 'error') {
    return {
      paths: null,
      error: new TextDecoder().decode(decoded).trim() || 'Git diff failed.',
    };
  }
  return {
    paths: splitNullTerminated(decoded),
  };
}

function splitNullTerminated(value: Uint8Array): string[] {
  const paths: string[] = [];
  let start = 0;
  for (let index = 0; index < value.byteLength; index += 1) {
    if (value[index] === 0) {
      paths.push(new TextDecoder().decode(value.slice(start, index)));
      start = index + 1;
    }
  }
  if (start < value.byteLength) {
    paths.push(new TextDecoder().decode(value.slice(start)));
  }
  return paths.filter(Boolean);
}

function base64ToBytes(value: string): Uint8Array {
  if (!value) {
    return new Uint8Array();
  }
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function isNewBranchPush(beforeSha: string): boolean {
  return ZERO_SHA.test(beforeSha);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
