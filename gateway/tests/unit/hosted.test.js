const request = require('supertest');
const {randomUUID} = require('node:crypto');
jest.mock('../../src/config/database',()=>({query:jest.fn(), getClient:jest.fn()}));
jest.mock('../../src/config/redis',()=>({redis:{get:async()=>null,eval:async()=>1}}));

const env = process.env;
beforeEach(()=>{
  jest.resetModules();
  process.env = {...env, PUBLIC_SANDBOX:'true', NODE_ENV:'test', JWT_SECRET:randomUUID(),
    PAYMENT_PROVIDER:'simulated', STRIPE_SECRET_KEY:'', STRIPE_WEBHOOK_SECRET:''};
});
afterEach(()=>{process.env = env;});

test.each([
  ['PAYMENT_PROVIDER','stripe-test'],['NODE_ENV','development'],['JWT_SECRET','short'],
  ['STRIPE_SECRET_KEY','sk_test_offline'],['STRIPE_WEBHOOK_SECRET','whsec_offline'],
])('the public sandbox refuses an unsafe %s', (name,value)=>{
  process.env[name]=value;
  expect(()=>require('../../src/config').validateHttp()).toThrow(/Public sandbox/);
});

test('sandbox has a guest wallet and keeps staff endpoints, metrics and real email registrations out',async()=>{
  const app = require('../../src/app');
  for (const route of ['/','/index.html']) {
    const page = await request(app).get(route).expect(200);
    expect(page.text).toContain('name="switch-sandbox"');
  }
  for (const route of ['/metrics','/METRICS/','/api/v1/admin/summary','/api/v1/reviews']) {
    await request(app).get(route).expect(404);
  }
  await request(app).post('/api/v1/webhooks/stripe').send({}).expect(404);
  await request(app).post('/api/v1/auth/register').send({email:'test@example.com',password:'example-pass'}).expect(400);
  expect(require('../../src/config/database').getClient).not.toHaveBeenCalled();
});
