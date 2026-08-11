import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import {
  parseStepCommandResult,
  stepResultEnvelopeReserve,
} from './command-files';
import { materializeRunnerLogs, retainLogTail } from './logs';
import { WORKFLOW_COMMAND_SCAN_LIMITS } from './workflow-commands';

const encoder = new TextEncoder();

describe('materializeRunnerLogs', () => {
  it('collects masks before discarding the start of bounded logs', async () => {
    const logs = await materializeRunnerLogs(
      {
        stdout: `::add-mask::early-secret\n${'x'.repeat(64)}early-secret`,
        stderr: `::add-mask::stderr-secret\n${'y'.repeat(64)}stderr-secret`,
      },
      20
    );

    expect(logs.stdout).toBe('xxxxxxxxearly-secret');
    expect(logs.stderr).toBe('yyyyyyystderr-secret');
    expect(logs.stdout).not.toContain('::add-mask::');
    expect(logs.stderr).not.toContain('::add-mask::');
    expect(logs.masks).toEqual(['early-secret', 'stderr-secret']);
    expect(logs.maskOverflow).toBe(false);
    expect(logs.invalidStopToken).toBe(false);
    expect(logs.stdoutTruncated).toBe(true);
    expect(logs.stderrTruncated).toBe(true);
  });

  it('recognizes commands split across stream chunks and stop-command boundaries', async () => {
    const logs = await materializeRunnerLogs(
      {
        stdout: stream([
          '::add-ma',
          'sk::first-secret\n::stop-commands::pause\n::add-mask::ignored\n::pa',
          'use::\n::add-mask::second%0Athird secret\n',
        ]),
        stderr: stream(['::add-mask::stderr-', 'secret']),
      },
      32
    );

    expect(logs.masks).toEqual([
      'first-secret',
      'ignored',
      'second\nthird secret',
      'second',
      'third secret',
      'stderr-secret',
    ]);
    expect(logs.maskOverflow).toBe(false);
  });

  it('discards oversized newline-free candidates and resumes at the next line', async () => {
    const logs = await materializeRunnerLogs(
      {
        stdout: stream([
          `  ::add-mask::${'x'.repeat(2048)}`,
          '\n  ::add-mask::safe-after-oversize\nsafe-after-oversize',
        ]),
        stderr: '',
      },
      1024
    );

    expect(logs.stdout.length).toBeLessThanOrEqual(1024);
    expect(logs.stdout).toBe('');
    expect(logs.stderr).toBe('');
    expect(logs.masks).toEqual(['safe-after-oversize']);
    expect(logs.maskOverflow).toBe(true);
  });

  it('bounds collected mask count and total characters', async () => {
    const countSource = Array.from(
      { length: WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks + 20 },
      (_, index) => `::add-mask::mask-${index}`
    ).join('\n');
    const countLogs = await materializeRunnerLogs(
      { stdout: countSource, stderr: '' },
      1024 * 1024
    );

    expect(countLogs.masks).toHaveLength(WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks);
    expect(countLogs.masks).not.toContain(
      `mask-${WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks}`
    );
    expect(countLogs.maskOverflow).toBe(true);
    expect(JSON.stringify(countLogs)).not.toContain(
      `mask-${WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks}`
    );

    const totalSource = Array.from(
      { length: 8 },
      (_, index) => `::add-mask::${index}-${'x'.repeat(40 * 1024)}`
    ).join('\n');
    const totalLogs = await materializeRunnerLogs(
      { stdout: totalSource, stderr: '' },
      1024 * 1024
    );
    const collectedCharacters = totalLogs.masks.reduce(
      (total, mask) => total + mask.length,
      0
    );

    expect(collectedCharacters).toBeLessThanOrEqual(
      WORKFLOW_COMMAND_SCAN_LIMITS.maxMaskCharacters
    );
    expect(totalLogs.masks.length).toBeLessThan(8);
    expect(totalLogs.maskOverflow).toBe(true);
  });

  it('collects cross-stream masks conservatively when stop ordering is unavailable', async () => {
    const logs = await materializeRunnerLogs(
      {
        stdout: [
          '::stop-commands::resume-token',
          '::add-mask::must-stay-masked',
        ].join('\n'),
        stderr: '::resume-token::',
      },
      1024
    );

    expect(logs.masks).toContain('must-stay-masked');
    expect(logs.maskOverflow).toBe(false);
  });

  it('retains a complete maximum result envelope without expanding public logs', async () => {
    const captureBytes = 128 * 1024;
    const summary = 's'.repeat(1024 * 1024);
    const output = `value=${'o'.repeat(captureBytes - 7)}\n`;
    const environment = `VALUE=${'e'.repeat(captureBytes - 7)}\n`;
    const state = `value=${'t'.repeat(captureBytes - 7)}\n`;
    const paths = `${'p'.repeat(captureBytes - 1)}\n`;
    const result = [
      0,
      encode(output),
      encode(environment),
      encode(state),
      encode(paths),
      encode(summary),
      '',
    ].join(':');
    const userLog = 'visible-line\n'.repeat(400);
    const stdout = `${userLog}\n__ACTIONS_COMPAT_RESULT_V1__${result}\n`;
    const logs = await materializeRunnerLogs(
      {
        stdout: stream([
          stdout.slice(0, 700_003),
          stdout.slice(700_003, 1_500_007),
          stdout.slice(1_500_007),
        ]),
        stderr: '',
      },
      1024,
      stepResultEnvelopeReserve(captureBytes)
    );
    const parsed = parseStepCommandResult(logs.stdout);

    expect(parsed.summary).toHaveLength(1024 * 1024);
    expect(parsed.outputs.value).toHaveLength(captureBytes - 7);
    expect(parsed.environment.VALUE).toHaveLength(captureBytes - 7);
    expect(parsed.state.value).toHaveLength(captureBytes - 7);
    expect(parsed.paths[0]).toHaveLength(captureBytes - 1);
    expect(
      Buffer.byteLength(retainLogTail(parsed.stdout, 1024))
    ).toBeLessThanOrEqual(1024);
  });
});

function encode(value: string): string {
  return Buffer.from(value).toString('base64');
}

function stream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}
