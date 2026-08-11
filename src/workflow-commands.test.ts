import { describe, expect, it } from 'vitest';
import {
  mergeWorkflowCommandMasks,
  parseWorkflowCommands,
  WORKFLOW_COMMAND_SCAN_LIMITS,
} from './workflow-commands';

describe('parseWorkflowCommands', () => {
  it('preserves spaces and splits decoded add-mask values on line boundaries', () => {
    const parsed = parseWorkflowCommands(
      '::add-mask::alpha beta%0A gamma\tdelta \nalpha beta\ngamma\tdelta'
    );

    expect(parsed.masks).toEqual([
      'alpha beta\n gamma\tdelta ',
      'alpha beta',
      'gamma\tdelta',
    ]);
    expect(parsed.masks).not.toContain('alpha');
    expect(parsed.stdout).toBe('::add-mask::***\n***\n***');
  });

  it('redacts the union of transitively overlapping masks', () => {
    const parsed = parseWorkflowCommands(
      [
        '::add-mask::prefixAB',
        '::add-mask::BASECRETLONG',
        '::add-mask::LONGTAIL',
        'prefixABASECRETLONGTAIL',
        '::warning::prefixABASECRETLONGTAIL',
      ].join('\n')
    );

    expect(parsed.stdout.split('\n').slice(-2)).toEqual([
      '***',
      '::warning::***',
    ]);
    expect(parsed.annotations).toEqual([
      expect.objectContaining({ message: '***' }),
    ]);
    expect(JSON.stringify(parsed.stdout)).not.toContain('ASECRETLONGTAIL');
  });

  it('conservatively collects add-mask commands while commands are stopped', () => {
    const parsed = parseWorkflowCommands(
      [
        '::stop-commands::pause',
        '::add-mask::ignored',
        '::pause::',
        '::add-mask::visible',
        'ignored visible',
      ].join('\n')
    );

    expect(parsed.masks).toEqual(['ignored', 'visible']);
    expect(parsed.stdout).toContain('*** ***');
  });

  it('recognizes indented commands and sanitizes encoded mask command lines', () => {
    const parsed = parseWorkflowCommands(
      ' \t::add-mask note=unencoded:value::pa%25ss\r\npa%ss\r\npa%25ss'
    );

    expect(parsed.masks).toEqual(['pa%ss']);
    expect(parsed.stdout).toBe(' \t::add-mask::***\r\n***\r\npa%25ss');
    expect(parsed.stdout).not.toContain('::add-mask::pa%25ss');
  });

  it('sanitizes empty add-mask commands without treating stopped commands as active', () => {
    const parsed = parseWorkflowCommands(
      [
        '  ::add-mask::   ',
        '::stop-commands::pause',
        '  ::add-mask::stopped-secret',
        '::pause::',
      ].join('\n')
    );

    expect(parsed.masks).toEqual(['stopped-secret']);
    expect(parsed.stdout).toContain('  ::add-mask::***');
  });

  it('bounds retained-tail masks while sanitizing every recognized command', () => {
    const values = Array.from(
      { length: WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks + 20 },
      (_, index) => `secret-${index.toString().padStart(4, '0')}-value`
    );
    const parsed = parseWorkflowCommands(
      [
        ...values.map((value) => `::add-mask::${value}`),
        values[0],
        values[WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks],
      ].join('\n')
    );

    expect(parsed.masks).toHaveLength(WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks);
    expect(parsed.maskOverflow).toBe(true);
    expect(parsed.masks).not.toContain(
      values[WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks]
    );
    expect(parsed.stdout).toBe('');
    expect(JSON.stringify(parsed)).not.toContain(
      values[WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks]
    );
  });

  it('merges runtime masks in place under the shared count budget', () => {
    const masks = Array.from(
      { length: WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks - 1 },
      (_, index) => `mask-${index}`
    );
    const sharedReference = masks;

    const overflow = mergeWorkflowCommandMasks(
      masks,
      ['mask-0', 'last-accepted', 'over-limit'],
      WORKFLOW_COMMAND_SCAN_LIMITS.maxMaskCharacters
    );

    expect(overflow).toBe(true);
    expect(masks).toBe(sharedReference);
    expect(masks).toHaveLength(WORKFLOW_COMMAND_SCAN_LIMITS.maxMasks);
    expect(masks.filter((mask) => mask === 'mask-0')).toHaveLength(1);
    expect(masks).toContain('last-accepted');
    expect(masks).not.toContain('over-limit');
  });

  it.each(['', 'add-mask', 'pause-logging'])(
    'fails closed for the invalid stop token %j',
    (token) => {
      const parsed = parseWorkflowCommands(
        `::stop-commands::${token}\nunsafe public text`
      );

      expect(parsed.invalidStopToken).toBe(true);
      expect(parsed.stdout).toBe('');
      expect(parsed.annotations).toEqual([]);
    }
  );
});
