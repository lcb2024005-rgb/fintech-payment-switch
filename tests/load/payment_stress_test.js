// Use only a disposable local stack in simulated mode. This measures acceptance
// latency. Verify final settlement and reconciliation separately after the run.
import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Rate } from 'k6/metrics';
import exec from 'k6/execution';

const accepted = new Rate('payment_accepted');
const base = __ENV.BASE_URL || 'http://127.0.0.1:3000';
export const options = {
  vus: Number(__ENV.VUS || 10),
  iterations: Number(__ENV.ITERATIONS || 100),
  thresholds: { payment_accepted: ['rate>0.99'], http_req_failed: ['rate<0.01'] },
};
const headers = { 'Content-Type': 'application/json' };
function login(name) {
  const r = http.post(base+'/api/v1/auth/login',JSON.stringify({
    email:name+'@fintech.test',password:'password123',
  }), {headers});
  if (r.status !== 200) fail('Seed demo accounts or check the login rate limit');
  return r.json();
}
export function setup() {
  if (!/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(base)) fail('Use a local stack');
  const health = http.get(base+'/health');
  if (health.status !== 200 || health.json('provider') !== 'simulated') fail('Enable simulated mode');
  return { token:login('alice').token, recipientId:login('bob').user.id, run:Date.now() };
}
export default function (data) {
  const r = http.post(base+'/api/v1/payments',JSON.stringify({
    recipientId:data.recipientId,amount:'0.50',
  }), {headers:{...headers, Authorization:'Bearer '+data.token,
    'Idempotency-Key':'load-'+data.run+'-'+exec.scenario.iterationInTest}});
  accepted.add(check(r, { 'accepted for review': res => res.status===201 && res.json('payment.status')==='pending' }));
  sleep(0.1);
}
