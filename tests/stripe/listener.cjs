// Optional loopback delivery from Stripe CLI. Never print its signing secret or event bodies.
const {spawn} = require('node:child_process');
const {once} = require('node:events');

async function listen(app, config) {
  if (!/^(?:sk|rkcs)_test_[A-Za-z0-9]{20,}$/.test(process.env.STRIPE_SECRET_KEY || '')) {
    throw Error('A Stripe sandbox key is required');
  }
  const server = app.listen(0, '127.0.0.1');
  await once(server,'listening');
  const url = 'http://127.0.0.1:'+server.address().port+'/api/v1/webhooks/stripe';
  const env = {STRIPE_API_KEY:process.env.STRIPE_SECRET_KEY};
  for (const name of ['PATH','HOME','USERPROFILE','SYSTEMROOT','APPDATA','TEMP','TMP','LOCALAPPDATA']) {
    if (process.env[name]) env[name]=process.env[name];
  }
  const previous = config.stripe.webhookSecret;
  const child = spawn(process.env.STRIPE_CLI, [
    'listen','--events','payment_intent.succeeded','--forward-to',url,
    '--color','off','--skip-update',
  ],{env,stdio:['ignore','pipe','pipe'],windowsHide:true});
  const close = async () => {
    if (child.exitCode===null && child.signalCode===null && child.pid) {
      const done = once(child,'exit');
      child.kill();
      await done;
    }
    await new Promise(resolve=>server.close(resolve));
    config.stripe.webhookSecret = previous;
  };
  let timer;
  try {
    config.stripe.webhookSecret = await new Promise((resolve,reject) => {
      let output = '';
      const failed = () => reject(Error('Stripe CLI could not start a test listener'));
      timer = setTimeout(failed,30000);
      child.once('error',failed);
      child.once('exit',failed);
      const scan = chunk => {
        output = (output+chunk).slice(-4096);
        const match = output.match(/whsec_[a-zA-Z0-9]{16,}(?=\s|[.)])/);
        if (match) resolve(match[0]);
      };
      child.stdout.on('data',scan);
      child.stderr.on('data',scan);
    });
    return close;
  } catch (err) {
    await close();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
module.exports = {listen};
