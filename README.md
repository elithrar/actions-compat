# actions-compat

`actions-compat` lets teams already using Cloudflare Artifacts, Workflows, and
Sandbox run a shell-heavy GitHub Actions workflow without rewriting its YAML
first. It evaluates push filters, expressions, matrices, `needs`, outputs, and
local composite actions, then runs command steps in Cloudflare Sandboxes.

The compatibility layer does not depend on the GitHub Actions service, API,
`GITHUB_TOKEN`, marketplace, cache, or artifact service. Built-in adapters cover
common setup actions. Explicit Git and submodule remotes can still contact their
configured hosts.

Use it in two stages: import the existing workflow, then optionally generate an
editable TypeScript definition that removes the runtime YAML-loading step.

## Install

Until the package is published, install it from Git. Your Git credentials must
have access to the repository. pnpm also needs explicit permission to run the
package's generator build:

```yaml
# pnpm-workspace.yaml
allowBuilds:
  'actions-compat@git+https://github.com/elithrar/actions-compat.git': true
```

```sh
pnpm add git+https://github.com/elithrar/actions-compat.git
```

## Review your workflow

Review compatibility before configuring Cloudflare infrastructure. The
Node-safe `actions-compat/generate` entry point does not import Workers runtime
modules:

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

`unsupported: 'error'` affects this static report only. It promotes known
execution-bearing incompatibilities to errors. A report is:

- `compatible` when it has no findings.
- `compatible-with-warnings` when it has non-error findings, including
  informational adapter findings.
- `blocked` when any finding is an error.

Every finding has a stable code, behavior, severity, message, and source
location. A recommendation is included when there is a concrete migration step.
Review and generation also accept a `ParsedGitHubWorkflow`.

## Before you deploy

Static review and generation need only Node.js 22 or newer, pnpm 11, and access
to the package repository. Running an imported workflow also requires:

- Access to [Cloudflare Artifacts], which is currently in closed beta.
- A Workers Paid plan for [Cloudflare Sandbox].
- Wrangler authentication and Docker running when you deploy the Sandbox
  container.
- An Artifacts namespace and repository, plus an R2 bucket and R2 S3 credentials
  for Sandbox snapshots.

The [basic example](./examples/basic) contains a complete Worker, workflow,
Dockerfile, Wrangler configuration, and deployment walkthrough.

## Run an imported workflow

Export the Sandbox Durable Object and the generated Workflow class from your
Worker:

```ts
import { importGitHubWorkflow } from 'actions-compat';

export { CiSandbox } from 'actions-compat/worker';
export const CI = importGitHubWorkflow('.github/workflows/actions.yml');
```

The workflow path is relative to the pushed repository. On each run,
`@cloudflare/ci` checks out the pushed Artifacts commit into the first Sandbox,
then `actions-compat` loads and evaluates the workflow from that checkout.

The Worker needs `nodejs_compat`, an Artifacts binding, Sandbox container and
Durable Object, Workflow binding, R2 bucket, and matching snapshot settings.
Start from the [complete basic configuration](./examples/basic/wrangler.jsonc)
rather than reconstructing those bindings from a partial fragment.

An Artifacts push starts the Workflow directly. No Queue or HTTP dispatch route
is required. See [Deploy the basic example](./examples/basic) for the create,
deploy, push, and inspection commands.

## Generate an editable TypeScript workflow

`generateWorkflow()` emits an editable definition and the same compatibility
report. Check the report before writing the generated file:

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

Generator options control the emitted export and static report. They are not
embedded as runtime options. Pass runtime configuration separately when you
define the Workflow:

```ts
import {
  defineGitHubWorkflow,
  type ImportGitHubWorkflowOptions,
} from 'actions-compat';
import { workflow } from './ci.generated';

type Bindings = {
  PACKAGE_TOKEN: string;
};

const runtimeOptions = {
  vars: { RELEASE_CHANNEL: 'preview' },
  secrets: { NPM_TOKEN: 'PACKAGE_TOKEN' },
  unsupported: 'error',
} satisfies ImportGitHubWorkflowOptions<Bindings>;

export { CiSandbox } from 'actions-compat/worker';
export const CI = defineGitHubWorkflow<Bindings>(workflow, runtimeOptions);
```

This removes the checked-in YAML dependency and the Sandbox runner used to load
it. It keeps the `actions-compat` executor rather than lowering matrices,
expressions, outputs, or composite actions into native `@cloudflare/ci`
primitives. Re-run the generator when the source workflow changes.

Workflow secrets are injected only when mapped in the runtime options passed to
`importGitHubWorkflow()` or `defineGitHubWorkflow()`.

## Compatibility at a glance

| Category     | Current behavior                                                                                                                                                                                                                  |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Supported    | Push branch, tag, and path filters; `env` maps and run defaults; conditions; command steps; timeouts; `continue-on-error`; matrices; `needs`; outputs; local composite actions; command files; summaries; annotations; and masks. |
| Emulated     | GitHub contexts and the workspace are reconstructed. Supported setup actions use local adapters. Non-Linux labels still run on Linux. Matrix `fail-fast` cannot cancel commands that have already started.                        |
| Warned no-op | Permissions, concurrency, GitHub environments, containers, services, custom snapshots, unsupported adapter inputs, GitHub caches and artifacts, unsupported remote actions, unsupported local action runtimes, and `hashFiles()`. |
| Skipped      | False conditions, push-filter mismatches, Artifacts ref deletions, matrix entries stopped by fail-fast, and reusable workflow jobs.                                                                                               |
| Error        | Invalid workflows, paths, graphs, or matrices; unsupported concurrent-step syntax; runner or protocol failures; and execution-bearing unsupported features when `unsupported: 'error'` is set.                                    |

The most important runtime differences are:

- Only `push` workflows execute. Other events can be reviewed but are skipped.
- Each command runs in a fresh Sandbox. Only filesystem state under
  `/workspace` crosses the step boundary.
- GitHub-hosted caches, artifacts, service containers, and arbitrary marketplace
  actions are not available.
- Registering a dynamic `::add-mask::` value blocks later runner-backed steps in
  that job because the raw mask cannot be persisted safely into another
  Sandbox.

Set `unsupported: 'error'` at review and runtime boundaries when runner
emulation, job containers, services, snapshots, remote actions, non-composite
local actions, or reusable workflow jobs must fail instead of degrading.
Declarative no-ops remain warnings.

See the [full compatibility reference](./docs/compatibility.md) for supported
syntax, contexts, adapters, and limits.

## Examples

The [examples catalog](./examples) includes runnable workflows and intentional
strict-review fixtures adapted from GitHub's documentation, Cloudflare's Workers
SDK, Zod, and Execa. From a source checkout, run:

```sh
pnpm examples:check
```

The check parses, reviews, and generates TypeScript from every workflow, then
verifies its expected strict-review status and blocker codes.

## Reference

- [Compatibility](./docs/compatibility.md): triggers, jobs, contexts, action
  adapters, limits, and no-op behavior.
- [Runtime](./docs/runtime.md): execution, workspaces, results, failures,
  warnings, and logging.
- [Configuration](./docs/configuration.md): import options, bindings, secrets,
  masking, retention, and log limits.

## License

Copyright 2026 actions-compat contributors. Licensed under the
[Apache License, Version 2.0](./LICENSE).

[Cloudflare Artifacts]: https://developers.cloudflare.com/artifacts/
[Cloudflare Sandbox]: https://developers.cloudflare.com/sandbox/
