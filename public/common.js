const moneyFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const timeFormat = new Intl.DateTimeFormat('ru-RU', {
  day: '2-digit',
  month: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export const money = (cents) => (cents === null || cents === undefined ? '—' : moneyFormat.format(cents / 100));
export const signedMoney = (cents) => (cents > 0 ? `+${money(cents)}` : money(cents));
export const time = (value) => (value ? timeFormat.format(new Date(value)) : '—');
export const $ = (id) => document.getElementById(id);

export function el(tag, options = {}, ...children) {
  const { className, ...rest } = options;
  const node = Object.assign(document.createElement(tag), rest);
  if (className) node.className = className;
  node.append(...children.filter((child) => child !== null && child !== undefined));
  return node;
}

export const badge = (text, tone) => el('span', { className: `badge ${tone}` }, text);

export function emptyRow(columns, text) {
  return el('tr', {}, el('td', { colSpan: columns, className: 'empty' }, text));
}

export function showAlert(message) {
  $('alert').textContent = message ?? '';
  $('alert').hidden = !message;
}

export async function api(path, { method = 'GET', body, headers = {} } = {}) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    return { status: 0, data: null };
  }
  return { status: response.status, data: await response.json().catch(() => null) };
}

export function poll(refresh, delay) {
  const next = async () => {
    await refresh();
    setTimeout(next, delay());
  };
  next();
}
