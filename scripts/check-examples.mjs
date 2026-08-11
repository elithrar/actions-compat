import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const examplesDirectory = join(packageDirectory, 'examples');
const require = createRequire(import.meta.url);
const {
  generateWorkflow,
  reviewGitHubWorkflow,
} = require('../dist/generate/index.cjs');
const expectedStatuses = new Map([
  [
    'examples/basic/.github/workflows/actions.yml',
    { status: 'compatible-with-warnings' },
  ],
  [
    'examples/execa-review/.github/workflows/actions.yml',
    {
      status: 'blocked',
      findings: [
        'RUNNER_OS_EMULATED',
        'GITHUB_SERVICE_ACTION_NOOP',
        'REMOTE_ACTION_UNSUPPORTED',
      ],
    },
  ],
  [
    'examples/github-docs-node/.github/workflows/actions.yml',
    { status: 'compatible-with-warnings' },
  ],
  [
    'examples/github-docs-services/.github/workflows/actions.yml',
    { status: 'blocked', findings: ['JOB_SERVICES_NOOP'] },
  ],
  [
    'examples/matrix-needs/.github/workflows/actions.yml',
    { status: 'compatible-with-warnings' },
  ],
  [
    'examples/workers-sdk-paths-filter/.github/workflows/actions.yml',
    { status: 'compatible-with-warnings' },
  ],
  [
    'examples/zod-typescript-matrix/.github/workflows/actions.yml',
    { status: 'compatible-with-warnings' },
  ],
]);

const workflowPaths = findWorkflowPaths(examplesDirectory).map((path) =>
  relative(packageDirectory, path).split(sep).join('/')
);

for (const path of workflowPaths) {
  const expected = expectedStatuses.get(path);
  if (!expected) {
    throw new Error(
      `Example workflow is missing a review expectation: ${path}`
    );
  }
  const source = readFileSync(resolve(packageDirectory, path), 'utf8');
  const report = reviewGitHubWorkflow(
    { source, path },
    { unsupported: 'error' }
  );
  if (report.status !== expected.status) {
    throw new Error(
      `${path} review status changed from ${expected.status} to ${report.status}`
    );
  }
  const findingCodes = new Set(report.findings.map((finding) => finding.code));
  for (const code of expected.findings ?? []) {
    if (!findingCodes.has(code)) {
      throw new Error(`${path} no longer reports expected finding ${code}`);
    }
  }
  const generated = generateWorkflow(
    { source, path },
    { unsupported: 'error' }
  );
  if (!generated.code.includes('satisfies ParsedGitHubWorkflow')) {
    throw new Error(`${path} did not produce a TypeScript workflow definition`);
  }
}

const missingWorkflows = [...expectedStatuses.keys()].filter(
  (path) => !workflowPaths.includes(path)
);
if (missingWorkflows.length > 0) {
  throw new Error(
    `Expected example workflows are missing:\n${missingWorkflows.join('\n')}`
  );
}

console.log(`examples: ${workflowPaths.length} workflows checked`);

function findWorkflowPaths(directory) {
  const paths = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      paths.push(...findWorkflowPaths(path));
    } else if (
      path.includes(`${sep}.github${sep}workflows${sep}`) &&
      (entry.name.endsWith('.yml') || entry.name.endsWith('.yaml'))
    ) {
      paths.push(path);
    }
  }
  return paths.sort();
}
