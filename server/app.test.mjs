import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.mjs';
async function fixture(t,options={}){
 const calls=[];const app=createApp({key:'public-key',secret:'server-secret',adminToken:'admin-test',origins:['https://app.example'],fetchImpl:async(url,opts)=>{calls.push({url:new URL(url),opts});return new Response('tile',{headers:{'content-type':'application/octet-stream'}});},onAlert:null,...options});
 await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>{app.closeAllConnections();app.close(resolve);}));
 const base=`http://127.0.0.1:${app.address().port}`;
 return {calls,get:(path,init={})=>fetch(base+path,init),proxy:(path='v3/vectormap',query='')=>fetch(`${base}/_AMapService/${path}${query}`,{headers:{referer:'https://app.example/map'}})};
}
test('public config never exposes security code; statistics require authentication',async t=>{
 const f=await fixture(t);const config=await (await f.get('/api/map-config')).text();assert.ok(config.includes('public-key'));assert.ok(!config.includes('server-secret'));
 assert.equal((await f.get('/api/usage')).status,401);assert.equal((await f.get('/api/usage',{headers:{authorization:'Bearer admin-test'}})).status,200);
});
test('only fixed map endpoints are proxied; server replaces supplied credentials',async t=>{
 const f=await fixture(t);assert.equal((await f.proxy('v3/vectormap','?key=bad&jscode=bad&x=1&target=http://evil')).status,200);
 assert.equal(f.calls[0].url.hostname,'fmap01.amap.com');assert.equal(f.calls[0].url.searchParams.get('jscode'),'server-secret');assert.equal(f.calls[0].url.searchParams.get('key'),'public-key');assert.equal(f.calls[0].url.searchParams.has('target'),false);assert.equal(f.calls[0].opts.redirect,'error');
 assert.equal((await f.proxy('v3/place/text')).status,403);assert.equal((await f.get('/_AMapService/v3/vectormap')).status,403);
 assert.equal((await f.get('/_AMapService/v3/vectormap',{headers:{origin:'https://evil.example'}})).status,403);assert.equal(f.calls.length,1);
});
test('IP limit and global daily budget reject before upstream; forwarded IP cannot bypass limit',async t=>{
 const f=await fixture(t,{perMinute:1});assert.equal((await f.proxy()).status,200);
 assert.equal((await f.get('/_AMapService/v3/vectormap',{headers:{referer:'https://app.example','x-forwarded-for':'8.8.8.8'}})).status,429);assert.equal(f.calls.length,1);
 const g=await fixture(t,{dailyLimit:1});await g.proxy();assert.equal((await g.proxy()).status,429);
});
test('UTC day and minute counters recover after expiry',async t=>{
 let time=Date.UTC(2026,8,28,23,59,50);const f=await fixture(t,{now:()=>time,dailyLimit:1});await f.proxy();assert.equal((await f.proxy()).status,429);time+=70000;assert.equal((await f.proxy()).status,200);
});
test('upstream failures are sanitized and counted without leaking URL or secret',async t=>{
 const f=await fixture(t,{fetchImpl:async()=>{throw new Error('server-secret in URL');}});const response=await f.proxy();assert.equal(response.status,502);assert.ok(!(await response.text()).includes('server-secret'));
 const stats=await (await f.get('/api/usage',{headers:{authorization:'Bearer admin-test'}})).json();assert.equal(stats.upstreamErrors,1);
});
test('unconfigured proxy is explicit; mutations and source files cannot be served',async t=>{
 const f=await fixture(t,{key:'',secret:''});assert.equal((await f.proxy()).status,503);
 assert.equal((await f.get('/api/health',{method:'POST'})).status,405);
 for(const path of ['/.env.server','/src/main.ts','/api/missing','/%2eenv.server'])assert.equal((await f.get(path)).status,404);
 assert.equal((await f.get('/')).status,200);
});
test('quota alerts fire once per level and are exposed through /api/usage',async t=>{
 const alerts=[];
 const f=await fixture(t,{dailyLimit:4,dailyWarning:0.5,dailyCritical:1,perMinuteWarning:0.8,perMinuteCritical:1,onAlert:a=>alerts.push(a)});
 await f.proxy();assert.equal(alerts.length,0);
 await f.proxy();assert.equal(alerts.length,1);assert.equal(alerts[0].scope,'day');assert.equal(alerts[0].level,'warning');assert.equal(alerts[0].threshold,2);assert.equal(alerts[0].ratio,0.5);assert.equal(alerts[0].used,2);assert.equal(alerts[0].limit,4);
 await f.proxy();assert.equal(alerts.length,1);
 const usage=await (await f.get('/api/usage',{headers:{authorization:'Bearer admin-test'}})).json();
 assert.equal(usage.dayRequests,3);assert.equal(usage.alerts.length,1);assert.equal(usage.thresholds.day.warning,2);assert.equal(usage.thresholds.day.critical,4);assert.equal(usage.thresholds.perMinute.warning,144);
 await f.proxy();assert.equal(alerts.length,2);assert.equal(alerts[1].level,'critical');assert.equal((await f.proxy()).status,429);
});
test('quota alert state recovers after the UTC day rolls over',async t=>{
 let time=Date.UTC(2026,8,28,23,59,50);const alerts=[];
 const f=await fixture(t,{now:()=>time,dailyLimit:1,dailyWarning:1,dailyCritical:1,onAlert:a=>alerts.push(a)});
 await f.proxy();assert.equal(alerts.length,1);assert.equal(alerts[0].level,'critical');assert.equal(alerts[0].day,'2026-09-28');
 time+=70000;assert.equal((await f.proxy()).status,200);
 // Day-scope alerts re-arm on UTC rollover; stale minute-scope entries are unrelated to the day window.
 const days=()=>alerts.filter(a=>a.scope==='day');
 assert.equal(days().length,2);assert.equal(days()[1].day,'2026-09-29');
 const usage=await (await f.get('/api/usage',{headers:{authorization:'Bearer admin-test'}})).json();
 assert.equal(usage.day,'2026-09-29');assert.ok(usage.dayRequests>=1);
 const dayAlerts=usage.alerts.filter(a=>a.scope==='day');assert.ok(dayAlerts.length>=1);assert.equal(dayAlerts[dayAlerts.length-1].day,'2026-09-29');
});
test('assistant: configured provider answers route Q&A without leaking the key',async t=>{
 const calls=[];const f=await fixture(t,{llmApiKey:'llm-secret',fetchImpl:async(url,opts)=>{calls.push({url:new URL(url),opts});return new Response(JSON.stringify({choices:[{message:{content:'结论：约 12 公里，爬升 800 米。'}}],usage:{total_tokens:42}}),{headers:{'content-type':'application/json'}});}});
 const resp=await f.get('/api/assistant',{method:'POST',headers:{'content-type':'application/json',origin:'https://app.example'},body:JSON.stringify({question:'这条路线多长？',route:{name:'白云山',distance:12,ascent:800,waypoints:['起点','顶']}})});
 assert.equal(resp.status,200);const data=await resp.json();assert.equal(data.answer,'结论：约 12 公里，爬升 800 米。');assert.equal(data.model,'deepseek-chat');
 assert.equal(calls[0].url.hostname,'api.deepseek.com');assert.equal(calls[0].opts.headers.Authorization,'Bearer llm-secret');
 const sent=JSON.parse(calls[0].opts.body);assert.ok(sent.messages[1].content.includes('白云山'));assert.ok(!sent.messages[1].content.includes('server-secret'));
 const usage=await (await f.get('/api/usage',{headers:{authorization:'Bearer admin-test'}})).json();assert.equal(usage.assistantRequests,1);
});
test('assistant: missing key, invalid question, disallowed origin, and rate limit are explicit',async t=>{
 const f=await fixture(t,{llmApiKey:'',fetchImpl:async()=>new Response(JSON.stringify({choices:[{message:{content:'x'}}]}),{headers:{'content-type':'application/json'}})});
 const origin={origin:'https://app.example'};
 assert.equal((await f.get('/api/assistant',{method:'POST',headers:{'content-type':'application/json',...origin},body:'{}'})).status,503);
 const g=await fixture(t,{llmApiKey:'k',fetchImpl:async()=>new Response(JSON.stringify({choices:[{message:{content:'x'}}]}),{headers:{'content-type':'application/json'}})});
 assert.equal((await g.get('/api/assistant',{method:'POST',headers:{'content-type':'application/json',...origin},body:JSON.stringify({question:''})})).status,400);
 assert.equal((await g.get('/api/assistant',{method:'POST',headers:{'content-type':'application/json',origin:'https://evil.example'},body:JSON.stringify({question:'hi'})})).status,403);
 const h=await fixture(t,{perMinute:1,llmApiKey:'k',fetchImpl:async()=>new Response(JSON.stringify({choices:[{message:{content:'x'}}]}),{headers:{'content-type':'application/json'}})});
 const ok=await h.get('/api/assistant',{method:'POST',headers:{'content-type':'application/json',...origin},body:JSON.stringify({question:'hi'})});
 assert.equal(ok.status,200);
 assert.equal((await h.get('/api/assistant',{method:'POST',headers:{'content-type':'application/json',...origin},body:JSON.stringify({question:'hi'})})).status,429);
});
