# Basic deployment

This example deploys one `actions-compat` Worker and starts it when a commit is
pushed to a Cloudflare Artifacts repository. Its workflow checks out the
source, installs Node and pnpm, then runs the repository's lint and test scripts.

## Prerequisites

You need:

- Access to [Cloudflare Artifacts], which is currently in closed beta.
- A Workers Paid plan for [Cloudflare Sandbox].
- Node.js 22 or newer, pnpm 11, Wrangler authentication, Git, and Docker.
- Your Cloudflare account ID.

Clone the repository, install its dependencies, and authenticate Wrangler:

```sh
git clone https://github.com/elithrar/actions-compat.git
cd actions-compat
pnpm install --frozen-lockfile
pnpm exec wrangler login
```

## Create the repository and snapshot bucket

Choose an Artifacts namespace. Creating the first repository creates the
namespace when it does not already exist:

```sh
pnpm exec wrangler artifacts repos create actions-compat-basic \
  --namespace example-namespace \
  --default-branch main

pnpm exec wrangler r2 bucket create actions-compat-basic-backups
```

In the Cloudflare dashboard, create [R2 S3 credentials] with **Object Read &
Write** access scoped to `actions-compat-basic-backups`. Copy the Access Key ID
and Secret Access Key when they are shown.

## Configure the Worker

Update [`wrangler.jsonc`](./wrangler.jsonc):

- Replace both `example-namespace` values with your Artifacts namespace.
- Replace `example-repository` with `actions-compat-basic`, or with the
  repository name you chose.
- Replace `your-cloudflare-account-id` with your account ID.
- If you renamed the R2 bucket, update both `bucket_name` and
  `BACKUP_BUCKET_NAME`.

The default Dockerfile uses Cloudflare's Sandbox image. Docker must be running
when Wrangler builds and uploads it.

## Deploy and add snapshot credentials

```sh
pnpm exec wrangler deploy --config examples/basic/wrangler.jsonc

pnpm exec wrangler secret put R2_ACCESS_KEY_ID \
  --config examples/basic/wrangler.jsonc

pnpm exec wrangler secret put R2_SECRET_ACCESS_KEY \
  --config examples/basic/wrangler.jsonc
```

Enter the R2 Access Key ID and Secret Access Key at the prompts. Confirm that
the Sandbox container is available:

```sh
pnpm exec wrangler containers list
```

## Push source and inspect the run

Read the repository metadata and mint a short-lived write token:

```sh
pnpm exec wrangler artifacts repos get actions-compat-basic \
  --namespace example-namespace \
  --json

pnpm exec wrangler artifacts repos issue-token actions-compat-basic \
  --namespace example-namespace \
  --scope write \
  --ttl 3600 \
  --json
```

Set `ARTIFACTS_REMOTE` to the returned repository `remote` and
`ARTIFACTS_TOKEN` to the full returned token. Keep the token out of the remote
URL as described in the [Artifacts Git protocol] guide, then push the commit
that contains the workflow and the scripts it calls:

```sh
git -c http.extraHeader="Authorization: Bearer $ARTIFACTS_TOKEN" \
  push "$ARTIFACTS_REMOTE" HEAD:main
```

The Artifacts event starts `actions-compat-basic`. Inspect its latest instance:

```sh
pnpm exec wrangler workflows instances describe \
  actions-compat-basic latest \
  --config examples/basic/wrangler.jsonc
```

The trigger ignores Markdown-only pushes because
[`actions.yml`](./.github/workflows/actions.yml) contains `paths-ignore` for
`**/*.md`.

[Cloudflare Artifacts]: https://developers.cloudflare.com/artifacts/
[Cloudflare Sandbox]: https://developers.cloudflare.com/sandbox/
[Artifacts Git protocol]: https://developers.cloudflare.com/artifacts/api/git-protocol/
[R2 S3 credentials]: https://developers.cloudflare.com/r2/api/tokens/
