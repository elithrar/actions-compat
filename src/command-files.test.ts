import { Buffer } from 'node:buffer';
import { spawnSync } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { describe, expect, it } from 'vitest';
import {
  createStepRunnerTransport,
  createStepWrapper,
  MAX_STEP_TRANSPORT_BYTES,
  parseCommandFile,
  parseStepCommandResult,
  stepResultEnvelopeReserve,
  stripStepCommandResult,
} from './command-files';

const RESULT_MARKER = '__ACTIONS_COMPAT_RESULT_V1__';

function encode(value: string): string {
  return Buffer.from(value).toString('base64');
}

function resultOutput({
  exitCode = 0,
  stdout = '',
  outputs = '',
  environment = '',
  state = '',
  paths = '',
  summary = '',
  overflow = '',
  logOverflow = '',
  registeredMasks = false,
}: {
  exitCode?: number;
  stdout?: string;
  outputs?: string;
  environment?: string;
  state?: string;
  paths?: string;
  summary?: string;
  overflow?: string;
  logOverflow?: string;
  registeredMasks?: boolean;
}): string {
  return `${stdout}\n${RESULT_MARKER}${exitCode}:${encode(outputs)}:${encode(
    environment
  )}:${encode(state)}:${encode(paths)}:${encode(summary)}:${encode(
    overflow
  )}:${encode(logOverflow)}:${registeredMasks ? '1' : '0'}\n`;
}

function transportValue(
  environment: Readonly<Record<string, string>>,
  prefix: string
): string {
  const count = Number(environment[`${prefix}_CHUNK_COUNT`]);
  return Array.from(
    { length: count },
    (_, index) => environment[`${prefix}_${String(index).padStart(4, '0')}`]
  ).join('');
}

describe('parseCommandFile', () => {
  it('parses simple and multiline command-file entries', () => {
    expect(
      parseCommandFile(
        'simple=value\nwith_equals=left=right\nmultiline<<END\nline one\nline two\nEND\n'
      )
    ).toEqual({
      simple: 'value',
      with_equals: 'left=right',
      multiline: 'line one\nline two',
    });
  });

  it('rejects malformed entries and unterminated multiline values', () => {
    expect(() => parseCommandFile('not-an-entry\n')).toThrow(
      'Invalid command file entry: not-an-entry'
    );
    expect(() => parseCommandFile('value<<END\nmissing delimiter\n')).toThrow(
      'Command file entry value has no closing delimiter'
    );
  });

  it('preserves object-prototype names as command-file data properties', () => {
    const parsed = parseCommandFile(
      '__proto__=value\nconstructor=other\nnormal=ok\n'
    );

    expect(Object.hasOwn(parsed, '__proto__')).toBe(true);
    expect(Object.hasOwn(parsed, 'constructor')).toBe(true);
    expect(parsed).toEqual(
      Object.fromEntries([
        ['__proto__', 'value'],
        ['constructor', 'other'],
        ['normal', 'ok'],
      ])
    );
  });
});

describe('parseStepCommandResult', () => {
  it('decodes output, environment, path, and summary command files', () => {
    expect(
      parseStepCommandResult(
        resultOutput({
          exitCode: 7,
          stdout: 'visible output',
          outputs: 'artifact=url\nnotes<<EOF\nline one\nline two\nEOF\n',
          environment: 'MODE=test\nTOKEN<<STOP\nfirst\nsecond\nSTOP\n',
          state: 'phase=post\n',
          paths: '/opt/tool/bin\r\n/usr/local/example/bin\r\n',
          summary: '# Step summary\nCompleted\n',
        })
      )
    ).toEqual({
      exitCode: 7,
      stdout: 'visible output',
      outputs: {
        artifact: 'url',
        notes: 'line one\nline two',
      },
      environment: {
        MODE: 'test',
        TOKEN: 'first\nsecond',
      },
      state: { phase: 'post' },
      paths: ['/opt/tool/bin', '/usr/local/example/bin'],
      summary: '# Step summary\nCompleted\n',
      truncatedFiles: [],
      truncatedLogs: [],
      registeredMasks: false,
    });
  });

  it('reports that the sandbox registered dynamic masks without persisting them', () => {
    expect(
      parseStepCommandResult(resultOutput({ registeredMasks: true }))
    ).toMatchObject({ registeredMasks: true });
  });

  it('reports command files that exceeded the captured tail', () => {
    expect(
      parseStepCommandResult(
        resultOutput({
          outputs: 'tail=value\n',
          overflow: 'GITHUB_OUTPUT\nGITHUB_STEP_SUMMARY\n',
        })
      )
    ).toMatchObject({
      summary: '',
      truncatedFiles: ['GITHUB_OUTPUT', 'GITHUB_STEP_SUMMARY'],
    });
  });

  it('discards malformed command-file tails after a reported overflow', () => {
    expect(
      parseStepCommandResult(
        resultOutput({
          outputs: 'truncated-fragment',
          environment: 'also-truncated',
          overflow: 'GITHUB_OUTPUT\nGITHUB_ENV\n',
        })
      )
    ).toMatchObject({
      outputs: {},
      environment: {},
      truncatedFiles: ['GITHUB_OUTPUT', 'GITHUB_ENV'],
    });
  });

  it('uses the final result marker and rejects missing or malformed markers', () => {
    const output = resultOutput({
      stdout: `script output\n${RESULT_MARKER}not:a:real:marker`,
      outputs: 'value=final\n',
    });

    expect(parseStepCommandResult(output)).toMatchObject({
      stdout: `script output\n${RESULT_MARKER}not:a:real:marker`,
      outputs: { value: 'final' },
    });
    expect(() => parseStepCommandResult('plain stdout')).toThrow(
      'Runner completed without an actions-compat result marker'
    );
    expect(() => parseStepCommandResult(`\n${RESULT_MARKER}not-valid`)).toThrow(
      'Runner returned a malformed actions-compat result marker'
    );
    expect(
      stripStepCommandResult(
        `visible\n${RESULT_MARKER}0:${encode('private=value\n')}:broken`
      )
    ).toBe('visible');
  });
});

describe('createStepWrapper', () => {
  it('emits the versioned result marker and reconstructs bounded payload chunks', () => {
    const wrapper = createStepWrapper({
      captureBytes: 128,
    });

    expect(wrapper).toContain(`printf '\\n${RESULT_MARKER}`);
    expect(wrapper).toContain('tail -c 128');
    expect(wrapper).toContain('tail -c 1048576');
    expect(wrapper).toContain(
      'ac_check_size "$GITHUB_STEP_SUMMARY" GITHUB_STEP_SUMMARY 1048576'
    );
    expect(wrapper).toContain("shell.toLowerCase() === 'bash'");
    expect(wrapper).toContain(
      "args = ['--noprofile', '--norc', '-e', '-o', 'pipefail', scriptPath]"
    );
    expect(wrapper).toContain("if (shell === '')");
    expect(wrapper).toContain("args = ['-e', scriptPath]");
    expect(wrapper).toContain("shell.toLowerCase() === 'sh'");
    expect(wrapper).toContain("args = ['-e', scriptPath]");
    expect(wrapper).toContain("if (shell.includes('{0}'))");
    expect(wrapper).toContain(
      'const parts = shell.split(/\\s+/).filter(Boolean)'
    );
    expect(wrapper).toContain('export GITHUB_ENV="$ac_dir/env"');
    expect(wrapper).toContain('export GITHUB_OUTPUT="$ac_dir/output"');
    expect(wrapper).toContain('export GITHUB_STATE="$ac_dir/state"');
    expect(wrapper).toContain('export GITHUB_PATH="$ac_dir/path"');
    expect(wrapper).toContain(
      'ac_requested_state_dir="${ACTIONS_COMPAT_STATE_DIR-}"'
    );
    expect(wrapper.indexOf('[ -L "$ac_requested_state_dir" ]')).toBeLessThan(
      wrapper.indexOf('chmod 700 -- "$ac_requested_state_dir"')
    );
    expect(wrapper).toContain(
      'ac_dir="$(mktemp -d "$ac_state_dir/command-files.XXXXXX")"'
    );
    expect(wrapper).toContain(
      'ac_write_chunks ACTIONS_COMPAT_COMMAND "$ac_script"'
    );
    expect(wrapper).not.toContain('/workspace/.actions-compat/');
    expect(wrapper).toContain('ac_git -C "$ac_git_root" reset --hard -q HEAD');
    expect(wrapper).toContain(
      'ac_git -C "$ac_git_root" apply --index --whitespace=nowarn "$ac_index_patch"'
    );
    expect(wrapper).toContain(
      'diff --no-ext-diff --no-textconv --binary --cached HEAD'
    );
    expect(wrapper).toContain(
      'diff --no-ext-diff --no-textconv --binary -- "${ac_diff_pathspec[@]}"'
    );
    expect(wrapper.indexOf('reset --hard')).toBeLessThan(
      wrapper.indexOf('apply --index')
    );
  });

  it('isolates Git state per root and strips credentials from Git subprocesses', () => {
    const wrapper = createStepWrapper();

    expect(wrapper).toContain("while IFS= read -r -d '' ac_git_root");
    expect(wrapper).toContain('sort -zu "$ac_roots_file" -o "$ac_roots_file"');
    expect(wrapper).toContain(
      'ac_root_key="$(printf \'%s\' "$ac_git_root" | sha256sum'
    );
    expect(wrapper).toContain(
      'ac_root_state="$ac_state_dir/roots/$ac_root_key"'
    );
    expect(wrapper).toContain(
      'env -i \\\n    HOME=/tmp/actions-compat-git-home'
    );
    expect(wrapper).toContain('GIT_CONFIG_GLOBAL=/dev/null');
    expect(wrapper).toContain('git -c core.fsmonitor=false');
    expect(wrapper).toContain('-c core.hooksPath=/dev/null');
    expect(wrapper).toContain(
      'filter.*.clean|filter.*.smudge) ac_git_config_args+=(-c "$ac_filter_key=cat")'
    );
    expect(wrapper).toContain(
      'filter.*.process) ac_git_config_args+=(-c "$ac_filter_key=")'
    );
    expect(wrapper).toContain('delete env.ACTIONS_COMPAT_STATE_DIR');
  });

  it('exposes the protected state directory only to trusted adapters', () => {
    const ordinary = createStepWrapper();
    const trusted = createStepWrapper({
      trustedAdapter: true,
    });

    expect(ordinary).toContain('const trustedAdapter = false;');
    expect(trusted).toContain('const trustedAdapter = true;');
    expect(trusted).toContain('if (!trustedAdapter) {');
  });

  it.each(['sh', 'python3', 'zsh -e {0}', 'custom-shell'])(
    'passes the %s shell to the launcher',
    (shell) => {
      const transport = createStepRunnerTransport({
        script: 'exit 0',
        shell,
      });

      expect(
        transportValue(transport.environment, 'ACTIONS_COMPAT_SHELL')
      ).toBe(shell);
    }
  );

  it('passes the protected working directory to the child launcher', () => {
    const transport = createStepRunnerTransport({
      script: 'pwd',
      cwd: 'packages/example',
    });

    expect(transportValue(transport.environment, 'ACTIONS_COMPAT_CWD')).toBe(
      'packages/example'
    );
    expect(transport.wrapper).toContain(
      "const child = spawn(command, args, { cwd, env, stdio: ['inherit', 'pipe', 'pipe'] });"
    );
  });

  it('keeps large Unicode scripts out of individual environment values', () => {
    const script = `${'echo value\n'.repeat(9000)}echo "snowman ☃"`;
    const transport = createStepRunnerTransport({ script });

    expect(
      transportValue(transport.environment, 'ACTIONS_COMPAT_COMMAND')
    ).toBe(script);
    expect(transport.environment).not.toHaveProperty('ACTIONS_COMPAT_SCRIPT');
    expect(
      Object.values(transport.environment).every(
        (value) => Buffer.byteLength(value) <= 32 * 1024
      )
    ).toBe(true);
    expect(transport.command).toContain(
      'ac_wrapper="$(mktemp /tmp/actions-compat-wrapper.XXXXXX)"'
    );
    expect(transport.command).not.toContain(script);
    expect(transport.wrapper).not.toContain(script);
    expect(transport.wrapper).toContain(
      '/^ACTIONS_COMPAT_(?:COMMAND|SHELL|CWD|CHILD_ENV|PATH_ENTRIES|EVENT_JSON|SECRET_MAP)(?:_CHUNK_COUNT|_\\d{4})$/'
    );
  });

  it('accepts a command near the workflow loader limit', () => {
    const script = `${'x'.repeat(1_014_995)}\n☃`;
    const transport = createStepRunnerTransport({ script });

    expect(
      transportValue(transport.environment, 'ACTIONS_COMPAT_COMMAND')
    ).toBe(script);
    expect(
      Object.values(transport.environment).every(
        (value) => Buffer.byteLength(value) <= 32 * 1024
      )
    ).toBe(true);
  });

  it('keeps the implicit shell distinct from explicit bash', () => {
    const implicit = createStepRunnerTransport({
      script: 'false | true',
    });
    const explicit = createStepRunnerTransport({
      script: 'false | true',
      shell: 'bash',
    });

    expect(transportValue(implicit.environment, 'ACTIONS_COMPAT_SHELL')).toBe(
      ''
    );
    expect(transportValue(explicit.environment, 'ACTIONS_COMPAT_SHELL')).toBe(
      'bash'
    );
    expect(spawnSync('bash', ['-e', '-c', 'false | true']).status).toBe(0);
    expect(
      spawnSync('bash', [
        '--noprofile',
        '--norc',
        '-e',
        '-o',
        'pipefail',
        '-c',
        'false | true',
      ]).status
    ).toBe(1);
  });

  it('bounds the aggregate runner command environment', () => {
    expect(() =>
      createStepRunnerTransport({
        script: 'x'.repeat(900 * 1024),
        controlPayloads: {
          childEnvironment: 'y'.repeat(900 * 1024),
          pathEntries: encode('[]'),
          eventJson: encode('{}'),
        },
      })
    ).toThrow(
      `Step command transport exceeds the ${MAX_STEP_TRANSPORT_BYTES}-byte safety limit`
    );
  });

  it('maps child signals to conventional exit statuses', () => {
    const wrapper = createStepWrapper();

    expect(128 + osConstants.signals.SIGTERM).toBe(143);
    expect(128 + osConstants.signals.SIGKILL).toBe(137);
    expect(wrapper).toContain(
      'const signalNumber = signal ? os.constants.signals[signal] : undefined;'
    );
    expect(wrapper).toContain(
      'process.exit(code === null ? 128 + (signalNumber ?? 1) : code);'
    );
  });

  it('reserves enough stdout for the complete maximum result envelope', () => {
    const captureBytes = 128 * 1024;
    const maximumEnvelope = resultOutput({
      outputs: 'x'.repeat(captureBytes),
      environment: 'x'.repeat(captureBytes),
      state: 'x'.repeat(captureBytes),
      paths: 'x'.repeat(captureBytes),
      summary: 'x'.repeat(1024 * 1024),
      overflow:
        'GITHUB_OUTPUT\nGITHUB_ENV\nGITHUB_STATE\nGITHUB_PATH\nGITHUB_STEP_SUMMARY\n',
    }).length;

    expect(stepResultEnvelopeReserve(captureBytes)).toBeGreaterThanOrEqual(
      maximumEnvelope
    );
  });
});
