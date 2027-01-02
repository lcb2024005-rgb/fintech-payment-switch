// Optional Chrome acceptance test. Run only against disposable PostgreSQL and Redis.
const { chromium } = require('playwright-core');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { isDeepStrictEqual } = require('node:util');
const root = path.resolve(__dirname, '../..');
const gateway = require('node:module').createRequire(path.join(root, 'gateway/package.json'));
const schema = 'browser_' + randomUUID().replaceAll('-', '');
if (!process.env.TEST_DATABASE_URL || !process.env.TEST_REDIS_URL) throw Error('Set TEST_DATABASE_URL and TEST_REDIS_URL');
Object.assign(process.env, {
  DATABASE_URL: process.env.TEST_DATABASE_URL, REDIS_URL: process.env.TEST_REDIS_URL,
  NODE_ENV:'test', PAYMENT_PROVIDER:'simulated', JWT_SECRET:randomUUID(), RATE_LIMIT_MAX_REQUESTS:'100',
  PGOPTIONS:'-c search_path='+schema+',public', FRAUD_STREAM_NAME:schema+':fraud', LEDGER_STREAM_NAME:schema+':ledger'
});
const { pool } = gateway('./src/config/database');
const { redis } = gateway('./src/config/redis');
const gatewayApp = gateway('./src/app');
const { processBatch } = gateway('./src/services/outboxDispatcher');
const ledger = require('../../ledger-service/src/settlement');

async function check() {
  const server = gatewayApp.listen(0,'127.0.0.1');
  let browser;
  try {
    await pool.query('CREATE SCHEMA '+schema);
    for (const file of ['init.sql','migrations/003_operations.sql', 'migrations/004_recovery.sql', 'migrations/005_chargebacks.sql']) {
      await pool.query(fs.readFileSync(path.join(root,'scripts',file),'utf8'));
    }
    browser = await chromium.launch({channel:'chrome',headless:true});
    const page = await browser.newPage({viewport:{width:1360,height:800}});
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(8500);
    const url = 'http://127.0.0.1:'+server.address().port+'/';
    const click = selector => page.locator(selector).first().click();
    const fill = (name, value) => page.locator('[name="'+name+'"]').fill(value);
    const wait = selector => page.locator(selector).first().waitFor();
    const close = () => page.keyboard.press('Escape');
    const openOps = async () => { await click('nav [data-page=Operations]'); await wait('.queues'); };
    const size = async width => {
      await page.setViewportSize({width,height:850});
      assert.ok(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth));
      if (process.env.SCREENSHOT_DIR) await page.screenshot({
        path:path.resolve(process.env.SCREENSHOT_DIR,'operations-'+width+'.png'),fullPage:true
      });
    };
    await page.goto(url+'#demo');
    await openOps();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [1360,960,820,390,320]) await size(width);
    await click('[data-queue=blocked]');
    await click('.case-row');
    await click('[data-decision=review]');
    await fill('reason','Checked locally');
    await click('dialog form .primary');
    await wait('.cases .empty');
    await click('[data-queue=activity]');
    await page.getByText('Checked locally').waitFor();
    await click('[data-action=reconcile]');
    await wait('.finding');
    await close();
    console.log('Demo queues, review, audit log and reconciliation passed at mobile width');

    const register = async () => {
      const credentials = { email:randomUUID().slice(0,8)+'@example.test', password:randomUUID() };
      const res = await page.request.post(url+'api/v1/auth/register',{data:credentials});
      assert.equal(res.status(),201);
      return {...credentials,...(await res.json())};
    };
    const [payer,merchant,operator] = await Promise.all([register(),register(),register()]);
    await pool.query('UPDATE users SET is_operator=true WHERE id=$1',[operator.user.id]);
    const login = async user => {
      await page.goto(url+'?session='+randomUUID());
      await fill('email',user.email);
      await fill('password',user.password);
      await click('#auth button');
      await wait('.sum');
    };
    const post = async (route,data,user=payer) => {
      const res = await page.request.post(url+'api/v1/'+route,{
        headers:{Authorization:'Bearer '+user.token, 'Idempotency-Key':randomUUID()},data
      });
      assert.ok(res.ok(),await res.text());
      return res.json();
    };
    await post('wallets/'+payer.user.id+'/topup',{amount:'50.00'});
    await login(payer);
    // The gateway commits. Its acknowledgement is lost, then the automatic
    // retry is throttled before the idempotency lookup can resolve the write.
    const writes = [];
    let accepted;
    const throttled = route => route.fulfill({status:429,headers:{'Retry-After':'2'},
      json:{error:'Too Many Requests',retryAfter:2}});
    await page.route('**/api/v1/payments',async route=>{
      const req = route.request();
      if (req.method()!=='POST') return route.continue();
      writes.push({key:req.headers()['idempotency-key'],body:req.postData(),at:performance.now()});
      if (writes.length===1) {
        const reply = await route.fetch();
        if (reply.status()!==201) return route.fulfill({response:reply});
        accepted = await reply.json();
        return route.fulfill({status:503,headers:{'Retry-After':'1'},json:{code:'DATABASE_UNAVAILABLE'}});
      }
      if (writes.length===2) return throttled(route);
      return route.continue();
    });
    await click('[data-action=send]');
    await fill('recipientId',merchant.user.id);
    await fill('amount','50.00');
    await click('dialog form .primary');
    await click('#confirm');
    await page.getByText(/Too many attempts/).waitFor();
    assert.ok(await page.locator('#edit').isDisabled(),'A throttled retry must not allow a fresh payment key');
    assert.ok(await page.locator('#confirm').isDisabled(),'Respect Retry-After');
    assert.match(await page.locator('#confirm').innerText(),/^Retry in [12]s$/);
    await page.locator('#confirm:enabled').waitFor();
    assert.equal(writes.length,2,'Retry after throttling must be manual');
    const replay = page.waitForResponse(r=>r.url()===url+'api/v1/payments' && r.request().method()==='POST');
    await click('#confirm');
    const recovered = await replay;
    assert.equal(recovered.status(),201);
    assert.ok(isDeepStrictEqual(accepted,await recovered.json()),'The retry changed the accepted payment');
    const {payment} = accepted;
    assert.ok(writes.length===3 && writes[0].key && writes.every(w=>w.key===writes[0].key && w.body===writes[0].body));
    assert.ok(writes[2].at-writes[1].at>=2000,'Manual retry reached the gateway too soon');
    await wait('#detail .badge.open');
    await close();
    await page.unroute('**/api/v1/payments');
    assert.equal((await pool.query("SELECT 1 FROM ledger_entries WHERE type='payment'")).rowCount,1);
    assert.equal((await pool.query("SELECT 1 FROM outbox_events WHERE event_type='fraud_check'")).rowCount,1);
    console.log('Lost payment acknowledgement, rate-limited retry and same-key recovery passed');
    await pool.query("UPDATE ledger_entries SET status='approved',fraud_score=0 WHERE payment_id=$1",[payment.id]);
    await gateway('./src/services/charge').charge(payment.id);
    await ledger.settle({payment_id:payment.id});
    const settleRefund = async () => {
      const {rows:[refund]} = await pool.query("SELECT payment_id FROM ledger_entries WHERE type='refund' AND status='approved'");
      assert.ok(refund);
      await processBatch();
      assert.ok(await ledger.settle(refund));
    };
    await login(merchant);
    assert.equal(await page.locator('nav [data-page=Operations]').count(),0);
    await click('.item');
    await click('[data-case-action=refunds]');
    // A lost reply is retried unchanged. Once the gateway rejects it, edits must be sent.
    const attempts = [], keys = [];
    await page.route('**/refunds', route => {
      attempts.push(JSON.parse(route.request().postData()).amount);
      keys.push(route.request().headers()['idempotency-key']);
      if (attempts.length === 1) return route.abort();
      if (attempts.length === 2) return throttled(route);
      if (attempts.length === 3) return route.fulfill({status:422,json:{error:'Insufficient available funds for refund'}});
      return route.continue();
    });
    await fill('amount','20.00');
    await fill('reason','Partial return');
    await click('dialog form .primary');
    await page.getByText(/Confirmation unavailable/).waitFor();
    await click('dialog form .primary');
    await page.getByText(/Too many attempts/).waitFor();
    assert.equal(await page.locator('dialog input[name=amount]').isEditable(),false);
    assert.ok(await page.locator('dialog form .primary').isDisabled());
    await page.locator('dialog form').evaluate(form=>form.requestSubmit());
    await page.locator('dialog form .primary:enabled').waitFor();
    assert.equal(attempts.length,2);
    await click('dialog form .primary');
    await page.getByText(/Insufficient available funds/).waitFor();
    await fill('amount','10.25');
    await click('dialog form .primary');
    await wait('#detail .badge.open');
    assert.deepEqual(attempts,['20.00','20.00','20.00','10.25']);
    assert.ok(keys[0] && keys[0]===keys[1] && keys[1]===keys[2] && keys[3] && keys[3]!==keys[2]);
    await settleRefund();
    await wait('#detail .badge.posted');
    await close();
    await page.waitForFunction(()=>document.querySelector('.sum')?.textContent==='$39.75');
    await login(payer);
    await click('[data-payment="'+payment.id+'"]');
    await click('[data-case-action=disputes]');
    await fill('reason','Incorrect invoice <b>review</b>');
    await click('dialog form .primary');
    await page.getByText('Dispute opened').waitFor();
    await page.setViewportSize({width:1280,height:800});
    await login(operator);
    await openOps();
    await page.getByText('Incorrect invoice <b>review</b>').waitFor();
    await click('.case-row');
    await page.getByText('$39.75',{exact:true}).waitFor();
    await click('[data-decision=approved]');
    await fill('reason','Return the outstanding balance');
    await click('dialog form .primary');
    await wait('.cases .empty');
    await settleRefund();
    await click('[data-action=reconcile]');
    await page.getByText(/All balances match/).waitFor();
    await close();
    await click('[data-queue=activity]');
    await page.getByText('Return the outstanding balance').waitFor();
    const balances = await pool.query('SELECT balance FROM wallets ORDER BY balance');
    assert.deepEqual(balances.rows.map(w=>w.balance),['0.00','0.00','50.00']);
    // Funds that arrive while another page is open can be spent straight away.
    await click('nav [data-page=Recipients]');
    await wait('.contacts');
    await post('wallets/'+operator.user.id+'/topup',{amount:'5.00'},operator);
    await click('[data-action=send]');
    await page.getByText('Available $5.00').waitFor();
    await close();
    const revoked = page.waitForResponse('**/auth/logout');
    await click('[data-action=profile]');
    await click('dialog [data-action=login]');
    assert.equal((await revoked).status(),200);
    await wait('#auth');
    assert.deepEqual(errors,[]);
    console.log('Gateway roles, partial refund, dispute, approval, activity, ledger and final balances passed');
  } finally {
    await browser?.close();
    server.close();
    await redis.del(process.env.FRAUD_STREAM_NAME,process.env.LEDGER_STREAM_NAME);
    redis.disconnect();
    await ledger.close();
    await pool.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
    await pool.end();
  }
}
check().catch(err=>{console.error(err); process.exitCode=1;});
