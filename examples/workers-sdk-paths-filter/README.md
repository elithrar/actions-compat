# Workers SDK-style changed-path check

This workflow is adapted from the Cloudflare Workers SDK
[Local Explorer UI E2E workflow](https://github.com/cloudflare/workers-sdk/blob/72154fde812da6f5ca996b8657827137cb7746ee/.github/workflows/e2e-local-explorer-ui.yml).

The original pull-request workflow, remote-cache secrets, Playwright work, and
artifact upload are reduced to a push-triggered package check. The example keeps
the useful core: `dorny/paths-filter`, conditional setup and execution, package
scoping, and `$GITHUB_STEP_SUMMARY`.

`reviewGitHubWorkflow(..., { unsupported: 'error' })` reports
`compatible-with-warnings` with informational adapter findings. Its commands
assume a Workers SDK checkout.
