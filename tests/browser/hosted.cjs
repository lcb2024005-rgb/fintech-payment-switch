// Exercise a deployed guest wallet with real browser controls and simulated funds only.
const {chromium} = require('playwright-core');
const assert = require('node:assert/strict');

async function verify(base) {
  const url = new URL(base);
  assert.equal(url.origin,base,'Use a bare origin without a path or credentials');
  assert.ok(url.protocol==='https:' || (url.protocol==='http:' && url.hostname==='127.0.0.1'));
  const health = await fetch(base+'/health',{redirect:'error',signal:AbortSignal.timeout(12000)});
  assert.equal(health.status,200);
  assert.equal((await health.json()).provider,'simulated');

  const browser = await chromium.launch({channel:'chrome',headless:true});
  try {
    const page = await browser.newPage({viewport:{width:1360,height:880}});
    const errors = [];
    page.on('pageerror',e=>errors.push(e.name));
    await page.goto(base);
    assert.equal(new URL(page.url()).origin,base);
    assert.equal(await page.locator('meta[name="switch-sandbox"]').count(),1);
    const fits = async width => {
      await page.setViewportSize({width,height:850});
      await page.evaluate(()=>document.fonts.ready);
      assert.ok(await page.evaluate(()=>document.body.scrollWidth <= innerWidth),'Overflow at '+width+'px');
    };
    await page.locator('#open-sandbox').waitFor();
    await fits(390);
    await page.locator('#open-sandbox').click();
    await page.locator('.sum').filter({hasText:'$100.00'}).waitFor();
    for (const width of [1360,820,390]) await fits(width);
    await page.locator('[data-action=send]:visible').first().click();
    await page.locator('[name=saved]').selectOption({label:'Sam Rivera'});
    await page.locator('[name=amount]').fill('1.25');
    await page.locator('dialog form .primary').click();
    await page.locator('#confirm').filter({hasText:'$1.25'}).click();
    await page.locator('#detail').getByText('The recipient received this payment.').waitFor({timeout:60000});
    assert.match(await page.locator('#detail').innerText(),/Sam Rivera/);
    await fits(390);
    await page.keyboard.press('Escape');
    await page.locator('.sum').filter({hasText:'$98.75'}).waitFor();
    await page.reload();
    await page.locator('#open-sandbox').waitFor();
    assert.equal(await page.locator('.sum').count(),0);
    assert.deepEqual(errors,[]);
    console.log('Guest wallet, desktop and mobile widths, settled receipt, balance and session reset verified.');
  } finally {
    await browser.close();
  }
}
verify(process.argv[2]).catch(err=>{console.error(err.message);process.exitCode=1;});
