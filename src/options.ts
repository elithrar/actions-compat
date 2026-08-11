import { MAX_STEP_LOG_BYTES } from './command-files';
import { ActionsCompatConfigurationError } from './errors';
import type { ActionsCompatLogger, ImportGitHubWorkflowOptions } from './types';

const MAX_WORKFLOW_NAME_BYTES = 4 * 1024;

export function validateImportOptions<TBindings extends object>(
  options: ImportGitHubWorkflowOptions<TBindings>
): Readonly<ImportGitHubWorkflowOptions<TBindings>> {
  if (!isRecord(options)) {
    invalid('options', 'must be an object');
  }
  if (options.name !== undefined && typeof options.name !== 'string') {
    invalid('name', 'must be a string');
  }
  if (
    options.name !== undefined &&
    new TextEncoder().encode(options.name).byteLength > MAX_WORKFLOW_NAME_BYTES
  ) {
    invalid(
      'name',
      `must not exceed ${MAX_WORKFLOW_NAME_BYTES.toLocaleString('en-US')} UTF-8 bytes`
    );
  }
  validateStringRecord('vars', options.vars);
  validateSecretBindings(options.secrets);
  if (
    options.maxLogBytes !== undefined &&
    (!Number.isSafeInteger(options.maxLogBytes) ||
      options.maxLogBytes < 1024 ||
      options.maxLogBytes > MAX_STEP_LOG_BYTES)
  ) {
    invalid(
      'maxLogBytes',
      `must be a safe integer from 1024 through ${MAX_STEP_LOG_BYTES}`
    );
  }
  if (
    options.ignoreTriggers !== undefined &&
    typeof options.ignoreTriggers !== 'boolean'
  ) {
    invalid('ignoreTriggers', 'must be a boolean');
  }
  if (
    options.unsupported !== undefined &&
    options.unsupported !== 'warn' &&
    options.unsupported !== 'error'
  ) {
    invalid('unsupported', "must be 'warn' or 'error'");
  }
  if (
    options.snapshotRetentionSeconds !== undefined &&
    (!Number.isFinite(options.snapshotRetentionSeconds) ||
      options.snapshotRetentionSeconds <= 0)
  ) {
    invalid('snapshotRetentionSeconds', 'must be a positive finite number');
  }
  if (options.logger !== undefined && options.logger !== false) {
    if (!isRecord(options.logger)) {
      invalid('logger', 'must be false or an object with log() or warn()');
    }
    const hasLog = typeof options.logger.log === 'function';
    const hasWarn = typeof options.logger.warn === 'function';
    if (options.logger.log !== undefined && !hasLog) {
      invalid('logger.log', 'must be a function');
    }
    if (options.logger.warn !== undefined && !hasWarn) {
      invalid('logger.warn', 'must be a function');
    }
    if (!hasLog && !hasWarn) {
      invalid('logger', 'must provide log() or warn()');
    }
  }
  return Object.freeze({
    ...options,
    ...(options.vars === undefined
      ? {}
      : { vars: Object.freeze({ ...options.vars }) }),
    ...(options.secrets === undefined
      ? {}
      : { secrets: Object.freeze({ ...options.secrets }) }),
    ...(options.logger === undefined
      ? {}
      : { logger: snapshotLogger(options.logger) }),
  });
}

function snapshotLogger(
  logger: ActionsCompatLogger | false
): ActionsCompatLogger | false {
  if (logger === false) {
    return false;
  }
  const log = logger.log?.bind(logger);
  const warn = logger.warn?.bind(logger);
  return Object.freeze({
    ...(log ? { log } : {}),
    ...(warn ? { warn } : {}),
  }) as ActionsCompatLogger;
}

function validateSecretBindings(
  value: Record<string, unknown> | undefined
): void {
  if (value === undefined) {
    return;
  }
  if (!isRecord(value)) {
    invalid('secrets', 'must be an object with string values');
  }
  for (const [name, binding] of Object.entries(value)) {
    if (!name || typeof binding !== 'string') {
      invalid('secrets', 'must contain non-empty names and string values');
    }
    if (!binding) {
      invalid(`secrets.${name}`, 'must name a Worker binding');
    }
    if (reservedSecretBindingName(binding)) {
      invalid(
        `secrets.${name}`,
        `${binding} conflicts with a protected runner environment variable`
      );
    }
  }
}

export function reservedSecretBindingName(name: string): boolean {
  const normalized = name.toUpperCase();
  return (
    normalized === 'PATH' ||
    normalized === 'HOME' ||
    normalized === 'TMPDIR' ||
    normalized === 'NODE_OPTIONS' ||
    normalized === 'BASH_ENV' ||
    normalized === 'ENV' ||
    normalized === 'SHELLOPTS' ||
    normalized === 'BASHOPTS' ||
    normalized === 'LD_PRELOAD' ||
    normalized === 'LD_LIBRARY_PATH' ||
    normalized === 'IFS' ||
    normalized === 'CDPATH' ||
    normalized === 'GLOBIGNORE' ||
    normalized.startsWith('ACTIONS_COMPAT_') ||
    normalized.startsWith('ARTIFACTS_') ||
    normalized.startsWith('GITHUB_') ||
    normalized.startsWith('RUNNER_')
  );
}

function validateStringRecord(
  option: string,
  value: Record<string, unknown> | undefined
): void {
  if (value === undefined) {
    return;
  }
  if (!isRecord(value)) {
    invalid(option, 'must be an object with string values');
  }
  for (const [name, item] of Object.entries(value)) {
    if (!name || typeof item !== 'string') {
      invalid(option, 'must contain non-empty names and string values');
    }
  }
}

function invalid(option: string, problem: string): never {
  throw new ActionsCompatConfigurationError(option, problem);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
