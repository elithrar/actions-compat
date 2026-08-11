const RESULT_MARKER = '__ACTIONS_COMPAT_RESULT_V1__';
const DEFAULT_CAPTURE_BYTES = 64 * 1024;
export const STEP_SUMMARY_LIMIT_BYTES = 1024 * 1024;
export const MAX_STEP_LOG_BYTES = 1024 * 1024;
const STEP_PAYLOAD_CHUNK_BYTES = 32 * 1024;
// Leave headroom below Linux's common 2 MiB ARG_MAX for the inherited runner
// environment while still accepting a loader-sized command plus wrapper data.
export const MAX_STEP_TRANSPORT_BYTES = 1536 * 1024;

export type StepCommandResult = {
  exitCode: number;
  stdout: string;
  outputs: Record<string, string>;
  environment: Record<string, string>;
  state: Record<string, string>;
  paths: string[];
  summary: string;
  truncatedFiles: string[];
  truncatedLogs: string[];
  registeredMasks: boolean;
};

export type StepScriptOptions = {
  script: string;
  shell?: string;
  cwd?: string;
  captureBytes?: number;
  maxLogBytes?: number;
  trustedAdapter?: boolean;
  controlPayloads?: {
    childEnvironment: string;
    pathEntries: string;
    eventJson: string;
    secretMap?: string;
  };
};

export type StepRunnerTransport = {
  command: string;
  environment: Record<string, string>;
  wrapper: string;
};

export function stepResultEnvelopeReserve(captureBytes: number): number {
  if (!Number.isSafeInteger(captureBytes) || captureBytes <= 0) {
    throw new RangeError('captureBytes must be a positive integer');
  }
  const overflowBytes = [
    'GITHUB_OUTPUT\n',
    'GITHUB_ENV\n',
    'GITHUB_STATE\n',
    'GITHUB_PATH\n',
    'GITHUB_STEP_SUMMARY\n',
  ].join('').length;
  const logOverflowBytes = ['STDOUT\n', 'STDERR\n', 'MASKS\n'].join('').length;
  return (
    RESULT_MARKER.length +
    64 +
    4 * base64Length(captureBytes) +
    base64Length(STEP_SUMMARY_LIMIT_BYTES) +
    base64Length(overflowBytes) +
    base64Length(logOverflowBytes) +
    2
  );
}

export function stepRunnerOutputReserve(
  maxLogBytes: number,
  captureBytes: number
): number {
  if (!Number.isSafeInteger(maxLogBytes) || maxLogBytes <= 0) {
    throw new RangeError('maxLogBytes must be a positive integer');
  }
  return 2 * maxLogBytes + stepResultEnvelopeReserve(captureBytes) + 128 * 1024;
}

export function createStepRunnerTransport({
  script,
  shell = '',
  cwd = '.',
  captureBytes = DEFAULT_CAPTURE_BYTES,
  maxLogBytes = MAX_STEP_LOG_BYTES,
  trustedAdapter = false,
  controlPayloads,
}: StepScriptOptions): StepRunnerTransport {
  const wrapper = createStepWrapper({
    captureBytes,
    maxLogBytes,
    trustedAdapter,
  });
  const encodedWrapper = encodeBase64(wrapper);
  const environment = {
    ...chunkEnvironment('ACTIONS_COMPAT_COMMAND', script),
    ...chunkEnvironment('ACTIONS_COMPAT_SHELL', shell),
    ...chunkEnvironment('ACTIONS_COMPAT_CWD', cwd),
    ...(controlPayloads
      ? {
          ...chunkEnvironment(
            'ACTIONS_COMPAT_CHILD_ENV',
            controlPayloads.childEnvironment
          ),
          ...chunkEnvironment(
            'ACTIONS_COMPAT_PATH_ENTRIES',
            controlPayloads.pathEntries
          ),
          ...chunkEnvironment(
            'ACTIONS_COMPAT_EVENT_JSON',
            controlPayloads.eventJson
          ),
          ...(controlPayloads.secretMap
            ? chunkEnvironment(
                'ACTIONS_COMPAT_SECRET_MAP',
                controlPayloads.secretMap
              )
            : {}),
        }
      : {}),
  };
  const command = `
set -e
umask 077
ac_wrapper="$(mktemp /tmp/actions-compat-wrapper.XXXXXX)"
trap 'rm -f "$ac_wrapper"' EXIT
printf '%s' '${encodedWrapper}' | base64 -d > "$ac_wrapper"
chmod 700 "$ac_wrapper"
bash "$ac_wrapper"
`.trim();
  const transportBytes =
    utf8Length(command) +
    Object.entries(environment).reduce(
      (total, [name, value]) =>
        total + utf8Length(name) + utf8Length(value) + 2,
      0
    );
  if (transportBytes > MAX_STEP_TRANSPORT_BYTES) {
    throw new RangeError(
      `Step command transport exceeds the ${MAX_STEP_TRANSPORT_BYTES}-byte safety limit`
    );
  }
  return { command, environment, wrapper };
}

export function runtimeStatePrelude(): string {
  return String.raw`
ac_workspace="$(realpath -e /workspace)" || {
  printf 'Could not resolve /workspace.\n' >&2
  exit 2
}
ac_requested_state_dir="\${ACTIONS_COMPAT_STATE_DIR-}"
ac_state_parent="\${ac_requested_state_dir%/*}"
ac_state_name="\${ac_requested_state_dir##*/}"
if [ "$ac_state_parent" != "$ac_workspace" ]; then
  printf 'Invalid actions-compat state directory.\n' >&2
  exit 2
fi
case "$ac_state_name" in
  .actions-compat-*) ;;
  *) printf 'Invalid actions-compat state directory.\n' >&2; exit 2 ;;
esac
case "$ac_state_name" in
  *[!A-Za-z0-9._-]*) printf 'Invalid actions-compat state directory.\n' >&2; exit 2 ;;
esac
if [ -L "$ac_requested_state_dir" ] || { [ -e "$ac_requested_state_dir" ] && [ ! -d "$ac_requested_state_dir" ]; }; then
  printf 'Invalid actions-compat state directory.\n' >&2
  exit 2
fi
mkdir -p -- "$ac_requested_state_dir" || exit 2
chmod 700 -- "$ac_requested_state_dir" || exit 2
ac_state_dir="$(realpath -e -- "$ac_requested_state_dir")" || exit 2
if [ "$ac_state_dir" != "$ac_requested_state_dir" ]; then
  printf 'Invalid actions-compat state directory.\n' >&2
  exit 2
fi
export ACTIONS_COMPAT_STATE_DIR="$ac_state_dir"
ac_tools_dir="$ac_state_dir/tools"
if [ -L "$ac_tools_dir" ]; then
  printf 'Invalid actions-compat tool directory.\n' >&2
  exit 2
fi
mkdir -p "$ac_tools_dir" || exit 2
chmod 700 "$ac_tools_dir" || exit 2
if [ "$(realpath -e -- "$ac_tools_dir")" != "$ac_tools_dir" ]; then
  printf 'Invalid actions-compat tool directory.\n' >&2
  exit 2
fi
ac_roots_dir="$ac_state_dir/roots"
if [ -L "$ac_roots_dir" ]; then
  printf 'Invalid actions-compat Git state directory.\n' >&2
  exit 2
fi
mkdir -p "$ac_roots_dir" || exit 2
chmod 700 "$ac_roots_dir" || exit 2
if [ "$(realpath -e -- "$ac_roots_dir")" != "$ac_roots_dir" ]; then
  printf 'Invalid actions-compat Git state directory.\n' >&2
  exit 2
fi
ac_roots_file="$ac_state_dir/git-roots"
if [ -L "$ac_roots_file" ] || { [ -e "$ac_roots_file" ] && [ ! -f "$ac_roots_file" ]; }; then
  printf 'Invalid actions-compat Git root registry.\n' >&2
  exit 2
fi
if [ ! -e "$ac_roots_file" ]; then
  (umask 077 && : > "$ac_roots_file") || exit 2
fi
if [ "$(stat -c %h "$ac_roots_file")" -ne 1 ] || [ "$(wc -c < "$ac_roots_file")" -gt 65536 ]; then
  printf 'Invalid actions-compat Git root registry.\n' >&2
  exit 2
fi
chmod 600 "$ac_roots_file"
`
    .replaceAll('\\${', '${')
    .trim();
}

const SAFE_GIT_FUNCTIONS = String.raw`
ac_git_base() {
  env -i \
    HOME=/tmp/actions-compat-git-home \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    GIT_ATTR_NOSYSTEM=1 \
    GIT_CONFIG_GLOBAL=/dev/null \
    GIT_CONFIG_NOSYSTEM=1 \
    GIT_CONFIG_SYSTEM=/dev/null \
    GIT_PAGER=cat \
    GIT_TERMINAL_PROMPT=0 \
    PAGER=cat \
    git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c core.attributesFile=/dev/null "$@"
}
ac_valid_git_root() {
  ac_validated_root="$(realpath -e -- "$1" 2>/dev/null)" || return 1
  case "$ac_validated_root" in
    "$ac_workspace"|"$ac_workspace"/*) ;;
    *) return 1 ;;
  esac
  case "$ac_validated_root" in
    "$ac_state_dir"|"$ac_state_dir"/*) return 1 ;;
  esac
  ac_top_level="$(ac_git_base -C "$ac_validated_root" rev-parse --show-toplevel 2>/dev/null)" || return 1
  ac_top_level="$(realpath -e -- "$ac_top_level" 2>/dev/null)" || return 1
  if [ "$ac_top_level" != "$ac_validated_root" ]; then return 1; fi
  ac_git_dir_path="$(ac_git_base -C "$ac_validated_root" rev-parse --git-dir 2>/dev/null)" || return 1
  case "$ac_git_dir_path" in
    /*) ;;
    *) ac_git_dir_path="$ac_validated_root/$ac_git_dir_path" ;;
  esac
  ac_git_dir_path="$(realpath -e -- "$ac_git_dir_path" 2>/dev/null)" || return 1
  case "$ac_git_dir_path" in
    "$ac_workspace"/*) ;;
    *) return 1 ;;
  esac
}
ac_prepare_git() {
  ac_git_config_args=(
    -c core.fsmonitor=false
    -c core.hooksPath=/dev/null
    -c core.attributesFile=/dev/null
    -c core.worktree="$ac_git_root"
    -c core.alternateRefsCommand=
  )
  while IFS= read -r -d '' ac_filter_key; do
    case "$ac_filter_key" in
      filter.*.clean|filter.*.smudge) ac_git_config_args+=(-c "$ac_filter_key=cat") ;;
      filter.*.process) ac_git_config_args+=(-c "$ac_filter_key=") ;;
      filter.*.required) ac_git_config_args+=(-c "$ac_filter_key=false") ;;
    esac
  done < <(
    ac_git_base -C "$ac_git_root" config --null --name-only --get-regexp \
      '^filter\..*\.(clean|smudge|process|required)$' 2>/dev/null || true
  )
}
ac_git() {
  env -i \
    HOME=/tmp/actions-compat-git-home \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    GIT_ATTR_NOSYSTEM=1 \
    GIT_CONFIG_GLOBAL=/dev/null \
    GIT_CONFIG_NOSYSTEM=1 \
    GIT_CONFIG_SYSTEM=/dev/null \
    GIT_PAGER=cat \
    GIT_TERMINAL_PROMPT=0 \
    PAGER=cat \
    git "\${ac_git_config_args[@]}" "$@"
}
ac_register_git_root() {
  ac_candidate_root="$(realpath -e -- "$1" 2>/dev/null)" || return 0
  if ! ac_valid_git_root "$ac_candidate_root"; then return 0; fi
  ac_root_seen=0
  while IFS= read -r -d '' ac_existing_root; do
    if [ "$ac_existing_root" = "$ac_candidate_root" ]; then ac_root_seen=1; fi
  done < "$ac_roots_file"
  if [ "$ac_root_seen" -eq 0 ]; then
    printf '%s\0' "$ac_candidate_root" >> "$ac_roots_file"
    sort -zu "$ac_roots_file" -o "$ac_roots_file"
  fi
}
`.replaceAll('\\${', '${');

export function workspaceRestoreScript(): string {
  return String.raw`
${SAFE_GIT_FUNCTIONS}
ac_workspace_restore_failed=0
ac_register_git_root "$ac_workspace"
while IFS= read -r -d '' ac_git_root; do
  ac_canonical_root="$(realpath -e -- "$ac_git_root" 2>/dev/null)" || continue
  if [ "$ac_canonical_root" != "$ac_git_root" ]; then continue; fi
  case "$ac_git_root" in
    "$ac_workspace"|"$ac_workspace"/*) ;;
    *) continue ;;
  esac
  case "$ac_git_root" in
    "$ac_state_dir"|"$ac_state_dir"/*) continue ;;
  esac
  if ! ac_valid_git_root "$ac_git_root"; then continue; fi
  ac_prepare_git
  if ! ac_git -C "$ac_git_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    continue
  fi
  ac_root_key="$(printf '%s' "$ac_git_root" | sha256sum | awk '{print $1}')"
  ac_root_state="$ac_state_dir/roots/$ac_root_key"
  ac_index_patch="$ac_root_state/index.patch"
  ac_worktree_patch="$ac_root_state/worktree.patch"
  if [ -L "$ac_root_state" ] || { [ -e "$ac_root_state" ] && [ ! -d "$ac_root_state" ]; }; then
    printf '::warning title=Workspace restore::Ignored an invalid Git state directory.\n'
    ac_workspace_restore_failed=1
    continue
  fi
  if [ -d "$ac_root_state" ] && [ "$(realpath -e -- "$ac_root_state")" != "$ac_root_state" ]; then
    printf '::warning title=Workspace restore::Ignored an invalid Git state directory.\n'
    ac_workspace_restore_failed=1
    continue
  fi
  if [ -L "$ac_index_patch" ] || [ -L "$ac_worktree_patch" ]; then
    printf '::warning title=Workspace restore::Ignored invalid Git patch state.\n'
    ac_workspace_restore_failed=1
    continue
  fi
  if ! ac_git -C "$ac_git_root" reset --hard -q HEAD; then
    printf '::warning title=Workspace restore::Could not reset a registered Git checkout.\n'
    ac_workspace_restore_failed=1
    continue
  fi
  if [ -s "$ac_index_patch" ] && ! ac_git -C "$ac_git_root" apply --index --whitespace=nowarn "$ac_index_patch"; then
    printf '::warning title=Workspace restore::Could not reapply staged changes from the previous step.\n'
    ac_workspace_restore_failed=1
  fi
  if [ -s "$ac_worktree_patch" ] && ! ac_git -C "$ac_git_root" apply --whitespace=nowarn "$ac_worktree_patch"; then
    printf '::warning title=Workspace restore::Could not reapply unstaged changes from the previous step.\n'
    ac_workspace_restore_failed=1
  fi
done < "$ac_roots_file"
`
    .replaceAll('\\${', '${')
    .trim();
}

export function workspaceSaveScript(): string {
  return String.raw`
ac_roots_snapshot="$(mktemp "$ac_state_dir/git-roots-save.XXXXXX")" || exit 2
ac_roots_bounded="$(mktemp "$ac_state_dir/git-roots-bounded.XXXXXX")" || exit 2
chmod 600 "$ac_roots_snapshot" "$ac_roots_bounded"
if [ ! -L "$ac_roots_file" ] && [ -f "$ac_roots_file" ] && [ "$(stat -c %h "$ac_roots_file")" -eq 1 ]; then
  head -c 65537 -- "$ac_roots_file" > "$ac_roots_snapshot" 2>/dev/null || true
fi
if [ "$(wc -c < "$ac_roots_snapshot")" -gt 65536 ]; then
  : > "$ac_roots_snapshot"
fi
ac_saved_root_count=0
while IFS= read -r -d '' ac_saved_root; do
  if [ "$ac_saved_root_count" -ge 256 ]; then break; fi
  printf '%s\0' "$ac_saved_root" >> "$ac_roots_bounded"
  ac_saved_root_count=$((ac_saved_root_count + 1))
done < "$ac_roots_snapshot"
printf '%s\0' "$ac_workspace" >> "$ac_roots_bounded"
sort -zu "$ac_roots_bounded" -o "$ac_roots_bounded"
while IFS= read -r -d '' ac_git_root; do
  ac_canonical_root="$(realpath -e -- "$ac_git_root" 2>/dev/null)" || continue
  if [ "$ac_canonical_root" != "$ac_git_root" ]; then continue; fi
  case "$ac_git_root" in
    "$ac_workspace"|"$ac_workspace"/*) ;;
    *) continue ;;
  esac
  case "$ac_git_root" in
    "$ac_state_dir"|"$ac_state_dir"/*) continue ;;
  esac
  if ! ac_valid_git_root "$ac_git_root"; then continue; fi
  ac_prepare_git
  if ! ac_git -C "$ac_git_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    continue
  fi
  ac_root_key="$(printf '%s' "$ac_git_root" | sha256sum | awk '{print $1}')"
  ac_root_state="$ac_state_dir/roots/$ac_root_key"
  if [ -L "$ac_root_state" ] || { [ -e "$ac_root_state" ] && [ ! -d "$ac_root_state" ]; }; then
    printf '::warning title=Workspace save::Ignored an invalid Git state directory.\n'
    continue
  fi
  mkdir -p "$ac_root_state"
  chmod 700 "$ac_root_state"
  if [ "$(realpath -e -- "$ac_root_state")" != "$ac_root_state" ]; then
    printf '::warning title=Workspace save::Ignored an invalid Git state directory.\n'
    continue
  fi
  ac_index_patch="$ac_root_state/index.patch"
  ac_worktree_patch="$ac_root_state/worktree.patch"
  if [ -L "$ac_index_patch" ] || [ -L "$ac_worktree_patch" ]; then
    printf '::warning title=Workspace save::Ignored invalid Git patch state.\n'
    continue
  fi
  ac_index_patch_tmp="$(mktemp "$ac_root_state/index.patch.XXXXXX")" || continue
  ac_worktree_patch_tmp="$(mktemp "$ac_root_state/worktree.patch.XXXXXX")" || continue
  ac_diff_pathspec=(.)
  case "$ac_state_dir" in
    "$ac_git_root"/*)
      ac_relative_state="\${ac_state_dir#"$ac_git_root"/}"
      ac_diff_pathspec+=(":(exclude)$ac_relative_state" ":(exclude)$ac_relative_state/**")
      ;;
  esac
  if ac_git -C "$ac_git_root" diff --no-ext-diff --no-textconv --binary --cached HEAD -- "\${ac_diff_pathspec[@]}" > "$ac_index_patch_tmp"; then
    mv "$ac_index_patch_tmp" "$ac_index_patch"
  else
    rm -f "$ac_index_patch_tmp"
    printf '::warning title=Workspace save::Could not preserve staged changes for a registered Git checkout.\n'
  fi
  if ac_git -C "$ac_git_root" diff --no-ext-diff --no-textconv --binary -- "\${ac_diff_pathspec[@]}" > "$ac_worktree_patch_tmp"; then
    mv "$ac_worktree_patch_tmp" "$ac_worktree_patch"
  else
    rm -f "$ac_worktree_patch_tmp"
    printf '::warning title=Workspace save::Could not preserve unstaged changes for a registered Git checkout.\n'
  fi
done < "$ac_roots_bounded"
mv -f -- "$ac_roots_bounded" "$ac_roots_file"
rm -f -- "$ac_roots_snapshot"
`
    .replaceAll('\\${', '${')
    .trim();
}

export function createStepWrapper({
  captureBytes = DEFAULT_CAPTURE_BYTES,
  maxLogBytes = MAX_STEP_LOG_BYTES,
  trustedAdapter = false,
}: Omit<StepScriptOptions, 'script' | 'shell' | 'cwd'> = {}): string {
  return `
set +e
${runtimeStatePrelude()}
ac_dir="$(mktemp -d "$ac_state_dir/command-files.XXXXXX")" || exit 2
chmod 700 "$ac_dir"
export ACTIONS_COMPAT_COMMAND_DIR="$ac_dir"
ac_script="$ac_dir/step-command"
ac_shell="$ac_dir/shell"
ac_cwd="$ac_dir/cwd"
ac_write_chunks() {
  ac_chunk_prefix="$1"
  ac_chunk_target="$2"
  ac_chunk_count_name="\${ac_chunk_prefix}_CHUNK_COUNT"
  if ! declare -p "$ac_chunk_count_name" >/dev/null 2>&1; then return 1; fi
  ac_chunk_count="\${!ac_chunk_count_name}"
  case "$ac_chunk_count" in
    ''|*[!0-9]*) return 1 ;;
  esac
  if [ "$ac_chunk_count" -lt 1 ] || [ "$ac_chunk_count" -gt 9999 ]; then return 1; fi
  : > "$ac_chunk_target"
  for ((ac_chunk_index = 0; ac_chunk_index < ac_chunk_count; ac_chunk_index++)); do
    printf -v ac_chunk_name '%s_%04d' "$ac_chunk_prefix" "$ac_chunk_index"
    if ! declare -p "$ac_chunk_name" >/dev/null 2>&1; then return 1; fi
    printf '%s' "\${!ac_chunk_name}" >> "$ac_chunk_target"
  done
}
ac_write_chunks ACTIONS_COMPAT_COMMAND "$ac_script" || exit 2
ac_write_chunks ACTIONS_COMPAT_SHELL "$ac_shell" || exit 2
ac_write_chunks ACTIONS_COMPAT_CWD "$ac_cwd" || exit 2
chmod +x "$ac_script"
export GITHUB_ENV="$ac_dir/env"
export GITHUB_OUTPUT="$ac_dir/output"
export GITHUB_PATH="$ac_dir/path"
export GITHUB_STEP_SUMMARY="$ac_dir/summary"
export GITHUB_STATE="$ac_dir/state"
: > "$GITHUB_ENV"
: > "$GITHUB_OUTPUT"
: > "$GITHUB_PATH"
: > "$GITHUB_STEP_SUMMARY"
: > "$GITHUB_STATE"
{
${workspaceRestoreScript()}
} >/dev/null 2>&1
node - "$ac_script" "$ac_shell" "$ac_cwd" <<'ACTIONS_COMPAT_NODE'
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const scriptPath = process.argv[2];
const readChunks = (prefix) => {
  const countValue = process.env[prefix + '_CHUNK_COUNT'];
  if (countValue === undefined) return undefined;
  if (!/^\\d+$/.test(countValue)) throw new Error('Invalid runner payload');
  const count = Number(countValue);
  if (!Number.isSafeInteger(count) || count < 1 || count > 9999) {
    throw new Error('Invalid runner payload');
  }
  let value = '';
  for (let index = 0; index < count; index += 1) {
    const name = prefix + '_' + String(index).padStart(4, '0');
    if (process.env[name] === undefined) throw new Error('Invalid runner payload');
    value += process.env[name];
  }
  return value;
};
const encodedSecretMap = readChunks('ACTIONS_COMPAT_SECRET_MAP');
let secretMap = {};
if (encodedSecretMap) {
  secretMap = JSON.parse(
    Buffer.from(encodedSecretMap, 'base64').toString('utf8')
  );
}
const secretValues = Object.fromEntries(
  Object.values(secretMap).map((binding) => [binding, process.env[binding] || ''])
);
// Marker expansion must remain positional and exact. Overlap unioning is only
// safe for masking; ambiguous command-file protection fails closed below.
const replaceValues = (value, replacements, maxBytes) => {
  const entries = [...new Map(
    replacements.filter(([source]) => Boolean(source))
  )].sort(([left], [right]) => right.length - left.length);
  let offset = 0;
  let result = '';
  let bytes = 0;
  const append = (part) => {
    bytes += Buffer.byteLength(part);
    if (bytes > maxBytes) return false;
    result += part;
    return true;
  };
  while (offset < value.length) {
    let match;
    let matchIndex = value.length;
    for (const entry of entries) {
      const index = value.indexOf(entry[0], offset);
      if (index >= 0 && index < matchIndex) {
        match = entry;
        matchIndex = index;
      }
    }
    if (!match) {
      if (!append(value.slice(offset))) return undefined;
      break;
    }
    if (!append(value.slice(offset, matchIndex)) || !append(match[1])) {
      return undefined;
    }
    offset = matchIndex + match[0].length;
  }
  return result;
};
const replacementRanges = function* (value, replacements) {
  const entries = [...new Map(
    replacements.filter(([source]) => Boolean(source))
  )].sort(([left], [right]) => right.length - left.length);
  let offset = 0;
  while (offset < value.length) {
    let start = value.length;
    let end = value.length;
    let replacement;
    let overlapping = false;
    for (const entry of entries) {
      const index = value.indexOf(entry[0], offset);
      if (index < 0 || index > start) continue;
      if (index < start) {
        start = index;
        end = index + entry[0].length;
        replacement = entry[1];
        overlapping = false;
      } else {
        end = Math.max(end, index + entry[0].length);
        overlapping = true;
      }
    }
    if (start === value.length) return;

    let searchOffset = start + 1;
    while (searchOffset < end) {
      let nextStart = end;
      let nextEnd = end;
      let found = false;
      for (const entry of entries) {
        const index = value.indexOf(entry[0], searchOffset);
        if (index < 0 || index >= end || index > nextStart) continue;
        found = true;
        if (index < nextStart) {
          nextStart = index;
          nextEnd = index + entry[0].length;
        } else {
          nextEnd = Math.max(nextEnd, index + entry[0].length);
        }
      }
      if (!found) break;
      overlapping = true;
      end = Math.max(end, nextEnd);
      searchOffset = nextStart + 1;
    }

    yield { start, end, replacement, overlapping };
    offset = end;
  }
};
const redactValues = (value, replacements, maxBytes) => {
  let offset = 0;
  let result = '';
  let bytes = 0;
  const append = (part) => {
    bytes += Buffer.byteLength(part);
    if (bytes > maxBytes) return false;
    result += part;
    return true;
  };
  for (const range of replacementRanges(value, replacements)) {
    if (
      !append(value.slice(offset, range.start)) ||
      !append('*'.repeat(Math.min(3, range.end - range.start)))
    ) {
      return undefined;
    }
    offset = range.end;
  }
  return append(value.slice(offset)) ? result : undefined;
};
const protectValues = (value, replacements, maxBytes) => {
  let offset = 0;
  let result = '';
  let bytes = 0;
  const append = (part) => {
    bytes += Buffer.byteLength(part);
    if (bytes > maxBytes) return false;
    result += part;
    return true;
  };
  for (const range of replacementRanges(value, replacements)) {
    // Full-secret markers cannot losslessly encode overlapping secret values.
    if (
      range.overlapping ||
      !append(value.slice(offset, range.start)) ||
      !append(range.replacement)
    ) {
      return undefined;
    }
    offset = range.end;
  }
  return append(value.slice(offset)) ? result : undefined;
};
const runnerValueLimit = 2 * 1024 * 1024;
const markerReplacements = Object.entries(secretMap).map(([marker, binding]) => [
  marker,
  secretValues[binding] || '',
]);
const replaceSecrets = (value) => {
  const result = replaceValues(value, markerReplacements, runnerValueLimit);
  if (result === undefined) {
    throw new Error('Expanded runner value exceeded the safety limit');
  }
  return result;
};
const secretReplacements = Object.entries(secretMap).map(([marker, binding]) => [
  secretValues[binding] || '',
  marker,
]);
const boundedMask = (value) => '*'.repeat(Math.min(3, value.length));
const publicSecretReplacements = secretReplacements.map(([secret]) => [
  secret,
  boundedMask(secret),
]);
const protectSecrets = (value, maxBytes) =>
  protectValues(value, secretReplacements, maxBytes);
const decodeCommandValue = (value) => value
  .replace(/%0D/gi, '\\r')
  .replace(/%0A/gi, '\\n')
  .replace(/%25/gi, '%');
const parseCommand = (line) => {
  const message = line.trimStart();
  if (!message.startsWith('::')) return undefined;
  const end = message.indexOf('::', 2);
  if (end < 0) return undefined;
  const commandInfo = message.slice(2, end);
  const space = commandInfo.indexOf(' ');
  const name = (space < 0 ? commandInfo : commandInfo.slice(0, space)).toLowerCase();
  if (!name) return undefined;
  return { name, message: decodeCommandValue(message.slice(end + 2)) };
};
const collectMasks = (values) => {
  const masks = [];
  const seen = new Set();
  let characters = 0;
  let unsafe = false;
  const add = (value) => {
    if (!value || seen.has(value)) return;
    if (masks.length >= 256 || characters + value.length > 256 * 1024) {
      unsafe = true;
      return;
    }
    seen.add(value);
    masks.push(value);
    characters += value.length;
  };
  for (const value of values) {
    for (const line of value.split('\\n')) {
      const command = parseCommand(line.endsWith('\\r') ? line.slice(0, -1) : line);
      if (!command) continue;
      if (line.trimStart().length > 64 * 1024) {
        unsafe = true;
        continue;
      }
      if (command.name === 'add-mask') {
        if (command.message.trim()) {
          add(command.message);
          for (const part of command.message.split(/[\\r\\n]/)) add(part.trim());
        }
      } else if (command.name === 'stop-commands' && command.message.length > 6) {
        add(command.message);
      }
    }
  }
  return { masks, unsafe };
};
const sanitizeLog = (value, masks, maxBytes) => {
  const withoutCommands = value
    .split('\\n')
    .map((line) => {
      const command = parseCommand(line.endsWith('\\r') ? line.slice(0, -1) : line);
      if (command?.name !== 'add-mask') return line;
      return line.slice(0, line.length - line.trimStart().length) + '::add-mask::***';
    })
    .join('\\n');
  return redactValues(
    withoutCommands,
    [
      ...masks.map((mask) => [mask, boundedMask(mask)]),
      ...publicSecretReplacements,
    ],
    maxBytes
  );
};
const shell = replaceSecrets(
  fs.readFileSync(process.argv[3], 'utf8').trim()
);
const requestedCwd = replaceSecrets(
  fs.readFileSync(process.argv[4], 'utf8').trim()
) || '.';
let cwd;
try {
  const workspace = fs.realpathSync('/workspace');
  cwd = fs.realpathSync(path.resolve(workspace, requestedCwd));
  if (cwd !== workspace && !cwd.startsWith(workspace + path.sep)) {
    throw new Error('outside workspace');
  }
} catch {
  console.error('working-directory must exist and stay within /workspace');
  process.exit(127);
}
const encodedChildEnvironment = readChunks('ACTIONS_COMPAT_CHILD_ENV');
const encodedPathEntries = readChunks('ACTIONS_COMPAT_PATH_ENTRIES');
const encodedEvent = readChunks('ACTIONS_COMPAT_EVENT_JSON');
const stateDirectory = process.env.ACTIONS_COMPAT_STATE_DIR;
const commandDirectory = process.env.ACTIONS_COMPAT_COMMAND_DIR;
const trustedAdapter = ${trustedAdapter ? 'true' : 'false'};

if (!stateDirectory || !commandDirectory) {
  console.error('Missing actions-compat runtime directory');
  process.exit(127);
}

fs.writeFileSync(scriptPath, replaceSecrets(fs.readFileSync(scriptPath, 'utf8')));
const env = { ...process.env };
for (const binding of Object.values(secretMap)) {
  delete env[binding];
}
if (encodedChildEnvironment) {
  const childEnv = JSON.parse(
    Buffer.from(encodedChildEnvironment, 'base64').toString('utf8')
  );
  for (const [name, value] of Object.entries(childEnv)) {
    Object.defineProperty(env, replaceSecrets(name), {
      value: replaceSecrets(String(value)),
      configurable: true,
      enumerable: true,
      writable: true,
    });
  }
}
if (encodedPathEntries) {
  const entries = JSON.parse(
    Buffer.from(encodedPathEntries, 'base64').toString('utf8')
  ).map(replaceSecrets);
  env.PATH = entries.length > 0 ? entries.join(':') + ':' + (env.PATH || '') : env.PATH;
}
if (encodedEvent) {
  const eventPath = path.join(commandDirectory, 'event.json');
  fs.writeFileSync(eventPath, Buffer.from(encodedEvent, 'base64'));
  env.GITHUB_EVENT_PATH = eventPath;
}
delete env.ACTIONS_COMPAT_COMMAND_DIR;
for (const name of Object.keys(env)) {
  if (/^ACTIONS_COMPAT_(?:COMMAND|SHELL|CWD|CHILD_ENV|PATH_ENTRIES|EVENT_JSON|SECRET_MAP)(?:_CHUNK_COUNT|_\\d{4})$/.test(name)) {
    delete env[name];
  }
}
if (!trustedAdapter) {
  delete env.ACTIONS_COMPAT_STATE_DIR;
}

let command;
let args;
if (shell === '') {
  command = fs.existsSync('/bin/bash') ? '/bin/bash' : 'sh';
  args = ['-e', scriptPath];
} else if (shell.includes('{0}')) {
  command = '/bin/sh';
  args = ['-c', shell.replaceAll('{0}', "'" + scriptPath.replaceAll("'", "'\\x22'\\x22'") + "'")];
} else if (shell.toLowerCase() === 'bash') {
  command = 'bash';
  args = ['--noprofile', '--norc', '-e', '-o', 'pipefail', scriptPath];
} else if (shell.toLowerCase() === 'sh') {
  command = 'sh';
  args = ['-e', scriptPath];
} else {
  const parts = shell.split(/\\s+/).filter(Boolean);
  command = parts.shift() || 'bash';
  args = [...parts, scriptPath];
}
const childExecBytes =
  Buffer.byteLength(command) +
  args.reduce((total, value) => total + Buffer.byteLength(value) + 1, 0) +
  Object.entries(env).reduce(
    (total, [name, value]) =>
      total + Buffer.byteLength(name) + Buffer.byteLength(String(value)) + 2,
    0
  );
if (childExecBytes > ${MAX_STEP_TRANSPORT_BYTES}) {
  console.error('Expanded runner environment exceeds the safety limit');
  process.exit(127);
}

const maxLogBytes = ${maxLogBytes};
const capture = (stream) => {
  const chunks = [];
  let bytes = 0;
  let overflow = false;
  stream.on('data', (value) => {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    if (overflow) return;
    bytes += chunk.byteLength;
    if (bytes > maxLogBytes) {
      chunks.length = 0;
      overflow = true;
      return;
    }
    chunks.push(chunk);
  });
  return { chunks, overflow: () => overflow };
};
const child = spawn(command, args, { cwd, env, stdio: ['inherit', 'pipe', 'pipe'] });
const stdout = capture(child.stdout);
const stderr = capture(child.stderr);
child.once('error', (error) => {
  console.error(
    sanitizeLog(String(error.message).slice(0, 4096), [], 4096) ||
      'Runner command failed before it started'
  );
  process.exit(127);
});
child.once('close', (code, signal) => {
  const stdoutValue = Buffer.concat(stdout.chunks).toString('utf8');
  const stderrValue = Buffer.concat(stderr.chunks).toString('utf8');
  const collected = collectMasks([stdoutValue, stderrValue]);
  if (
    collected.masks.length > 0 ||
    stdout.overflow() ||
    stderr.overflow()
  ) {
    fs.writeFileSync(path.join(commandDirectory, 'registered-masks'), '1');
  }
  const sanitizedStdout = sanitizeLog(
    stdoutValue,
    collected.masks,
    maxLogBytes
  );
  const sanitizedStderr = sanitizeLog(
    stderrValue,
    collected.masks,
    maxLogBytes
  );
  const stdoutUnsafe =
    stdout.overflow() || sanitizedStdout === undefined;
  const stderrUnsafe =
    stderr.overflow() || sanitizedStderr === undefined;
  const commandFiles = [
    ['GITHUB_OUTPUT', env.GITHUB_OUTPUT, ${captureBytes}],
    ['GITHUB_ENV', env.GITHUB_ENV, ${captureBytes}],
    ['GITHUB_STATE', env.GITHUB_STATE, ${captureBytes}],
    ['GITHUB_PATH', env.GITHUB_PATH, ${captureBytes}],
    ['GITHUB_STEP_SUMMARY', env.GITHUB_STEP_SUMMARY, ${STEP_SUMMARY_LIMIT_BYTES}],
  ];
  const commandOverflow = [];
  let unsafe = stdoutUnsafe || stderrUnsafe || collected.unsafe;
  for (const [name, file, limit] of commandFiles) {
    if (!file) continue;
    let value = '';
    try {
      if (fs.statSync(file).size > limit) {
        commandOverflow.push(name);
        fs.truncateSync(file, 0);
        continue;
      }
      value = fs.readFileSync(file, 'utf8');
    } catch {
      unsafe = true;
      continue;
    }
    if (collected.masks.some((mask) => value.includes(mask))) {
      unsafe = true;
    }
    const protectedValue = protectSecrets(value, limit);
    if (protectedValue === undefined) {
      unsafe = true;
    } else {
      fs.writeFileSync(file, protectedValue);
    }
  }
  if (commandOverflow.length > 0) {
    fs.writeFileSync(
      path.join(commandDirectory, 'command-overflow'),
      commandOverflow.join('\\n') + '\\n'
    );
  }
  const unsafeStreams = [
    ...(stdoutUnsafe ? ['STDOUT'] : []),
    ...(stderrUnsafe ? ['STDERR'] : []),
    ...(unsafe && !stdoutUnsafe && !stderrUnsafe ? ['MASKS'] : []),
  ];
  if (unsafeStreams.length > 0) {
    for (const [, file] of commandFiles) {
      if (file) fs.truncateSync(file, 0);
    }
    fs.writeFileSync(
      path.join(commandDirectory, 'log-overflow'),
      unsafeStreams.join('\\n') + '\\n'
    );
  } else {
    fs.writeSync(1, Buffer.from(sanitizedStdout));
    fs.writeSync(2, Buffer.from(sanitizedStderr));
  }
  const signalNumber = signal ? os.constants.signals[signal] : undefined;
  process.exit(code === null ? 128 + (signalNumber ?? 1) : code);
});
ACTIONS_COMPAT_NODE
ac_exit=$?
{
${workspaceSaveScript()}
} >/dev/null 2>&1
ac_overflow="$(cat "$ac_dir/command-overflow" 2>/dev/null)"
[ -z "$ac_overflow" ] || ac_overflow="\${ac_overflow}\\n"
ac_check_size() {
  if [ "$(wc -c < "$1")" -gt "$3" ]; then
    ac_overflow="\${ac_overflow}$2\\n"
  fi
}
ac_check_size "$GITHUB_OUTPUT" GITHUB_OUTPUT ${captureBytes}
ac_check_size "$GITHUB_ENV" GITHUB_ENV ${captureBytes}
ac_check_size "$GITHUB_STATE" GITHUB_STATE ${captureBytes}
ac_check_size "$GITHUB_PATH" GITHUB_PATH ${captureBytes}
ac_check_size "$GITHUB_STEP_SUMMARY" GITHUB_STEP_SUMMARY ${STEP_SUMMARY_LIMIT_BYTES}
ac_encode() { tail -c ${captureBytes} "$1" 2>/dev/null | base64 | tr -d '\\n'; }
ac_encode_summary() { tail -c ${STEP_SUMMARY_LIMIT_BYTES} "$1" 2>/dev/null | base64 | tr -d '\\n'; }
printf '\\n${RESULT_MARKER}%s:%s:%s:%s:%s:%s:%s:%s:%s\\n' \
  "$ac_exit" \
  "$(ac_encode "$GITHUB_OUTPUT")" \
  "$(ac_encode "$GITHUB_ENV")" \
  "$(ac_encode "$GITHUB_STATE")" \
  "$(ac_encode "$GITHUB_PATH")" \
  "$(ac_encode_summary "$GITHUB_STEP_SUMMARY")" \
  "$(printf '%b' "$ac_overflow" | base64 | tr -d '\\n')" \
  "$(base64 "$ac_dir/log-overflow" 2>/dev/null | tr -d '\\n')" \
  "$([ -f "$ac_dir/registered-masks" ] && printf 1 || printf 0)"
rm -f "$ac_script" "$ac_shell" "$ac_cwd" "$GITHUB_ENV" "$GITHUB_OUTPUT" "$GITHUB_PATH" "$GITHUB_STEP_SUMMARY" "$GITHUB_STATE" "$ac_dir/event.json" "$ac_dir/log-overflow" "$ac_dir/command-overflow" "$ac_dir/registered-masks"
rmdir "$ac_dir" 2>/dev/null || true
exit 0
`.trim();
}

export function parseStepCommandResult(stdout: string): StepCommandResult {
  const marker = `\n${RESULT_MARKER}`;
  const offset = stdout.lastIndexOf(marker);
  if (offset < 0) {
    throw new Error('Runner completed without an actions-compat result marker');
  }
  const resultLineStart = offset + marker.length;
  const resultLineEnd = stdout.indexOf('\n', resultLineStart);
  const line = stdout.slice(
    resultLineStart,
    resultLineEnd < 0 ? undefined : resultLineEnd
  );
  const [
    exitCode,
    output,
    environment,
    state,
    paths,
    summary,
    overflow = '',
    logOverflow = '',
    registeredMasks = '0',
  ] = line.split(':');
  if (
    exitCode === undefined ||
    output === undefined ||
    environment === undefined ||
    state === undefined ||
    paths === undefined ||
    summary === undefined ||
    !/^\d+$/.test(exitCode) ||
    !/^[01]$/.test(registeredMasks)
  ) {
    throw new Error('Runner returned a malformed actions-compat result marker');
  }
  const truncatedFiles = decodeBase64(overflow).split(/\r?\n/).filter(Boolean);
  const truncatedLogs = decodeBase64(logOverflow)
    .split(/\r?\n/)
    .filter(Boolean);
  const truncated = new Set(truncatedFiles);
  return {
    exitCode: Number(exitCode),
    stdout: stripStepCommandResult(stdout),
    outputs: truncated.has('GITHUB_OUTPUT')
      ? {}
      : parseCommandFile(decodeBase64(output)),
    environment: truncated.has('GITHUB_ENV')
      ? {}
      : parseCommandFile(decodeBase64(environment)),
    state: truncated.has('GITHUB_STATE')
      ? {}
      : parseCommandFile(decodeBase64(state)),
    paths: truncated.has('GITHUB_PATH')
      ? []
      : decodeBase64(paths).split(/\r?\n/).filter(Boolean),
    summary: truncated.has('GITHUB_STEP_SUMMARY') ? '' : decodeBase64(summary),
    truncatedFiles,
    truncatedLogs,
    registeredMasks: registeredMasks === '1',
  };
}

export function stripStepCommandResult(stdout: string): string {
  const offset = stdout.lastIndexOf(`\n${RESULT_MARKER}`);
  return (offset < 0 ? stdout : stdout.slice(0, offset)).replace(/\n$/, '');
}

export function parseCommandFile(source: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const heredoc = /^([^=<>\s]+)<<(.+)$/.exec(line);
    if (heredoc) {
      const [, name, delimiter] = heredoc;
      const values: string[] = [];
      index += 1;
      while (index < lines.length && lines[index] !== delimiter) {
        values.push(lines[index] ?? '');
        index += 1;
      }
      if (index >= lines.length) {
        throw new Error(`Command file entry ${name} has no closing delimiter`);
      }
      setDataProperty(result, name, values.join('\n'));
      continue;
    }
    if (line === '') {
      continue;
    }
    const equals = line.indexOf('=');
    if (equals > 0) {
      setDataProperty(result, line.slice(0, equals), line.slice(equals + 1));
      continue;
    }
    throw new Error(`Invalid command file entry: ${line}`);
  }
  return result;
}

function setDataProperty<T>(
  record: Record<string, T>,
  name: string,
  value: T
): void {
  Object.defineProperty(record, name, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
}

function encodeBase64(value: string): string {
  return bytesToBase64(new TextEncoder().encode(value));
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function base64Length(bytes: number): number {
  return 4 * Math.ceil(bytes / 3);
}

function chunkEnvironment(
  prefix: string,
  value: string
): Record<string, string> {
  const chunks = splitUtf8(value, STEP_PAYLOAD_CHUNK_BYTES);
  return Object.fromEntries([
    [`${prefix}_CHUNK_COUNT`, String(chunks.length)],
    ...chunks.map(
      (chunk, index) =>
        [`${prefix}_${String(index).padStart(4, '0')}`, chunk] as const
    ),
  ]);
}

function splitUtf8(value: string, maxBytes: number): string[] {
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength === 0) {
    return [''];
  }
  const chunks: string[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let offset = 0;
  while (offset < bytes.byteLength) {
    let end = Math.min(offset + maxBytes, bytes.byteLength);
    while (end < bytes.byteLength && (bytes[end]! & 0xc0) === 0x80) {
      end -= 1;
    }
    chunks.push(decoder.decode(bytes.slice(offset, end)));
    offset = end;
  }
  return chunks;
}

function decodeBase64(value: string): string {
  return new TextDecoder().decode(base64ToBytes(value));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
