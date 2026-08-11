# actions-compat

`actions-compat` lets teams already using Cloudflare Artifacts, Workflows, and
Sandbox run a shell-heavy GitHub Actions workflow without rewriting its YAML
first. It evaluates push filters, expressions, matrices, `needs`, outputs, and
local composite actions, then runs command steps in Cloudflare Sandboxes.

The compatibility layer does not depend on the GitHub Actions service, API,
`GITHUB_TOKEN`, marketplace, cache, or artifact service. Built-in adapters cover
common setup actions. Explicit Git and submodule remotes can still contact their
configured hosts.

Import the workflow from the pushed repository, or bundle its YAML with the
Worker and generate the Workflow class without a runtime YAML-loading step.

## Install

Until the package is published, install it from Git. Your Git credentials must
have access to the repository. pnpm needs explicit permission to run the
package's generator build:

```yaml
# pnpm-workspace.yaml
allowBuilds:
  'actions-compat@git+https://github.com/elithrar/actions-compat.git': true
```

```sh
npm install git+https://github.com/elithrar/actions-compat.git
pnpm add git+https://github.com/elithrar/actions-compat.git
bun add --trust git+https://github.com/elithrar/actions-compat.git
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

Static review and TypeScript source generation need only Node.js 22 or newer,
pnpm 11, and access to the package repository. Running a workflow also
requires:

- Access to [Cloudflare Artifacts], which is currently in closed beta.
- A Workers Paid plan for [Cloudflare Sandbox].
- Wrangler authentication and Docker running when you deploy the Sandbox
  container.
- An Artifacts namespace and repository, plus an R2 bucket and R2 S3 credentials
  for Sandbox snapshots.

The [basic example](./examples/basic) contains a complete Worker, workflow,
Dockerfile, Wrangler configuration, and deployment walkthrough.

## Run an imported workflow

Export the Sandbox Durable Object and the returned Workflow class from your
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

## Generate a TypeScript workflow

When the workflow YAML is already available as a string in the Worker, parse it
and create the Cloudflare Workflow class directly:

```ts
import actionsYaml from '../.github/workflows/actions.yml';
import { generateWorkflow } from 'actions-compat';

type Bindings = {
  PACKAGE_TOKEN: string;
};

export { CiSandbox } from 'actions-compat/worker';
export const CI = generateWorkflow<Bindings>(actionsYaml, {
  path: '.github/workflows/actions.yml',
  vars: { RELEASE_CHANNEL: 'preview' },
  secrets: { NPM_TOKEN: 'PACKAGE_TOKEN' },
  unsupported: 'error',
});
```

The root `actions-compat` export returns a Worker class. It parses and validates
the YAML when the Worker module initializes, and it avoids the Sandbox runner
used to load an imported workflow file. `path` supplies context for validation
errors, results, and logs. Here, `unsupported` controls runtime behavior. On the
`actions-compat/generate` entry point, it controls static report severity.

With plain Wrangler, load YAML imports as strings with a
[Text module rule](https://developers.cloudflare.com/workers/wrangler/configuration/#bundling):

```jsonc
{
  "rules": [
    {
      "type": "Text",
      "globs": ["**/*.yml"],
      "fallthrough": true,
    },
  ],
}
```

Declare the import type in a `.d.ts` file:

```ts
declare module '*.yml' {
  const source: string;
  export default source;
}
```

Use `generateWorkflow()` from `actions-compat/generate` when you need editable
TypeScript source and a static compatibility report instead of a Worker class.

Workflow secrets are injected only when mapped in the runtime options passed to
`importGitHubWorkflow()`, `generateWorkflow()`, or `defineGitHubWorkflow()`.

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
