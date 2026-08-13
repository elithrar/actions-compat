# Native TypeScript generation

`generateWorkflow()` from `actions-compat/generate` converts a supported
GitHub Actions workflow into an editable `CIWorkflow` subclass. The generated
module uses `@cloudflare/ci` through the public `actions-compat` re-exports.

## Execution model

Cloudflare CI uses a snapshot lineage to carry a workspace through durable
Workflow steps:

- The first executable step in a job calls `ci.runner()`.
- Each later executable step calls `runner()` on the preceding
  `CiRunnerResult`.
- Every successful runner persists a `/workspace` snapshot. If a later step
  fails or the Workflow restarts, Cloudflare Workflows resumes from the last
  completed runner instead of repeating the whole job.
- Before a chained runner starts, Cloudflare CI restores the snapshot and
  overlays the current source checkout. Keep generated outputs in untracked
  build paths because source files changed by a preceding command may be
  replaced by that overlay.
- Jobs start with independent workspaces. Jobs without `needs` can run in
  parallel. A job with `needs` starts only after those job promises resolve.

This mapping makes each GitHub step a deterministic, independently retriable
Cloudflare Workflow step. Generated runners inherit `@cloudflare/ci`'s retry
and timeout defaults unless the source step declares a supported timeout.
Because arbitrary `run` commands may have external side effects, review deploy
and publish steps after generation. Make them idempotent or set an explicit
runner retry policy appropriate for that operation.

## Lowering rules

The generator follows these rules:

1. Emit one runner for every supported executable `run` or setup-action step.
2. Give each runner a stable name derived from the job ID, source step index,
   and step name. Never use event data, timestamps, or random values in names.
3. Chain runners in source order so each runner restores the preceding
   snapshot. Never concatenate a complete job into one shell command.
4. Treat `actions/checkout` as declarative metadata because Cloudflare CI
   checks out the pushed source before every runner.
5. Install setup-action tools under `/workspace/.actions-compat/tools` and add
   their binary directories to later runner commands. The installed files and
   tool selection therefore survive through the snapshot lineage.
6. Put job and step environment values in `RunnerOptions.env`, and map a static
   `working-directory` to `RunnerOptions.cwd`.
7. Preserve implicit Bash `-e`, explicit Bash `-eo pipefail`, static
   `continue-on-error`, and supported per-step timeouts.
8. Keep separate jobs independent. Preserve `needs` ordering without passing a
   workspace between jobs.
9. Do not infer caches, credentials, or deployment permissions. Those are
   application policy and must remain visible edits in the generated module.
10. Reject syntax whose behavior cannot be represented without a silent
    semantic change, including expressions, command files, unsupported actions,
    aggregate job timeouts, and non-Linux runners.

## Generated code contract

Generated modules are intended to be checked in and reviewed. They:

- export `CiSandbox` and a concrete `CIWorkflow` class;
- contain readable runner objects rather than an embedded copy of the YAML;
- use only direct `actions-compat` package exports, so pnpm and no-hoist
  consumers do not need to install transitive dependencies directly;
- preserve a trailing newline and pass TypeScript and Wrangler bundling checks;
- include the normalized definition and compatibility report in the
  `GeneratedWorkflow` return value, but not in the emitted TypeScript.

Generation supports a narrower, statically provable subset than the
object-backed compatibility runtime. Run `reviewGitHubWorkflow()` first, then
treat a generation error as a migration boundary that needs an explicit native
Cloudflare CI design.
