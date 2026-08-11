import type { ActionsCompatLogger, CompatibilityWarning } from './types';

export const consoleLogger: ActionsCompatLogger = {
  warn(warning) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        component: 'actions-compat',
        ...warning,
      })
    );
  },
};

export class WarningCollector {
  readonly warnings: CompatibilityWarning[] = [];
  private readonly keys = new Set<string>();

  constructor(
    workflow: string,
    private readonly logger: ActionsCompatLogger = consoleLogger
  ) {
    this.workflow = boundedWarningText(workflow, 1024);
  }

  private readonly workflow: string;

  add(warning: Omit<CompatibilityWarning, 'workflow'>): CompatibilityWarning {
    const resolved: CompatibilityWarning = {
      ...warning,
      workflow: this.workflow,
      code: boundedWarningText(warning.code, 256),
      message: boundedWarningText(warning.message, 4096),
      feature: boundedWarningText(warning.feature, 1024),
      ...(warning.job ? { job: boundedWarningText(warning.job, 1024) } : {}),
      ...(warning.jobInstance
        ? { jobInstance: boundedWarningText(warning.jobInstance, 1024) }
        : {}),
      ...(warning.step ? { step: boundedWarningText(warning.step, 1024) } : {}),
      ...(warning.path ? { path: boundedWarningText(warning.path, 1024) } : {}),
    };
    const key = [
      resolved.code,
      resolved.job,
      resolved.jobInstance,
      resolved.step,
      resolved.path,
      resolved.feature,
    ].join('\0');
    if (!this.keys.has(key)) {
      this.keys.add(key);
      this.warnings.push(resolved);
      this.logger.warn(resolved);
    }
    return resolved;
  }

  include(warnings: CompatibilityWarning[]): void {
    for (const warning of warnings) {
      this.add({
        code: warning.code,
        message: warning.message,
        feature: warning.feature,
        behavior: warning.behavior,
        job: warning.job,
        jobInstance: warning.jobInstance,
        step: warning.step,
        path: warning.path,
      });
    }
  }
}

function boundedWarningText(value: string, maxBytes: number): string {
  const encoded = new TextEncoder().encode(value);
  if (encoded.byteLength <= maxBytes) {
    return value;
  }
  return new TextDecoder().decode(encoded.slice(0, maxBytes));
}
