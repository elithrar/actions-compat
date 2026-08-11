import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { rollup } from 'rollup';
import { dts } from 'rollup-plugin-dts';

const outputDirectory = fileURLToPath(
  new URL('../dist/generate', import.meta.url)
);
const declarationDirectory = mkdtempSync(
  join(tmpdir(), 'actions-compat-generator-types-')
);
const workflowParserPackage = realpathSync(
  fileURLToPath(
    new URL(
      '../node_modules/@actions/workflow-parser/package.json',
      import.meta.url
    )
  )
);
const workflowParserRequire = createRequire(workflowParserPackage);

rmSync(outputDirectory, {
  recursive: true,
  force: true,
});

const generatorEntry = fileURLToPath(
  new URL('../src/generate.ts', import.meta.url)
);

await Promise.all([
  build({
    entryPoints: [generatorEntry],
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    outfile: `${outputDirectory}/index.mjs`,
  }),
  build({
    entryPoints: [generatorEntry],
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'es2022',
    outfile: `${outputDirectory}/index.cjs`,
  }),
]);

try {
  const declarations = await rollup({
    input: generatorEntry,
    plugins: [
      dts({
        tsconfig: fileURLToPath(new URL('../tsconfig.json', import.meta.url)),
        compilerOptions: {
          declarationDir: declarationDirectory,
          outDir: declarationDirectory,
        },
      }),
    ],
  });
  try {
    await declarations.write({
      file: `${outputDirectory}/index.d.cts`,
      format: 'es',
    });
  } finally {
    await declarations.close();
  }
  writeThirdPartyLicenses();
} finally {
  rmSync(declarationDirectory, { recursive: true, force: true });
}

function writeThirdPartyLicenses() {
  const dependencyRoots = [
    dependencyRoot('@actions/expressions'),
    dependencyRoot('@actions/workflow-parser'),
    packageRoot(workflowParserRequire.resolve('cronstrue')),
    dependencyRoot('yaml'),
  ];
  const licenses = dependencyRoots.map((root) => {
    const packageMetadata = JSON.parse(
      readFileSync(join(root, 'package.json'), 'utf8')
    );
    const license = readFileSync(join(root, 'LICENSE'), 'utf8').trim();
    return `${packageMetadata.name}@${packageMetadata.version}\n\n${license}`;
  });
  writeFileSync(
    join(outputDirectory, 'THIRD_PARTY_LICENSES'),
    `Third-party software bundled in index.mjs and index.cjs\n\n${licenses.join('\n\n---\n\n')}\n`
  );
}

function dependencyRoot(name) {
  return dirname(
    realpathSync(
      fileURLToPath(
        new URL(`../node_modules/${name}/package.json`, import.meta.url)
      )
    )
  );
}

function packageRoot(entry) {
  let directory = dirname(realpathSync(entry));
  for (;;) {
    try {
      JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
      return directory;
    } catch {
      const parent = dirname(directory);
      if (parent === directory) {
        throw new Error(`Could not find package metadata for ${entry}`);
      }
      directory = parent;
    }
  }
}
