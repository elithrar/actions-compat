import {
  mergeWorkflowCommandMasks,
  WorkflowCommandMaskScanner,
} from './workflow-commands';

type CiRunnerLogs = {
  stdout: string | ReadableStream<Uint8Array>;
  stderr: string | ReadableStream<Uint8Array>;
};

export type MaterializedRunnerLogs = {
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  masks: string[];
  maskOverflow: boolean;
  invalidStopToken: boolean;
};

export async function materializeRunnerLogs(
  logs: CiRunnerLogs,
  maxBytes: number,
  stdoutReserveBytes = 0
): Promise<MaterializedRunnerLogs> {
  if (!Number.isSafeInteger(stdoutReserveBytes) || stdoutReserveBytes < 0) {
    throw new RangeError('stdoutReserveBytes must be a non-negative integer');
  }
  const [stdout, stderr] = await Promise.all([
    materializeLog(logs.stdout, maxBytes + stdoutReserveBytes, maxBytes),
    materializeLog(logs.stderr, maxBytes, maxBytes),
  ]);
  const masks: string[] = [];
  const mergeOverflow = mergeWorkflowCommandMasks(
    masks,
    [...stdout.masks, ...stderr.masks],
    maxBytes
  );
  const maskOverflow =
    stdout.maskOverflow || stderr.maskOverflow || mergeOverflow;
  const invalidStopToken = stdout.invalidStopToken || stderr.invalidStopToken;
  const unsafe = maskOverflow || invalidStopToken;
  return {
    stdout: unsafe ? '' : stdout.value,
    stderr: unsafe ? '' : stderr.value,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    masks,
    maskOverflow,
    invalidStopToken,
  };
}

async function materializeLog(
  log: string | ReadableStream<Uint8Array>,
  retainBytes: number,
  scanBytes: number
): Promise<{
  value: string;
  truncated: boolean;
  masks: string[];
  maskOverflow: boolean;
  invalidStopToken: boolean;
}> {
  if (!Number.isSafeInteger(retainBytes) || retainBytes <= 0) {
    throw new RangeError('retainBytes must be a positive integer');
  }

  if (typeof log === 'string') {
    const scanner = new WorkflowCommandMaskScanner(scanBytes);
    scanner.write(log);
    const scan = scanner.finish();
    return {
      ...decodeTail(new TextEncoder().encode(log), retainBytes),
      ...scan,
    };
  }

  const reader = log.getReader();
  const decoder = new TextDecoder();
  const scanner = new WorkflowCommandMaskScanner(scanBytes);
  let tail: Uint8Array<ArrayBufferLike> = new Uint8Array();
  let totalBytes = 0;
  try {
    while (true) {
      // Stream reads are ordered; parallel reads from one reader are invalid.
      // oxlint-disable-next-line eslint/no-await-in-loop
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      tail = appendTail(tail, value, retainBytes);
      scanner.write(decoder.decode(value, { stream: true }));
    }
    scanner.write(decoder.decode());
  } finally {
    reader.releaseLock();
  }

  const scan = scanner.finish();
  return {
    value: new TextDecoder().decode(tail),
    truncated: totalBytes > retainBytes,
    ...scan,
  };
}

function appendTail(
  current: Uint8Array<ArrayBufferLike>,
  next: Uint8Array<ArrayBufferLike>,
  maxBytes: number
): Uint8Array<ArrayBufferLike> {
  if (next.byteLength >= maxBytes) {
    return next.slice(next.byteLength - maxBytes);
  }
  const keep = Math.min(current.byteLength, maxBytes - next.byteLength);
  const combined = new Uint8Array(keep + next.byteLength);
  combined.set(current.slice(current.byteLength - keep));
  combined.set(next, keep);
  return combined;
}

function decodeTail(
  bytes: Uint8Array,
  maxBytes: number
): { value: string; truncated: boolean } {
  const truncated = bytes.byteLength > maxBytes;
  const tail = truncated ? bytes.slice(bytes.byteLength - maxBytes) : bytes;
  return { value: new TextDecoder().decode(tail), truncated };
}

export function retainLogTail(value: string, maxBytes: number): string {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError('maxBytes must be a positive integer');
  }
  return decodeTail(new TextEncoder().encode(value), maxBytes).value;
}
