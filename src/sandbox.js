import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createWorkspaceFiles } from './workspace-files.js';

const projectDir = fileURLToPath(new URL('../', import.meta.url));
const composeFile = fileURLToPath(new URL('../compose.sandbox.yaml', import.meta.url));
const workspaceFile = fileURLToPath(new URL('../compose.sandbox.workspace.yaml', import.meta.url));
const defaultTimeoutMs = 30_000;
const outputLimit = 64 * 1024;
const controlTimeoutMs = 15_000;
const textFileLimit = outputLimit / 4 * 3;

function capture(stream) {
  const buffer = Buffer.alloc(outputLimit);
  let size = 0;
  let truncated = false;
  stream.on('data', (chunk) => {
    const stored = chunk.copy(buffer, size);
    size += stored;
    truncated ||= stored < chunk.length;
  });
  return () => {
    const bytes = buffer.subarray(0, size);
    const text = truncated ? new StringDecoder('utf8').write(bytes) : bytes.toString('utf8');
    return { text, truncated };
  };
}

function runDocker(args, { input, env = process.env, timeoutMs = controlTimeoutMs } = {}) {
  const child = spawn('docker', args, {
    cwd: projectDir,
    env,
    windowsHide: true,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  let error;
  const timer = timeoutMs && setTimeout(() => {
    error = 'Истекло время ожидания ответа Docker.';
    child.kill();
  }, timeoutMs);
  const done = new Promise((resolve) => {
    child.on('error', (cause) => { error ??= cause.message; });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code, error, stdout: stdout(), stderr: stderr() });
    });
  });
  if (input !== undefined) {
    child.stdin.on('error', (cause) => {
      if (cause.code !== 'EPIPE') error ??= cause.message;
    });
    // Оставляем stdin открытым, чтобы Docker не отключил поток вывода.
    child.stdin.write(input, 'utf8');
  }
  return { child, done };
}

function dockerError(result, fallback) {
  return result.error ?? (result.stderr.text.trim() || fallback);
}

function result(status, { output, exitCode = null, error = null } = {}) {
  return {
    status,
    exitCode,
    stdout: output?.stdout.text ?? '',
    stderr: output?.stderr.text ?? '',
    stdoutTruncated: output?.stdout.truncated ?? false,
    stderrTruncated: output?.stderr.truncated ?? false,
    error,
  };
}

async function attachedResult(name, output) {
  const inspected = await runDocker(['container', 'inspect', '--format', '{{json .State}}', name]).done;
  if (inspected.code !== 0 || inspected.error) {
    return result('start_error', { error: dockerError(inspected, 'Не удалось получить состояние контейнера.') });
  }
  const state = JSON.parse(inspected.stdout.text);
  if (state.Status !== 'exited' || state.Error || output.error || output.code === null) {
    const error = state.Error || dockerError(output, 'Docker не подтвердил завершение сценария.');
    return result('start_error', { error });
  }
  return result('exited', { output, exitCode: state.ExitCode });
}

async function waitForExecution(execution, timeoutMs, signal) {
  const interruption = Promise.withResolvers();
  const abortListener = signal && addAbortListener(signal, () => interruption.resolve('cancelled'));
  const timer = setTimeout(() => interruption.resolve('timed_out'), timeoutMs);
  try {
    return await Promise.race([execution, interruption.promise]);
  } finally {
    clearTimeout(timer);
    abortListener?.[Symbol.dispose]();
  }
}

function sandboxCompose(name, volume, args) {
  const files = ['--file', composeFile];
  const env = { ...process.env, COMPOSE_DISABLE_ENV_FILE: '1', SANDBOX_CONTAINER_NAME: name };
  if (volume) {
    files.push('--file', workspaceFile);
    env.SANDBOX_WORKSPACE_VOLUME = volume;
  }
  return runDocker(['compose', '--project-name', name, ...files, ...args], { env, timeoutMs: 120_000 }).done;
}

async function removeDockerResource(type, name) {
  const args = type === 'container' ? ['rm', '--force'] : ['rm'];
  const removed = await runDocker([type, ...args, name]).done;
  const stderr = removed.stderr.text.toLowerCase();
  const alreadyRemoved = stderr.includes(`no such ${type}: ${name}`) || stderr.includes(`${name}: no such ${type}`);
  if (removed.error || (removed.code !== 0 && !alreadyRemoved)) {
    const detail = dockerError(removed, 'Docker вернул ошибку удаления.');
    return `Не удалось подтвердить удаление ${name}. ${detail}`;
  }
}

async function executeInSandbox({ command, shell = 'sh', timeoutMs = defaultTimeoutMs }, signal, volume) {
  if (shell !== 'sh' && shell !== 'pwsh') throw new Error('Укажите оболочку sh или pwsh.');
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('Передайте непустой сценарий для выполнения.');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > defaultTimeoutMs) {
    throw new Error(`Укажите целое время выполнения от 1 до ${defaultTimeoutMs} мс.`);
  }
  if (signal?.aborted) return result('cancelled');

  const name = `agent-sandbox-${randomUUID()}`;
  const created = await sandboxCompose(name, volume, ['create', 'sandbox']);

  let execution;
  let outcome;
  try {
    if (signal?.aborted) {
      outcome = result('cancelled');
    } else if (created.code !== 0 || created.error) {
      outcome = result('start_error', { error: dockerError(created, 'Не удалось создать контейнер.') });
    } else {
      const script = command.replace(/\r\n/g, '\n');
      const input = `${shell}\n${Buffer.byteLength(script)}\n${script}`;
      execution = runDocker(['container', 'start', '--attach', '--interactive', name], { input, timeoutMs: 0 });
      const completed = await waitForExecution(execution.done, timeoutMs, signal);
      outcome = typeof completed === 'string' ? result(completed) : await attachedResult(name, completed);
    }
  } catch (error) {
    outcome = result('start_error', { error: error.message });
  }

  // Удаление контейнера останавливает его, даже если запрос на запуск ещё выполняется.
  const cleanupError = await removeDockerResource('container', name);
  if (outcome.status === 'timed_out' || outcome.status === 'cancelled') {
    execution?.child.kill();
    outcome = result(outcome.status, { output: await execution?.done });
  }
  if (cleanupError) {
    if (execution || created.code === 0) return { ...outcome, status: 'cleanup_error', error: cleanupError };
    if (outcome.error) return outcome;
    return { ...outcome, error: cleanupError };
  }
  return outcome;
}

export function executeSandbox(input, { signal } = {}) {
  return executeInSandbox(input, signal);
}

export async function withSandboxWorkspace(useWorkspace, { signal } = {}) {
  signal?.throwIfAborted();
  const volume = `agent-workspace-${randomUUID()}`;
  const keeper = `${volume}-keeper`;
  let tail = Promise.resolve();
  let open = true;
  let cleanupFailed;
  let failed;

  function execute(input) {
    if (!open) return Promise.reject(new Error('Рабочая область уже закрыта.'));
    const call = tail.then(async () => {
      if (cleanupFailed) throw new Error(cleanupFailed);
      const outcome = await executeInSandbox(input, signal, volume);
      if (outcome.status === 'cleanup_error') cleanupFailed = outcome.error;
      return outcome;
    });
    tail = call.then(() => {}, () => {});
    return call;
  }

  const files = createWorkspaceFiles(execute, textFileLimit);

  try {
    const created = await runDocker([
      'volume', 'create', '--driver', 'local', '--opt', 'type=tmpfs', '--opt', 'device=tmpfs',
      '--opt', 'o=rw,nosuid,nodev,size=64m,uid=10001,gid=10001,mode=0700', volume,
    ]).done;
    if (created.code !== 0 || created.error) throw new Error(dockerError(created, 'Не удалось создать рабочую область.'));
    signal?.throwIfAborted();
    // Пока этот контейнер работает, том на tmpfs остаётся смонтированным.
    const started = await sandboxCompose(keeper, volume, [
      'run', '--detach', '--no-deps', '--name', keeper, 'sandbox', '/bin/sleep', 'infinity',
    ]);
    if (started.code !== 0 || started.error) throw new Error(dockerError(started, 'Не удалось открыть рабочую область.'));
    signal?.throwIfAborted();
    return await useWorkspace({ execute, files });
  } catch (error) {
    failed = { error };
    throw error;
  } finally {
    open = false;
    await tail;
    const keeperError = await removeDockerResource('container', keeper);
    const volumeError = await removeDockerResource('volume', volume);
    const errors = [keeperError, volumeError].filter(Boolean);
    if (errors.length) {
      const cleanup = new Error(errors.join('\n'));
      if (failed) throw new AggregateError([failed.error, cleanup], `${failed.error}\n${cleanup.message}`);
      throw cleanup;
    }
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: {
      shell: { type: 'string' },
      'timeout-ms': { type: 'string' },
      json: { type: 'boolean' },
    } });
    if (process.stdin.isTTY) throw new Error('Передайте сценарий через stdin.');
    const cancellation = new AbortController();
    const cancel = () => cancellation.abort();
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    try {
      const timeoutMs = values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']);
      const outcome = await executeSandbox({ command: readFileSync(0, 'utf8'), shell: values.shell, timeoutMs }, {
        signal: cancellation.signal,
      });
      if (values.json) {
        console.log(JSON.stringify(outcome));
      } else {
        process.stdout.write(outcome.stdout);
        process.stderr.write(outcome.stderr);
        if (outcome.error) console.error(outcome.error);
        if (outcome.status === 'timed_out') console.error('Истекло время выполнения сценария.');
        if (outcome.stdoutTruncated) console.error('Вывод stdout усечён.');
        if (outcome.stderrTruncated) console.error('Вывод stderr усечён.');
      }
      const exitCodes = { timed_out: 124, cancelled: 130, start_error: 125, cleanup_error: 125 };
      process.exitCode = exitCodes[outcome.status] ?? outcome.exitCode;
    } finally {
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
