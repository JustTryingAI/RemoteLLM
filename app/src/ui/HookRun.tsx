import type { HookDetails, StoredEntry } from '../types';
import './hookRun.css';

type Hook = Extract<StoredEntry, { kind: 'hook' }>;
const events = new Map([
  ['preModelRequest', 'Перед запросом к модели'], ['postModelRequest', 'После запроса к модели'],
  ['preToolUse', 'Перед вызовом инструмента'], ['postToolUse', 'После вызова инструмента'],
  ['permissionRequest', 'При запросе разрешения'], ['userPromptSubmit', 'При отправке сообщения'],
  ['preCompact', 'Перед сжатием контекста'], ['postCompact', 'После сжатия контекста'],
  ['sessionStart', 'При запуске сеанса'], ['sessionEnd', 'При завершении сеанса'],
  ['subagentStart', 'При запуске субагента'], ['subagentStop', 'При остановке субагента'],
  ['stop', 'При остановке агента'], ['interrupt', 'При прерывании ответа'],
]);
const statuses = {
  running: 'Хук выполняется', completed: 'Хук завершён', failed: 'Хук завершился с ошибкой',
  blocked: 'Хук заблокировал действие', stopped: 'Хук остановлен',
};
const handlers = { command: 'Команда', mcpTool: 'Инструмент MCP', prompt: 'Запрос к модели', agent: 'Агент' };
const modes = { sync: 'синхронно', async: 'в фоне' };
const scopes = { turn: 'текущий ход', thread: 'сеанс' };
const sources = {
  system: 'Система', user: 'Пользователь', project: 'Проект', mdm: 'Политика устройства',
  sessionFlags: 'Параметры сеанса', plugin: 'Плагин', cloudRequirements: 'Облачная политика',
  cloudManagedConfig: 'Облачная конфигурация', legacyManagedConfigFile: 'Управляемая конфигурация',
  legacyManagedConfigMdm: 'Управляемая политика устройства', unknown: 'Неизвестен',
};
const kinds = {
  error: 'Ошибки', warning: 'Предупреждения', stop: 'Запросы остановки',
  feedback: 'Обратная связь', context: 'Контекст для агента', other: 'Другие сообщения',
};

function Messages({ counts }: Pick<HookDetails, 'counts'>) {
  if (!counts) return <div>Сведения о сообщениях не сохранены.</div>;
  const rows = (Object.keys(kinds) as Array<keyof typeof kinds>).filter(key => counts[key]);
  if (!rows.length) return <div>Хук не вернул сообщений.</div>;
  return <ul>{rows.map(key => <li key={key}>{kinds[key]} · {counts[key]}</li>)}</ul>;
}

const preciseTime = new Intl.DateTimeFormat('ru-RU', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3,
});
const time = new Intl.DateTimeFormat('ru-RU', { timeStyle: 'medium' });
function local(value: number | string | undefined) {
  const ms = typeof value === 'string' ? Date.parse(value) : value;
  if (ms == null || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return '';
  return typeof value === 'number' && ms % 1000 ? preciseTime.format(ms) : time.format(ms);
}

export function HookRun({ hook, firstAt }: { hook: Hook; firstAt: string }) {
  const d = hook.details;
  const handler = [d?.handler && handlers[d.handler], d?.mode && modes[d.mode]].filter(Boolean).join(' · ');
  const source = [d?.source && sources[d.source], d?.scope && scopes[d.scope]].filter(Boolean).join(' · ');
  const start = local(d?.startedAt);
  const end = local(d?.completedAt);
  const sameSecond = start && start === end && d?.startedAt === d?.completedAt;
  const running = hook.status === 'running';
  return (
    <div class="output hook-run">
      <strong>{events.get(hook.event) ?? 'Событие хука'}</strong>
      <div role="status" class={hook.status === 'failed' || hook.status === 'blocked' ? 'hook-run__error' : ''}>
        {statuses[hook.status]}
      </div>
      {!running && <Messages counts={d?.counts} />}
      <details>
        <summary>Данные запуска</summary>
        <dl>
          <dt>Событие</dt><dd><code>{hook.event}</code></dd>
          {handler && <><dt>Обработчик</dt><dd>{handler}</dd></>}
          {source && <><dt>Источник</dt><dd>{source}</dd></>}
          {start && <><dt>{sameSecond ? 'Время' : 'Начало'}</dt><dd>{start}</dd></>}
          {end && !sameSecond && <><dt>Окончание</dt><dd>{end}</dd></>}
          {!start && !end && local(firstAt) && <><dt>Запись в чате</dt><dd>{local(firstAt)}</dd></>}
          {hook.status !== 'completed' && hook.durationMs != null &&
            <><dt>Длительность</dt><dd>{hook.durationMs} мс</dd></>}
        </dl>
      </details>
    </div>
  );
}
