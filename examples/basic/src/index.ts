import { importGitHubAction } from 'actions-compat';

export { CiSandbox } from 'actions-compat/worker';

export class CI extends importGitHubAction('.github/workflows/actions.yml') {}

export default {
  fetch() {
    return new Response('actions-compat');
  },
} satisfies ExportedHandler;
