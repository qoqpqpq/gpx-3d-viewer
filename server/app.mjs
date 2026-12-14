import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { resolve, extname, sep } from 'node:path';
import { timingSafeEqual } from 'node:crypto';

 // Quota alerts: warning/critical thresholds per limit, emitted once per (scope,level) per window,
 // surfaced through /api/usage and forwarded to `onAlert` (default: structured stderr log).
 const ALERT_RING=20;
 // Assistant system prompt (R-201): route Q&A + track analysis, Chinese, no fabricated values.
 const ASSISTANT_SYSTEM=`你是「山径 RIDGELINE」路线助手，面向登山徒步场景。
用户提供一条路线的结构化统计数据（距离、爬升、下降、最高海拔、难度、预计耗时、航点等，可能为空或不完整）以及一个问题。
规则：
1. 只依据给定统计与常识性徒步知识回答，绝不编造未提供的数值、路段或事实；缺少数据时明确说明缺什么。
2. 回答用中文，简洁，先结论后依据；涉及耗时/难度时说明所按估算规则口径。
3. 用户问题超出路线与轨迹分析范围时，直接说明并给出本助手能分析的范围。
4. 不要输出代码块或 JSON，除非用户明确要求。`;
 // Thresholds are fractions of the matching limit when <=1 (0.8 = 80%), absolute counts when >1.
 const threshold=(v,fallback)=>{const n=Number(v);return Number.isFinite(n)&&n>0?n:fallback;};
export function createApp(options={}) {
 const {key='',secret='',adminToken='',origins=[],perMinute=180,dailyLimit=20000,fetchImpl=fetch,now=Date.now,dist=resolve('dist'),
  perMinuteWarning=threshold(options.perMinuteWarning,0.8),perMinuteCritical=threshold(options.perMinuteCritical,1),
  dailyWarning=threshold(options.dailyWarning,0.8),dailyCritical=threshold(options.dailyCritical,1),
  llmApiKey='',llmBaseUrl='https://api.deepseek.com',llmModel='deepseek-chat',
  onAlert=options.onAlert===undefined?(alert=>console.error('[quota-alert]',JSON.stringify(alert))):options.onAlert}=options;
 const targets=new Map([['/v4/map/styles','https://webapi.amap.com/v4/map/styles'],['/v3/vectormap','https://fmap01.amap.com/v3/vectormap']]);
 let day='',used=0;const clients=new Map();
 const countOf=(t,limit)=>t<=1?Math.ceil(limit*t):Math.floor(t);
 const limits={
  minute:{warning:perMinuteWarning,critical:perMinuteCritical,warningCount:countOf(perMinuteWarning,perMinute),criticalCount:countOf(perMinuteCritical,perMinute)},
  day:{warning:dailyWarning,critical:dailyCritical,warningCount:countOf(dailyWarning,dailyLimit),criticalCount:countOf(dailyCritical,dailyLimit)}};
 const fired=new Set();const alertLog=[];
 const levelFor=(usage,limit)=>usage>=limit.criticalCount?'critical':usage>=limit.warningCount?'warning':null;
 const emitAlert=(scope,level,usage,limit)=>{
  const at=level==='critical'?limit.criticalCount:limit.warningCount;
  const alert={ts:new Date(now()).toISOString(),scope,level,threshold:at,ratio:at/(scope==='day'?dailyLimit:perMinute),used:usage,limit:scope==='day'?dailyLimit:perMinute,day};
  if(!fired.has(scope+':'+level)){fired.add(scope+':'+level);alertLog.push(alert);if(alertLog.length>ALERT_RING)alertLog.shift();if(onAlert)onAlert(alert);}
 };
 const stats={startedAt:new Date(now()).toISOString(),proxyRequests:0,upstreamRequests:0,upstreamBytes:0,rejected:0,upstreamErrors:0,assistantRequests:0,assistantRejected:0,assistantErrors:0};
 const json=(res,status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(JSON.stringify(value));};
 const authorized=req=>{const actual=Buffer.from(req.headers.authorization??''),expected=Buffer.from(`Bearer ${adminToken}`);return !!adminToken&&actual.length===expected.length&&timingSafeEqual(actual,expected);};
 const accept=req=>{
  if(req.headers['sec-fetch-site']==='cross-site')return false;
  const source=req.headers.origin??req.headers.referer;
  if(!source)return false;
  try{return origins.includes(new URL(source).origin);}catch{return false;}
 };
 const budget=(req,res)=>{
  const today=new Date(now()).toISOString().slice(0,10);if(day!==today){day=today;used=0;fired.clear();}
  const time=now(),ip=req.socket.remoteAddress??'unknown';
  for(const [id,b] of clients)if(time-b.at>=60000)clients.delete(id);
  let bucket=clients.get(ip);
  if(!bucket){if(clients.size>=10000)return false;bucket={at:time,count:0};clients.set(ip,bucket);}
  const level=levelFor(bucket.count+1,limits.minute);
  if(level)emitAlert('minute',level,bucket.count+1,limits.minute);
  const dayLevel=levelFor(used+1,limits.day);
  if(dayLevel)emitAlert('day',dayLevel,used+1,limits.day);
  if(bucket.count>=perMinute||used>=dailyLimit){res.setHeader('Retry-After',used>=dailyLimit?'3600':'60');return false;}
  bucket.count++;used++;return true;
 };  const readBody=(req,limit)=>new Promise((resolveBody,rejectBody)=>{const chunks=[];let size=0;req.on('data',c=>{size+=c.length;if(size>limit){rejectBody(new Error('body_too_large'));req.destroy();}else chunks.push(c);});req.on('end',()=>resolveBody(Buffer.concat(chunks).toString('utf8')));req.on('error',rejectBody);});
  // R-201 assistant: POST /api/assistant {question,route?} -> {answer,model,usage}.
  // The provider key stays inside this process; only whitelisted route stats go upstream.
  const ASSISTANT_ROUTE_FIELDS=['name','distance','ascent','descent','maxElevation','difficulty','estimatedHours','waypoints'];
  async function handleAssistant(req,res){
   if(!accept(req)){json(res,403,{error:'assistant_request_denied'});return;}
   let body;
   try{const raw=await readBody(req,16384);body=JSON.parse(raw||'{}');}catch{json(res,400,{error:'bad_request_body'});return;}
   if(!body||typeof body!=='object'||Array.isArray(body)){json(res,400,{error:'bad_request_body'});return;}
   const question=typeof body.question==='string'?body.question.trim():'';
   if(!llmApiKey){json(res,503,{error:'assistant_not_configured'});return;}
   if(!question||question.length>2000){json(res,400,{error:'question_invalid'});return;}
   if(!budget(req,res)){stats.assistantRejected++;json(res,429,{error:'rate_limit_exceeded'});return;}
   stats.assistantRequests++;
   const source=body.route&&typeof body.route==='object'&&!Array.isArray(body.route)?body.route:{};
   const context={};
   for(const field of ASSISTANT_ROUTE_FIELDS){const value=source[field];if(value===undefined)continue;if(value===null||typeof value==='string'||typeof value==='number'||typeof value==='boolean'||Array.isArray(value))context[field]=value;}
   const messages=[{role:'system',content:ASSISTANT_SYSTEM},{role:'user',content:`路线统计（JSON）：${JSON.stringify(context)}\n问题：${question}`}];
   try{
    const result=await fetchImpl(llmBaseUrl.replace(/\/$/,'')+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${llmApiKey}`},body:JSON.stringify({model:llmModel,messages,max_tokens:600}),signal:AbortSignal.timeout(60000)});
    if(!result.ok){stats.assistantErrors++;json(res,502,{error:'assistant_upstream_failed'});return;}
    const data=await result.json().catch(()=>({}));
    const answer=data&&data.choices&&data.choices[0]&&data.choices[0].message&&typeof data.choices[0].message.content==='string'?data.choices[0].message.content.trim():'';
    if(!answer){stats.assistantErrors++;json(res,502,{error:'assistant_empty_answer'});return;}
    json(res,200,{answer,model:llmModel,usage:data.usage??null,scope:'This process only; assistant requests, not provider billing totals.'});
   }catch{stats.assistantErrors++;json(res,502,{error:'assistant_upstream_unavailable'});}
  }


 async function handle(req,res){
  const url=new URL(req.url,'http://localhost');
  if(req.method==='POST'&&url.pathname==='/api/assistant'){await handleAssistant(req,res);return;}

  if(req.method!=='GET'){json(res,405,{error:'method_not_allowed'});return;}
  if(url.pathname==='/api/health'){json(res,200,{ok:true});return;}
  if(url.pathname==='/api/map-config'){json(res,200,{amap:{enabled:!!key&&!!secret,key:key&&secret?key:undefined,serviceHost:'/_AMapService'}});return;}
  if(url.pathname==='/api/usage'){
   if(!authorized(req)){json(res,401,{error:'unauthorized'});return;}
   const today=new Date(now()).toISOString().slice(0,10);if(day!==today){day=today;used=0;fired.clear();}
   json(res,200,{...stats,day,dayRequests:used,dailyLimit,perMinute,thresholds:{day:{warning:limits.day.warningCount,critical:limits.day.criticalCount},perMinute:{warning:limits.minute.warningCount,critical:limits.minute.criticalCount}},alerts:alertLog.slice(),scope:'This process only; AMap proxy requests, not provider billing totals.'});return;
  }
  if(url.pathname.startsWith('/_AMapService/')){
   stats.proxyRequests++;
   const target=targets.get(url.pathname.slice('/_AMapService'.length));
   if(!target||!accept(req)){stats.rejected++;json(res,403,{error:'proxy_request_denied'});return;}
   if(!key||!secret){json(res,503,{error:'amap_not_configured'});return;}
   if(req.url.length>8192){json(res,414,{error:'url_too_long'});return;}
   if(!budget(req,res)){stats.rejected++;json(res,429,{error:'rate_limit_exceeded'});return;}
   const upstream=new URL(target);
   for(const [name,value] of url.searchParams){if(!['key','jscode','securityJsCode','url','target'].includes(name))upstream.searchParams.append(name,value);}
   upstream.searchParams.set('key',key);upstream.searchParams.set('jscode',secret);
   // Client headers, cookies, arbitrary hosts and redirects are never forwarded.
   try{
    stats.upstreamRequests++;
    const result=await fetchImpl(upstream,{redirect:'error',signal:AbortSignal.timeout(12000)});
    if(!result.ok){stats.upstreamErrors++;json(res,502,{error:'map_upstream_failed'});return;}
    const chunks=[];let length=0;
    for await(const chunk of result.body??[]){length+=chunk.length;if(length>8*1024*1024)throw new Error('response_limit');chunks.push(Buffer.from(chunk));}
    stats.upstreamBytes+=length;
    res.writeHead(200,{'Content-Type':result.headers.get('content-type')??'application/octet-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});res.end(Buffer.concat(chunks));
   }catch{stats.upstreamErrors++;json(res,502,{error:'map_upstream_unavailable'});}return;
  }
  if(url.pathname.startsWith('/api/')||url.pathname.startsWith('/_AMapService')){json(res,404,{error:'not_found'});return;}
  // Serve only the built frontend; never expose environment files or repository sources.
  let pathname;try{pathname=decodeURIComponent(url.pathname);}catch{json(res,400,{error:'bad_path'});return;}
  const parts=pathname.split('/');if(parts.some(p=>p.startsWith('.')||p.includes('\\'))){json(res,404,{error:'not_found'});return;}
  const path=resolve(dist,'.'+(pathname==='/'?'/index.html':pathname));
  if(!path.startsWith(dist+sep)){json(res,404,{error:'not_found'});return;}
  try{
   if(!(await stat(path)).isFile())throw new Error();
   const data=await readFile(path);const mime={'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json','.png':'image/png','.svg':'image/svg+xml','.wasm':'application/wasm','.woff2':'font/woff2','.jpg':'image/jpeg','.gif':'image/gif','.xml':'application/xml'};
   res.writeHead(200,{'Content-Type':mime[extname(path)]??'application/octet-stream','X-Content-Type-Options':'nosniff','Referrer-Policy':'strict-origin-when-cross-origin','Cache-Control':pathname.includes('/assets/')?'public, max-age=31536000, immutable':'no-cache'});res.end(data);
  }catch{json(res,404,{error:'not_found'});}
 }
 return http.createServer((req,res)=>{void handle(req,res).catch(()=>{if(!res.headersSent)json(res,500,{error:'internal_error'});else res.destroy();});});
}
