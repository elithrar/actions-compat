import type { CiParams, CloudflareArtifacts } from '@cloudflare/ci';
import { evaluatePathFilters, evaluatePatternList } from './patterns';
import type {
  GitHubWorkflow,
  WorkflowTrigger,
  WorkflowTriggerConfiguration,
} from './types';

const GITHUB_PATH_FILTER_FILE_LIMIT = 3000;

export type PushTriggerDecision = {
  matches: boolean;
  needsChangedPaths: boolean;
  reason?: string;
  warning?: string;
};

export function evaluatePushTrigger(
  workflow: GitHubWorkflow,
  event: Readonly<CiParams<CloudflareArtifacts>>,
  changedPaths?: readonly string[]
): PushTriggerDecision {
  const push = pushConfiguration(workflow.on);
  if (push === undefined) {
    return {
      matches: false,
      needsChangedPaths: false,
      reason: 'The workflow does not declare an `on: push` trigger.',
    };
  }

  const refDecision = matchesRef(push, event);
  if (!refDecision.matches) {
    return refDecision;
  }

  const hasPathFilters =
    event.trigger === 'push' &&
    (push.paths !== undefined || (push['paths-ignore']?.length ?? 0) > 0);
  if (!hasPathFilters) {
    return refDecision;
  }
  if (changedPaths === undefined) {
    return {
      matches: true,
      needsChangedPaths: true,
      warning: refDecision.warning,
    };
  }
  const pathsMatch = evaluatePathFilters(
    changedPaths.slice(0, GITHUB_PATH_FILTER_FILE_LIMIT),
    push.paths,
    push['paths-ignore']
  );
  if (pathsMatch === undefined) {
    return {
      matches: true,
      needsChangedPaths: false,
      warning: combineWarnings(
        refDecision.warning,
        'Push path filters exceeded a matching safety limit or contained an invalid pattern; running conservatively.'
      ),
    };
  }
  if (!pathsMatch) {
    return {
      matches: false,
      needsChangedPaths: false,
      reason: 'No changed path matched the workflow push filters.',
      warning: refDecision.warning,
    };
  }
  return {
    matches: true,
    needsChangedPaths: false,
    warning: refDecision.warning,
  };
}

function pushConfiguration(
  trigger: WorkflowTrigger
): WorkflowTriggerConfiguration | undefined {
  if (typeof trigger === 'string') {
    return trigger === 'push' ? {} : undefined;
  }
  if (Array.isArray(trigger)) {
    return trigger.includes('push') ? {} : undefined;
  }
  if (!Object.prototype.hasOwnProperty.call(trigger, 'push')) {
    return undefined;
  }
  const value = trigger.push;
  return value === null ? {} : Array.isArray(value) ? undefined : value;
}

function matchesRef(
  config: WorkflowTriggerConfiguration,
  event: Readonly<CiParams<CloudflareArtifacts>>
): PushTriggerDecision {
  if (event.trigger === 'tag') {
    if (
      config.tags === undefined &&
      config['tags-ignore'] === undefined &&
      (config.branches !== undefined || config['branches-ignore'] !== undefined)
    ) {
      return skipped('Tag pushes are excluded by branch-only filters.');
    }
    if (config.tags) {
      const match = evaluatePatternList(event.tag ?? '', config.tags);
      if (match === undefined) {
        return conservativePatternMatch('tag');
      }
      if (!match) {
        return skipped('The tag did not match the workflow tag filters.');
      }
    }
    if (config['tags-ignore']) {
      const match = evaluatePatternList(event.tag ?? '', config['tags-ignore']);
      if (match === undefined) {
        return conservativePatternMatch('tag ignore');
      }
      if (match) {
        return skipped('The tag matched a `tags-ignore` filter.');
      }
    }
    return { matches: true, needsChangedPaths: false };
  }

  if (
    config.branches === undefined &&
    config['branches-ignore'] === undefined &&
    (config.tags !== undefined || config['tags-ignore'] !== undefined)
  ) {
    return skipped('Branch pushes are excluded by tag-only filters.');
  }
  if (config.branches) {
    const match = evaluatePatternList(event.branch ?? '', config.branches);
    if (match === undefined) {
      return conservativePatternMatch('branch');
    }
    if (!match) {
      return skipped('The branch did not match the workflow branch filters.');
    }
  }
  if (config['branches-ignore']) {
    const match = evaluatePatternList(
      event.branch ?? '',
      config['branches-ignore']
    );
    if (match === undefined) {
      return conservativePatternMatch('branch ignore');
    }
    if (match) {
      return skipped('The branch matched a `branches-ignore` filter.');
    }
  }
  return { matches: true, needsChangedPaths: false };
}

function skipped(reason: string): PushTriggerDecision {
  return { matches: false, needsChangedPaths: false, reason };
}

function conservativePatternMatch(feature: string): PushTriggerDecision {
  return {
    matches: true,
    needsChangedPaths: false,
    warning: `The push ${feature} filters exceeded a matching safety limit or contained an invalid pattern; running conservatively.`,
  };
}

function combineWarnings(first: string | undefined, second: string): string {
  return first ? `${first} ${second}` : second;
}
