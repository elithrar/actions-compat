# Compatibility reference

This reference describes the GitHub Actions syntax and behavior implemented by
`actions-compat`. Start with the [README](../README.md) and run
`reviewGitHubWorkflow()` before relying on this table for a specific workflow.

## Summary

| Category     | Current behavior                                                                                                                                                                                                                                                                                                                                                                   |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supported    | `on: push` branch, tag, and path filters for non-deletion pushes; workflow and job `env` maps; workflow- and job-level run defaults; job and step conditions; command steps; per-step timeouts; `continue-on-error`; matrices with `include`, `exclude`, and `max-parallel`; `needs`; step and job outputs; local composite actions; command files; summaries; annotations; masks. |
| Emulated     | The workspace and common GitHub contexts and environment variables are reconstructed in Cloudflare. Matrix `fail-fast` stops entries that have not started but cannot cancel active Sandbox runners. `actions/checkout`, `actions/setup-node`, `pnpm/action-setup`, and `dorny/paths-filter` use local, provider-neutral adapters. Non-Linux labels still run on Linux.            |
| Warned no-op | Workflow and job `permissions` and `concurrency`; GitHub environments; job containers, services, and custom-image snapshots; unsupported checkout inputs; setup-node caching; paths-filter file definitions and change-type rules; `actions/cache`; upload/download artifact actions; unsupported remote actions; unsupported local action runtimes; `hashFiles()`.                |
| Skipped      | False job or step conditions, push-filter mismatches, Artifacts ref-deletion events, matrix entries stopped by fail-fast, and reusable workflow jobs.                                                                                                                                                                                                                              |
| Error        | Invalid or missing workflow files, invalid paths, bad dependency graphs or matrices, background/wait/cancel/parallel step syntax, runner/protocol failures, and execution-bearing unsupported features when `unsupported: 'error'` is set.                                                                                                                                         |

`unsupported: 'error'` turns non-Linux runner emulation, job containers,
services, custom-image snapshots, unsupported remote actions, non-composite
local actions, and reusable workflow jobs into logical failures. Declarative
no-ops such as permissions, concurrency, and GitHub cache or artifact actions
remain warnings.

## Triggers

Only `push` workflows execute. Cloudflare's direct event filter decides which
Artifacts repository can start the Workflow, then the imported workflow's `on`
block applies a second branch, tag, and path filter. A workflow without `push`,
or whose filters do not match, returns a `skipped` result.

Artifacts ref-deletion events are skipped with
`ARTIFACTS_REF_DELETION_SKIPPED`. GitHub evaluates deletions against the
default-branch workflow, but the current Artifacts event does not identify that
source revision for `@cloudflare/ci` to load.

Path filters use an Artifacts-backed Git diff. New-branch pushes use the parent
of the oldest commit in the complete raw push range as their base. If that range
is missing, empty, truncated, or inconsistent, the workflow runs conservatively
and records a warning. As on GitHub, pushes over 1,000 commits always run, and
trigger filters consider only the first 3,000 changed files.

Trigger matching accepts at most 4,096 characters per pattern and 64 KiB across
a pattern list, with a one-million path-pattern evaluation budget. Invalid
patterns or exhausted limits run the workflow conservatively and record
`TRIGGER_PATTERN_INDETERMINATE`.

## Workflows, jobs, and steps

- Jobs whose dependencies are ready run concurrently. Matrix combinations use a
  worker queue up to `max-parallel`; the matrix is capped at 256 jobs. With
  `fail-fast`, queued entries are skipped after a failure. Already-running
  Sandbox commands finish because the compatibility layer cannot cancel them.
- Matrix exclusions are indexed before expansion. Degenerate inputs have a
  one-million-operation traversal cap so a small workflow cannot exhaust Worker
  CPU while excluding a much larger Cartesian product.
- One workflow can produce at most 1,000 concrete jobs, evaluate 5,000 logical
  steps, and start 1,000 post-load Sandbox runners. At most 10 runners are active
  at once, and their retained durable output has a shared 64 MiB budget.
- Workflow files and local action metadata are limited to 1 MiB. YAML parsing is
  capped at 64,000 lexer tokens and 100 nested value levels. Workflow names are
  limited to 4 KiB, and job and step identifiers to 512 bytes. Public matrix
  metadata over 8 KiB is omitted with a warning. The final structured result is
  capped at 16 MiB; bulky public fields are discarded with
  `RESULT_PAYLOAD_TRUNCATED` while IDs and conclusions are preserved.
- Background steps and the related `wait`, `wait-all`, `cancel`, and `parallel`
  step forms fail validation. They require live processes in one runner, while
  `actions-compat` restores filesystem snapshots into fresh Sandboxes per step.
- `runs-on` does not select an image. Linux and `self-hosted` labels, including
  labels in a runner-group mapping, use the Cloudflare Sandbox Linux image.
  Windows and macOS labels use the same image with an emulation warning.
- A Linux `run` step with no `shell` uses Bash with `-e` and falls back to `sh`,
  matching GitHub's implicit shell. An explicit `shell: bash`, including one
  inherited from `defaults.run.shell`, also enables `pipefail`.
- A failed step makes later steps skip under the usual implicit `success()`
  condition. `success()`, `failure()`, `cancelled()`, and `always()` are
  available in expressions.
- A step's `timeout-minutes` caps that runner and cannot exceed its job's cap. A
  job's `timeout-minutes` is the default cap for each step, not an aggregate
  deadline for the whole job. Commands are capped at 29 minutes 50 seconds so
  the enclosing Cloudflare Workflow step stays within its 30-minute limit. An
  unspecified timeout uses that cap. Higher job and step values record
  `JOB_TIMEOUT_CAPPED` and `STEP_TIMEOUT_CAPPED` warnings.
- `GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_STEP_SUMMARY`, workflow
  command annotations, and `::add-mask::` are interpreted between steps.
  Environment and output protocol files are captured up to 128 KiB by default.
  Exceeding their calculated capture budget fails the step instead of applying
  partial state. Step summaries use GitHub's separate 1 MiB limit. An oversized
  summary is discarded with an annotation and does not change the step result.
- Command scripts and control data are transported in 32 KiB environment chunks
  with a 1.5 MiB aggregate limit. The resolved step environment is capped at
  1 MiB before transport. Each stdout and stderr stream must stay within
  `maxLogBytes`. An overflowing stream fails the step and discards both streams
  and all command-file state so a missing mask cannot expose data.
- Local `./...` actions load `action.yml` or `action.yaml` from the workspace.
  Only `runs.using: composite` executes. Composite inputs, nested steps, and
  declared outputs are supported. Omitted input defaults are evaluated against
  the caller's `github`, `strategy`, `matrix`, `job`, and `runner` contexts.
  Metadata `required: true` does not itself reject an omitted input; the
  composite receives its default or an empty string. Metadata is limited to
  1 MiB, and recursive or more than 10-deep local-action nesting fails before
  another runner starts. Nested `run` steps do not inherit the caller job's
  `defaults.run`; `timeout-minutes` on the outer local-action step bounds the
  whole composite.

## Contexts

The expression evaluator provides `github`, `env`, `vars`, `secrets`, `job`,
`steps`, `runner`, `strategy`, `matrix`, `needs`, and composite-action `inputs`.
Values come from the Artifacts push and the current compatibility run:

- `github.event_name` is `push`, and `github.event` contains the available push,
  repository, commit, and actor fields.
- `github.token`, `github.server_url`, `github.api_url`, and
  `github.graphql_url` are empty. Run and attempt numbers are synthetic.
- `runner.os` is `Linux` and `runner.arch` is `X64`.
- `matrix` contains the actual combination. `strategy` contains its job index,
  total matrix job count, `max-parallel`, and `fail-fast` value.
- `secrets` contains only names explicitly mapped to Worker bindings. The
  `secrets` context is unavailable inside a composite action. Pass a required
  secret through an action input or environment value.
- Workflow, job, and step `env` cannot replace `GITHUB_*`, `RUNNER_*`,
  `ARTIFACTS_*`, or internal `ACTIONS_COMPAT_*` variables. Attempts warn before
  conditions or other step expressions are evaluated. `CI` remains
  user-overridable.
- Expressions in an `env` map can read variables from less-specific workflow or
  job layers, but not variables declared alongside them in the same map.

`hashFiles()` returns an empty string because expressions run in the Worker,
outside the Sandbox filesystem. Detected uses in a matrix, local-action input
default, or any step field record a no-op warning. Do not use it for cache keys
or conditions.

## Built-in action adapters

Adapter matching ignores the version suffix. An adapter runs local code and does
not download the named action. Inputs outside the implemented set below are
accepted with a structured no-op warning. Adapters use a fixed trusted shell and
an isolated startup environment.

If dependency installation needs registry environment variables, use
`run_install: false` and run `pnpm install` in a following `run` step. Only the
boolean `true` shorthand is emulated. Object and array `run_install`
configurations warn and do not run an install.

| Action                                                            | Implemented behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actions/checkout@...`                                            | Rebuilds Git metadata for the pushed commit with an Artifacts-issued read token. Implements `path`, `fetch-depth`, `fetch-tags`, and public or independently authenticated `submodules`. `fetch-depth: 0` fetches all branches and tags. The Artifacts token is scoped to the source URL and is never forwarded to submodule remotes. `ref` and `lfs` are accepted with the cross-step limits below. Other inputs warn.                                                                                         |
| `actions/setup-node@...`                                          | Selects `node-version` or a workspace-contained `node-version-file`, adds the installed Node binary to `PATH`, and sets the `node-version` output. Plain files, `.tool-versions`, and `package.json` fields (`volta.node`, Node `devEngines.runtime`, `engines.node`, and contained `volta.extends`) are recognized. Current/latest and LTS wildcard, codename, and offset selectors are resolved. Nightly, canary, and release-candidate builds are rejected. Cache inputs warn and do not use GitHub's cache. |
| `pnpm/action-setup@...`                                           | Installs the requested pnpm version, adds it to `PATH`, sets `dest`, and optionally runs install for `run_install: true`. Omit `version` only when `package.json` declares pnpm through `packageManager` or `devEngines.packageManager`. Complex `run_install` configurations warn and are not run.                                                                                                                                                                                                             |
| `dorny/paths-filter@...`                                          | Calculates boolean, `_count`, optional `_files`, and `changes` outputs from a bounded inline YAML mapping and the Artifacts push diff. Implements `some`, `every`, and `some-with-excludes` predicate quantifiers plus `none`, `csv`, `shell`, and `escape` file formats. Relative filter files, invalid or oversized patterns, and added/modified/deleted rules warn and return no filter outputs because the Worker does not read repository files and the push diff carries paths without change types.      |
| `actions/cache@...`                                               | Returns success with a no-op warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `actions/upload-artifact@...` and `actions/download-artifact@...` | Return success with a no-op warning.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Other remote `uses:` steps return success with a no-op warning by default. Set
`unsupported: 'error'` if silently omitting an execution-bearing action is not
acceptable.

Reusable workflow jobs (`jobs.<id>.uses`) are skipped. Import the called
workflow as its own Cloudflare Workflow instead.
