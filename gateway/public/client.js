/* Browser sessions deliberately keep both tokens in memory. */
'use strict';

class Gateway {
  constructor({ user, token, refreshToken }) {
    this.user = user;
    this.token = token;
    this.refreshToken = refreshToken;
    this.contacts = new Map();
  }

  static async request(path, body, token, key) {
    const headers = { Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    if (key) headers['Idempotency-Key'] = key;
    let res, data;
    try {
      res = await fetch('/api/v1' + path, {
        method: body ? 'POST' : 'GET', headers, body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000), redirect: 'error'
      });
      data = await res.json();
    } catch {
      throw new Error('No response from the gateway. Check your connection and try again.');
    }
    if (!res.ok) {
      const message = res.status === 429 ? 'Too many attempts. Try again in a minute.' :
        data.message || data.error || 'The request failed.';
      throw Object.assign(new Error(message), {
        status: res.status, code: data.code, retryAfter: res.headers?.get('Retry-After')
      });
    }
    return data;
  }

  static async signIn(action, credentials) {
    return new Gateway(await Gateway.request('/auth/' + action, credentials));
  }

  // Best effort. Wait for a rotation in progress so its replacement token is revoked too.
  async signOut() {
    try {
      await this.rotation?.catch(() => {});
      await Gateway.request('/auth/logout', { refreshToken: this.refreshToken });
    } catch { /* The session is discarded locally either way. */ }
  }

  async api(path, body, key) {
    // Keep the original payload and a single retry budget across token rotation.
    const payload = key ? structuredClone(body) : body;
    let rotated = false, retries = 0;
    for (;;) {
      const token = this.token;
      try {
        return await Gateway.request(path, payload, token, key);
      } catch (err) {
        if (key && payload && err.status === 503 && err.code === 'DATABASE_UNAVAILABLE' &&
            err.retryAfter === '1' && retries < 2) {
          const delay = 1000 * ++retries + Math.floor(Math.random() * 250);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        if (err.status !== 401 || rotated) throw err;
        rotated = true;
        // Concurrent readers share one rotation. A late 401 may refer to the old token.
        if (this.token === token) {
          this.rotation ??= Gateway.request('/auth/refresh', { refreshToken: this.refreshToken })
            .then(({ token, refreshToken }) => Object.assign(this, { token, refreshToken }))
            .finally(() => { this.rotation = null; });
          await this.rotation;
        }
      }
    }
  }

  async overview() {
    const [{ wallet }, { days }, { payments }] = await Promise.all([
      this.api('/wallets/' + this.user.id), this.api('/wallets/me/cash-flow'),
      this.api('/payments?limit=6')
    ]);
    return { wallet, days, payments };
  }

  async history({ direction, status, offset, limit }) {
    return (await this.api('/payments?' + new URLSearchParams({ direction, status, offset, limit }))).payments;
  }

  async payment(id) {
    return (await this.api('/payments/' + id)).payment;
  }

  submit({ body, key }) {
    return this.api(body.recipientId ? '/payments' : '/wallets/' + this.user.id + '/topup', body, key);
  }

  async operations(queue, offset) {
    const [summary, { cases }] = await Promise.all([
      this.api('/admin/summary'), this.api('/admin/cases?' + new URLSearchParams({ queue, offset }))
    ]);
    return { ...summary, cases };
  }

  reconcile() {
    return this.api('/admin/reconciliation');
  }

  change(id, action, body, key) {
    const path = ['review', 'decision'].includes(action) ? '/admin/payments/' : '/payments/';
    return this.api(path + id + '/' + action, body, key);
  }
}
