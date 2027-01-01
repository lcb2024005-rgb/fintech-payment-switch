'use strict';

const icons = {
  ops: '<path d="M12 2 3 6v6q1 7 9 10 8-3 9-10V6Z"/><path d="m8 12 3 3 5-6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l4 2"/>',
  reverse: '<path d="m8 4-5 5 5 5M3 9h11a5 5 0 0 1 0 10H9"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.6"/><rect x="14" y="3" width="7" height="7" rx="1.6"/><rect x="3" y="14" width="7" height="7" rx="1.6"/><rect x="14" y="14" width="7" height="7" rx="1.6"/>',
  transfer: '<path d="M3 7h17l-4-4m5 14H4l4 4M20 7l-4 4M4 17l4-4"/>',
  users: '<circle cx="9" cy="8" r="3.7"/><path d="M2 20v-1a6 5 0 0 1 6-5h2a6 5 0 0 1 6 5v1m0-15a3.5 3.5 0 0 1 0 6.5m2 3a5 5 0 0 1 4 5.5"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  right: '<path d="m9 6 6 6-6 6"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  send: '<path d="M5 19 19 5M6 5h13v13"/>',
  receive: '<path d="M19 5 5 19M18 19H5V6"/>',
  plus: '<path d="M12 4v16M4 12h16"/>',
  eye: '<path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  hidden: '<path d="m3 3 18 18M9 5.5Q17 3 22 12l-3 4m-3 2Q7 21 2 12l3-4"/>',
  copy: '<rect x="8" y="8" width="12" height="13" rx="2.5"/><path d="M5 16a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-5m0-3h.01"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4m8-4v4"/>',
  wallet: '<path d="M20 9V7H5a2 2 0 0 1 0-4h12v4M3 5v13a2 2 0 0 0 2 2h15v-4"/><rect x="14" y="10" width="8" height="6" rx="2"/><path d="M17 13h.01"/>',
  flask: '<path d="M9 3h6M10 3v6l-6 10a1.4 1.4 0 0 0 1.2 2h13.6a1.4 1.4 0 0 0 1.2-2L14 9V3M8 13h8"/>',
  close: '<path d="m6 6 12 12M6 18 18 6"/>',
  signout: '<path d="M10 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h5m-1-8h12m-5-5 5 5-5 5"/>',
  check: '<path d="m5 12 5 5L20 7"/>',
  refresh: '<path d="M20 11a8 8 0 0 0-14-5L3 9m0-5v5h5m-4 4a8 8 0 0 0 14 5l3-3m0 5v-5h-5"/>'
};
function icon(name, size = 18) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name]}</svg>`;
}

function esc(value) {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = n => usd.format(n);
const shortId = id => id.slice(0, 6) + '…' + id.slice(-4);
const brand = '<span class="brand"><img width="35" height="35" src="mark.svg" alt="">Switch</span>';
const caps = name => name.charAt(0).toUpperCase() + name.slice(1);
const pages = { Overview: 'grid', Transactions: 'transfer', Recipients: 'users' };
const filters = {
  direction: { all: 'All types', sent: 'Sent', received: 'Received', topup: 'Top-up', refund: 'Refund' },
  status: { all: 'All statuses', posted: 'Posted', open: 'In progress', unsuccessful: 'Unsuccessful' }
};

function options(items, selected) {
  return Object.entries(items).map(([key, name]) =>
    `<option value="${esc(key)}"${String(selected) === key ? ' selected' : ''}>${esc(name)}</option>`).join('');
}

function accountName() {
  return client.user.email.split('@')[0].split(/[._-]+/).map(caps).join(' ');
}

function avatar(name, color = 0) {
  const initials = name.split(/\s+/).slice(0, 2).map(s => s[0]).join('').toUpperCase();
  return `<span class="avatar tone-${color % 6}" aria-hidden="true">${esc(initials)}</span>`;
}

function shell() {
  const name = accountName();
  const navigation = state.wallet?.operator ? { ...pages, Operations: 'ops' } : pages;
  return `<header><div class="wrap bar">
    <button data-page="Overview" aria-label="Switch home">${brand}</button>
    <nav aria-label="Main">${Object.entries(navigation).map(([page, symbol]) =>
      `<button data-page="${page}" ${page === state.page ? 'aria-current="page"' : ''}>${icon(symbol)}${page}</button>`).join('')}</nav>
    <div class="account">
      <button class="mode" data-action="mode">${icon('flask', 15)}${client.demo ? 'Demo mode' : state.wallet?.provider === 'simulated' ? 'Simulator' : 'Test mode'}</button>
      <button class="profile" data-action="profile" aria-label="Account for ${esc(name)}">
        ${avatar(name, 4)}<span class="user-name">${esc(name)}</span>${icon('down', 16)}
      </button>
    </div>
  </div></header>
  <main class="wrap">
    <div class="title"><h1>${state.page === 'Overview' ? 'Wallet overview' : state.page}</h1>
      <div class="actions">${state.page === 'Operations' ? `<button class="btn" data-action="refresh">${icon('refresh')}Refresh</button>
        <button class="btn primary" data-action="reconcile">${icon('transfer')}Reconcile ledger</button>` :
        (state.page === 'Recipients' ? `<button class="btn" data-action="add">${icon('plus')}Add recipient</button>` :
        state.wallet?.topUpEnabled ? `<button class="btn" data-action="topup">${icon('plus')}Add money</button>` : '')}
      ${state.wallet && state.page !== 'Operations' ? `<button class="btn primary" data-action="send">${icon('send')}Send money</button>` : ''}</div>
    </div>
    <div id="content"></div>
  </main>`;
}

// Two families of contours cross behind the balance, like a guilloché print.
function contours() {
  let paths = '';
  for (let i = 0; i < 46; i++) {
    paths += `<path d="M-20 ${188+i*3} C140 ${302+i*2} 245 ${-70+i*10} 530 ${95-i*3}"/>`;
    paths += `<path d="M40 ${333+i*2} C225 ${119-i*3} 275 ${365-i*4} 540 ${66+i*3}"/>`;
  }
  return `<svg class="contours" viewBox="0 0 490 300" preserveAspectRatio="none" aria-hidden="true">
    <defs><linearGradient id="fade"><stop stop-color="white" stop-opacity=".02"/><stop offset=".55" stop-color="#b7edff" stop-opacity=".28"/><stop offset="1" stop-color="#fff" stop-opacity=".68"/></linearGradient></defs>
    <g fill="none" stroke="url(#fade)" stroke-width=".7">${paths}</g></svg>`;
}

function balanceCard() {
  const w = state.wallet;
  const show = n => state.mask ? '••••••' : money(n);
  return `<section class="balance" aria-label="USD wallet">${contours()}
    <div class="balance-top">
      <div>Available balance <button data-action="mask" aria-label="${state.mask ? 'Show' : 'Hide'} balance">${icon(state.mask ? 'hidden' : 'eye', 19)}</button></div>
      <span class="currency"><i class="flag"></i>USD</span>
    </div>
    <div class="sum">${show(w.availableBalance)}</div>
    <div class="account-id">Account ID <span>${shortId(client.user.id)}</span>
      <button aria-label="Copy account ID" title="Copy account ID" data-copy="${client.user.id}">${icon('copy', 16)}</button>
    </div>
    <div class="balances">
      <div>Total balance<strong>${show(w.balance)}</strong></div>
      <div>Reserved <button data-action="reserved" aria-label="About reserved funds">${icon('info', 15)}</button>
        <strong>${show(Math.max(0, w.balance - w.availableBalance))}</strong></div>
    </div>
  </section>`;
}

function chart() {
  const days = state.range;
  const group = days === 30 ? 5 : days === 14 ? 2 : 1;
  const points = [];
  const now = Date.now();
  const label = (t, weekday) => new Date(t).toLocaleDateString('en-US',
    { timeZone: 'UTC', ...(weekday ? { weekday: 'short' } : { month: 'short', day: 'numeric' }) });
  for (let i = days - 1; i >= 0; i--) {
    const time = now - i * 86400000;
    const day = state.days.find(d => d.day === dayKey(time));
    if ((days - i - 1) % group === 0) {
      points.push({ label: label(time, days === 7), date: label(time) +
        (group > 1 ? ' – ' + label(time + (group - 1) * 86400000) : ''), incoming: 0, outgoing: 0 });
    }
    if (day) for (const key of ['incoming', 'outgoing']) points.at(-1)[key] += Number(day[key]);
  }
  const total = key => money(points.reduce((sum, p) => sum + p[key], 0));
  const peak = Math.max(...points.flatMap(p => [p.incoming, p.outgoing]));
  const scale = 10 ** Math.floor(Math.log10((peak || 4000) / 4));
  const step = [1, 2, 2.5, 5, 10].find(x => x * scale * 4 >= peak) * scale;
  const tick = n => '$' + new Intl.NumberFormat('en-US', { notation: 'compact', maximumSignificantDigits: 3 }).format(n).toLowerCase();
  return `<section class="panel chart" aria-label="Cash flow in UTC">
    <div class="between"><h2>Cash flow</h2>
    <label class="select">${icon('calendar', 16)}<select aria-label="Cash flow period" id="range">
      ${options({7: 'Last 7 days', 14: 'Last 14 days', 30: 'Last 30 days'}, days)}</select>${icon('down', 15)}</label></div>
    <div class="legend"><span><i></i>Money in <b>${total('incoming')}</b></span>
      <span><i></i>Money out <b>${total('outgoing')}</b></span></div>
    <div class="plot">
      <div class="lines">${[4,3,2,1,0].map(x => `<div><span>${tick(step*x)}</span></div>`).join('')}</div>
      <div class="columns">${points.map(p => `<div class="column" tabindex="0" role="img"
        aria-label="${p.date} UTC, money in ${money(p.incoming)}, money out ${money(p.outgoing)}">
        <div class="bars">${['incoming','outgoing'].map(k => `<div style="height:${p[k] / step * 25}%"></div>`).join('')}</div>
        <span>${p.label}</span>
        <div class="tip"><b>${p.date} UTC</b><br>In &nbsp; ${money(p.incoming)}<br>Out &nbsp; ${money(p.outgoing)}</div>
      </div>`).join('')}</div>
      ${peak ? '' : '<div class="no-flow">No posted activity in this period</div>'}
    </div>
  </section>`;
}

function when(iso) {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const day = date.toDateString() === today.toDateString() ? 'Today' :
    date.toDateString() === yesterday.toDateString() ? 'Yesterday' :
      date.toLocaleDateString('en-US', { month: 'short', day: 'numeric',
        ...(date.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) });
  return day + ', ' + date.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function counterparty(p) {
  const direction = directionOf(p, client.user);
  if (direction === 'topup') return { name: 'Wallet top-up', picture: `<span class="avatar topup">${icon('wallet', 20)}</span>` };
  const id = direction === 'sent' ? p.recipientId : p.senderId;
  const name = client.contacts.get(id) || (id ? shortId(id) : 'Unknown account');
  const picture = client.contacts.has(id) ? avatar(name, [...client.contacts.keys()].indexOf(id)) :
    `<span class="avatar topup">${icon('users')}</span>`;
  return { id, name, picture };
}

function badge(p) {
  return `<span class="badge ${statusGroup(p)}"><i></i>${esc(caps(p.status))}</span>`;
}

function rows(list) {
  if (!list.length) return `<div class="empty">${icon('transfer', 26)}<strong>No transactions</strong>
    ${state.page === 'Transactions' && (state.status !== 'all' || state.direction !== 'all') ?
      '<button class="link" data-action="reset">Clear filters</button>' : 'Your payments and top-ups will appear here.'}</div>`;
  return `<div class="row labels" aria-hidden="true"><span>Transaction</span><span>Type</span>
    <span>Date &amp; time</span><span>Status</span><span>Amount</span></div>` + list.map(p => {
    const { picture, name } = counterparty(p);
    const d = directionOf(p, client.user);
    const arrow = p.type === 'refund' ? 'reverse' : { topup: 'plus', sent: 'send', received: 'receive' }[d];
    const posted = statusGroup(p) === 'posted';
    return `<button class="row item" data-payment="${p.id}">
      <span class="person">${picture}<span>${esc(name)}</span></span>
      <span class="type">${icon(arrow, 16)}${p.type === 'refund' ? 'Refund' : filters.direction[d]}</span>
      <time datetime="${esc(p.createdAt)}">${when(p.createdAt)}</time>
      ${badge(p)}
      <strong class="value ${d !== 'sent' && posted ? 'positive' : ''}">${posted ? (d === 'sent' ? '−' : '+') : ''}${money(p.amount)}</strong>
      ${icon('right', 17)}
    </button>`;
  }).join('');
}
