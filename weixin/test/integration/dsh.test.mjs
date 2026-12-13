import test from 'node:test';import assert from 'node:assert/strict';import {spawn} from 'node:child_process';import {once} from 'node:events';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,symlinkSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
import {Backend,cfg,mkMsg,until,sleep,U,BOT,TOK} from './backend.mjs';
const dsh=process.env.DSH_BIN,WX=process.env.WX_DIR??join(import.meta.dirname,'../..');
async function boot(t,{bus=true,account=true,delay=0}={}){
 const b=await new Backend().start();const dir=mkdtempSync(join(tmpdir(),'wx-dsh-'));const home=join(dir,'home'),prof=join(home,'profiles','wx');mkdirSync(join(prof,'node_modules','@pa-imgateway'),{recursive:true});symlinkSync(resolve(WX),join(prof,'node_modules','@pa-imgateway','weixin'),'dir');
 writeFileSync(join(prof,'package.json'),JSON.stringify({private:true,type:'module',dsh:{profile:{bundles:[...(process.env.DSH_BASE?['@deepseek-ai/dsh-base']:[]),'@pa-imgateway/weixin']}}}));
 if(bus)writeFileSync(join(prof,'cordis.patch.yml'),`- insert:\n    - id: fake-channels\n      name: ${JSON.stringify(join(import.meta.dirname,'fake-bus.mjs'))}\n`);
 const wd=join(dir,'data','pa-imgateway','weixin');mkdirSync(wd,{recursive:true,mode:0o700});writeFileSync(join(wd,'config.json'),JSON.stringify(cfg(b)),{mode:0o600});
 const login=()=>writeFileSync(join(wd,'account.json'),JSON.stringify({version:1,botToken:TOK,ilinkBotId:BOT,baseUrl:b.url,ilinkUserId:U,savedAt:new Date().toISOString()}),{mode:0o600});if(account)login();
 const ev=join(dir,'ev.jsonl');let out='';let p;
 const run=()=>{p=spawn(process.execPath,[dsh,'--profile','wx'],{cwd:dir,env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir,DSH_HOME:home,PA_DATA_DIR:join(dir,'data'),WX_EVENTS:ev,BUS_DELAY:String(delay),DSH_TELEMETRY_DISABLED:'1'},stdio:['ignore','pipe','pipe']});p.stdout.on('data',d=>out+=d);p.stderr.on('data',d=>out+=d);};run();
 t.after(async()=>{if(p.exitCode===null)p.kill('SIGKILL');await b.stop();});
 const events=()=>existsSync(ev)?readFileSync(ev,'utf8').split('\n').filter(Boolean).map(x=>JSON.parse(x)):[];
 return{b,login,events,out:()=>out,run,alive:()=>p.exitCode===null,pid:()=>p.pid,kill:async s=>{const e=once(p,'exit');p.kill(s);return (await e)[0];},see:async(k,f=()=>true)=>{try{return (await until(()=>events().find(e=>e.kind===k&&f(e.detail)),15000,k)).detail}catch(e){throw new Error(e.message+'\n'+JSON.stringify(events())+'\n'+out.slice(-3000))}}};
}
test('S1 真 DSH 加载插件：注册、连上、收、正在输入、发、数字选项、SIGTERM 收尾',async t=>{const r=await boot(t);const g=await r.see('registered');assert.equal(g.id,'weixin');assert.equal(g.caps.buttons,false);await r.see('state',s=>s.status==='connected');
 r.b.push('c1',mkMsg('1','你好'));const m=await r.see('message');assert.equal(m.id,`weixin:${BOT}:1`);const rep=await r.see('reply');assert.equal(rep.ok,true,JSON.stringify(rep));assert.equal(r.b.sent[0].item_list[0].text_item.text,'收到 **你好**');assert.ok(r.b.of('sendtyping').some(x=>x.body.status===1));
 r.b.push('c2',mkMsg('2','按钮'));await r.see('message',m=>m.text==='按钮');await until(()=>r.b.sent.length===2);r.b.push('c3',mkMsg('3','2'));assert.equal((await r.see('action')).buttonId,'k1.no');
 const code=await r.kill('SIGTERM');assert.equal(code,0,r.out());await r.see('unregistered');assert.equal(r.b.of('notifystop').length,1);assert.ok(!r.out().includes(TOK));});
test('S2 没有网关：不崩、不联网',async t=>{const r=await boot(t,{bus:false});await sleep(4000);assert.equal(r.b.reqs.length,0);assert.ok(!/TypeError|unhandled/i.test(r.out()),r.out());if(r.alive())await r.kill('SIGTERM');});
test('S3 网关后出现也能注册',async t=>{const r=await boot(t,{delay:1500});await r.see('registered');await r.see('state',s=>s.status==='connected');await r.kill('SIGTERM');});
test('S4 没登录：needs-login，登录后不重启自动连上；kill -9 重启续收',async t=>{const r=await boot(t,{account:false});assert.match((await r.see('state',s=>s.status==='needs-login')).detail,/pa-weixin login/);r.login();await r.see('state',s=>s.status==='connected');r.b.push('c1',mkMsg('7','一'));await r.see('message',m=>m.text==='一');await until(()=>r.b.sent.length===1);await until(()=>r.b.of('getupdates').some(q=>q.body.get_updates_buf==='c1'));await r.kill('SIGKILL');r.b.push('c2',mkMsg('8','二'));r.run();await r.see('message',m=>m.text==='二');await until(()=>r.b.sent.length===2);assert.equal(r.events().filter(e=>e.kind==='message'&&e.detail.text==='一').length,1);assert.equal(r.b.sent[1].context_token,'CTX-8');assert.equal(await r.kill('SIGTERM'),0);});
