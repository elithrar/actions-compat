# actions-compat

<p align="center">
<img width="400" height="75" alt="actions-compat" src="https://github.com/user-attachments/assets/a62bde18-f474-4b56-9c27-ab33215ac787" />
</p>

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
Review and source generation use standard Web APIs and run in Workers or
Node.js. Workflow execution delegates repository and command work to
`@cloudflare/ci`.

## Install

Until the package is published, install it from Git. Your Git credentials need
access to the repository. npm 11 and pnpm 11 need explicit permission to run
the package's generator build:

```json
{
  "allowScripts": {
    "actions-compat": true
  }
}
```

```yaml
# pnpm-workspace.yaml
allowBuilds:
  'actions-compat@git+https://github.com/elithrar/actions-compat.git': true
```

```sh
npm install git+https://github.com/elithrar/actions-compat.git
pnpm add git+https://github.com/elithrar/actions-compat.git
bun add --trust git+ssh://git@github.com/elithrar/actions-compat.git
```

## Review your workflow

Review an existing YAML string before you run it:

```ts
import { reviewGitHubWorkflow } from 'actions-compat/generate';

const actionsYaml = `
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: pnpm test
`;

const report = reviewGitHubWorkflow(
  { source: actionsYaml, path: '.github/workflows/actions.yml' },
  { unsupported: 'error' }
);
```

The same call works in a Worker or Node.js. `unsupported: 'error'` only changes
the review result. It turns known runtime gaps into errors before any workflow
commands run. The report status is:

- `compatible` when it has no findings.
- `compatible-with-warnings` when it has non-error findings, including
  informational adapter findings.
- `blocked` when any finding is an error.

Each finding includes a stable code, behavior, severity, message, and source
location. When there is a clear migration step, it also includes a
recommendation. You can also pass a `ParsedGitHubWorkflow` to the review or
generator.

## Cloudflare requirements

Review and TypeScript generation do not need Cloudflare bindings. Running a
workflow through `@cloudflare/ci` requires:

- Access to [Cloudflare Artifacts], which is currently in closed beta.
- A Workers Paid plan for [Cloudflare Sandbox].
- Wrangler authentication and Docker running when you deploy the Sandbox
  container.
- An Artifacts namespace and repository, plus an R2 bucket and R2 S3 credentials
  for Sandbox snapshots.

The [basic example](./examples/basic) includes a complete Worker, workflow,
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
instead of piecing those bindings together from partial examples.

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
the YAML when the Worker module initializes. Later repository and command work
runs through `@cloudflare/ci`. Set `path` so errors, results, and logs name the
source file. Here, `unsupported` controls runtime behavior. On
`actions-compat/generate`, it only changes the review result.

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
native Cloudflare CI TypeScript source and a static compatibility report instead
of the object-backed compatibility runtime. Given the same `actionsYaml` string,
this call works in Workers or Node.js:

```ts
import { generateWorkflow } from 'actions-compat/generate';

const generated = generateWorkflow(
  { source: actionsYaml, path: '.github/workflows/actions.yml' },
  { unsupported: 'error' }
);

console.log(generated.report.status, generated.code);
```

The generated module declares an explicit `CIWorkflow` subclass with a
`pipeline()` method. Each executable GitHub step becomes its own durable
Cloudflare CI runner. Later steps chain from the preceding `CiRunnerResult`, so
each successful step persists a workspace snapshot and becomes an independent
retry and recovery boundary. Jobs without dependencies still run in parallel,
and `needs` preserves job ordering.

Generation rejects constructs that cannot be lowered faithfully instead of
serializing the GitHub workflow as an object or silently dropping behavior. See
[Native TypeScript generation](./docs/generation.md) for the execution model,
lowering rules, and generated-code contract.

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

Use `unsupported: 'error'` in both review and runtime options if runner
emulation, job containers, services, snapshots, remote actions, non-composite
local actions, or reusable workflow jobs should stop the workflow instead of
falling back. Declarative no-ops still warn.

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
- [Native TypeScript generation](./docs/generation.md): durable runner
  boundaries, snapshot lineage, lowering rules, and generated-code guarantees.

## License

Copyright 2026 actions-compat contributors. Licensed under the
[Apache License, Version 2.0](./LICENSE).

[Cloudflare Artifacts]: https://developers.cloudflare.com/artifacts/
[Cloudflare Sandbox]: https://developers.cloudflare.com/sandbox/
