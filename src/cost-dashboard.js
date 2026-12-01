import { gatewayCosts } from './gateway-costs.js';
import { executionMs, formatExecutionTime, taskStatusLabel } from './task-view.js';

const costLabels = {
  not_configured: 'Источник расходов не настроен',
  missing: 'Нет записи шлюза',
  unavailable: 'Данные шлюза недоступны',
};

export async function costDashboard(page) {
  const lookup = gatewayCosts();
  const tasks = await Promise.all(page.tasks.map(async (task) => ({
    id: task.id,
    conversation_id: task.conversation_id,
    status: task.status,
    cancel_requested_at: task.cancel_requested_at,
    execution_ms: executionMs(task),
    ...await lookup(task.id),
  })));
  return { ...page, tasks };
}

export function formatCostDashboard(report) {
  const lines = ['Расходы по задачам', 'UUID задачи · Статус · Время выполнения · Расходы шлюза'];
  for (const task of report.tasks) {
    const costs = task.costs?.map(({ currency, amount }) => `${amount} ${currency}`).join(', ')
      ?? costLabels[task.cost_status];
    lines.push(`${task.id} · ${taskStatusLabel(task)} · ${formatExecutionTime(task.execution_ms)} · ${costs}`);
  }
  if (!report.tasks.length) lines.push('На этой странице задач нет.');
  if (report.next_page) lines.push(`Следующая страница: ${report.next_page}`);
  return lines.join('\n');
}
