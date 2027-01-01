const env = process.env;

beforeEach(() => {
  jest.resetModules();
  process.env = { ...env, NODE_ENV: 'production', PAYMENT_PROVIDER: 'stripe-test',
    JWT_SECRET: '', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '' };
});
afterEach(() => { process.env = env; });

test('the stream publisher can run without JWT, Stripe or webhook secrets', () => {
  const config = require('../../src/config');
  expect(() => config.validateWorker('streams')).not.toThrow();
  expect(() => config.validateWorker('charges')).toThrow(/STRIPE_SECRET_KEY/);
  expect(() => config.validateHttp()).toThrow(/JWT_SECRET/);
});

test('provider workers require a test key but no HTTP secrets', () => {
  process.env.STRIPE_SECRET_KEY = 'sk_test_offline';
  const config = require('../../src/config');
  expect(() => config.validateWorker('charges')).not.toThrow();
  expect(() => config.validateWorker('all')).not.toThrow();
  expect(() => config.validateHttp()).toThrow(/JWT_SECRET/);
});

test('external dispatch still requires the gateway to check all HTTP secrets', () => {
  process.env.JWT_SECRET = 'a'.repeat(40);
  process.env.DISPATCH_MODE = 'external';
  process.env.STRIPE_SECRET_KEY = 'sk_test_offline';
  const config = require('../../src/config');
  expect(() => config.validateHttp()).toThrow(/STRIPE_WEBHOOK_SECRET/);
});

test('the gateway rejects typos in dispatch mode instead of starting another worker', () => {
  process.env.NODE_ENV = 'development';
  process.env.DISPATCH_MODE = 'extern';
  const config = require('../../src/config');
  expect(() => config.validateHttp()).toThrow(/DISPATCH_MODE/);
});

test('a claimable sandbox authorizes a test charge worker', () => {
  process.env.STRIPE_SECRET_KEY = 'rkcs_test_' + 'a'.repeat(30);
  const config = require('../../src/config');
  expect(() => config.validateWorker('charges')).not.toThrow();
});

test.each(['sk_live_invalid','rkcs_live_invalid','rk_live_invalid','pk_test_invalid',
  'rkcs_test_', 'rkcs_test_unusable', 'prefix_rkcs_test_invalid'])('rejects %s in every role', key => {
  process.env.STRIPE_SECRET_KEY = key;
  expect(() => require('../../src/config')).toThrow(/test keys/);
});
