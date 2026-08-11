import { describe, expect, it } from 'vitest';
import { WarningCollector } from './warnings';

describe('WarningCollector', () => {
  it('re-bounds multibyte text after a custom sanitizer', () => {
    const collector = new WarningCollector('workflow', (_value, maxBytes) =>
      multibyteBoundary(maxBytes)
    );

    const warning = collector.add({
      code: 'CHECKOUT_INPUT_NOOP',
      message: 'message',
      feature: 'feature',
      behavior: 'no-op',
      job: 'job',
      jobInstance: 'job instance',
      step: 'step',
      path: 'path',
    });

    for (const [value, maxBytes] of [
      [warning.workflow, 4096],
      [warning.message, 4096],
      [warning.feature, 1024],
      [warning.job!, 1024],
      [warning.jobInstance!, 1024],
      [warning.step!, 1024],
      [warning.path!, 1024],
    ] as const) {
      expect(value).toBe('a'.repeat(maxBytes - 1));
      expect(new TextEncoder().encode(value)).toHaveLength(maxBytes - 1);
      expect(value).not.toContain('\uFFFD');
    }
  });
});

function multibyteBoundary(maxBytes: number): string {
  return `${'a'.repeat(maxBytes - 1)}💥tail`;
}
