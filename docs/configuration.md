# Configuration reference

Pass runtime options to `importGitHubWorkflow()`, `generateWorkflow()`, or
`defineGitHubWorkflow()`. The generator and review options from
`actions-compat/generate` affect only static analysis and generated code. They
are not embedded into the runtime class.

```ts
import {
  importGitHubWorkflow,
  type ImportGitHubWorkflowOptions,
} from 'actions-compat';

type Bindings = {
  PACKAGE_TOKEN: string;
};

const runtimeOptions = {
  name: 'Repository CI',
  vars: { RELEASE_CHANNEL: 'preview' },
  secrets: { NPM_TOKEN: 'PACKAGE_TOKEN' },
  unsupported: 'error',
  maxLogBytes: 1024 * 1024,
  snapshotRetentionSeconds: 7 * 24 * 60 * 60,
} satisfies ImportGitHubWorkflowOptions<Bindings>;

export { CiSandbox } from 'actions-compat/worker';
export const CI = importGitHubWorkflow<Bindings>(
  '.github/workflows/actions.yml',
  runtimeOptions
);
```

Use the same runtime options with `generateWorkflow()` when the YAML is bundled
as text, or as the second argument to `defineGitHubWorkflow()` when you replace
the YAML file with a generated definition.

## Import options

| Option                     | Behavior                                                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`                     | Supplies a display name when the workflow omits one. The value is limited to 4 KiB of UTF-8 text.                                                                                    |
| `vars`                     | Populates the GitHub `vars` context with string values.                                                                                                                              |
| `secrets`                  | Maps GitHub secret names to Worker secret binding names. Missing or non-string binding values become empty context values and record a warning.                                      |
| `logger`                   | Accepts an async `log(event)` sink. Set it to `false` to disable library logging. The deprecated `warn(warning)` callback is delivered at run completion and capped at 100 warnings. |
| `maxLogBytes`              | Limits each retained stdout and stderr stream. It must be a safe integer from 1,024 bytes through 1 MiB. Overflow fails the step and discards both streams and command-file state.   |
| `ignoreTriggers`           | Bypasses the imported YAML's `on` filters. It does not alter the deployed Cloudflare event trigger.                                                                                  |
| `unsupported`              | Defaults to `'warn'`. Use `'error'` to make execution-bearing unsupported features logical failures. Declarative no-ops remain warnings.                                             |
| `snapshotRetentionSeconds` | Controls intermediate workspace snapshot retention. It must be a positive finite number.                                                                                             |

`generateWorkflow()` also accepts `path`. It does not load that path at
runtime. It identifies the bundled source in validation errors, results, and
logs.

Options are validated and snapshotted when the Workflow class is created.
Invalid static options throw `ActionsCompatConfigurationError` before a
Sandbox starts.

## Required Cloudflare bindings

The Worker needs:

- An Artifacts binding for the pushed source repository.
- A Sandbox container and `CiSandbox` Durable Object binding.
- A Workflow binding for the class returned by `importGitHubWorkflow()`,
  `generateWorkflow()`, or `defineGitHubWorkflow()`.
- An R2 bucket binding and matching `BACKUP_BUCKET_NAME` for workspace
  snapshots.
- `CLOUDFLARE_ACCOUNT_ID` as a Worker variable.
- `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` as Worker secrets.

Create R2 S3 credentials with Object Read & Write access scoped to the snapshot
bucket. `CF_TOKEN` is required only by custom `@cloudflare/ci` runners that ask
for Cloudflare deploy credentials. `actions-compat` does not request it.

See the [basic deployment guide](../examples/basic) for a complete
`wrangler.jsonc` and setup commands.

## Secrets and masking

Workflow secrets are separate Worker bindings. They enter the `secrets` context
only when mapped explicitly:

```ts
type Bindings = {
  PACKAGE_TOKEN: string;
};

const runtimeOptions = {
  secrets: { NPM_TOKEN: 'PACKAGE_TOKEN' },
} satisfies ImportGitHubWorkflowOptions<Bindings>;
```

The GitHub expression `${{ secrets.NPM_TOKEN }}` now reads the
`PACKAGE_TOKEN` Worker binding. Protected runner-control binding names such as
`PATH`, `NODE_OPTIONS`, `ARTIFACTS_*`, `GITHUB_*`, `RUNNER_*`, and
`ACTIONS_COMPAT_*` are rejected.

The Sandbox wrapper removes mapped literal secret values from stdout, stderr,
and command-file envelopes before `@cloudflare/ci` persists the runner result.
Worker-side redaction protects returned outputs, summaries, annotations, names,
warnings, and lifecycle metadata.

`::add-mask::` is also honored, including masks emitted before the retained log
window. Because a dynamic mask cannot be persisted safely into the next fresh
Sandbox, registering one blocks later runner-backed steps in that job with
`DYNAMIC_MASK_RUNNER_BLOCKED`. Worker-only evaluation and adapters can continue,
but their public data remains suppressed. `continue-on-error` can allow the job
to proceed after a blocked step.

Mask registration is limited to 256 distinct values, 256 KiB of mask text, and
64 KiB per command line. Exceeding a bound or using an invalid stop-command
token fails the step and suppresses public data for the rest of the job rather
than returning possibly unmasked values.

Redaction matches literal values. It is not a general secret detector and does
not cover URL-, JSON-, HTML-, or Base64-transformed variants. Explicitly mask a
transformed value before printing or writing it.

## Logs and command data

`maxLogBytes` limits each runner's retained stdout and stderr. Command protocol
files receive a proportional capture budget up to 128 KiB. Exceeding either log
limit fails closed and discards both streams and command-file state, including
outputs and environment changes.

Step summaries have a separate 1 MiB limit. Oversized summaries are discarded
with an annotation and do not change the step result. Changed-path payloads and
local-action metadata also have independent 1 MiB limits.
