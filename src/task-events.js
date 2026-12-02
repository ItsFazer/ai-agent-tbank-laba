import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

export function elapsedMs(started) {
  return Number((performance.now() - started).toFixed(2));
}

export function taskEvent(task, event, fields) {
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    event,
    task_id: task.id,
    conversation_id: task.conversation_id,
    ...fields,
  }));
}

export function responseEvent(task, started, reason) {
  taskEvent(task, 'response.finished', {
    duration_ms: elapsedMs(started),
    total_duration_ms: Math.max(0, new Date(task.updated_at) - new Date(task.created_at)),
    result: task.status,
    ...(reason && { reason }),
  });
}

export async function traceCall(task, stage, signal, invoke) {
  const callId = randomUUID();
  const started = performance.now();
  taskEvent(task, `${stage}.started`, { call_id: callId });
  let result = 'failed';
  let exitCode;
  try {
    const value = await invoke({ signal, callId });
    result = 'succeeded';
    if (stage === 'tool') {
      if (value?.ok === false) result = 'failed';
      switch (value?.status) {
        case 'exited':
          exitCode = value.exitCode;
          result = exitCode === 0 ? 'succeeded' : 'failed';
          break;
        case 'cancelled':
        case 'timed_out':
        case 'start_error':
        case 'cleanup_error':
          result = value.status;
          break;
      }
    }
    return value;
  } catch (error) {
    if (signal.aborted && (error === signal.reason || error?.name === 'AbortError')) {
      result = 'cancelled';
    }
    throw error;
  } finally {
    taskEvent(task, `${stage}.finished`, {
      call_id: callId,
      duration_ms: elapsedMs(started),
      result,
      exit_code: exitCode,
    });
  }
}
