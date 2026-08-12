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
  it('returns an executable actions-compat Workflow module', async () => {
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
      "import { defineGitHubWorkflow, type ParsedGitHubWorkflow } from 'actions-compat';"
    );
    expect(code).toContain(
      "export { CiSandbox } from 'actions-compat/worker';"
    );
    expect(code).toContain('export const testWorkflow = {');
    expect(code).toContain(
      "export const CI = defineGitHubWorkflow(testWorkflow, { unsupported: 'error' });"
    );
  });

  it('reserves CI for the executable Workflow class', async () => {
    const response = await app.request(
      'http://example.test/generate?exportName=CI',
      { method: 'POST', body: source }
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "exportName 'CI' is reserved for the executable Workflow class",
    });
  });
});
