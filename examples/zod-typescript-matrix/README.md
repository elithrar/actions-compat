# Zod-style TypeScript matrix

This workflow is adapted from Zod's
[test workflow](https://github.com/colinhacks/zod/blob/2d90846af918af9602e088812d63a035d47cdbe4/.github/workflows/test.yml).

It keeps the TypeScript-version matrix, pnpm setup, build, tests, and the
conditional compatibility step. Pull-request triggers and unrelated jobs are
omitted so the example focuses on the supported push execution path.

`reviewGitHubWorkflow(..., { unsupported: 'error' })` reports
`compatible-with-warnings` with informational adapter findings. Its commands
assume a Zod checkout.
