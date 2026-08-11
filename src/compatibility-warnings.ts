import { utf8Prefix } from './text';
import type {
  CompatibilityWarning,
  CompatibilityWarningCode,
  GitHubWorkflow,
} from './types';

export const DERIVED_COMPATIBILITY_WARNING_CODES =
  new Set<CompatibilityWarningCode>([
    'WORKFLOW_PERMISSIONS_NOOP',
    'WORKFLOW_CONCURRENCY_NOOP',
    'JOB_PERMISSIONS_NOOP',
    'JOB_CONCURRENCY_NOOP',
    'JOB_CONTAINER_NOOP',
    'JOB_SERVICES_NOOP',
    'JOB_SNAPSHOT_NOOP',
    'JOB_ENVIRONMENT_NOOP',
    'REUSABLE_WORKFLOW_NOOP',
    'REUSABLE_WORKFLOW_SKIPPED',
  ]);

export function deriveCompatibilityWarnings(
  workflow: GitHubWorkflow,
  path: string
): CompatibilityWarning[] {
  const name = scalarString(workflow.name) || path;
  const warnings: CompatibilityWarning[] = [];
  if (workflow.permissions !== undefined) {
    warnings.push(
      warning(name, path, 'permissions', 'WORKFLOW_PERMISSIONS_NOOP', {
        message:
          '`permissions` is a GitHub token policy and has no effect without GitHub Actions.',
        behavior: 'no-op',
      })
    );
  }
  if (workflow.concurrency !== undefined) {
    warnings.push(
      warning(name, path, 'concurrency', 'WORKFLOW_CONCURRENCY_NOOP', {
        message:
          '`concurrency` does not cancel or serialize Cloudflare Workflow instances.',
        behavior: 'no-op',
      })
    );
  }

  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    for (const [field, code, message] of [
      [
        'permissions',
        'JOB_PERMISSIONS_NOOP',
        'Job permissions have no effect without a GitHub token.',
      ],
      [
        'concurrency',
        'JOB_CONCURRENCY_NOOP',
        'Job concurrency does not cancel or serialize Cloudflare runners.',
      ],
      [
        'container',
        'JOB_CONTAINER_NOOP',
        'Job containers are not nested inside the Cloudflare Sandbox container.',
      ],
      [
        'services',
        'JOB_SERVICES_NOOP',
        'Service containers are not started in the Cloudflare Sandbox.',
      ],
      [
        'snapshot',
        'JOB_SNAPSHOT_NOOP',
        'GitHub custom runner images are not generated from Cloudflare Sandbox snapshots.',
      ],
      [
        'environment',
        'JOB_ENVIRONMENT_NOOP',
        'GitHub environments, approvals, and deployments are not contacted.',
      ],
    ] as const) {
      if (job[field] !== undefined) {
        warnings.push(
          warning(name, path, field, code, {
            message,
            behavior: 'no-op',
            job: jobId,
          })
        );
      }
    }
    if (job.uses !== undefined) {
      warnings.push(
        warning(name, path, 'reusable-workflows', 'REUSABLE_WORKFLOW_SKIPPED', {
          message:
            'Reusable workflow jobs are accepted but skipped; import the called workflow directly.',
          behavior: 'skipped',
          job: jobId,
        })
      );
    }
  }
  return warnings;
}

function warning(
  workflow: string,
  path: string,
  feature: string,
  code: CompatibilityWarningCode,
  details: Pick<CompatibilityWarning, 'message' | 'behavior'> & {
    job?: string;
  }
): CompatibilityWarning {
  return {
    workflow: utf8Prefix(workflow, 4096),
    path: utf8Prefix(path, 1024),
    feature: utf8Prefix(feature, 256),
    code,
    message: utf8Prefix(details.message, 4096),
    behavior: details.behavior,
    ...(details.job ? { job: utf8Prefix(details.job, 512) } : {}),
  };
}

function scalarString(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}
