import { $, api, badge, el, emptyRow, money, poll, showAlert, time } from '/common.js';

const ACTIONS = {
  credited: ['Пополнение восстановлено', 'good'],
  failed: ['Отказ банка подтверждён', 'info'],
  mismatch: ['Данные не совпали', 'warn'],
  unknown: ['Неизвестная операция', 'warn'],
  abandoned: ['Платёж не дошёл до оператора', 'warn'],
};
const TRIGGERS = { startup: 'старт сервиса', schedule: 'по расписанию', manual: 'вручную' };
const RUN_STATES = {
  running: ['Идёт', 'wait'],
  completed: ['Завершена', 'good'],
  failed: ['Ошибка', 'bad'],
  interrupted: ['Прервана', 'warn'],
};
const EVENT_RESULTS = {
  credited: ['Зачислено', 'good'],
  failed: ['Отказ записан', 'info'],
  unchanged: ['Уже учтено, остаток не изменён', 'info'],
  mismatch: ['Данные не совпали', 'warn'],
  unknown: ['Неизвестная операция', 'warn'],
};
const EVENT_TYPES = { 'payment.succeeded': 'Платёж подтверждён', 'payment.failed': 'Платёж отклонён' };

function webhookCell(item) {
  if (item.webhook_received_at) {
    return el('td', { className: 'states' }, badge('Пришёл', 'info'), el('span', { className: 'note' }, time(item.webhook_received_at)));
  }
  if (!item.operator_payment_id || !item.topup_id) return el('td', {}, '—');
  const button = el('button', { className: 'quiet' }, 'Доставить с опозданием');
  button.addEventListener('click', async () => {
    button.disabled = true;
    const { status } = await api(`/api/demo/topups/${item.topup_id}/resend-webhook`, { method: 'POST' });
    if (status !== 202) showAlert('Оператор не смог отправить вебхук. Попробуйте ещё раз.');
    setTimeout(refresh, 700);
  });
  return el('td', { className: 'states' }, badge('Не приходил', 'wait'), button);
}

async function refresh() {
  const [overview, audit] = await Promise.all([api('/api/reconciliation'), api('/api/audit')]);
  if (overview.status !== 200 || audit.status !== 200) {
    showAlert('Сервис недоступен. Данные обновятся, когда он вернётся.');
    return;
  }
  showAlert(null);
  const { runs, items, events, queue } = overview.data;

  $('summary').replaceChildren(
    audit.data.consistent
      ? badge('Остатки сходятся с журналом операций', 'good')
      : badge(`Остатки расходятся с журналом: ${audit.data.differences.length}`, 'bad'),
    ` В очереди вебхуков: ${queue.queued}. Не обработаны после всех попыток: ${queue.dead}.`,
  );

  $('items').replaceChildren(
    ...(items.length
      ? items.map((item) =>
          el(
            'tr',
            {},
            el('td', { className: 'time' }, time(item.created_at)),
            el('td', {}, item.customer ?? '—'),
            el('td', {}, badge(...ACTIONS[item.action])),
            el('td', { className: 'num' }, money(item.amount)),
            el('td', {}, `№ ${item.run_id}, ${TRIGGERS[item.trigger]}`),
            webhookCell(item),
          ),
        )
      : [emptyRow(6, 'Пропущенных операций нет.')]),
  );

  $('events').replaceChildren(
    ...(events.length
      ? events.map((event) => {
          const state =
            event.status === 'queued' ? ['В очереди', 'wait']
            : event.status === 'dead' ? ['Не обработан', 'bad']
            : EVENT_RESULTS[event.result];
          return el(
            'tr',
            {},
            el('td', { className: 'time' }, time(event.received_at)),
            el('td', {}, EVENT_TYPES[event.type] ?? event.type),
            el('td', { className: 'num' }, money(event.amount)),
            el('td', { className: 'num' }, String(event.deliveries)),
            el('td', { className: 'states' }, badge(...state), event.last_error ? el('span', { className: 'note' }, event.last_error) : null),
          );
        })
      : [emptyRow(5, 'Вебхуков пока не было.')]),
  );

  $('runs').replaceChildren(
    ...runs.map((run) =>
      el(
        'tr',
        {},
        el('td', {}, String(run.id)),
        el('td', { className: 'time' }, time(run.started_at)),
        el('td', {}, TRIGGERS[run.trigger]),
        el('td', { className: 'states' }, badge(...RUN_STATES[run.status]), run.error ? el('span', { className: 'note' }, run.error) : null),
        el('td', { className: 'num' }, String(run.checked)),
        el('td', { className: 'num' }, String(run.recovered)),
        el('td', { className: 'num' }, String(run.issues)),
      ),
    ),
  );
}

$('run').addEventListener('click', async () => {
  $('run').disabled = true;
  const { status, data } = await api('/api/reconciliation/runs', { method: 'POST' });
  $('run').disabled = false;
  $('run-result').textContent =
    status === 200 ? `Проверено: ${data.checked}. Восстановлено: ${data.recovered}. Требуют внимания: ${data.issues}.`
    : status === 409 ? 'Сверка уже идёт. Результат появится ниже.'
    : 'Сверка не завершилась: оператор или сервис недоступен. Следующий запуск продолжит с того же места.';
  await refresh();
});

poll(refresh, () => 3_000);
