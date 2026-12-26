// Deterministic local rendering. Does not publish or mutate GitHub.
const fs = require('node:fs');
const path = require('node:path');
const source = path.join(__dirname, 'backlog.json');
function issueBody(task, metadata) {
  return `**ID аудита:** ${task.id}\n**Приоритет:** ${task.priority}\n**Оценка:** ${task.size}\n\n` +
    `**Доказательство / факт:** ${task.evidence}\n\n**Влияние:** ${task.impact}\n\n` +
    `**Изменение:** ${task.change}\n\n**Критерии приёмки:** ${task.acceptance}\n\n` +
    `**Зависимости:** ${task.dependencies.join(', ') || 'нет'}.\n\n` +
    (task.related.length ? `**Связанные задачи:**\n${task.related.map(url => `- ${url}`).join('\n')}\n\n` : '') +
    `Источник: .agents/audit/backlog.json; backend-аудит ${metadata.date}, база ${metadata.baseCommit}. Проверен код и fixtures; production не проверен.\n\n` +
    `<!-- store-new-backend-audit:${metadata.date}:${task.id} -->\n`;
}
function render() {
  const metadata = JSON.parse(fs.readFileSync(source, 'utf8'));
  const mapping = JSON.parse(fs.readFileSync(path.join(__dirname, 'github-import.json'), 'utf8'));
  let text = `# Приоритетный backlog backend\n\nДата: ${metadata.date}; база: \`${metadata.baseCommit}\`. ` +
    `Исходное локальное изменение: удалён .env.example; аудит его сохраняет.\n\n` +
    `[Отчёт](report.md) · [Архитектура](../architecture.md) · [Project №2](${metadata.project}) · [Индекс GitHub](github-import.json)\n\n` +
    `Источник задач — [backlog.json](backlog.json); этот Markdown пересоздаётся командой \`node .agents/audit/render-backlog.cjs\`. Состояние выполнения проверяйте в GitHub.\n\n` +
    `critical — подтверждённая угроза безопасности/данным или блокировка основного сценария; major — существенный функциональный/инженерный риск; normal — значимый локальный долг; minor — небольшая очистка/улучшение. S — до дня, M — несколько дней, L — несколько связанных этапов; оценки предварительные. Advisory severity не равна приоритету задачи.\n\n`;
  for (const priority of ['critical', 'major', 'normal', 'minor']) {
    text += `## ${priority}\n\n`;
    for (const task of metadata.tasks.filter(t => t.priority === priority)) {
      const imported = mapping.items.find(i => i.auditId === task.id);
      text += `### ${task.id}. ${task.title} — ${task.size}\n\n`;
      if (imported?.issueUrl) text += `[GitHub Issue](${imported.issueUrl})\n\n`;
      text += issueBody(task, metadata).replace(/<!--[^]*?-->\n/, '') + '\n';
    }
  }
  fs.writeFileSync(path.join(__dirname, 'backlog.md'), text);
}
if (require.main === module) render();
module.exports = { issueBody, render };
