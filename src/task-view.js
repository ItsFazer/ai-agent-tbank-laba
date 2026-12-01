import { setTimeout as delay } from 'node:timers/promises';

export const queueError = 'Не удалось обратиться к очереди. Проверьте PostgreSQL и миграции.';

const statusLabels = {
  pending: 'ожидает',
  running: 'выполняется',
  succeeded: 'завершена',
  failed: 'ошибка',
  cancelled: 'отменена',
};

export function isActive(task) {
  return task.status === 'pending' || task.status === 'running';
}

export function taskStatusLabel(task) {
  return task.status === 'running' && task.cancel_requested_at
    ? 'выполняется, запрошена отмена'
    : statusLabels[task.status];
}

export function executionMs(task) {
  if (!task.started_at) return null;
  const end = isActive(task) ? Date.now() : new Date(task.updated_at).getTime();
  return Math.max(0, end - new Date(task.started_at).getTime());
}

export function formatExecutionTime(duration) {
  return duration === null ? '—' : duration < 1000
    ? `${duration} мс`
    : `${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 3 }).format(duration / 1000)} с`;
}

export function formatTask(task, { showInput = true } = {}) {
  const lines = [
    `Задача ${task.id}`,
    `Беседа: ${task.conversation_id}`,
    `Статус: ${taskStatusLabel(task)}`,
  ];
  const duration = executionMs(task);
  if (duration !== null) lines.push(`Время выполнения: ${formatExecutionTime(duration)}`);
  if (task.reply_to_task_id) lines.push(`Ответ на задачу ${task.reply_to_task_id}`);
  if (showInput) lines.push(`Источник: ${task.source}`, `Запрос: ${task.input_text}`);
  if (task.status === 'succeeded') lines.push(`Ответ: ${task.result_text}`);
  if (task.status === 'failed') lines.push(`Ошибка: ${task.error_message}`);
  return lines.join('\n');
}

export async function followTask(tasks, ownerId, initial, { signal, onChange }) {
  let task = initial;
  while (isActive(task)) {
    await delay(500, undefined, { signal });
    const current = await tasks.get(ownerId, task.id);
    signal.throwIfAborted();
    if (taskStatusLabel(current) !== taskStatusLabel(task)) await onChange(current);
    task = current;
  }
  return task;
}
