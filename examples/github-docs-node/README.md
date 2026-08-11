# GitHub Docs: Node.js CI

This is the conventional Node.js test workflow from GitHub's
[building and testing Node.js](https://docs.github.com/en/actions/tutorials/build-and-test-code/nodejs)
guide, reduced to the parts `actions-compat` can execute faithfully.
[See the pinned GitHub Docs source](https://github.com/github/docs/blob/5cc4248e19d93bdcf592090568afb2a25b0ad8da/content/actions/tutorials/build-and-test-code/nodejs.md)
for the version adapted here.

It demonstrates checkout, Node setup, an npm install, an optional build, tests,
and a current LTS Node-version matrix. The cache and package-publishing variants
are intentionally omitted because those integrations are not fully emulated.

`reviewGitHubWorkflow(..., { unsupported: 'error' })` reports
`compatible-with-warnings` with informational checkout and Node setup adapter
findings.
