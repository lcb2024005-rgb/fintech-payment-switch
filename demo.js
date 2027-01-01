/* Isolated, in-memory sample ledger. Never calls the gateway. */
'use strict';

function dayKey(timestamp) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function directionOf(p, user) {
  if (p.type === 'topup') return 'topup';
  return p.senderId === user.id ? 'sent' : 'received';
}

function statusGroup(p) {
  if (p.status === 'settled' || (p.status === 'completed' && p.type === 'topup')) return 'posted';
  if (['blocked', 'failed'].includes(p.status)) return 'unsuccessful';
  return ['pending', 'approved', 'processing', 'settling'].includes(p.status) ? 'open' : 'historical';
}

class Demo {
  constructor() {
    this.demo = true;
    this.user = { id: '8f2a61b4-bfc7-40cd-8a5d-d356961e7b92', email: 'alex.morgan@example.test' };
    const names = ['Olivia Bennett', 'Ethan Parker', 'Sofia Chen', 'James Wilson', 'Mia Patel', 'Noah Davis'];
    this.contacts = new Map(names.map((name, i) => [
      (i + 1) + 'ac740f3-f134-48ae-92bc-e450ac50680' + i, name
    ]));
    this.entries = [];
    this.activity = [];
    this.operatorId = crypto.randomUUID();
    this.replies = new Map();
    const ids = [...this.contacts.keys()];
    const now = Date.now();
    const add = (minutes, who, amount, note, status = 'settled') => {
      const createdAt = new Date(now - minutes * 60000).toISOString();
      this.entries.push({
        id: crypto.randomUUID(), createdAt, type: who === null ? 'topup' : 'payment',
        senderId: who === null ? null : amount < 0 ? this.user.id : ids[who],
        recipientId: amount < 0 ? ids[who] : this.user.id,
        amount: Math.abs(amount), description: note, currency: 'USD', provider: 'simulated',
        status: who === null ? 'completed' : status
      });
    };
    add(8, 0, -850, 'Design work');
    add(79, 1, 1250, 'Invoice #104');
    add(157, 2, -320, 'Weekend stay', 'pending');
    add(234, null, 500, 'Simulated wallet top-up');
    add(480, 3, -165.50, 'Team dinner');
    add(750, 4, 940, 'Consulting');
    add(925, 1, -235, 'Supplies', 'blocked');
    add(1050, 5, -120, 'Training session', 'failed');
    this.entries[4].dispute = 'open';
    this.entries[4].reason = 'Duplicate charge for team dinner';
    const income = [0, 1680, 3480, 2140, 2930, 1870, 2420];
    const expense = [0, 920, 1730, 1350, 1960, 780, 1250];
    for (let i = 1; i < 30; i++) {
      add(i * 1440 + 5, (i + 1) % 6, income[i] || 620 + (i * 451) % 1500, 'Project payment');
      add(i * 1440 + 11, i % 6, -(expense[i] || 550 + (i * 637) % 1500), 'Shared expenses');
      if (i === 1 || i === 3) {
        this.entries.at(-1).dispute = 'open';
        this.entries.at(-1).reason = i === 1 ? 'Amount differs from invoice' : 'Service cancelled before delivery';
      }
    }
    // Keep the opening credit consistent with the balance across demo resets.
    add(32 * 1440, null, (2518050 - this.postedCents()) / 100, 'Opening balance');
  }

  signOut() {}

  postedCents() {
    return this.entries.reduce((sum, p) => statusGroup(p) !== 'posted' ? sum :
      sum + (p.recipientId === this.user.id ? 1 : -1) * Math.round(p.amount * 100), 0);
  }

  async overview() {
    const days = new Map();
    let reserved = 0;
    for (const p of this.entries) {
      const outgoing = p.senderId === this.user.id;
      if (outgoing && statusGroup(p) === 'open') reserved += Math.round(p.amount * 100);
      if (statusGroup(p) !== 'posted') continue;
      const day = dayKey(p.createdAt);
      const totals = days.get(day) || { day, incoming: 0, outgoing: 0 };
      totals[outgoing ? 'outgoing' : 'incoming'] += p.amount;
      days.set(day, totals);
    }
    const cents = this.postedCents();
    const wallet = { id: '6d10cdab-87a6-452d-a8ef-7c43aea19308', availableBalance: (cents - reserved) / 100,
      balance: cents / 100, topUpEnabled: true, provider: 'simulated', operator: true };
    return { wallet, payments: structuredClone(this.entries.slice(0, 6)), days: [...days.values()] };
  }

  async history({ direction, status, offset, limit }) {
    return this.entries.filter(p =>
      (direction === 'all' || (p.type === 'refund' ? 'refund' : directionOf(p, this.user)) === direction) &&
      (status === 'all' || statusGroup(p) === status)).slice(offset, offset + limit).map(p => ({ ...p }));
  }

  async payment(id) {
    const payment = this.entries.find(p => p.id === id);
    if (payment.type !== 'payment' || payment.status !== 'settled') return payment;
    const refunded = this.entries.filter(t => t.originalPaymentId === id).reduce((sum,t) => sum + t.amount,0);
    return { ...payment, refunded, refundable: (payment.amount - refunded).toFixed(2) };
  }

  async operations(queue, offset) {
    const groups = {
      disputes: this.entries.filter(p => p.dispute === 'open'),
      blocked: this.entries.filter(p => p.status === 'blocked' && !p.reviewed),
      failed: this.entries.filter(p => p.status === 'failed' && !p.reviewed),
      stalled: this.entries.filter(p => statusGroup(p) === 'open' && Date.now() - Date.parse(p.createdAt) > 900000)
    };
    const counts = Object.fromEntries(Object.entries(groups).map(([k,v]) => [k,v.length]));
    const list = queue === 'activity' ? this.activity : groups[queue];
    const cases = await Promise.all(list.slice(offset, offset+21).map(async p =>
      ({ ...p, remaining: (await this.payment(p.id)).refundable, score: p.status === 'blocked' ? '0.950' : null })));
    const health = { workers:{fraud:true,ledger:true}, checkedAt:new Date(),
      alerts: counts.stalled ? ['Transfer outstanding for over 15 minutes'] : [] };
    return { counts, cases, health };
  }

  async reconcile() {
    const {stalled} = (await this.operations('stalled', 0)).counts;
    const issues = this.entries.filter(p => statusGroup(p) === 'open' && Date.now() - Date.parse(p.createdAt)>900000)
      .map(p => ({ issue:'stalled payment', id:p.id }));
    return { issues, count:stalled, checkedAt:new Date() };
  }

  async change(id, action, body, key) {
    if (this.replies.has(key)) return this.replies.get(key);
    const p = this.entries.find(entry => entry.id === id);
    const result = {};
    if (action === 'refunds' || body.decision === 'approved') {
      const amount = Number(body.amount || (await this.payment(id)).refundable);
      if (action === 'refunds' && amount > (await this.overview()).wallet.availableBalance) {
        throw Object.assign(Error('Insufficient available balance'),{status:422});
      }
      result.refund = { id:crypto.randomUUID(), type:'refund', amount, originalPaymentId:id,
        senderId:p.recipientId,recipientId:p.senderId, createdAt:new Date().toISOString(),
        description: action === 'refunds' ? body.reason : 'Dispute refund', provider:'simulated', status:'settled' };
      this.entries.unshift(result.refund);
    }
    if (action === 'disputes') { p.dispute='open'; p.reason=body.reason; }
    if (action === 'review') p.reviewed=true;
    if (body.decision) p.dispute=body.decision;
    this.activity.unshift({ id, action:body.decision || action, amount: result.refund?.amount || p.amount,
      note:body.reason, createdAt:new Date().toISOString(),refundId:result.refund?.id,
      actor:['decision','review'].includes(action) ? this.operatorId : this.user.id });
    this.replies.set(key,result);
    return result;
  }

  async submit({ body, key }) {
    if (this.replies.has(key)) return this.replies.get(key);
    const sending = !!body.recipientId;
    const payment = {
      ...body, id: crypto.randomUUID(), createdAt: new Date().toISOString(), amount: Number(body.amount),
      senderId: sending ? this.user.id : null, recipientId: body.recipientId || this.user.id,
      type: sending ? 'payment' : 'topup', status: sending ? 'pending' : 'completed', provider: 'simulated'
    };
    this.entries.unshift(payment);
    if (sending) setTimeout(() => { payment.status = 'settled'; }, 2600);
    const reply = sending ? { payment } : { wallet: { amountAdded: payment.amount } };
    this.replies.set(key, reply);
    return reply;
  }
}
