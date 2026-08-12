import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const packageJson = JSON.parse(
  readFileSync(join(packageDirectory, 'package.json'), 'utf8')
);
if (packageJson.scripts?.prepare !== 'node scripts/build-generator.mjs') {
  throw new Error(
    'Git installs must build the generator from the prepare lifecycle'
  );
}
const typescriptClis = [
  fileURLToPath(
    new URL('../node_modules/@typescript/typescript6/bin/tsc6', import.meta.url)
  ),
  fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url)),
];
const wranglerCli = fileURLToPath(
  new URL('../node_modules/wrangler/bin/wrangler.js', import.meta.url)
);
const thirdPartyLicenseEntry = 'package/dist/generate/THIRD_PARTY_LICENSES';
const generatorRuntimeEntries = [
  'package/dist/generate/index.mjs',
  'package/dist/generate/index.cjs',
];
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
  for (const entry of generatorRuntimeEntries) {
    if (!archiveEntries.includes(entry)) {
      throw new Error(`Packed archive is missing ${entry}`);
    }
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
  for (const entry of generatorRuntimeEntries) {
    const generatorBundle = readFileSync(
      join(temporaryDirectory, entry),
      'utf8'
    );
    const importedBuiltins = [
      ...generatorBundle.matchAll(
        /(?:\bfrom\s+|\bimport\s*\(|\brequire\s*\()\s*["']([^"']+)["']/g
      ),
    ]
      .map((match) => match[1])
      .filter((specifier) => specifier && isBuiltin(specifier));
    if (importedBuiltins.length > 0) {
      throw new Error(
        `${entry} imports Node.js built-ins: ${[...new Set(importedBuiltins)].join(', ')}`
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
  const packageModules = join(temporaryDirectory, 'package', 'node_modules');
  mkdirSync(packageModules, { recursive: true });
  for (const dependency of Object.keys(packageJson.dependencies)) {
    linkInstalledPackage(dependency, packageModules);
  }
  linkInstalledPackage('@cloudflare/workers-types', modules);
  if (existsSync(join(modules, '@cloudflare', 'ci'))) {
    throw new Error(
      'Packed consumer smoke test unexpectedly hoisted @cloudflare/ci'
    );
  }
  writeFileSync(
    join(consumer, 'package.json'),
    `${JSON.stringify({ private: true, type: 'module' }, null, 2)}\n`
  );
  writeFileSync(
    join(consumer, 'smoke.mjs'),
    `import { writeFileSync } from 'node:fs';
import {
  ActionsCompatConfigurationError,
  generateWorkflow,
  reviewGitHubWorkflow,
} from 'actions-compat/generate';

const source = 'on: push\\njobs:\\n  test:\\n    runs-on: ubuntu-latest\\n    steps:\\n      - run: echo ok\\n';
const generated = generateWorkflow({ source, path: '.github/workflows/ci.yml' });
const report = reviewGitHubWorkflow({ source, path: '.github/workflows/ci.yml' });
if (!generated.code.includes('extends CIWorkflow') || !generated.code.includes('ci.runner({') || generated.code.includes('ParsedGitHubWorkflow') || report.status !== 'compatible') {
  throw new Error('Packed ESM generator smoke test failed');
}
writeFileSync(new URL('./generated-workflow.ts', import.meta.url), generated.code);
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
if (!generated.code.includes('extends CIWorkflow') || !generated.code.includes('ci.runner({') || generated.code.includes('ParsedGitHubWorkflow') || report.status !== 'compatible') {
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
    join(consumer, 'generator-worker.ts'),
    `import {
  generateWorkflow,
  reviewGitHubWorkflow,
} from 'actions-compat/generate';

const source = 'on: push\\njobs:\\n  test:\\n    runs-on: ubuntu-latest\\n    steps:\\n      - run: echo ok\\n';

export default {
  fetch() {
    const generated = generateWorkflow(source);
    const report = reviewGitHubWorkflow(source);
    return Response.json({
      generated:
        generated.code.includes('extends CIWorkflow') &&
        generated.code.includes('ci.runner({') &&
        !generated.code.includes('ParsedGitHubWorkflow'),
      status: report.status,
    });
  },
};
`
  );
  const generatorWorkerConfig = join(consumer, 'wrangler.generator.jsonc');
  writeFileSync(
    generatorWorkerConfig,
    `${JSON.stringify(
      {
        name: 'actions-compat-generator-smoke',
        main: 'generator-worker.ts',
        compatibility_date: '2026-08-10',
      },
      null,
      2
    )}\n`
  );
  writeFileSync(
    join(consumer, 'runtime-worker.ts'),
    `import { generateWorkflow } from 'actions-compat';
import { CiSandbox } from 'actions-compat/worker';

const source = 'on: push\\njobs:\\n  test:\\n    runs-on: ubuntu-latest\\n    steps:\\n      - run: echo ok\\n';

export { CiSandbox };
export const CI = generateWorkflow(source);

export default {
  fetch() {
    return new Response('ok');
  },
};
`
  );
  const runtimeWorkerConfig = join(consumer, 'wrangler.runtime.jsonc');
  writeFileSync(
    runtimeWorkerConfig,
    `${JSON.stringify(
      {
        name: 'actions-compat-runtime-smoke',
        main: 'runtime-worker.ts',
        compatibility_date: '2026-08-10',
        compatibility_flags: ['nodejs_compat'],
      },
      null,
      2
    )}\n`
  );
  const generatedWorkflowConfig = join(
    consumer,
    'wrangler.generated-workflow.jsonc'
  );
  writeFileSync(
    generatedWorkflowConfig,
    `${JSON.stringify(
      {
        name: 'actions-compat-generated-workflow-smoke',
        main: 'generated-workflow.ts',
        compatibility_date: '2026-08-12',
        compatibility_flags: ['nodejs_compat'],
      },
      null,
      2
    )}\n`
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
          types: ['@cloudflare/workers-types'],
          verbatimModuleSyntax: true,
        },
        include: ['worker-consumer.ts', 'generated-workflow.ts'],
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
  const wranglerEnvironment = {
    ...process.env,
    WRANGLER_LOG_PATH: join(temporaryDirectory, 'wrangler.log'),
    WRANGLER_REGISTRY_PATH: join(temporaryDirectory, 'wrangler-registry'),
    WRANGLER_SEND_METRICS: 'false',
  };
  execFileSync(
    process.execPath,
    [
      wranglerCli,
      'deploy',
      '--dry-run',
      '--config',
      generatorWorkerConfig,
      '--outdir',
      join(temporaryDirectory, 'wrangler-bundle'),
    ],
    {
      cwd: consumer,
      env: wranglerEnvironment,
      stdio: 'inherit',
    }
  );
  execFileSync(
    process.execPath,
    [
      wranglerCli,
      'deploy',
      '--dry-run',
      '--config',
      runtimeWorkerConfig,
      '--outdir',
      join(temporaryDirectory, 'wrangler-runtime-bundle'),
    ],
    {
      cwd: consumer,
      env: wranglerEnvironment,
      stdio: 'inherit',
    }
  );
  execFileSync(
    process.execPath,
    [
      wranglerCli,
      'deploy',
      '--dry-run',
      '--config',
      generatedWorkflowConfig,
      '--outdir',
      join(temporaryDirectory, 'wrangler-generated-workflow-bundle'),
    ],
    {
      cwd: consumer,
      env: wranglerEnvironment,
      stdio: 'inherit',
    }
  );
  const { unstable_dev: startWorker } = await import('wrangler');
  const generatorWorker = await startWorker(
    join(consumer, 'generator-worker.ts'),
    {
      config: generatorWorkerConfig,
      experimental: {
        disableDevRegistry: true,
        disableExperimentalWarning: true,
        watch: false,
      },
      local: true,
      logLevel: 'none',
    }
  );
  try {
    const response = await generatorWorker.fetch('/');
    const result = await response.json();
    if (
      !response.ok ||
      !result ||
      typeof result !== 'object' ||
      result.generated !== true ||
      result.status !== 'compatible'
    ) {
      throw new Error(
        `Packed Worker generator smoke test failed: ${JSON.stringify(result)}`
      );
    }
  } finally {
    await generatorWorker.stop();
  }
  const runtimeWorker = await startWorker(join(consumer, 'runtime-worker.ts'), {
    config: runtimeWorkerConfig,
    experimental: {
      disableDevRegistry: true,
      disableExperimentalWarning: true,
      watch: false,
    },
    local: true,
    logLevel: 'none',
  });
  try {
    const response = await runtimeWorker.fetch('/');
    if (!response.ok || (await response.text()) !== 'ok') {
      throw new Error('Packed Worker runtime smoke test failed');
    }
  } finally {
    await runtimeWorker.stop();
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
