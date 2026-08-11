# Execa compatibility review

This review fixture is reduced from Execa's
[CI workflow](https://github.com/sindresorhus/execa/blob/8017b279e19347efaf2587711c2d57dbd4330740/.github/workflows/main.yml).

It intentionally retains the cross-platform runner matrix, `actions/cache`,
Lychee, and Codecov. These are useful examples of findings that should be
resolved before migration: non-Linux runners are emulated on Linux, GitHub cache
actions are no-ops, and arbitrary remote actions are not downloaded.

Run `reviewGitHubWorkflow(input, { unsupported: 'error' })` and expect a blocked
report. This fixture is for review and generation testing, not execution.
