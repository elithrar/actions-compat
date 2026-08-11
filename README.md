# actions-compat

`actions-compat` runs a bounded subset of a GitHub Actions workflow on
Cloudflare Workflows and Sandbox. It is intended for repositories whose existing
workflow is mostly shell commands, expressions, matrices, and local composite
actions.

It does not start a GitHub-hosted runner or contact GitHub. There is no GitHub
Actions service, `GITHUB_TOKEN`, marketplace download, GitHub cache or artifact
service, or GitHub API behind the compatibility layer.

## Import a workflow

Install the package in the Worker that owns the Cloudflare Workflow:

```sh
pnpm add actions-compat
```

Export the Sandbox durable object and define the Workflow class:

```ts
import { importGitHubWorkflow } from 'actions-compat';

export { CiSandbox } from 'actions-compat/worker';
export class CI extends importGitHubWorkflow('.github/workflows/actions.yml') {}
```

The workflow path is relative to the pushed repository. It is not read while the
Worker is bundled. On each run, `@cloudflare/ci` checks out the pushed Artifacts
commit into the first Sandbox, and `actions-compat` reads the file from that
checkout.

Wire an Artifacts push directly to the Workflow in `wrangler.jsonc`:

```jsonc
{
  "triggers": {
    "events": [
      {
        "type": "cf.artifacts.repo.pushed",
        "filter": {
          "namespace": "example-namespace",
          "repo_name": "example-repository",
        },
        "targets": [
          {
            "type": "workflow",
            "workflow_name": "actions-compat-basic",
          },
        ],
      },
    ],
  },
  "workflows": [
    {
      "name": "actions-compat-basic",
      "binding": "CI_WORKFLOW",
      "class_name": "CI",
    },
  ],
}
```

The complete configuration also needs the Artifacts binding, Sandbox container
and durable object, and R2 backup bucket. See the
[basic Worker configuration](./examples/basic/wrangler.jsonc). The event target
is the Workflow itself. No Queue or HTTP dispatch route is required.
Replace the example namespace, repository, account ID, and backup bucket before
deploying; keep `BACKUP_BUCKET_NAME` equal to the R2 bucket name.

## Execution model

For each `cf.artifacts.repo.pushed` event, the imported class:

1. Normalizes the Artifacts push and loads the workflow from the pushed commit.
2. Applies the workflow's `on: push` branch, tag, and path filters.
3. Expands job matrices and runs the `needs` dependency graph.
4. Runs each command step in a chained Cloudflare Sandbox runner.
5. Returns a structured workflow result, or throws a result-bearing error for a
   logical workflow failure.

Cloudflare's direct event filter decides which repository can start the
Workflow. The workflow's `on` block is a second filter. An imported workflow
that does not declare `push`, or whose push filters do not match, returns a
`skipped` result.

Artifacts ref-deletion events are also skipped with
`ARTIFACTS_REF_DELETION_SKIPPED`. GitHub evaluates deletions against the
default-branch workflow, but the current Artifacts event does not identify that
source revision for `@cloudflare/ci` to load.

Path filters are evaluated from an Artifacts-backed Git diff. New-branch pushes
use the parent of the oldest commit in the complete raw push range as their
base. If that range is missing, empty, truncated, or inconsistent, the workflow
runs conservatively and records a warning. As on GitHub, pushes over 1,000
commits always run, and trigger filters consider only the first 3,000 changed
files. Trigger matching accepts at most 4,096 characters per pattern and 64 KiB
across a pattern list, with a one-million path-pattern evaluation budget.
Invalid patterns or exhausted limits run the workflow conservatively and record
`TRIGGER_PATTERN_INDETERMINATE`.

All runners created by `actions-compat`, including workflow loading and changed
path checks, set the Cloudflare Workflow retry limit to `0`. A failed command is
not automatically run again.

## Review a workflow

Use the Node-safe `actions-compat/generate` entry point to review a workflow
before importing or migrating it. `reviewGitHubWorkflow()` separates emulated
behavior, no-ops, skips, errors, and features that can only be decided after the
repository is loaded:

```ts
import { readFile } from 'node:fs/promises';
import { reviewGitHubWorkflow } from 'actions-compat/generate';

const path = '.github/workflows/actions.yml';
const source = await readFile(path, 'utf8');
const report = reviewGitHubWorkflow({ source, path }, { unsupported: 'error' });

console.log(report.status);
console.table(report.findings);

if (report.status === 'blocked') {
  process.exitCode = 1;
}
```

`unsupported: 'error'` promotes statically known execution-bearing
incompatibilities to errors. Omit it when emulation warnings are acceptable.
Every finding has a stable code, behavior, severity, recommendation, and source
location where available. Both review and generation also accept a
`ParsedGitHubWorkflow` when the caller already has one.

## Generate a TypeScript workflow

`generateWorkflow()` produces an editable TypeScript definition and the same
compatibility report. Check the report before writing the generated file:

```ts
import { readFile, writeFile } from 'node:fs/promises';
import { generateWorkflow } from 'actions-compat/generate';

const path = '.github/workflows/actions.yml';
const source = await readFile(path, 'utf8');
const generated = generateWorkflow(
  { source, path },
  { exportName: 'workflow', unsupported: 'error' }
);

if (generated.report.status === 'blocked') {
  console.table(
    generated.report.findings.filter(({ severity }) => severity === 'error')
  );
  process.exitCode = 1;
} else {
  await writeFile('src/ci.generated.ts', generated.code);
}
```

Use the generated definition in the Worker:

```ts
import { defineGitHubWorkflow } from 'actions-compat';
import { workflow } from './ci.generated';

export { CiSandbox } from 'actions-compat/worker';
export class CI extends defineGitHubWorkflow(workflow) {}
```

This removes the checked-in YAML dependency and the Sandbox runner used to load
it at runtime. It keeps the `actions-compat` executor and its documented
semantics. It does not claim to lower matrices, expressions, outputs, or
composite actions into native `@cloudflare/ci` primitives. Re-run the generator
when the source workflow changes.

Generation takes workflow source or a parsed model rather than the class
returned by `importGitHubWorkflow()`. That class only retains the repository
path; its YAML is loaded later from the pushed commit at runtime.

`parseGitHubWorkflow()` and `importGitHubWorkflow()` are the canonical runtime
names. The older `parseGitHubAction()` and `importGitHubAction()` names remain as
deprecated aliases.

For package API changes, `pnpm api:check` compares rolled-up declarations for
the root, worker, and generator entry points with checked-in baselines, then
compiles a consumer fixture through the published export map with TypeScript 6
and 7. It covers canonical and deprecated names, typed warning and error codes,
generator imports, worker types, and binding-name checking. Review the
declaration diff before accepting an API change, then run `pnpm api:update` to
update the baseline intentionally. `pnpm package:check` packs the package and
verifies ESM, CommonJS, clean Node TypeScript consumers, worker types, and the
licenses for bundled third-party code. The full `pnpm check` gate runs both
checks.

## Compatibility

Warnings have a stable, exported `code`, plus `feature`, `behavior`, workflow,
base job, concrete matrix `jobInstance`, step, and path fields where applicable.
They remain available in the structured result. The default logger emits one
bounded `github_workflow_run_finished` object after each invocation rather than
one line per warning.

| Category     | Current behavior                                                                                                                                                                                                                                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Supported    | `on: push` branch, tag, and path filters for non-deletion pushes; workflow and job environments; workflow- and job-level run defaults; job and step conditions; command steps; per-step timeouts; `continue-on-error`; matrices with `include`, `exclude`, and `max-parallel`; `needs`; step and job outputs; local composite actions; command files; summaries; annotations; masks. |
| Emulated     | The workspace and common GitHub contexts and environment variables are reconstructed in Cloudflare. Matrix `fail-fast` stops entries that have not started but cannot cancel active Sandbox runners. `actions/checkout`, `actions/setup-node`, `pnpm/action-setup`, and `dorny/paths-filter` use local, provider-neutral adapters. Non-Linux labels still run on Linux.              |
| Warned no-op | Workflow and job `permissions` and `concurrency`; GitHub environments; job containers, services, and custom-image snapshots; unsupported checkout inputs; setup-node caching; paths-filter file definitions and change-type rules; `actions/cache`; upload/download artifact actions; unsupported remote actions; unsupported local action runtimes; `hashFiles()`.                  |
| Skipped      | False job or step conditions, push-filter mismatches, Artifacts ref-deletion events, matrix entries stopped by fail-fast, and reusable workflow jobs.                                                                                                                                                                                                                                |
| Error        | Invalid or missing workflow files, invalid paths, bad dependency graphs or matrices, background/wait/cancel/parallel step syntax, runner/protocol failures, and execution-bearing unsupported features when `unsupported: 'error'` is set.                                                                                                                                           |

`unsupported: 'error'` turns non-Linux runner emulation, job containers,
services, custom-image snapshots, unsupported remote actions, non-composite
local actions, and reusable workflow jobs into logical failures. Declarative
no-ops such as permissions, concurrency, and GitHub cache or artifact actions
remain warnings.

### Workflows, jobs, and steps

- Jobs whose dependencies are ready run concurrently. Matrix combinations use a
  worker queue up to `max-parallel`; the matrix is capped at 256 jobs. With
  `fail-fast`, queued entries are skipped after a failure. Already-running
  Sandbox commands finish because the compatibility layer cannot cancel them.
- Matrix exclusions are indexed before expansion. Degenerate inputs also have a
  one-million-operation traversal cap so a small workflow cannot exhaust Worker
  CPU while excluding a much larger Cartesian product.
- One workflow can produce at most 1,000 concrete jobs, evaluate 5,000 logical
  steps, and start 1,000 post-load Sandbox runners. At most 10 runners are active
  at once, and their retained durable output has a shared 64 MiB budget.
- Workflow files and local action metadata are limited to 1 MiB. YAML parsing
  is also capped at 64,000 lexer tokens and 100 nested value levels. Workflow
  names are limited to 4 KiB, and job and step identifiers to 512 bytes. Public
  matrix metadata over 8 KiB is omitted with a warning. The final structured
  result is capped at 16 MiB; bulky public fields are discarded with
  `RESULT_PAYLOAD_TRUNCATED` while IDs and conclusions are preserved.
- Background steps and the related `wait`, `wait-all`, `cancel`, and `parallel`
  step forms fail validation. They require live processes in one runner, while
  actions-compat restores filesystem snapshots into fresh Sandboxes per step.
- `runs-on` does not select an image. Linux and `self-hosted` labels, including
  labels in a runner-group mapping, use the
  Cloudflare Sandbox Linux image; Windows and macOS labels use that same image
  with an emulation warning.
- A Linux `run` step with no `shell` uses Bash with `-e` and falls back to
  `sh`, matching GitHub's implicit shell. An explicit `shell: bash`, including
  one inherited from `defaults.run.shell`, also enables `pipefail`.
- A failed step makes later steps skip under the usual implicit `success()`
  condition. `success()`, `failure()`, `cancelled()`, and `always()` are
  available in expressions.
- A step's `timeout-minutes` caps that runner and cannot exceed its job's cap.
  A job's `timeout-minutes` is the default cap for each step, not an aggregate
  deadline for the whole job. Commands are capped at 29 minutes 50 seconds so
  the enclosing Cloudflare Workflow step stays within its 30-minute limit. An
  unspecified timeout uses that cap. Higher job and step values record
  `JOB_TIMEOUT_CAPPED` and `STEP_TIMEOUT_CAPPED` warnings, respectively.
- `GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH`, `GITHUB_STEP_SUMMARY`, workflow
  command annotations, and `::add-mask::` are interpreted between steps.
  Environment and output protocol files are captured up to 128 KiB by default;
  exceeding their calculated capture budget fails the step instead of applying
  partial state. Step summaries use GitHub's separate 1 MiB limit. An oversized
  summary is discarded with an annotation and does not change the step result.
- Command scripts and control data are transported in 32 KiB environment chunks
  with a 1.5 MiB aggregate limit; the resolved step environment is capped at
  1 MiB before transport. Each stdout and stderr stream must stay within
  `maxLogBytes`. An overflowing stream fails the step and discards both streams
  and all command-file state so a missing mask cannot expose data. As with other
  failures, `continue-on-error` can allow later steps to run but does not restore
  the discarded data.
- Local `./...` actions load `action.yml` or `action.yaml` from the workspace.
  Only `runs.using: composite` executes. Composite inputs, nested steps, and
  declared outputs are supported. Omitted input defaults are evaluated against
  the caller's `github`, `strategy`, `matrix`, `job`, and `runner` contexts.
  As on GitHub, metadata `required: true` does not itself reject an omitted
  input; the composite receives its default or an empty string. Metadata is
  limited to 1 MiB, and recursive or more than 10-deep local-action nesting
  fails before another runner starts. Nested `run` steps do not inherit the
  caller job's `defaults.run`; `timeout-minutes` on the outer local-action step
  bounds the whole composite.

### Contexts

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
- `secrets` contains only names explicitly mapped to Worker bindings. As on
  GitHub, the `secrets` context is unavailable inside a composite action. Pass a
  required secret from the caller through an action input or environment value.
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

### Built-in action adapters

Adapter matching ignores the version suffix. The adapter runs local code and
does not download the named action. Inputs outside the implemented set below
are accepted with a structured no-op warning. Adapters use a fixed trusted shell
and an isolated startup environment. Workflow, job, step, and accumulated
`GITHUB_PATH` values still apply to `run` and composite steps, but they do not
alter adapter bootstraps.

If dependency installation needs registry environment variables, use
`run_install: false` and run `pnpm install` in a following `run` step where the
normal job and step environment is available. Only the boolean `true` shorthand
is emulated. Object and array `run_install` configurations warn and do not run
an install.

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

## Workspace boundaries

The source commit is preloaded into `/workspace` before the first command, so a
`run` step and a local composite action can read repository files without
`actions/checkout`. The preloaded source excludes `.git`. Use the checkout
adapter when commands need Git history, refs, or metadata. It uses short-lived
credentials issued by the configured source provider, not a GitHub token.

The checkout adapter accepts `ref`. Before each later step, the tracked tree is
restored from the current Git `HEAD`, so an alternate ref or a commit created by
a prior step remains authoritative for tracked files. The Artifacts overlay can
still leave untracked paths from the pushed commit, so this is not a clean-room
checkout of another ref. `lfs: true` invokes `git lfs pull`, but the stock
Sandbox image in the basic example does not contain `git-lfs`; a custom image is
required.

Each command step gets a fresh Sandbox. `/workspace` is handed to the next step
through a snapshot, then the pushed source is overlaid onto the restored
workspace. The overlay does not delete every path that disappeared from source,
so clean generated directories explicitly when that distinction matters. After
checkout, every registered checkout root is restored independently. Without
checkout, deleting a tracked pushed-source file in one step does not persist
because the next overlay recreates it. With checkout, each root's current `HEAD`
is restored and staged and unstaged tracked changes are reapplied as separate
Git patches so the source overlay does not overwrite them.

Only filesystem state in `/workspace` crosses the step boundary. Background
processes, open ports, shell state, and files in `/tmp` do not survive. Export
cross-step values with the GitHub command files instead of relying on a daemon or
an inherited shell.

## Results and failures

A successful or skipped logical run resolves with:

```ts
type ExecutionResult = {
  conclusion: 'success';
  result: {
    workflowInstanceId: string;
    workflow: { name: string; path: string };
    event: {
      name: 'push';
      owner: string;
      repository: string;
      ref: string;
      sha: string;
    };
    conclusion: 'success' | 'skipped';
    skippedReason?: string;
    jobs: GitHubJobResult[];
    warnings: CompatibilityWarning[];
  };
};
```

Each job includes its outputs, steps, matrix values, conclusion, optional
`skippedReason`, and warnings. Each step includes its outcome and conclusion,
exit code, captured stdout and stderr, outputs, summary, annotations, and
warnings.

A logical workflow failure throws `GitHubWorkflowRunError`. The full structured
result is available on `error.result`:

```ts
import { GitHubWorkflowRunError } from 'actions-compat';

if (error instanceof GitHubWorkflowRunError) {
  console.log(error.result.jobs);
  console.log(error.result.warnings);
}
```

Errors from import, definition, review, generation, and workflow execution
extend `ActionsCompatError` and include stable `code`, `phase`, and `context`
fields. `GitHubWorkflowValidationError.issues` retains bounded structured
diagnostics, including line and column when available. Invalid static import
options throw `ActionsCompatConfigurationError` before a Sandbox runner starts.
Error messages are separately bounded for safe platform logs. The low-level
expression utilities retain native syntax and type errors;
`ExpressionOutputLimitError` identifies interpolation output limits.

The outer `conclusion: 'success'` means the Cloudflare provider workflow
completed and returned a logical result. Logical failure is represented by the
thrown error rather than `{ conclusion: 'failure' }`.

## Options and secrets

```ts
import { importGitHubWorkflow } from 'actions-compat';

type Bindings = {
  PACKAGE_TOKEN: string;
};

export class CI extends importGitHubWorkflow<Bindings>(
  '.github/workflows/actions.yml',
  {
    name: 'Repository CI',
    vars: { RELEASE_CHANNEL: 'preview' },
    secrets: { NPM_TOKEN: 'PACKAGE_TOKEN' },
    unsupported: 'error',
    maxLogBytes: 1024 * 1024,
    snapshotRetentionSeconds: 7 * 24 * 60 * 60,
  }
) {}
```

- `name` supplies a display name when the YAML omits one.
- `vars` populates the `vars` context.
- `secrets` maps GitHub secret names to Worker secret binding names. A missing
  or non-string mapped binding becomes an empty context value and records a
  warning. Bindings whose names collide with runner controls such as `PATH`,
  `NODE_OPTIONS`, `ARTIFACTS_*`, or `ACTIONS_COMPAT_*` are rejected.
- `logger: false` disables library logging. A custom logger can provide an async
  `log(event)` sink. Logging runs once in a no-retry Workflow step, and a logger
  failure cannot change the workflow result. The reporting step has a one-minute
  total timeout. The deprecated `warn(warning)` callback is delivered at run
  completion and capped at 100 warnings.
- `maxLogBytes` limits the retained tail of each command runner log stream and
  the proportional command-file capture budget. It must be a safe integer from
  1,024 bytes through 1 MiB. A stream exceeding the value fails closed as
  described above. Changed-path payloads, local-action metadata, and step
  summaries have independent 1 MiB limits.
- `ignoreTriggers` bypasses the imported YAML's `on` filters. It does not alter
  the deployed Cloudflare event trigger.
- `unsupported` defaults to `'warn'`; use `'error'` for the stricter behavior
  described above.
- `snapshotRetentionSeconds` controls intermediate workspace snapshot
  retention.

The Sandbox wrapper removes literal values mapped through `secrets` from stdout,
stderr, and the command-file envelope before `@cloudflare/ci` persists the
runner result. Worker-side redaction then protects the returned outputs,
summaries, annotations, names, and warnings. It also honors `::add-mask::`,
including masks emitted before the public log window. Because a dynamic mask
cannot itself be persisted safely for the next Sandbox, registering one blocks
later runner-backed steps in that job with `DYNAMIC_MASK_RUNNER_BLOCKED`.
Worker-only evaluation and adapters can continue, but their public data remains
suppressed. `continue-on-error` can allow the job to proceed after a blocked
step.

Mask registration is bounded to 256 distinct values, 256 KiB of mask text, and
64 KiB per command line. Exceeding a bound or using an invalid stop-command
token fails the step and suppresses public data for the rest of that job rather
than returning possibly unmasked values. Because `@cloudflare/ci` exposes
stdout and stderr separately without their original interleaving,
`actions-compat` conservatively recognizes mask commands on either stream even
inside a stopped-command region.

Redaction matches literal values. It is not a general secret detector and does
not currently cover URL-, JSON-, HTML-, or Base64-transformed variants the way
the GitHub runner's built-in masker does. Explicitly mask transformed values
before printing or writing them.

The basic deployment requires the `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY` Worker secrets used for Sandbox snapshots. `CF_TOKEN` is
only needed by custom `@cloudflare/ci` runners that request Cloudflare deploy
credentials; `actions-compat` does not request it. Workflow secrets such as
`PACKAGE_TOKEN` are separate bindings and are injected only when mapped in
`importGitHubWorkflow`.

## Examples

See the [examples catalog](./examples) for runnable workflows and intentional
compatibility-review fixtures adapted from GitHub's documentation, Cloudflare's
Workers SDK, Zod, and Execa. From a source checkout, run
`pnpm examples:check` to parse, review, and generate TypeScript from every
shipped workflow.

- [`examples/basic`](./examples/basic) contains a small `actions.yml`, Worker,
  Dockerfile, and direct Artifacts trigger configuration.
- [`examples/matrix-needs`](./examples/matrix-needs) shows a matrix, `needs`, job
  and step outputs, conditions, and a local composite action.
- [`examples/github-docs-node`](./examples/github-docs-node) is the conventional
  Node.js test matrix from GitHub's documentation.
- [`examples/github-docs-services`](./examples/github-docs-services) shows how
  strict review reports unsupported PostgreSQL services before execution.
- [`examples/workers-sdk-paths-filter`](./examples/workers-sdk-paths-filter),
  [`examples/zod-typescript-matrix`](./examples/zod-typescript-matrix), and
  [`examples/execa-review`](./examples/execa-review) provide reduced real-world
  workflows with source and license attribution.

## License

Copyright 2026 Cloudflare, Inc. Licensed under the
[Apache License, Version 2.0](./LICENSE).
