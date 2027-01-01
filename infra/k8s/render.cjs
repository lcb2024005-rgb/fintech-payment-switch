// Render native Kubernetes objects. No credentials or cluster access required.
'use strict';
const env = (name, value) => ({name, value});
const secret = (name, store, key) => ({name, valueFrom: {secretKeyRef:{name:store,key}}});
const workers = [
  {name:'gateway', image:'gateway', port:3000, scale:5},
  {name:'stream-publisher', image:'gateway', port:3010, lane:'streams'},
  {name:'charge-worker', image:'gateway', port:3010, lane:'charges', scale:4},
  {name:'ai-engine', image:'ai-engine', port:8000},
  {name:'ledger-service', image:'ledger-service', port:3001},
];
const items = [];
function add(apiVersion, kind, name, spec) {
  items.push({apiVersion,kind,metadata:{name},spec});
}
const imagePrefix = process.env.SWITCH_REGISTRY || 'switch';
const tag = process.env.SWITCH_TAG || 'drill';
const traceEndpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
const fraudWidth = process.env.SWITCH_FRAUD_CONCURRENCY || '1';
if (!/^[1-6]$/.test(fraudWidth)) throw Error('SWITCH_FRAUD_CONCURRENCY must be an integer from 1 to 6');
const redisAuth = secret('CACHE_PASSWORD','switch-runtime','cache');
const securityContext = {
  allowPrivilegeEscalation:false, capabilities:{drop:['ALL']}, runAsNonRoot:true,
  runAsUser:10001, seccompProfile:{type:'RuntimeDefault'},
};
for (const {name,image,port,lane,scale} of workers) {
  const labels = {app:name};
  const selector = {matchLabels:labels};
  const environment = [
    secret('DATABASE_URL','switch-db-app','uri'),
    env('DB_POOL_SIZE','6'), env('LOG_LEVEL','warn'),
    env('NODE_ENV','test'), env('PAYMENT_PROVIDER','simulated'),
  ];
  if (lane !== 'charges') {
    environment.push(redisAuth,env('REDIS_URL','redis://:$(CACHE_PASSWORD)@switch-cache:6379'));
  }
  if (name === 'gateway') {
    environment.push(env('DISPATCH_MODE','external'),secret('JWT_SECRET','switch-runtime','jwt'));
    if (process.env.SWITCH_PUBLIC_HOST) environment.push(env('PUBLIC_SANDBOX','true'));
  }
  if (lane) environment.push(env('DISPATCH_LANE',lane),env('WORKER_PROBE_PORT',String(port)),env('WORKER_PROBE_HOST','0.0.0.0'));
  if (traceEndpoint) environment.push(env('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT',traceEndpoint),env('OTEL_SERVICE_NAME',name));
  const container = {
    name, image:imagePrefix+'/'+image+':'+tag, imagePullPolicy:'IfNotPresent',
    env:environment, ports:[{name:'http',containerPort:port}], securityContext,
    resources:{requests:{cpu:'100m',memory:image==='ai-engine'?'256Mi':'96Mi'},
      limits:{cpu:'1',memory:image==='ai-engine'?'1Gi':'384Mi'}},
    startupProbe:{tcpSocket:{port},periodSeconds:3,failureThreshold:40},
    readinessProbe:{httpGet:{path:'/health',port},timeoutSeconds:3,periodSeconds:5,failureThreshold:2},
    // Failover must not cause a restart storm when database readiness is lost.
    livenessProbe:{tcpSocket:{port},periodSeconds:15,failureThreshold:4},
  };
  if (lane) container.command = ['node','src/worker.js'];
  if (image === 'ai-engine') {
    container.command = ['python3.11','-m','uvicorn','src.main:app','--host','0.0.0.0','--port','8000'];
    environment.push(env('OPENBLAS_NUM_THREADS','1'),env('OMP_NUM_THREADS','1'),env('FRAUD_CONCURRENCY',fraudWidth));
  }
  add('apps/v1','Deployment',name,{
    ...(scale ? {} : {replicas:2}), selector,
    strategy:{type:'RollingUpdate',rollingUpdate:{maxUnavailable:0,maxSurge:1}},
    template:{metadata:{labels},spec:{
      automountServiceAccountToken:false, terminationGracePeriodSeconds:lane?125:40,
      topologySpreadConstraints:[{maxSkew:1,topologyKey:'kubernetes.io/hostname',
        whenUnsatisfiable:'ScheduleAnyway',labelSelector:selector}],
      containers:[container],
    }},
  });
  add('policy/v1','PodDisruptionBudget',name,{minAvailable:1,selector});
  if (scale) add('autoscaling/v2','HorizontalPodAutoscaler',name,{
    scaleTargetRef:{apiVersion:'apps/v1',kind:'Deployment',name},
    minReplicas:2,maxReplicas:scale,
    metrics:[{type:'Resource',resource:{name:'cpu',target:{type:'Utilization',averageUtilization:65}}}],
    behavior:{scaleDown:{stabilizationWindowSeconds:180}},
  });
  if (name==='gateway') add('v1','Service',name,{selector:labels,ports:[{name:'http',port,targetPort:port}]});
}

// Outbox replay recovers a lost cache. Persist the AOF for routine restarts.
const cache = {app:'switch-cache'};
add('v1','Service','switch-cache',{clusterIP:'None',selector:cache,ports:[{port:6379}]});
add('apps/v1','StatefulSet','switch-cache',{
  serviceName:'switch-cache',replicas:1,selector:{matchLabels:cache},
  template:{metadata:{labels:cache},spec:{
    automountServiceAccountToken:false,securityContext:{fsGroup:10001},
    containers:[{name:'redis',image:'redis:7-alpine',securityContext,
      env:[redisAuth],command:['sh','-ec','exec redis-server --appendonly yes --requirepass "$CACHE_PASSWORD" --maxmemory 192mb --maxmemory-policy noeviction'],
      readinessProbe:{tcpSocket:{port:6379},periodSeconds:3},
      resources:{requests:{cpu:'50m',memory:'96Mi'},limits:{memory:'384Mi'}},
      volumeMounts:[{name:'data',mountPath:'/data'}],
    }],
  }},
  volumeClaimTemplates:[{metadata:{name:'data'},spec:{accessModes:['ReadWriteOnce'],resources:{requests:{storage:'1Gi'}}}}],
});
process.stdout.write(JSON.stringify({apiVersion:'v1',kind:'List',items},null,2)+'\n');
