import { describe, expect, it } from 'vitest';
import app from './index';

const source = `
name: Test
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: latest
      - run: bun install --frozen-lockfile
      - run: bun test
`;

describe('Hono generation API', () => {
  it('returns an explicit native Cloudflare CI Workflow module', async () => {
    const response = await app.request(
      'http://example.test/generate?path=.github/workflows/test.yml&unsupported=error&exportName=testWorkflow',
      { method: 'POST', body: source }
    );
    const code = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/typescript; charset=utf-8'
    );
    expect(code).toContain(
      '  CIWorkflow,\n  type CiContext,\n  type CiParams,\n  type CloudflareArtifacts,'
    );
    expect(code).toContain(
      "export { CiSandbox } from 'actions-compat/worker';"
    );
    expect(code).not.toContain("from '@cloudflare/ci'");
    expect(code).toContain(
      'export class testWorkflow extends CIWorkflow<CloudflareArtifacts>'
    );
    expect(code).toContain("fetch: () => new Response('Not Found'");
    expect(code).toContain('protected async pipeline(');
    expect(code).toContain('let workspace = await ci.runner({');
    expect(code).toContain('workspace = await workspace.runner({');
    expect(code).toContain('await workspace.runner({');
    expect(code).toContain('bun install --frozen-lockfile');
    expect(code).toContain('bun test');
    expect(code).not.toContain('defineGitHubWorkflow');
    expect(code).not.toContain('ParsedGitHubWorkflow');
  });

  it('uses CI as the default exported Workflow class', async () => {
    const response = await app.request('http://example.test/generate', {
      method: 'POST',
      body: source,
    });
    const code = await response.text();

    expect(response.status).toBe(200);
    expect(code).toContain('export class CI extends CIWorkflow');
  });
});
