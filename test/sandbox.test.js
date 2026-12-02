import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { executeSandbox, withSandboxWorkspace } from '../src/sandbox.js';

const sandbox = fileURLToPath(new URL('../src/sandbox.js', import.meta.url));
const execFileAsync = promisify(execFile);

async function docker(...args) {
  const { stdout } = await execFileAsync('docker', args, { timeout: 5_000 });
  return stdout.trim();
}

const scenarios = [
  {
    shell: 'sh',
    flags: [],
    success: `set -eu
test "$(uname -s)" = Linux
test "$PWD" = /workspace
test "$(id -u):$(id -g)" = 10001:10001
test "$(ls /sys/class/net)" = lo
test -z "\${TELEGRAM_BOT_TOKEN+x}\${POSTGRES_PASSWORD+x}\${HTTP_PROXY+x}"
test ! -e /var/run/docker.sock
test ! -e .env
test ! -e 'test file.txt'
if (echo denied > /var/tmp/agent-sandbox-test) 2>/dev/null; then exit 1; fi
printf '%s\\n' 'Проверка' > 'test file.txt'
cat 'test file.txt'`,
    failure: "echo stdout-marker; echo stderr-marker >&2; exit 23",
  },
  {
    shell: 'pwsh',
    flags: ['--shell', 'pwsh'],
    success: `$ErrorActionPreference = 'Stop'
if (!$IsLinux -or $PSVersionTable.PSVersion.Major -lt 7) { throw 'Expected PowerShell 7+ on Linux' }
if ((Get-Location).Path -ne '/workspace') { throw 'Unexpected working directory' }
if ((id -u) -ne '10001' -or (id -g) -ne '10001') { throw 'Unexpected user or group' }
if ((Get-ChildItem -Name /sys/class/net) -join ',' -ne 'lo') { throw 'Unexpected network interfaces' }
foreach ($key in 'TELEGRAM_BOT_TOKEN', 'POSTGRES_PASSWORD', 'HTTP_PROXY') {
  if (Test-Path "Env:$key") { throw "Unexpected environment variable $key" }
}
foreach ($path in '/var/run/docker.sock', '.env', 'test file.txt') {
  if (Test-Path -LiteralPath $path) { throw "Unexpected path $path" }
}
$blocked = $false
try { Set-Content -LiteralPath /var/tmp/agent-sandbox-test -Value 'denied' }
catch { $blocked = $true }
if (!$blocked) { throw 'Wrote outside workspace' }
Set-Content -LiteralPath 'test file.txt' -Value 'Проверка'
Get-Content -LiteralPath 'test file.txt'`,
    failure: "[Console]::Out.WriteLine('stdout-marker'); [Console]::Error.WriteLine('stderr-marker'); exit 23",
  },
];

function run(flags, input, env = {}) {
  const result = spawnSync(process.execPath, [sandbox, ...flags], {
    input,
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      TELEGRAM_BOT_TOKEN: 'sandbox-test-token',
      POSTGRES_PASSWORD: 'sandbox-test-password',
      HTTP_PROXY: 'http://127.0.0.1:9',
      ...env,
    },
  });
  if (result.error) throw result.error;
  return result;
}

for (const { shell, flags, success, failure } of scenarios) {
  test(`${shell}: Linux, workspace, isolation and UTF-8`, () => {
    const result = run(flags, success.replace(/\n/g, '\r\n'));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'Проверка');
  });

  test(`${shell}: stdout, stderr and explicit exit status`, () => {
    const result = run(flags, failure);
    assert.equal(result.status, 23, result.stderr);
    assert.equal(result.stdout.trim(), 'stdout-marker');
    assert.match(result.stderr, /(^|\n)stderr-marker\r?(\n|$)/);
  });
}

test('rejects an unsupported shell', () => {
  const result = run(['--shell', 'cmd'], 'echo unexpected');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Укажите оболочку sh или pwsh/);
});

test('captures each stream up to 64 KiB without splitting a UTF-8 character', async () => {
  const result = await executeSandbox({ command: `
head -c 65535 /dev/zero | tr '\\000' 'a'
printf '%s' 'Жx'
head -c 65536 /dev/zero | tr '\\000' 'b' >&2
exit 125` });
  assert.equal(result.status, 'exited', result.error);
  assert.equal(result.exitCode, 125);
  assert.equal(result.stdout, 'a'.repeat(65535));
  assert.equal(result.stderr, 'b'.repeat(65536));
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, false);

  const stderr = await executeSandbox({ command: 'head -c 65537 /dev/zero | tr \'\\000\' b >&2' });
  assert.equal(stderr.status, 'exited', stderr.error);
  assert.equal(stderr.stdoutTruncated, false);
  assert.equal(stderr.stderr.length, 65536);
  assert.equal(stderr.stderrTruncated, true);
});

test('times out and removes a container with a background process', async () => {
  const result = await executeSandbox({
    command: 'sleep 832718 & kill -0 "$!" && hostname; wait',
    timeoutMs: 3_000,
  });
  assert.equal(result.status, 'timed_out', result.error);
  assert.equal(result.exitCode, null);
  const id = result.stdout.trim();
  assert.match(id, /^[0-9a-f]{12}$/);
  assert.equal(await docker('ps', '-aq', '--filter', `id=${id}`), '');
});

test('cancels an active process tree and applies the Docker resource limits', async () => {
  const cancellation = new AbortController();
  const pending = executeSandbox({ command: 'sleep 832719 & echo waiting; wait' }, {
    signal: cancellation.signal,
  });
  let container;
  let outcome;
  try {
    const deadline = Date.now() + 6_000;
    while (!container && Date.now() < deadline) {
      const running = await docker('ps', '-q', '--filter', 'label=com.docker.compose.service=sandbox');
      for (const id of running.split(/\r?\n/).filter(Boolean)) {
        const processes = await docker('top', id);
        if (/\bsleep 832719\s*$/m.test(processes)) container = id;
      }
      if (!container) await setTimeout(50);
    }
    assert.ok(container, 'The child process should run before cancellation');
    const config = JSON.parse(await docker('inspect', '--format', '{{json .HostConfig}}', container));
    assert.equal(config.NanoCpus, 1_000_000_000);
    assert.equal(config.Memory, 256 * 1024 * 1024);
    assert.equal(config.MemorySwap, config.Memory);
    assert.equal(config.PidsLimit, 64);
  } finally {
    cancellation.abort();
    outcome = await pending;
  }
  assert.equal(outcome.status, 'cancelled', outcome.error);
  assert.equal(outcome.exitCode, null);
  assert.equal(outcome.stdout.trim(), 'waiting');
  assert.equal(await docker('ps', '-aq', '--filter', `id=${container}`), '');
});

test('skips launch for an already cancelled call', async () => {
  const result = await executeSandbox({ command: 'echo unexpected' }, { signal: AbortSignal.abort() });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.exitCode, null);
  assert.equal(result.stdout, '');
});

test('returns a start error in JSON when Docker cannot be reached', () => {
  const response = run(['--json'], 'echo unexpected', {
    DOCKER_CONTEXT: '',
    DOCKER_HOST: 'tcp://127.0.0.1:1',
    DOCKER_TLS_VERIFY: '',
  });
  assert.equal(response.status, 125, response.stderr);
  const result = JSON.parse(response.stdout);
  assert.equal(result.status, 'start_error');
  assert.equal(result.exitCode, null);
  assert.equal(result.stderr, '');
  assert.ok(result.error);
});

test('shares workspace files in both directions across separate shell calls', async () => {
  await withSandboxWorkspace(async ({ execute, files }) => {
    const written = await execute({ command: "mkdir docs && printf '%s' 'Из shell' > 'docs/from shell.txt'" });
    assert.equal(written.exitCode, 0, written.error ?? written.stderr);
    assert.equal(await files.readText('docs/from shell.txt'), 'Из shell');

    const text = '\uFEFFИз файлового инструмента\r\nВторая строка\n';
    await files.writeText("docs/agent's file.txt", text);
    assert.equal(await files.readText("docs/agent's file.txt"), text);
    assert.deepEqual(await files.list(), [{ path: 'docs', type: 'directory' }]);
    assert.deepEqual((await files.list('docs')).map(({ path }) => path).sort(),
      ["agent's file.txt", 'from shell.txt']);
    assert.deepEqual((await files.tree('.', 2)).map(({ path }) => path).sort(),
      ['docs', "docs/agent's file.txt", 'docs/from shell.txt']);
    const read = await execute({
      shell: 'pwsh',
      command: '[Console]::Write([System.IO.File]::ReadAllText("/workspace/docs/agent\'s file.txt"))',
    });
    assert.equal(read.exitCode, 0, read.error ?? read.stderr);
    assert.equal(read.stdout, text.slice(1));
  });
});

test('isolates workspaces and rejects path traversal, links and special files', async () => {
  let lockedFiles;
  await withSandboxWorkspace(async ({ execute, files }) => {
    lockedFiles = files;
    await files.writeText('private.txt', 'local');
    await assert.rejects(files.readText('../etc/passwd'), /относительный путь/);
    await assert.rejects(files.writeText('/tmp/absolute.txt', 'local'), /относительный путь/);
    const setup = await execute({ command: 'ln -s /etc outside; ln -s private.txt link; mkfifo pipe' });
    assert.equal(setup.exitCode, 0, setup.error ?? setup.stderr);
    await assert.rejects(files.readText('outside/passwd'), /символических ссылок/);
    await assert.rejects(files.list('outside'), /символических ссылок/);
    await assert.rejects(files.tree('..'), /относительный путь/);
    await assert.rejects(files.writeText('link', 'local'), /символических ссылок/);
    await assert.rejects(files.readText('pipe'), /обычный файл/);
    await withSandboxWorkspace(async ({ execute: isolate }) => {
      const result = await isolate({ command: 'test ! -e private.txt' });
      assert.equal(result.exitCode, 0, result.error ?? result.stderr);
    });
    const standalone = await executeSandbox({ command: 'test ! -e private.txt' });
    assert.equal(standalone.exitCode, 0, standalone.error ?? standalone.stderr);
  });
  await assert.rejects(lockedFiles.readText('private.txt'), /закрыта/);
});

test('keeps completed file writes after a timeout in a shared workspace', async () => {
  await withSandboxWorkspace(async ({ execute, files }) => {
    const result = await execute({
      command: 'printf persisted > ready.txt; sleep 60',
      timeoutMs: 3_000,
    });
    assert.equal(result.status, 'timed_out', result.error);
    assert.equal(await files.readText('ready.txt'), 'persisted');
  });
});
