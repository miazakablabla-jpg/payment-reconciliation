import { $, api, badge, el, emptyRow, money, poll, showAlert, signedMoney, time } from '/common.js';

const STORAGE_KEY = 'customerId';
const TOPUP_STATES = {
  created: ['Связываемся с оператором', 'wait'],
  pending: ['Ждём подтверждения', 'wait'],
  succeeded: ['Зачислено', 'good'],
  failed: ['Не прошло', 'bad'],
  review: ['На проверке', 'warn'],
};
const REASONS = {
  card_declined: 'банк отклонил платёж',
  insufficient_funds: 'не хватило средств',
  not_registered_at_operator: 'оператор не получил платёж',
  operator_data_mismatch: 'данные оператора не совпали',
};

let customerId = localStorage.getItem(STORAGE_KEY);
let overview = null;
let trackedTopup = null;
const selected = new Set();

async function createCustomer() {
  const name = `Покупатель ${Math.floor(1000 + Math.random() * 9000)}`;
  const { status, data } = await api('/api/customers', { method: 'POST', body: { name } });
  if (status !== 201) return false;
  customerId = data.id;
  localStorage.setItem(STORAGE_KEY, customerId);
  trackedTopup = null;
  selected.clear();
  $('pay-results').replaceChildren();
  return true;
}

async function refresh() {
  if (!customerId && !(await createCustomer())) {
    showAlert('Сервис недоступен. Пробуем подключиться снова.');
    return;
  }
  const requested = customerId;
  const { status, data } = await api(`/api/customers/${requested}`);
  if (requested !== customerId) return;
  if (status === 404) {
    customerId = null;
    return refresh();
  }
  if (status !== 200) {
    showAlert('Сервис недоступен. Данные обновятся, когда он вернётся.');
    return;
  }
  showAlert(null);
  overview = data;
  render();
}

function topupState(operation) {
  const [label, tone] = TOPUP_STATES[operation.status];
  const parts = [badge(label, tone)];
  if (operation.reason) parts.push(el('span', { className: 'note' }, REASONS[operation.reason] ?? operation.reason));
  if (operation.resolved_by === 'reconciliation') parts.push(badge('восстановлено сверкой', 'info'));
  return parts;
}

function orderState(operation) {
  if (operation.status === 'accepted') return [badge('Оплачено', 'good')];
  return [
    badge('Отклонено', 'bad'),
    el('span', { className: 'note' }, REASONS[operation.reason] ?? operation.reason),
  ];
}

function renderOrders() {
  const payable = new Set(overview.orders.filter((order) => order.status === 'new').map((order) => order.id));
  for (const id of selected) if (!payable.has(id)) selected.delete(id);
  const signature = JSON.stringify(overview.orders);
  if ($('orders').dataset.signature !== signature) {
    $('orders').dataset.signature = signature;
    $('orders').replaceChildren(
      ...overview.orders.map((order) => {
        const paid = order.status === 'paid';
        const box = el('input', { type: 'checkbox', checked: selected.has(order.id), disabled: paid });
        box.addEventListener('change', () => {
          if (box.checked) selected.add(order.id);
          else selected.delete(order.id);
          renderPayButton();
        });
        return el(
          'li',
          { className: paid ? 'paid' : '' },
          el('label', {}, box, el('span', { className: 'title' }, order.title)),
          paid ? badge('Оплачен', 'good') : null,
          el('span', { className: 'num' }, money(order.amount)),
        );
      }),
    );
  }
  renderPayButton();
}

function renderPayButton() {
  const total = overview.orders.filter((order) => selected.has(order.id)).reduce((sum, order) => sum + order.amount, 0);
  $('pay-selected').disabled = selected.size === 0;
  $('pay-selected').textContent =
    selected.size > 1 ? `Оплатить ${selected.size} одновременно, ${money(total)}`
    : selected.size === 1 ? `Оплатить ${money(total)}`
    : 'Выберите заказ';
}

function renderTracked() {
  const operation = overview.operations.find((item) => item.kind === 'topup' && item.id === trackedTopup);
  $('topup-state').hidden = !operation;
  if (operation) {
    $('topup-state').replaceChildren(
      el('span', {}, `Пополнение на ${money(operation.amount)}`),
      ...topupState(operation),
    );
  }
}

function render() {
  $('customer').textContent = overview.customer.name;
  $('balance').textContent = money(overview.customer.balance);
  renderTracked();
  renderOrders();
  const rows = overview.operations.map((operation) =>
    el(
      'tr',
      { className: operation.change === null ? 'muted' : '' },
      el('td', { className: 'time' }, time(operation.occurred_at)),
      el('td', {}, operation.kind === 'topup' ? `Пополнение на ${money(operation.amount)}` : operation.title),
      el('td', { className: 'states' }, ...(operation.kind === 'topup' ? topupState(operation) : orderState(operation))),
      el(
        'td',
        { className: `num ${operation.change > 0 ? 'plus' : ''}` },
        operation.change === null ? 'без изменений' : signedMoney(operation.change),
      ),
      el('td', { className: 'num' }, money(operation.balance_after)),
    ),
  );
  $('history').replaceChildren(...(rows.length ? rows : [emptyRow(5, 'Операций пока нет. Пополните баланс, чтобы оплатить заказ.')]));
}

$('topup').addEventListener('submit', async (event) => {
  event.preventDefault();
  const amount = Math.round(Number($('amount').value.trim().replace(',', '.')) * 100);
  if (!Number.isSafeInteger(amount) || amount < 100 || amount > 1_000_000) {
    showAlert('Укажите сумму от $1 до $10,000.');
    return;
  }
  $('topup-submit').disabled = true;
  const request = {
    method: 'POST',
    headers: { 'idempotency-key': crypto.randomUUID() },
    body: {
      amount,
      simulation: { outcome: $('card').value, delivery: $('delivery').value, delayMs: 60_000 },
    },
  };
  let response = await api(`/api/customers/${customerId}/topups`, request);
  if (response.status === 0 || response.status === 503) response = await api(`/api/customers/${customerId}/topups`, request);
  $('topup-submit').disabled = false;
  if (response.status === 202) {
    trackedTopup = response.data.id;
    await refresh();
  } else {
    showAlert('Не удалось начать пополнение. Попробуйте ещё раз.');
  }
});

for (const chip of document.querySelectorAll('[data-amount]')) {
  chip.addEventListener('click', () => {
    $('amount').value = chip.dataset.amount;
  });
}

$('pay-selected').addEventListener('click', async () => {
  const orders = overview.orders.filter((order) => selected.has(order.id));
  $('pay-selected').disabled = true;
  const results = await Promise.all(
    orders.map((order) => api(`/api/orders/${order.id}/pay`, { method: 'POST', body: { customerId } })),
  );
  $('pay-results').replaceChildren(
    ...results.map(({ data }, index) => {
      const texts = {
        accepted: ['Оплачено', 'good'],
        already_paid: ['Уже оплачен', 'info'],
        insufficient_funds: ['Отклонено: не хватило средств', 'bad'],
      };
      const [label, tone] = texts[data?.result] ?? ['Нет ответа, проверьте историю', 'warn'];
      return el('li', {}, el('span', {}, `${orders[index].title}, ${money(orders[index].amount)}`), badge(label, tone));
    }),
  );
  await refresh();
});

$('new-customer').addEventListener('click', async () => {
  if (await createCustomer()) await refresh();
  else showAlert('Не удалось создать покупателя. Попробуйте ещё раз.');
});

poll(refresh, () =>
  overview?.operations.some((operation) => ['created', 'pending'].includes(operation.status)) ? 1_000 : 5_000,
);
