# Hono review and generation API

This Worker accepts a GitHub Actions workflow as the request body. `POST /review`
returns the compatibility report as JSON. `POST /generate` returns a TypeScript
module as `workflow.ts`. The module exports `CiSandbox` and an editable native
`CIWorkflow` subclass whose `pipeline()` contains concrete `ci.runner()` calls.
Each executable source step gets a separate durable runner, and later steps
restore the workspace snapshot produced by the preceding runner.

Start the Worker from the repository root:

```sh
npx wrangler dev --config examples/hono-api/wrangler.jsonc
```

Review a workflow and treat known runtime gaps as errors:

```sh
curl --data-binary @.github/workflows/build-test.yml \
  'http://localhost:8787/review?path=.github/workflows/build-test.yml&unsupported=error'
```

Generate a named native Workflow class from the same workflow:

```sh
curl --data-binary @.github/workflows/build-test.yml \
  'http://localhost:8787/generate?path=.github/workflows/build-test.yml&unsupported=error&exportName=buildTest' \
  --output workflow.ts
```

Reproduce the deployed ask-bonk example end to end:

```sh
curl -fsSL https://raw.githubusercontent.com/Cloudflare-Studio/ask-bonk/main/.github/workflows/test.yml | curl -fsS --data-binary @- 'https://actions-compat-hono-api.silverlock.workers.dev/generate?path=.github%2Fworkflows%2Ftest.yml&unsupported=error'
```

Both routes accept `path` and `unsupported=warn|error`. `/generate` also accepts
`exportName` as the native class name and defaults it to `CI`. Native generation
fails with a contextual 400 response when a GitHub construct cannot be lowered
without changing its behavior. Request bodies are limited to 1 MiB.
