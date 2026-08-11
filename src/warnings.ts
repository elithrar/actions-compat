import type { CompatibilityWarning } from './types';
import { utf8Prefix } from './text';

const MAX_WORKFLOW_NAME_BYTES = 4096;

export class WarningCollector {
  readonly warnings: CompatibilityWarning[] = [];
  private readonly keys = new Set<string>();
  private readonly sanitize: (value: string, maxBytes: number) => string;

  constructor(
    workflow: string,
    sanitize: (value: string, maxBytes: number) => string = boundedWarningText
  ) {
    this.sanitize = sanitize;
    this.workflow = this.text(workflow, MAX_WORKFLOW_NAME_BYTES);
  }

  private readonly workflow: string;

  add(warning: Omit<CompatibilityWarning, 'workflow'>): CompatibilityWarning {
    const resolved: CompatibilityWarning = Object.freeze({
      ...warning,
      workflow: this.workflow,
      code: warning.code,
      message: this.text(warning.message, 4096),
      feature: this.text(warning.feature, 1024),
      ...(warning.job ? { job: this.text(warning.job, 1024) } : {}),
      ...(warning.jobInstance
        ? { jobInstance: this.text(warning.jobInstance, 1024) }
        : {}),
      ...(warning.step ? { step: this.text(warning.step, 1024) } : {}),
      ...(warning.path ? { path: this.text(warning.path, 1024) } : {}),
    });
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
    }
    return resolved;
  }

  private text(value: string, maxBytes: number): string {
    return boundedWarningText(this.sanitize(value, maxBytes), maxBytes);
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
  return utf8Prefix(value, maxBytes);
}
