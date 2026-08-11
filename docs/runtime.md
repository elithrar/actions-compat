# Runtime reference

This reference explains how an imported GitHub workflow runs on Cloudflare.
Start with the [README](../README.md), then use the
[compatibility reference](./compatibility.md) to review syntax-level behavior.

## Execution model

An Artifacts push starts the configured Cloudflare Workflow. For each logical
run, `actions-compat`:

1. Checks out the pushed commit through `@cloudflare/ci`.
2. Loads and validates the workflow from that checkout, unless its YAML or
   parsed definition was embedded with `generateWorkflow()` or
   `defineGitHubWorkflow()`.
3. Evaluates the workflow trigger, job graph, expressions, and matrix.
4. Runs each command in a fresh Sandbox while carrying `/workspace` forward
   through snapshots.
5. Returns a bounded logical result or throws a result-bearing logical failure.

Sandbox and reporting operations use Cloudflare Workflow steps with retries
disabled. This prevents a non-idempotent command or logger callback from being
silently replayed by the compatibility layer.

## Workspace boundaries

The source commit is preloaded into `/workspace` before the first command, so a
`run` step or local composite action can read repository files without
`actions/checkout`. The preloaded source excludes `.git`. Use the checkout
adapter when commands need Git history, refs, or metadata. It uses short-lived
credentials issued by the configured source provider, not a GitHub token.

Each command gets a fresh Sandbox. The previous `/workspace` snapshot is
restored, then the pushed source is overlaid onto it. Only filesystem state
under `/workspace` crosses the step boundary. Background processes, open ports,
shell state, and files in `/tmp` do not survive. Export cross-step values with
`GITHUB_OUTPUT`, `GITHUB_ENV`, `GITHUB_PATH`, or another supported command file.

The source overlay does not delete every path that disappeared from the pushed
tree. Without checkout, deleting a tracked pushed-source file in one step does
not persist because the next overlay recreates it. Clean generated directories
explicitly when that distinction matters.

After `actions/checkout`, each registered checkout root is restored from its
current Git `HEAD`. An alternate ref or a commit created by an earlier step
therefore remains authoritative for tracked files. Staged and unstaged tracked
changes are reapplied as Git patches. Untracked paths from the source overlay
can still remain, so checking out another ref is not a clean-room clone.

`lfs: true` runs `git lfs pull`. The stock image in the basic example does not
include Git LFS, so use a custom Sandbox image when a workflow needs it.

## Results and failures

A successful or skipped logical run resolves as the exported
`GitHubWorkflowExecutionResult`. A logical failure throws
`GitHubWorkflowRunError` and keeps the complete `GitHubWorkflowRunResult` on
`error.result`:

```ts
import {
  ActionsCompatError,
  GitHubWorkflowRunError,
  type GitHubWorkflowExecutionResult,
} from 'actions-compat';

function inspectWorkflowResult(execution: GitHubWorkflowExecutionResult): void {
  console.log(execution.result.conclusion);
  console.log(execution.result.jobs);
  console.log(execution.result.warnings);
}

function inspectWorkflowError(error: unknown): void {
  if (error instanceof GitHubWorkflowRunError) {
    console.error(error.code, error.context);
    console.log(error.result.jobs);
    console.log(error.result.warnings);
    return;
  }

  if (error instanceof ActionsCompatError) {
    console.error(error.code, error.phase, error.context);
    return;
  }

  throw error;
}
```

Each job result includes its outputs, matrix values, conclusion, optional skip
reason, steps, and warnings. Each step includes its outcome and conclusion,
exit code, captured stdout and stderr, outputs, summary, annotations, and
warnings.

The outer `conclusion: 'success'` means the Cloudflare provider workflow
completed and returned a logical result. The inner result can still be
`skipped`. Logical failure is represented by `GitHubWorkflowRunError`, not by an
outer `{ conclusion: 'failure' }` value.

Structured workflow errors constructed by the high-level `actions-compat` APIs
extend `ActionsCompatError` and carry stable `code`, `phase`, and `context`
fields.
`GitHubWorkflowValidationError.issues` retains bounded structured diagnostics,
including line and column when available. Invalid static import options throw
`ActionsCompatConfigurationError` before a Sandbox starts. Unexpected platform
or provider failures can remain native errors. The lifecycle logger classifies
those as `INTERNAL_ERROR` without logging an untrusted error message.

The low-level expression utilities retain native syntax and type errors.
`ExpressionOutputLimitError` identifies an interpolation output limit.

## Warnings and logging

Compatibility warnings are returned on the workflow, job, and step results.
They include a stable code, behavior, feature, workflow, and available job,
step, and path context. Use the codes for automation rather than parsing
messages.

By default, `actions-compat` emits one bounded structured lifecycle event after
the run finishes. The event includes the Workflow instance ID, source ref and
SHA, conclusion, job and step counts, bounded failed-step identities, and
warning counts by code. It excludes commands, environment values, stdout,
stderr, outputs, summaries, and annotations.

The report is emitted inside one no-retry Cloudflare Workflow step with a
one-minute timeout. Logger failures are contained and cannot change the logical
workflow result. Set `logger: false` to disable library logging or provide an
async `log(event)` sink. The deprecated per-warning `warn()` callback runs at
completion and is limited to the first 100 warnings.

See [Configuration](./configuration.md) for logger and secret options.
