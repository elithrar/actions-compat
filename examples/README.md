# Workflow examples

These examples are small, reviewable workflow inputs for `actions-compat`.
Copy the patterns you need rather than treating every command as appropriate for
your repository.

| Example                                                  | Source                                 | What it demonstrates                                                                |
| -------------------------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------- |
| [`basic`](./basic)                                       | Minimal project                        | A deployable Worker, checkout, Node and pnpm setup, lint, and tests.                |
| [`hono-api`](./hono-api)                                 | Hono                                   | POST endpoints for JSON compatibility reports and generated TypeScript.             |
| [`matrix-needs`](./matrix-needs)                         | GitHub workflow syntax                 | Matrices, `needs`, outputs, conditions, and a local composite action.               |
| [`github-docs-node`](./github-docs-node)                 | GitHub Node.js documentation           | A conventional npm test matrix that passes strict compatibility review.             |
| [`github-docs-services`](./github-docs-services)         | GitHub service-container documentation | An intentionally blocked review fixture for PostgreSQL services.                    |
| [`workers-sdk-paths-filter`](./workers-sdk-paths-filter) | Cloudflare Workers SDK                 | Changed-path filtering, conditional package checks, and step summaries.             |
| [`zod-typescript-matrix`](./zod-typescript-matrix)       | Zod                                    | A TypeScript-version matrix with a conditional test step.                           |
| [`execa-review`](./execa-review)                         | Execa                                  | A real-world review fixture with cross-platform runners, cache, and remote actions. |

The runnable examples use only `push` because that is the event currently
executed by `actions-compat`. Review fixtures intentionally retain selected
unsupported features so `reviewGitHubWorkflow(..., { unsupported: 'error' })`
can show the migration blockers.

From a source checkout, run `pnpm examples:check` to parse, review, and generate
TypeScript from every shipped workflow. The check also locks each example's
expected strict-review status and blocker codes.

Third-party provenance and license notices are recorded in
[`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
