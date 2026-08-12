# Hono review and generation API

This Worker accepts a GitHub Actions workflow as the request body. `POST /review`
returns the compatibility report as JSON. `POST /generate` returns a TypeScript
module as `workflow.ts`. The module exports the editable parsed definition,
`CiSandbox`, and an executable `CI` class created with `defineGitHubWorkflow()`.

Start the Worker from the repository root:

```sh
pnpm exec wrangler dev --config examples/hono-api/wrangler.jsonc
```

Review a workflow and treat known runtime gaps as errors:

```sh
curl --data-binary @.github/workflows/build-test.yml \
  'http://localhost:8787/review?path=.github/workflows/build-test.yml&unsupported=error'
```

Generate a named TypeScript export from the same workflow:

```sh
curl --data-binary @.github/workflows/build-test.yml \
  'http://localhost:8787/generate?path=.github/workflows/build-test.yml&unsupported=error&exportName=buildTest' \
  --output workflow.ts
```

Both routes accept `path` and `unsupported=warn|error`. For generated modules,
`unsupported` is also embedded in the executable Workflow options. `/generate`
accepts `exportName` for the parsed definition. It must be a valid JavaScript
identifier other than the reserved `CI` export. Request bodies are limited to 1
MiB. Invalid workflow input or query parameters return a JSON error with status 400.
