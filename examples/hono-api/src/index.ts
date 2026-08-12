import {
  ActionsCompatError,
  generateWorkflow,
  reviewGitHubWorkflow,
} from 'actions-compat/generate';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { bodyLimit } from 'hono/body-limit';

const MAX_WORKFLOW_SOURCE_BYTES = 1024 * 1024;
const app = new Hono();
const workflowBodyLimit = bodyLimit({
  maxSize: MAX_WORKFLOW_SOURCE_BYTES,
  onError: (context) =>
    context.json(
      {
        error: `Workflow source must not exceed ${MAX_WORKFLOW_SOURCE_BYTES} bytes`,
      },
      413
    ),
});

app.use('/review', workflowBodyLimit);
app.use('/generate', workflowBodyLimit);

app.post('/review', async (context) => {
  const source = await context.req.text();
  const report = reviewGitHubWorkflow(source, {
    ...queryPath(context.req.query('path')),
    ...queryUnsupported(context.req.query('unsupported')),
  });

  return context.json(report);
});

app.post('/generate', async (context) => {
  const source = await context.req.text();
  const unsupported = queryUnsupported(context.req.query('unsupported'));
  const exportName = queryExportName(context.req.query('exportName'));
  const generated = generateWorkflow(source, {
    ...queryPath(context.req.query('path')),
    ...unsupported,
    ...exportName,
  });

  return context.body(
    executableWorkflowSource(
      generated.code,
      exportName.exportName ?? 'workflow',
      unsupported.unsupported
    ),
    200,
    {
      'Content-Disposition': 'attachment; filename="workflow.ts"',
      'Content-Type': 'text/typescript; charset=utf-8',
    }
  );
});

app.onError((error, context) => {
  if (error instanceof HTTPException) {
    return context.json({ error: error.message }, error.status);
  }
  if (error instanceof ActionsCompatError) {
    return context.json(error.toJSON(), 400);
  }
  return context.json({ error: 'Internal Server Error' }, 500);
});

function queryPath(path: string | undefined): { path?: string } {
  return path === undefined ? {} : { path };
}

function queryUnsupported(unsupported: string | undefined): {
  unsupported?: 'warn' | 'error';
} {
  if (unsupported === undefined) {
    return {};
  }
  if (unsupported !== 'warn' && unsupported !== 'error') {
    throw new HTTPException(400, {
      message: "unsupported must be 'warn' or 'error'",
    });
  }
  return { unsupported };
}

function queryExportName(exportName: string | undefined): {
  exportName?: string;
} {
  if (exportName === 'CI') {
    throw new HTTPException(400, {
      message: "exportName 'CI' is reserved for the executable Workflow class",
    });
  }
  return exportName === undefined ? {} : { exportName };
}

function executableWorkflowSource(
  definitionCode: string,
  definitionName: string,
  unsupported: 'warn' | 'error' | undefined
): string {
  const typeImport =
    "import type { ParsedGitHubWorkflow } from 'actions-compat';";
  const runtimeImports = [
    "import { defineGitHubWorkflow, type ParsedGitHubWorkflow } from 'actions-compat';",
    "export { CiSandbox } from 'actions-compat/worker';",
  ].join('\n');
  const code = definitionCode.replace(typeImport, runtimeImports);
  if (code === definitionCode) {
    throw new Error('Generated workflow source is missing its type import');
  }
  const options =
    unsupported === undefined ? '' : `, { unsupported: '${unsupported}' }`;

  return `${code}\nexport const CI = defineGitHubWorkflow(${definitionName}${options});\n`;
}

export default app;
