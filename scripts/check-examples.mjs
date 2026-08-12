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
    {
      status: 'compatible-with-warnings',
      generationError: 'workflow.on.push.paths-ignore',
    },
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
      generationError: 'workflow.jobs.test.strategy',
    },
  ],
  [
    'examples/github-docs-node/.github/workflows/actions.yml',
    {
      status: 'compatible-with-warnings',
      generationError: 'workflow.jobs.test.strategy',
    },
  ],
  [
    'examples/github-docs-services/.github/workflows/actions.yml',
    {
      status: 'blocked',
      findings: ['JOB_SERVICES_NOOP'],
      generationError: 'workflow.jobs.test.services',
    },
  ],
  [
    'examples/matrix-needs/.github/workflows/actions.yml',
    {
      status: 'compatible-with-warnings',
      generationError: 'workflow.on.push.paths',
    },
  ],
  [
    'examples/workers-sdk-paths-filter/.github/workflows/actions.yml',
    {
      status: 'compatible-with-warnings',
      generationError: 'workflow.on.push.paths',
    },
  ],
  [
    'examples/zod-typescript-matrix/.github/workflows/actions.yml',
    {
      status: 'compatible-with-warnings',
      generationError: 'workflow.jobs.test.strategy',
    },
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
  try {
    const generated = generateWorkflow(
      { source, path },
      { unsupported: 'error' }
    );
    if (expected.generationError) {
      throw new Error(
        `${path} unexpectedly generated despite ${expected.generationError}`
      );
    }
    for (const marker of [
      'extends CIWorkflow',
      'protected async pipeline(',
      'ci.runner({',
    ]) {
      if (!generated.code.includes(marker)) {
        throw new Error(`${path} did not generate native marker ${marker}`);
      }
    }
  } catch (error) {
    if (
      !expected.generationError ||
      typeof error !== 'object' ||
      error === null ||
      error.option !== expected.generationError
    ) {
      throw error;
    }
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
