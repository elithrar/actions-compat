import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const packageJson = JSON.parse(
  readFileSync(join(packageDirectory, 'package.json'), 'utf8')
);
const typescriptClis = [
  fileURLToPath(
    new URL('../node_modules/@typescript/typescript6/bin/tsc6', import.meta.url)
  ),
  fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)),
];
const thirdPartyLicenseEntry = 'package/dist/generate/THIRD_PARTY_LICENSES';
const thirdPartyLicenseMarkers = [
  '@actions/expressions@0.3.61',
  '@actions/workflow-parser@0.3.61',
  'cronstrue@2.59.0',
  'yaml@2.9.0',
  'Copyright GitHub',
  'Copyright (c) 2017 Brady Holt',
  'Copyright Eemeli Aro <eemeli@gmail.com>',
  'Permission is hereby granted',
  'Permission to use, copy, modify, and/or distribute this software',
];

const temporaryDirectory = mkdtempSync(
  join(tmpdir(), 'actions-compat-package-')
);
const statusBeforePack = gitStatus();

try {
  execFileSync('pnpm', ['pack', '--pack-destination', temporaryDirectory], {
    cwd: packageDirectory,
    stdio: 'inherit',
  });
  const archive = readdirSync(temporaryDirectory).find((name) =>
    name.endsWith('.tgz')
  );
  if (!archive) {
    throw new Error('pnpm pack did not produce a package archive');
  }
  const archiveEntries = execFileSync(
    'tar',
    ['-tzf', join(temporaryDirectory, archive)],
    { encoding: 'utf8' }
  )
    .split('\n')
    .filter(Boolean);
  const sourceDeclarations = archiveEntries.filter(
    (entry) => entry.startsWith('package/src/') && entry.endsWith('.d.ts')
  );
  if (sourceDeclarations.length > 0) {
    throw new Error(
      `Packed archive contains generated source declarations:\n${sourceDeclarations.join('\n')}`
    );
  }
  if (!archiveEntries.includes(thirdPartyLicenseEntry)) {
    throw new Error(`Packed archive is missing ${thirdPartyLicenseEntry}`);
  }
  const statusAfterPack = gitStatus();
  if (statusAfterPack !== statusBeforePack) {
    throw new Error('pnpm pack changed the repository worktree');
  }
  execFileSync(
    'tar',
    ['-xzf', join(temporaryDirectory, archive), '-C', temporaryDirectory],
    { stdio: 'inherit' }
  );
  const thirdPartyLicenses = readFileSync(
    join(temporaryDirectory, thirdPartyLicenseEntry),
    'utf8'
  );
  for (const marker of thirdPartyLicenseMarkers) {
    if (!thirdPartyLicenses.includes(marker)) {
      throw new Error(
        `Packed third-party licenses are missing ${JSON.stringify(marker)}`
      );
    }
  }

  const consumer = join(temporaryDirectory, 'consumer');
  const modules = join(consumer, 'node_modules');
  mkdirSync(modules, { recursive: true });
  symlinkSync(
    join(temporaryDirectory, 'package'),
    join(modules, 'actions-compat')
  );
  const temporaryModules = join(temporaryDirectory, 'node_modules');
  const consumerDependencies = new Set([
    ...Object.keys(packageJson.dependencies),
    '@cloudflare/workers-types',
  ]);
  for (const dependency of consumerDependencies) {
    linkInstalledPackage(dependency, temporaryModules);
  }
  writeFileSync(
    join(consumer, 'package.json'),
    `${JSON.stringify({ private: true, type: 'module' }, null, 2)}\n`
  );
  writeFileSync(
    join(consumer, 'smoke.mjs'),
    `import {
  ActionsCompatConfigurationError,
  generateWorkflow,
  reviewGitHubWorkflow,
} from 'actions-compat/generate';

const source = 'on: push\\njobs:\\n  test:\\n    runs-on: ubuntu-latest\\n    steps:\\n      - run: echo ok\\n';
const generated = generateWorkflow({ source, path: '.github/workflows/ci.yml' });
const report = reviewGitHubWorkflow({ source, path: '.github/workflows/ci.yml' });
if (!generated.code.includes('ParsedGitHubWorkflow') || report.status !== 'compatible') {
  throw new Error('Packed ESM generator smoke test failed');
}
try {
  generateWorkflow(source, { exportName: 'not-valid' });
  throw new Error('Expected invalid exportName to fail');
} catch (error) {
  if (!(error instanceof ActionsCompatConfigurationError)) {
    throw error;
  }
}
`
  );
  writeFileSync(
    join(consumer, 'smoke.cjs'),
    `const {
  ActionsCompatConfigurationError,
  generateWorkflow,
  reviewGitHubWorkflow,
} = require('actions-compat/generate');

const source = 'on: push\\njobs:\\n  test:\\n    runs-on: ubuntu-latest\\n    steps:\\n      - run: echo ok\\n';
const generated = generateWorkflow({ source, path: '.github/workflows/ci.yml' });
const report = reviewGitHubWorkflow({ source, path: '.github/workflows/ci.yml' });
if (!generated.code.includes('ParsedGitHubWorkflow') || report.status !== 'compatible') {
  throw new Error('Packed CommonJS generator smoke test failed');
}
try {
  generateWorkflow(source, { exportName: 'not-valid' });
  throw new Error('Expected invalid exportName to fail');
} catch (error) {
  if (!(error instanceof ActionsCompatConfigurationError)) {
    throw error;
  }
}
`
  );
  writeFileSync(
    join(consumer, 'consumer.ts'),
    `import {
  ActionsCompatConfigurationError,
  generateWorkflow,
  reviewGitHubWorkflow,
  type GeneratedWorkflow,
  type WorkflowCompatibilityReport,
  type WorkflowSourceInput,
} from 'actions-compat/generate';

const input: WorkflowSourceInput = {
  source: 'on: push\\njobs:\\n  test:\\n    runs-on: ubuntu-latest\\n    steps: []\\n',
  path: '.github/workflows/ci.yml',
};
const generated: GeneratedWorkflow = generateWorkflow(input);
const report: WorkflowCompatibilityReport = reviewGitHubWorkflow(input);
const error = new ActionsCompatConfigurationError(
  'exportName',
  'must be valid'
);
void [generated, report, error];
`
  );
  writeFileSync(
    join(consumer, 'worker-consumer.ts'),
    `import {
  generateWorkflow,
  type GitHubWorkflowClass,
} from 'actions-compat';
import {
  CiSandbox,
  type DirectoryBackup,
  type RunnerOptions,
} from 'actions-compat/worker';

type Bindings = { PACKAGE_TOKEN: string };
const Workflow: GitHubWorkflowClass<Bindings> = generateWorkflow<Bindings>(
  'on: push\\njobs:\\n  test:\\n    runs-on: ubuntu-latest\\n',
  {
    path: '.github/workflows/ci.yml',
    secrets: { NPM_TOKEN: 'PACKAGE_TOKEN' },
  }
);
declare const directoryBackup: DirectoryBackup;
declare const runnerOptions: RunnerOptions;
void [Workflow, CiSandbox, directoryBackup, runnerOptions];
`
  );
  writeFileSync(
    join(consumer, 'tsconfig.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          lib: ['ES2022'],
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          strict: true,
          skipLibCheck: false,
          noEmit: true,
          types: [],
          verbatimModuleSyntax: true,
        },
        include: ['consumer.ts'],
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(consumer, 'tsconfig.worker.json'),
    `${JSON.stringify(
      {
        compilerOptions: {
          target: 'ESNext',
          lib: ['ESNext'],
          module: 'ESNext',
          moduleResolution: 'Bundler',
          strict: true,
          skipLibCheck: true,
          noEmit: true,
          types: ['@cloudflare/workers-types', 'node'],
          verbatimModuleSyntax: true,
        },
        include: ['worker-consumer.ts'],
      },
      null,
      2
    )}\n`
  );
  execFileSync(process.execPath, [join(consumer, 'smoke.mjs')], {
    cwd: consumer,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, [join(consumer, 'smoke.cjs')], {
    cwd: consumer,
    stdio: 'inherit',
  });
  for (const typescriptCli of typescriptClis) {
    for (const project of ['tsconfig.json', 'tsconfig.worker.json']) {
      execFileSync(
        process.execPath,
        [typescriptCli, '--project', join(consumer, project)],
        {
          cwd: consumer,
          stdio: 'inherit',
        }
      );
    }
  }
} finally {
  rmSync(temporaryDirectory, { recursive: true, force: true });
}

function linkInstalledPackage(name, modules) {
  const link = join(modules, name);
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(join(packageDirectory, 'node_modules', name), link);
}

function gitStatus() {
  return execFileSync(
    'git',
    ['status', '--porcelain=v1', '--untracked-files=all'],
    {
      cwd: packageDirectory,
      encoding: 'utf8',
    }
  );
}
