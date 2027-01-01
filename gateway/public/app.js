'use strict';

const app = document.querySelector('#app');
const dialog = document.querySelector('#dialog');
const toast = document.querySelector('#toast');
// The hosted demo has no gateway behind it. scripts/build_demo.sh adds the marker.
const standalone = location.protocol === 'file:' || !!document.querySelector('meta[name="switch-demo"]');
const hosted = !!document.querySelector('meta[name="switch-sandbox"]');
const pageSize = 12;
let client, state, revision = 0, dialogVersion = 0, toastTimer, pollTimer, busy = false;
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

function notice(text) {
  clearTimeout(toastTimer);
  toast.textContent = text;
  toastTimer = setTimeout(() => { toast.textContent = ''; }, 3000);
}

function sandboxWelcome() {
  app.innerHTML = `<main class="welcome"><div class="login sandbox panel">${brand}
    <h1>Try a test payment</h1>
    <p>You’ll get $100 in test funds and a sample recipient. Send a payment and follow it through fraud review and settlement.</p>
    <button class="btn primary wide" id="open-sandbox">Open test wallet</button>
    <p class="error" role="alert"></p>
    <small>Simulated funds only. Refreshing ends your session. Don’t enter personal information.</small>
  </div></main>`;
  document.querySelector('#open-sandbox').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    button.textContent = 'Preparing wallet…';
    const create = name => Gateway.signIn('register',{
      email:name+'-'+crypto.randomUUID().slice(0,12)+'@example.test',password:crypto.randomUUID()
    });
    let session;
    try {
      session = await create('guest');
      const recipient = await create('sam');
      session.contacts.set(recipient.user.id,'Sam Rivera');
      await recipient.signOut();
      await session.submit({body:{amount:'100.00'},key:crypto.randomUUID()});
      start(session);
    } catch (err) {
      session?.signOut();
      button.disabled = false;
      button.textContent = 'Open test wallet';
      app.querySelector('.error').textContent = err.message;
    }
  };
}

function account(login = true, error = '') {
  ++revision;
  client?.signOut();
  client = state = null;
  clearTimeout(pollTimer);
  dialog.close();
  if (location.hash) history.replaceState(null, '', location.pathname);
  if (hosted) return sandboxWelcome();
  app.innerHTML = `<main class="welcome"><div class="login panel">${brand}
    <h1>${login ? 'Sign in to your wallet' : 'Create your wallet'}</h1>
    <form id="auth">
      <label>Email address<input required type="email" name="email" autocomplete="email" maxlength="255" placeholder="you@example.com"></label>
      <label>Password<input required type="password" name="password" autocomplete="${login ? 'current' : 'new'}-password"
        ${login ? '' : 'minlength="8"'} placeholder="${login ? 'Enter password' : 'At least 8 characters'}"></label>
      <p class="error" role="alert">${esc(error)}</p>
      <button class="btn primary">${login ? 'Sign in' : 'Create account'}</button>
    </form>
    <p>${login ? 'New to Switch?' : 'Already have an account?'}
      <button class="link" data-action="${login ? 'register' : 'login'}">${login ? 'Create account' : 'Sign in'}</button></p>
    <button class="btn demo" data-action="demo">${icon('flask')}Explore demo wallet</button>
  </div></main>`;
  document.querySelector('#auth').onsubmit = async e => {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector('button');
    if (btn.disabled) return;
    btn.disabled = true;
    try {
      const session = await Gateway.signIn(login ? 'login' : 'register', Object.fromEntries(new FormData(form)));
      if (form.isConnected) start(session);
    } catch (err) {
      form.querySelector('.error').textContent = err.message;
      btn.disabled = false;
    }
  };
}

function start(session) {
  dialog.close();
  client = session;
  state = { page: 'Overview', queue: 'disputes', range: 7, mask: false, status: 'all', direction: 'all', offset: 0 };
  load();
}

function recipients() {
  const cards = [...client.contacts].map(([id, name], i) =>
    `<article class="panel contact">${avatar(name, i)}<h2>${esc(name)}</h2>
      <button data-copy="${id}" title="Copy account ID">${shortId(id)} ${icon('copy', 15)}</button>
      <button class="btn" data-send="${id}">${icon('send')}Send money</button></article>`).join('');
  return `<p class="hint">Recipient names are private labels for this session. Verify the account ID before sending.</p>
    <div class="contacts">${cards || '<div class="panel empty">Add a recipient using their account ID.</div>'}</div>`;
}

function transactions() {
  const menus = Object.entries(filters).map(([key, data]) =>
    `<label class="select"><select id="${key}" aria-label="Filter by ${key}">${options(data, state[key])}</select>${icon('down', 16)}</label>`).join('');
  return `<section class="panel">
    <div class="section-head filters">${menus}<button class="link" data-action="refresh">${icon('refresh',16)}Refresh</button></div>
    ${rows(state.history.slice(0, pageSize))}
    <div class="pager"><button class="btn" data-action="prev" ${state.offset ? '' : 'disabled'}>Previous</button>
      Page ${state.offset / pageSize + 1}
      <button class="btn" data-action="next" ${state.history.length > pageSize ? '' : 'disabled'}>Next</button></div>
  </section>`;
}

async function load(background = false) {
  const current = ++revision;
  clearTimeout(pollTimer);
  if (!background) app.innerHTML = shell();
  const content = document.querySelector('#content');
  if (!background) content.innerHTML = '<div class="panel empty" role="status">Loading wallet…</div>';
  try {
    let update = {};
    if (!state.wallet || state.page === 'Overview') {
      update = await client.overview();
      if (current !== revision) return;
    }
    if (state.page === 'Transactions') {
      update.history = await client.history({ ...state, limit: pageSize + 1 });
      if (current !== revision) return;
    }
    if (state.page === 'Operations') {
      update.operations = await client.operations(state.queue, state.offset);
      if (current !== revision) return;
    }
    if (background && (dialog.open || document.hidden ||
        Object.keys(update).every(k => JSON.stringify(update[k]) === JSON.stringify(state[k])))) {
      return scheduleRefresh(current, 15000);
    }
    Object.assign(state, update);
    app.innerHTML = shell();
    document.querySelector('#content').innerHTML = {
      Overview: () => `<div class="summary">${balanceCard()}${chart()}</div>
        <section class="panel recent"><div class="section-head between"><h2>Recent transactions</h2>
          <button class="link" data-page="Transactions">View all ${icon('arrow',17)}</button></div>
          ${rows(state.payments)}</section>`,
      Transactions: transactions, Recipients: recipients, Operations: operationsView
    }[state.page]();
    if (state.page === 'Operations') return scheduleRefresh(current, 15000);
    const visible = state.page === 'Transactions' ? state.history : state.payments;
    if (state.page !== 'Recipients' && visible.some(p => statusGroup(p) === 'open')) {
      scheduleRefresh(current, 5000);
    }
  } catch (err) {
    if (current !== revision) return;
    if (err.status === 401) return account(true, 'Session expired. Sign in again.');
    if (background && state.page !== 'Operations') {
      notice('Unable to refresh. Retrying in 15 seconds.');
      return scheduleRefresh(current, 15000);
    }
    if (err.status === 403 && state.page === 'Operations') return navigate('Overview');
    content.innerHTML = `<div class="panel empty" role="alert">${esc(err.message)}
      <button class="btn" data-action="refresh">Try again</button></div>`;
    if (state.page === 'Operations') scheduleRefresh(current, 15000);
  }
}

function scheduleRefresh(current, delay) {
  pollTimer = setTimeout(() => {
    if (current !== revision) return;
    if (dialog.open || document.hidden) return scheduleRefresh(current, 5000);
    load(true);
  }, delay);
}

function modal(title, body) {
  ++dialogVersion;
  dialog.innerHTML = `<div class="between"><h2 id="dialog-title">${title}</h2>
    <button data-action="close" aria-label="Close">${icon('close',22)}</button></div>${body}`;
  if (!dialog.open) dialog.showModal();
  dialog.querySelector('input, select, .primary')?.focus();
  return dialogVersion;
}

function field(label, value, copy = false) {
  return `<div class="field"><span>${label}</span>${copy ?
    `<button type="button" data-copy="${esc(value)}" title="Copy ${label}">${esc(value)}${icon('copy',16)}</button>` :
    `<b>${esc(value)}</b>`}</div>`;
}

function profile() {
  modal('Your account', `<div class="identity">${avatar(accountName(), 4)}${esc(client.user.email)}</div>
    ${field('Account ID', client.user.id, true)}
    ${state.wallet ? field('Wallet ID', state.wallet.id, true) : ''}
    <p>Share your account ID to receive payments.</p>
    <button class="btn wide" data-action="${standalone ? 'demo' : 'login'}">${icon(standalone ? 'refresh' : 'signout')}
    ${standalone ? 'Reset demo' : client.demo ? 'Leave demo' : 'Sign out'}</button>`);
}

function mode() {
  modal(client.demo ? 'Demo mode' : 'Test wallet', client.demo ?
    `<p>This wallet uses sample data. Payments stay in this tab and reset when you reload.</p>
       <button class="btn wide primary" data-action="${standalone ? 'close' : 'login'}">${standalone ? 'Got it' : 'Go to sign in'}</button>` :
    `<p>You are connected to the payment switch using ${state.wallet?.provider === 'simulated' ? 'the local simulator' : 'Stripe test mode'}. No real money moves.</p>`);
}

const accountInput = id => `<label>Recipient account ID<input required name="recipientId" autocomplete="off"
  placeholder="Paste the 36-character user ID" value="${esc(id)}"></label>`;
function recipientId(form) {
  const id = form.elements.recipientId.value.trim().toLowerCase();
  if (!uuid.test(id)) throw new Error('Enter a valid recipient account ID.');
  if (id === client.user.id) throw new Error('Choose an account other than your own.');
  return id;
}

function formModal(title, body, submit, handler) {
  modal(title, `<form>${body}<p class="error" role="alert"></p><button class="btn primary">${submit}</button></form>`);
  dialog.querySelector('form').oninput = () => { dialog.querySelector('.error').textContent = ''; };
  dialog.querySelector('form').onsubmit = e => {
    e.preventDefault();
    const form = e.currentTarget;
    try { handler(form); } catch (err) { form.querySelector('.error').textContent = err.message; }
  };
}

function addRecipient() {
  formModal('Add recipient', `<label>Display name<input name="nickname" required maxlength="48" placeholder="Recipient name"></label>
    ${accountInput('')}<small>This label lasts until you reload or sign out.</small>`, 'Save recipient', form => {
    const id = recipientId(form);
    const name = form.elements.nickname.value.trim();
    if (!name) throw new Error('Enter a display name.');
    if (client.contacts.has(id)) throw new Error('This ID is already in your recipients.');
    client.contacts.set(id, name);
    dialog.close();
    load();
  });
}

const spendable = () => state.mask ? 'Minimum payment $0.50' : 'Available ' + money(state.wallet.availableBalance);

// Other pages keep the wallet from the last overview. Read it again before
// checking an amount, so money received since then can be spent.
async function refreshSpendable() {
  const session = client;
  const version = dialogVersion;
  try {
    const { wallet } = await session.overview();
    if (session !== client) return;
    state.wallet = wallet;
    if (dialog.open && version === dialogVersion) dialog.querySelector('#spendable').textContent = spendable();
  } catch { /* The gateway checks the balance again when the payment is submitted. */ }
}

function transfer(sending, draft = {}) {
  const saved = client.contacts.size ? `<label>Recipient<select name="saved">${options(
    { '': 'Enter account ID', ...Object.fromEntries(client.contacts) }, draft.recipientId)}</select></label>` : '';
  formModal(sending ? 'Send money' : 'Add money', `
    ${sending ? saved + accountInput(draft.recipientId) : '<small>Simulated top-up · No real money will be charged.</small>'}
    <label>Amount (USD)<input name="amount" inputmode="decimal" placeholder="0.00" required value="${esc(draft.amount)}"></label>
    <small id="spendable">${sending ? spendable() : 'Maximum $100,000 per top-up'}</small>
    ${sending ? `<label>Note (optional)<input name="description" maxlength="500" placeholder="What’s this for?" value="${esc(draft.description)}"></label>` : ''}`,
  sending ? 'Review payment' : 'Review top-up', form => {
    const value = form.elements.amount.value.trim();
    if (!/^(0|[1-9]\d{0,5})(\.\d{1,2})?$/.test(value)) throw new Error('Enter a USD amount with up to two decimal places.');
    const cents = Math.round(Number(value) * 100);
    if (sending && cents < 50) throw new Error('The minimum payment is $0.50.');
    if (sending && cents > Math.round(state.wallet.availableBalance * 100)) throw new Error('This exceeds your available balance.');
    if (!sending && (cents < 1 || cents > 10000000)) throw new Error('Enter $0.01 to $100,000.');
    const body = { amount: (cents / 100).toFixed(2), currency: 'USD' };
    if (sending) Object.assign(body, { recipientId: recipientId(form), description: form.elements.description.value.trim() });
    review(body);
  });
  if (sending) refreshSpendable();
  const { saved: pick, recipientId: id } = dialog.querySelector('form').elements;
  if (pick) {
    pick.onchange = () => { id.value = pick.value; };
    id.oninput = () => { pick.value = client.contacts.has(id.value) ? id.value : ''; };
  }
}

// The rate limiter runs before the gateway can look up a previous commit.
// Keep the original key and body until the user can retry or check history.
function offerWriteRetry(err, button, error) {
  const throttled = err.status === 429;
  if (err.status && err.status < 500 && !throttled && err.status !== 408) return false;
  const enable = () => {
    button.textContent = 'Retry';
    button.disabled = false;
    error.textContent = 'Confirmation unavailable. Retry here with the same request or check your history.';
  };
  if (throttled) {
    const seconds = Number(err.retryAfter);
    const wait = Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 86400 ? seconds : 60;
    const deadline = performance.now() + wait * 1000;
    button.disabled = true;
    error.textContent = 'Too many attempts. Wait to retry this request or check your history.';
    const countdown = () => {
      if (!button.isConnected || !dialog.open) return;
      const left = deadline - performance.now();
      if (left <= 0) return enable();
      button.textContent = 'Retry in ' + Math.ceil(left / 1000) + 's';
      setTimeout(countdown, Math.min(1000, Math.ceil(left)));
    };
    countdown();
  } else {
    enable();
  }
  return true;
}

function review(body) {
  const id = body.recipientId;
  const title = id ? 'Review payment' : 'Review top-up';
  modal(title, `<div class="big">${money(body.amount)}</div>
    ${client.contacts.has(id) ? field('Recipient', client.contacts.get(id)) : ''}
    ${id ? field('Account ID', id, true) : field('Destination', 'My USD wallet')}
    ${body.description ? field('Note', body.description) : ''}
    <p>${client.demo ? 'Demo only. No real money moves.' : id ?
      'Verify this account ID. Funds will be reserved during review.' : 'This is a simulated top-up.'}</p>
    <p class="error" role="alert"></p>
    <div class="actions"><button class="btn" id="edit">Edit</button>
    <button class="btn primary" id="confirm">${id ? 'Send' : 'Add'} ${money(body.amount)}</button></div>`);
  const confirm = dialog.querySelector('#confirm');
  const edit = dialog.querySelector('#edit');
  edit.onclick = () => transfer(!!id, body);
  const request = { body, key: crypto.randomUUID() };
  confirm.onclick = async () => {
    if (busy || confirm.disabled) return;
    busy = confirm.disabled = edit.disabled = true;
    confirm.textContent = 'Submitting…';
    dialog.querySelector('.error').textContent = '';
    try {
      const result = await client.submit(request);
      if (id) details(result.payment.id, { ...body, ...result.payment, type: 'payment' });
      else {
        dialog.close();
        notice(money(body.amount) + ' added to your wallet');
      }
      state.page = 'Overview';
      load();
    } catch (err) {
      if (err.status === 401) return account(true, 'Session expired. Check your history after signing in.');
      const error = dialog.querySelector('.error');
      if (offerWriteRetry(err, confirm, error)) return;
      error.textContent = err.message;
      confirm.textContent = 'Retry';
      confirm.disabled = edit.disabled = false;
    } finally { busy = false; }
  };
}

async function details(id, initial) {
  const version = modal('Transaction details', '<div id="detail"><p>Checking status…</p></div>');
  let p = initial;
  let delay = 1200;
  async function refresh() {
    if (!dialog.open || version !== dialogVersion) return;
    try {
      p = p || await client.payment(id);
      if (!dialog.open || version !== dialogVersion) return;
      const { name, picture, id: other } = counterparty(p);
      const isOpen = statusGroup(p) === 'open';
      const d = directionOf(p, client.user);
      const message = {
        open: d === 'sent' ? 'Funds are reserved until review and settlement finish.' : 'Funds have not posted yet.',
        posted: d === 'sent' ? 'The recipient received this payment.' : 'Funds posted to your wallet.',
        unsuccessful: p.blockReason === 'hourly_limit' ?
          'Hourly send limit reached. No funds were transferred. Try again later.' : 'No funds were transferred.',
        historical: 'This historical transaction has no confirmed posting status.'
      }[statusGroup(p)];
      const body = dialog.querySelector('#detail');
      body.innerHTML = `<div class="identity">${picture}${esc(name)}</div><div class="big">${money(p.amount)}</div>
        <div class="between">${filters.direction[d]} ${badge(p)}</div><p>${message}</p>
        ${field('Date', new Date(p.createdAt).toLocaleString('en-US'))}
        ${p.description ? field('Note', p.description) : ''}
        ${other ? field('Account ID', other, true) : ''}${field('Transaction ID', p.id, true)}
        ${p.provider ? field('Provider', p.provider === 'simulated' ? 'Simulator' : 'Stripe test') : ''}
        ${caseActions(p, d)}`;
      const action = body.querySelector('[data-case-action]');
      if (action) action.onclick = () => caseForm(p, action.dataset.caseAction);
      if (isOpen) {
        p = null;
        setTimeout(refresh, delay);
        delay = Math.min(delay * 1.5, 12000);
      } else if (delay > 1200) load();
    } catch (err) {
      if (version !== dialogVersion || !dialog.open) return;
      if (err.status === 401) return account(true, 'Session expired. Sign in again.');
      modal('Transaction details', `<p>${esc(err.message)}</p><button class="btn" data-payment="${id}">Try again</button>`);
    }
  }
  refresh();
}

function navigate(page) {
  state.page = page;
  state.offset = 0;
  state.direction = state.status = 'all';
  load();
  window.scrollTo(0, 0);
}

const actions = {
  reconcile: showReconciliation,
  login: () => account(), register: () => account(false), demo: () => start(new Demo()),
  profile, mode, close: () => dialog.close(), send: () => transfer(true), topup: () => transfer(false),
  reserved: () => modal('Reserved funds', '<p>Outgoing payments under review or awaiting settlement reduce the amount you can spend. When a transfer is blocked or fails, the reservation is released.</p>'),
  add: addRecipient, refresh: load, reset: () => navigate('Transactions'),
  prev: () => { state.offset -= state.page === 'Operations' ? 20 : pageSize; load(); },
  next: () => { state.offset += state.page === 'Operations' ? 20 : pageSize; load(); }
};

document.addEventListener('click', async e => {
  const button = e.target.closest('button');
  if (!button || busy) return;
  const { page, action, payment, send, copy } = button.dataset;
  if (button.dataset.queue) {
    state.queue = button.dataset.queue;
    state.offset = 0;
    load();
  } else if (button.dataset.caseIndex) openCase(state.operations.cases[Number(button.dataset.caseIndex)]);
  else if (page) navigate(page);
  else if (payment) details(payment);
  else if (send) transfer(true, { recipientId: send });
  else if (copy) {
    try {
      await navigator.clipboard.writeText(copy);
      if (dialog.open) {
        const old = button.innerHTML;
        button.innerHTML = 'Copied ' + icon('check');
        setTimeout(() => { button.innerHTML = old; }, 1200);
      } else notice('Account ID copied');
    } catch { window.prompt('Copy this ID', copy); }
  } else if (action === 'mask') {
    state.mask = !state.mask;
    document.querySelector('.balance').outerHTML = balanceCard();
    document.querySelector('[data-action=mask]').focus();
  } else if (action) actions[action]();
});

app.addEventListener('change', ({ target }) => {
  if (target.id === 'range') {
    state.range = Number(target.value);
    document.querySelector('.chart').outerHTML = chart();
    document.querySelector('#range').focus();
  } else if (target.id in filters) {
    state[target.id] = target.value;
    state.offset = 0;
    load();
  }
});
dialog.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
dialog.addEventListener('click', e => {
  if (busy || e.target !== dialog) return;
  const r = dialog.getBoundingClientRect();
  if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
});
if (!hosted && (standalone || location.hash === '#demo')) start(new Demo());
else account();
