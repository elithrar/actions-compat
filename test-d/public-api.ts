import {
  ActionsCompatConfigurationError,
  COMPATIBILITY_WARNING_CODES,
  defineGitHubWorkflow,
  evaluateExpression,
  ExpressionOutputLimitError,
  generateWorkflow,
  GitHubWorkflowRunError,
  GitHubWorkflowValidationError,
  importGitHubAction,
  importGitHubWorkflow,
  interpolate,
  parseGitHubAction,
  parseGitHubWorkflow,
  type ActionsCompatLogEvent,
  type CompatibilityWarningCode,
  type GenerateGitHubWorkflowOptions,
  type GitHubWorkflowRunResult,
  type GitHubWorkflowClass,
  type ImportGitHubWorkflowOptions,
  type ParsedGitHubWorkflow,
  type WorkflowValidationIssue,
} from 'actions-compat';
import {
  ActionsCompatError as GeneratorActionsCompatError,
  generateWorkflow as generateWorkflowSource,
  reviewGitHubWorkflow,
  type GeneratedWorkflow,
  type WorkflowCompatibilityReport,
} from 'actions-compat/generate';
import {
  CiSandbox,
  type DirectoryBackup,
  type RunnerOptions,
} from 'actions-compat/worker';

type Bindings = { PACKAGE_TOKEN: string };

const options: ImportGitHubWorkflowOptions<Bindings> = {
  secrets: { NPM_TOKEN: 'PACKAGE_TOKEN' },
  logger: {
    async log(event: Readonly<ActionsCompatLogEvent>) {
      console.info(event.conclusion);
    },
  },
};
const generatedOptions: GenerateGitHubWorkflowOptions<Bindings> = {
  ...options,
  path: '.github/workflows/ci.yml',
};

importGitHubWorkflow<Bindings>('.github/workflows/ci.yml', options);
const ImportedWorkflow: GitHubWorkflowClass<Bindings> =
  importGitHubWorkflow<Bindings>('.github/workflows/ci.yml', options);
void ImportedWorkflow;
importGitHubAction<Bindings>('.github/workflows/ci.yml', options);
importGitHubAction('.github/workflows/ci.yml', {
  secrets: { NPM_TOKEN: 'PACKAGE_TOKEN' },
});

importGitHubWorkflow<Bindings>('.github/workflows/ci.yml', {
  // @ts-expect-error Binding names are checked against the user binding type.
  secrets: { NPM_TOKEN: 'PACKAGE_TOKN' },
});
// @ts-expect-error A logger must implement at least one callback.
importGitHubWorkflow('.github/workflows/ci.yml', { logger: {} });

const GeneratedWorkflow: GitHubWorkflowClass<Bindings> =
  generateWorkflow<Bindings>(
    'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n',
    generatedOptions
  );
void GeneratedWorkflow;
generateWorkflow<Bindings>('on: push\njobs: {}', {
  // @ts-expect-error Binding names are checked against the user binding type.
  secrets: { NPM_TOKEN: 'PACKAGE_TOKN' },
});

const parsed: ParsedGitHubWorkflow = parseGitHubWorkflow(`
on: push
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`);
parseGitHubAction(JSON.stringify(parsed.workflow));
defineGitHubWorkflow<Bindings>(parsed, options);

const generated: GeneratedWorkflow = generateWorkflowSource({ parsed });
const report: WorkflowCompatibilityReport = reviewGitHubWorkflow({ parsed });
generateWorkflowSource({ parsed }, { unsupported: 'error' });
reviewGitHubWorkflow({ parsed }, { unsupported: 'error' });
console.info(generated.code, report.status);

const warningCode: CompatibilityWarningCode = COMPATIBILITY_WARNING_CODES[0];
// @ts-expect-error Warning codes are a stable exported union.
const invalidWarningCode: CompatibilityWarningCode = 'NOT_A_REAL_CODE';
console.info(warningCode, invalidWarningCode);

evaluateExpression('success()', {});
// @ts-expect-error Output limits apply to interpolation, not scalar evaluation.
evaluateExpression('true', {}, { maxOutputBytes: 1 });
interpolate(
  '${{ github.ref }}',
  { github: { ref: 'refs/heads/main' } },
  {
    maxOutputBytes: 1024,
  }
);

const issues: WorkflowValidationIssue[] = [
  {
    code: 'INVALID_EXPRESSION',
    message: 'Invalid expression',
    line: 4,
    column: 8,
  },
];
const validationError = new GitHubWorkflowValidationError('ci.yml', issues);
const configurationError = new ActionsCompatConfigurationError(
  'maxLogBytes',
  'must be positive'
);
declare const generatorError: GeneratorActionsCompatError;
const rootError: import('actions-compat').ActionsCompatError = generatorError;
const limitError = new ExpressionOutputLimitError(
  'Expression output is too large'
);
declare const result: GitHubWorkflowRunResult;
const runError = new GitHubWorkflowRunError(result);
console.info(
  validationError.code,
  configurationError.phase,
  limitError.name,
  runError.result
);
void rootError;

declare const directoryBackup: DirectoryBackup;
declare const runnerOptions: RunnerOptions;
void [CiSandbox, directoryBackup, runnerOptions];
