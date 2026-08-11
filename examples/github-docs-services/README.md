# GitHub Docs: PostgreSQL service

This review fixture is adapted from GitHub's
[PostgreSQL service-container](https://docs.github.com/en/actions/tutorials/use-containerized-services/create-postgresql-service-containers)
guide.
[See the pinned GitHub Docs source](https://github.com/github/docs/blob/5cc4248e19d93bdcf592090568afb2a25b0ad8da/content/actions/tutorials/use-containerized-services/create-postgresql-service-containers.md)
for the version adapted here.

It is intentionally not runnable through `actions-compat`: Sandbox runners do
not start GitHub job services. Run
`reviewGitHubWorkflow(input, { unsupported: 'error' })` to see the service
declaration reported as a migration blocker before execution.
