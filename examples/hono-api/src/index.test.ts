import { describe, expect, it } from 'vitest';
import app from './index';

const source = `
name: Test
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: npm test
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
      "import { CIWorkflow, type CiContext, type CiParams, type CloudflareArtifacts, type CloudflareWorkflowEvent, type CloudflareWorkflowStep } from 'actions-compat';"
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
    expect(code).toContain('await ci.runner({');
    expect(code).toContain('npm test');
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
