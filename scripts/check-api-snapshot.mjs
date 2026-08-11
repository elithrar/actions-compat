import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { rollup } from 'rollup';
import { dts } from 'rollup-plugin-dts';

const root = fileURLToPath(new URL('..', import.meta.url));
const update = process.argv.includes('--update');
const temporary = mkdtempSync(join(tmpdir(), 'actions-compat-api-'));
const declarationSnapshots = [
  {
    input: join(root, 'src/index.ts'),
    declarations: join(temporary, 'root-declarations'),
    generated: join(temporary, 'actions-compat.d.ts'),
    snapshot: join(root, 'test-d/api/actions-compat.d.ts'),
  },
  {
    input: join(root, 'src/worker.ts'),
    declarations: join(temporary, 'worker-declarations'),
    generated: join(temporary, 'worker.d.ts'),
    snapshot: join(root, 'test-d/api/worker.d.ts'),
  },
];
const snapshots = [
  ...declarationSnapshots,
  {
    generated: join(root, 'dist/generate/index.d.cts'),
    snapshot: join(root, 'test-d/api/generate.d.cts'),
  },
];

try {
  await Promise.all(declarationSnapshots.map(buildDeclarationSnapshot));

  const changed = [];
  for (const { generated, snapshot } of snapshots) {
    const current = normalized(readFileSync(generated, 'utf8'));
    if (update) {
      mkdirSync(dirname(snapshot), { recursive: true });
      writeFileSync(snapshot, current);
      continue;
    }
    let expected;
    try {
      expected = normalized(readFileSync(snapshot, 'utf8'));
    } catch {
      changed.push(snapshot);
      continue;
    }
    if (current !== expected) {
      changed.push(snapshot);
    }
  }
  if (changed.length > 0) {
    throw new Error(
      `Public API snapshot changed:\n${changed.map((path) => `- ${path}`).join('\n')}\nReview the declaration diff, then run pnpm api:update for an intentional change.`
    );
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

function normalized(value) {
  return `${value.trimEnd()}\n`;
}

async function buildDeclarationSnapshot(snapshot) {
  const declarations = await rollup({
    input: snapshot.input,
    external: (id) => !id.startsWith('.') && !id.startsWith('/'),
    plugins: [
      dts({
        tsconfig: join(root, 'tsconfig.json'),
        compilerOptions: {
          declarationDir: snapshot.declarations,
          outDir: snapshot.declarations,
        },
      }),
    ],
  });
  try {
    await declarations.write({ file: snapshot.generated, format: 'es' });
  } finally {
    await declarations.close();
  }
}
