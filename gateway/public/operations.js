'use strict';

const queues = {
  disputes: ['Open disputes', 'transfer'],
  blocked: ['Fraud review', 'ops'],
  failed: ['Failed payments', 'close'],
  stalled: ['Stalled transfers', 'clock']
};

function operationsView() {
  const { counts, health, cases } = state.operations;
  const cards = Object.entries(queues).map(([key, [label, symbol]]) =>
    `<button class="panel queue" data-queue="${key}" aria-pressed="${state.queue === key}">
       <span class="avatar">${icon(symbol, 21)}</span><span>${label}<strong>${counts[key]}</strong></span></button>`).join('');
  const activity = state.queue === 'activity';
  const banner = health.alerts.length ?
    `<div class="alerts" role="alert">${icon('info',19)}<div>${health.alerts.map(esc).join('<br>')}</div></div>` : '';
  const items = cases.slice(0,20).map((p,i) => {
    const kind = p.action ? caps(p.action) : (p.type === 'refund' ? 'Refund' : 'Payment');
    const label = p.note || p.reason || (p.blockReason === 'hourly_limit' ? 'Hourly send limit' :
      p.score != null ? 'Fraud score ' + p.score : caps(p.status));
    return `<button class="case-row" data-case-index="${i}">
      <b>${esc(kind)}<small>${shortId(p.id)}</small></b>
      <span>${esc(label)}</span><time>${when(p.createdAt)}</time>
      <strong>${money(p.amount)}</strong>${icon('right', 17)}</button>`;
  }).join('');
  const indicator = (name, up) => `<span><i class="${up ? 'up' : 'down'}"></i>${name} ${up ? 'online' : 'unavailable'}</span>`;
  return `<section class="checks panel" aria-label="Worker health">
    ${indicator('Fraud worker',health.workers.fraud)}${indicator('Ledger worker',health.workers.ledger)}
    <span>Checked ${new Date(health.checkedAt).toLocaleTimeString('en-US')}</span></section>
    ${banner}
    <section class="queues" aria-label="Review queues">${cards}</section>
    <section class="panel cases"><div class="between section-head">
      <h2>${activity ? 'Activity log' : queues[state.queue][0]}</h2>
      <button class="link" data-queue="${activity ? 'disputes' : 'activity'}">
        ${activity ? 'Back to queue' : 'Activity log'} ${icon('arrow',16)}</button></div>
      ${items || `<div class="empty">${icon('check',26)}<strong>${activity ? 'No activity yet' : 'Queue clear'}</strong></div>`}
      ${cases.length > 20 || state.offset ? `<div class="pager">
        <button class="btn" data-action="prev" ${state.offset ? '' : 'disabled'}>Previous</button>
        Page ${1+state.offset/20}<button class="btn" data-action="next" ${cases.length > 20 ? '' : 'disabled'}>Next</button>
      </div>` : ''}
    </section>`;
}

function openCase(p) {
  const summary = field('Payment ID', p.id, true) + field('Amount', money(p.amount));
  if (p.action) {
    return modal('Activity record', `<p>${when(p.createdAt)}</p>${summary}${field('Action',caps(p.action))}
      ${field('Actor ID',p.actor,true)}${p.refundId ? field('Refund ID',p.refundId,true) : ''}${field('Note',p.note)}`);
  }
  const dispute = state.queue === 'disputes';
  const stalled = state.queue === 'stalled';
  const conflict = !client.demo && [p.senderId,p.recipientId].includes(client.user.id);
  modal(queues[state.queue][0], `<p>${when(p.createdAt)} · ${esc(p.provider)}</p>
    ${summary}${field('Sender',p.senderId,true)}${field('Recipient',p.recipientId,true)}
    ${field('Status',p.status === 'completed' ? 'Settling' : caps(p.status))}
    ${p.score != null ? field('Fraud score',p.score) : ''}
    ${p.blockReason ? field('Blocked by',p.blockReason === 'hourly_limit' ? 'Hourly send limit' : 'Fraud score') : ''}
    ${p.originalPaymentId ? field('Original payment',p.originalPaymentId,true) : ''}
    ${dispute ? field('Reason',p.reason) + field('Refundable',money(p.remaining)) : ''}
    ${conflict ? '<p>Another operator must review this transfer.</p>' :
      stalled ? '<p>Check the provider and worker health. Do not resubmit the transfer while the outcome is unknown.</p>' :
      `<div class="actions case-buttons">${dispute ?
        '<button class="btn" data-decision="rejected">Reject</button><button class="btn primary" data-decision="approved">Approve refund</button>' :
        '<button class="btn primary" data-decision="review">Record review</button>'}</div>`}`);
  for (const b of dialog.querySelectorAll('[data-decision]')) b.onclick = () => caseForm(p,b.dataset.decision);
}

async function showReconciliation() {
  const version = modal('Reconcile ledger','<p>Checking balances and settlements…</p>');
  try {
    const { count, issues, checkedAt } = await client.reconcile();
    if (!dialog.open || version !== dialogVersion) return;
    modal('Ledger reconciliation', `<p>${new Date(checkedAt).toLocaleString()} · Read-only</p>
      ${count ? `<strong>${count} findings · Showing ${issues.length}</strong>` :
        '<div class="identity"><span class="avatar tone-2">✓</span>All balances match. No issues found.</div>'}
      ${issues.map(i => `<section class="finding"><b>${esc(caps(i.issue))}</b>${field('Reference',i.id,true)}
        ${i.expected != null ? field('Expected',money(i.expected)) : ''}
        ${i.actual != null ? field('Actual',money(i.actual)) : ''}</section>`).join('')}`);
  } catch (err) {
    if (dialog.open && version === dialogVersion) modal('Reconciliation unavailable',`<p>${esc(err.message)}</p>`);
  }
}

function caseActions(p, direction) {
  if (p.type === 'refund') return field('Type','Refund') + field('Original payment',p.originalPaymentId,true);
  if (p.refundable == null) return '';
  const sender = direction === 'sent';
  const canAct = Number(p.refundable) > 0 &&
    (sender ? !p.dispute && !p.refundPending : p.dispute !== 'open');
  return `${p.dispute ? field('Dispute',caps(p.dispute)) : ''}
    ${Number(p.refunded) ? field('Refunded',money(p.refunded)) : ''}
    ${p.refundPending ? '<p>A refund is in progress.</p>' : ''}
    ${canAct ? `<button class="btn wide case-buttons" data-case-action="${sender ? 'disputes' : 'refunds'}">
      ${icon(sender ? 'info' : 'reverse')}${sender ? 'Open dispute' : 'Issue refund'}</button>` : ''}`;
}

function caseForm(p, action) {
  const titles = { disputes:'Open dispute', refunds:'Issue refund', review:'Record review',
    approved:'Approve refund', rejected:'Reject dispute' };
  const title = titles[action];
  const refund = action === 'refunds';
  const amount = refund ? Number(p.refundable).toFixed(2) : p.remaining || p.amount;
  const description = {
    disputes: 'An operator will review this payment. Opening a dispute does not move funds.',
    refunds: 'You can return up to ' + money(amount) + ' to the sender.',
    review: 'This note closes the review. The payment outcome and balances stay unchanged.',
    approved: 'Reserve the remaining ' + money(amount) + ' for return to the original sender.',
    rejected: 'Close this dispute without transferring funds.'
  };
  formModal(title, `<small>${description[action]}</small>${field('Payment',p.id,true)}
    ${refund ? `<label>Refund amount (USD)<input name="amount" inputmode="decimal" required value="${amount}"></label>` : ''}
    <label>Reason<textarea required maxlength="500" rows="3" name="reason" placeholder="Explain your request or decision"></textarea></label>`,
  title, function submitCase(form) {
    const body = { reason: form.elements.reason.value.trim() };
    if (!body.reason) throw Error('A reason is required.');
    if (refund) {
      const value = form.elements.amount.value.trim();
      if (!/^(0|[1-9]\d{0,5})(\.\d{1,2})?$/.test(value) || Number(value) <= 0 || Number(value) > Number(amount)) {
        throw Error('Enter an amount from $0.01 to ' + money(amount) + '.');
      }
      body.amount = Number(value).toFixed(2);
    }
    if (['approved','rejected'].includes(action)) body.decision = action;
    const key = crypto.randomUUID();
    const submit = form.querySelector('button.primary');
    const error = form.querySelector('.error');
    const send = async () => {
      if (busy) return;
      busy = submit.disabled = true;
      submit.textContent = 'Submitting…';
      for (const input of form.querySelectorAll('input,textarea')) input.readOnly = true;
      try {
        const result = await client.change(p.id, body.decision ? 'decision' : action, body, key);
        dialog.close();
        if (result.refund && action === 'refunds') {
          navigate('Overview');
          details(result.refund.id);
        } else {
          notice(result.refund ? 'Refund submitted' : action === 'disputes' ? 'Dispute opened' : 'Review saved');
          load();
        }
      } catch (err) {
        if (err.status === 401) return account(true, 'Session expired. Check history after signing in.');
        if (!err.status || err.status >= 500) {
          error.textContent = 'Confirmation unavailable. Retry the same request here, or check history.';
          submit.textContent = 'Retry';
          submit.disabled = false;
          form.onsubmit = e => { e.preventDefault(); send(); };
        } else {
          error.textContent = err.message;
          submit.textContent = title;
          submit.disabled = false;
          for (const input of form.querySelectorAll('input,textarea')) input.readOnly = false;
          // The form is editable again, so the next submission must read it afresh.
          form.onsubmit = e => {
            e.preventDefault();
            try { submitCase(form); } catch (invalid) { error.textContent = invalid.message; }
          };
        }
      } finally { busy = false; }
    };
    send();
  });
}
