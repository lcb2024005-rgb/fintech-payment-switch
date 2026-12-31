// Explicit allowlist for an HTTPS sandbox. The internal services stay private.
const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function ingress(host, ingressClassName, secretName) {
  if (!host || host.length > 253 || !host.includes('.') || !host.split('.').every(s=>label.test(s)) ||
      !ingressClassName || !label.test(ingressClassName) || !secretName || !label.test(secretName)) {
    throw Error('Set SWITCH_PUBLIC_HOST to a DNS host and specify SWITCH_INGRESS_CLASS and SWITCH_TLS_SECRET');
  }
  const route = (path,pathType='Exact') => ({
    path,pathType,backend:{service:{name:'gateway',port:{number:3000}}},
  });
  const files = ['index.html','app.js','client.js','demo.js','operations.js','views.js',
    'wallet.css','mark.svg','inter.woff2','inter-license.txt'];
  const paths = ['/', '/health', ...files.map(name=>'/'+name)].map(p=>route(p));
  for (const resource of ['auth','wallets','payments']) paths.push(route('/api/v1/'+resource,'Prefix'));
  return {
    apiVersion:'networking.k8s.io/v1',kind:'Ingress',metadata:{name:'switch-sandbox'},
    spec:{ingressClassName,tls:[{hosts:[host],secretName}],rules:[{host,http:{paths}}]},
  };
}

if (require.main === module) {
  const {SWITCH_PUBLIC_HOST, SWITCH_INGRESS_CLASS, SWITCH_TLS_SECRET} = process.env;
  console.log(JSON.stringify(ingress(SWITCH_PUBLIC_HOST, SWITCH_INGRESS_CLASS, SWITCH_TLS_SECRET),null,2));
}
module.exports = {ingress};
