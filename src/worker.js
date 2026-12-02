import { setTimeout } from 'node:timers/promises';
import { openTasks } from './tasks.js';
import { elapsedMs, responseEvent, taskEvent, traceCall } from './task-events.js';

async function watchCancellation(worker, id, cancellation, done) {
  try {
    while (!done.aborted) {
      await setTimeout(250, undefined, { signal: done });
      if (await worker.isCancellationRequested(id)) {
        cancellation.abort();
        return;
      }
    }
  } catch (error) {
    if (done.aborted && error.name === 'AbortError') return;
    cancellation.abort(error);
    return error;
  }
}

export async function runTask(worker, task, { runAgent, execute }) {
  const cancellation = new AbortController();
  const done = new AbortController();
  const signal = AbortSignal.any([worker.signal, cancellation.signal]);
  if (await worker.isCancellationRequested(task.id)) cancellation.abort();
  const monitor = watchCancellation(worker, task.id, cancellation, done.signal);
  const calls = new Set();
  let agentFinished = false;

  function call(stage, invoke) {
    signal.throwIfAborted();
    if (agentFinished) throw new Error('Агент уже завершил работу.');
    const pending = traceCall(task, stage, signal, invoke);
    calls.add(pending);
    const forget = () => calls.delete(pending);
    pending.then(forget, forget);
    return pending;
  }

  let outcome;
  try {
    signal.throwIfAborted();
    const resultText = await runAgent(task, {
      signal,
      runModel: (invoke) => call('model', invoke),
      runTool: (invoke) => call('tool', invoke),
      execute: (input) => call('tool', (context) => execute(input, context)),
    });
    outcome = { status: 'succeeded', resultText };
  } catch (error) {
    outcome = { status: 'failed', errorMessage: error instanceof Error ? error.message : String(error) };
  } finally {
    agentFinished = true;
    await Promise.allSettled(calls);
    done.abort();
  }

  const monitorError = await monitor;
  if (monitorError) throw monitorError;
  worker.signal.throwIfAborted();
  const started = performance.now();
  try {
    const finished = await worker.finish(task.id, outcome);
    if (finished) responseEvent(finished, started, finished.status === 'failed' ? 'agent_error' : undefined);
    return finished;
  } catch (error) {
    taskEvent(task, 'response.save_failed', {
      duration_ms: elapsedMs(started),
      result: 'failed',
      reason: 'persistence_error',
    });
    throw error;
  }
}

const demoHandler = {
  async runAgent(task, { runModel, execute }) {
    const input = await runModel(() => task.input_text);
    const output = await execute(input);
    return runModel(() => `Тестовый ответ: ${output}`);
  },
  async execute(input, { signal }) {
    await setTimeout(2000, undefined, { signal });
    return input;
  },
};

async function main() {
  const tasks = openTasks();
  let worker;
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  try {
    worker = await tasks.connectWorker();
    while (!stopping) {
      worker.signal.throwIfAborted();
      await worker.recoverInterrupted();
      if (stopping) break;
      const task = await worker.claim();
      if (task) {
        await runTask(worker, task, demoHandler);
      } else if (!stopping) {
        await setTimeout(500);
      }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    try {
      await worker?.close();
    } finally {
      await tasks.close();
    }
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error('Воркер остановлен из-за ошибки очереди.', error.code ?? error.message);
    process.exitCode = 1;
  }
}
