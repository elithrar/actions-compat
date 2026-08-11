import { importGitHubWorkflow } from 'actions-compat';

export { CiSandbox } from 'actions-compat/worker';

export class CI extends importGitHubWorkflow('.github/workflows/actions.yml') {}

export default {
  fetch() {
    return new Response('actions-compat');
  },
} satisfies ExportedHandler;
