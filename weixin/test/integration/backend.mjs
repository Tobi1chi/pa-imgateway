import http from 'node:http';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
export const enc=(b,k)=>{const c=createCipheriv('aes-128-ecb',k,null);return Buffer.concat([c.update(b),c.final()]);};
export const dec=(b,k)=>{const c=createDecipheriv('aes-128-ecb',k,null);return Buffer.concat([c.update(b),c.final()]);};
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export async function until(f,ms=6000,label='cond'){const t=Date.now();for(;;){const v=await f();if(v)return v;if(Date.now()-t>ms)throw new Error('timeout waiting '+label);await sleep(15);}}
export class Backend{
  constructor(){this.reqs=[];this.batches=[];this.sendQ=[];this.cdn=new Map();this.uploads=[];this.sent=[];this.qr=[];this.status=[];this.auth=[];this.mid=7526859503486546440n;this.waiters=[];this.hang=200;this.pollErr=[];this.uploadStatus=[];}
  async start(){this.srv=http.createServer((q,s)=>this.h(q,s).catch(e=>{try{s.writeHead(500);s.end(String(e))}catch{}}));await new Promise(r=>this.srv.listen(0,'127.0.0.1',r));this.url='http://127.0.0.1:'+this.srv.address().port;return this;}
  async stop(){this.srv.closeAllConnections();await new Promise(r=>this.srv.close(r));}
  // a batch: {msgs, buf}
  push(buf,...msgs){this.batches.push({buf,msgs});this.waiters.splice(0).forEach(f=>f());}
  of(p){return this.reqs.filter(r=>r.path.includes(p));}
  async h(q,s){
    const chunks=[];for await(const c of q)chunks.push(c);const raw=Buffer.concat(chunks);
    const u=new URL(q.url,this.url);let body;try{body=JSON.parse(raw.toString())}catch{}
    const r={method:q.method,path:u.pathname,q:Object.fromEntries(u.searchParams),headers:q.headers,body,raw,t:Date.now()};this.reqs.push(r);
    const json=(o,c=200)=>{s.writeHead(c,{'content-type':'application/json'});s.end(typeof o==='string'?o:JSON.stringify(o));};
    const p=u.pathname;
    if(p.endsWith('/botrealnameverifycgi')){
      if(r.q.step==='get_auth_url')return json(this.authUrl?this.authUrl():{bot_spam_ticket:'0123456789abcdef0123456789abcdef',auth_url:'liteapp://auth',expire_time:Math.floor(Date.now()/1000)+600});
      const st=this.auth.length>1?this.auth.shift():this.auth[0];return json({data:{auth_status:st}});
    }
    if(p==='/ilink/bot/get_bot_qrcode'){const n=this.qr.length+1;this.qr.push(r);return json({qrcode:'QRVALUE'+n,qrcode_img_content:'https://liteapp.weixin.qq.com/q/IMG'+n});}
    if(p==='/ilink/bot/get_qrcode_status'){const x=this.status.length>1?this.status.shift():this.status[0];const v=typeof x==='function'?x(r):x;if(v===undefined||v==='DROP'){return q.socket.destroy();}return json(v);}
    if(p==='/ilink/bot/getupdates'){
      if(this.pollErr.length){const e=this.pollErr.shift();if(e==='DROP')return q.socket.destroy();if(e.http)return json({},e.http);return json(e);}
      const i=this.batches.findIndex(b=>b.from===undefined&&!b.done);
      let cur=body.get_updates_buf??'';
      // cursor semantic: return first batch after the one whose buf === cur
      const pick=()=>{const k=this.batches.findIndex(b=>b.buf===cur);return this.batches[k+1];};
      let b=pick();
      if(!b){await new Promise(r=>{const t=setTimeout(r,this.hang);this.waiters.push(()=>{clearTimeout(t);r();});q.on('close',r);});b=pick();}
      const pre=`{"ret":0,"longpolling_timeout_ms":2000,`;
      if(!b)return json(pre+`"msgs":[],"get_updates_buf":""}`);
      return json(pre+`"msgs":[${b.msgs.map(m=>typeof m==='string'?m:JSON.stringify(m)).join(',')}],"get_updates_buf":${JSON.stringify(b.buf)}}`);
    }
    if(p==='/ilink/bot/sendmessage'){
      const x=this.sendQ.length?this.sendQ.shift():undefined;
      if(x==='DROP')return q.socket.destroy();
      if(x==='HANG')return;
      if(x&&x.delay)await sleep(x.delay);
      if(x&&x.http)return (s.writeHead(x.http,x.headers||{}),s.end(x.text??'{}'));
      if(x&&x.body!==undefined){if(x.record)this.sent.push(body.msg);return json(x.body);}
      this.mid+=1n;this.sent.push(body.msg);
      return json(`{"message_id":${this.mid}}`);
    }
    if(p==='/ilink/bot/getuploadurl'){if(this.upResp)return json(this.upResp);return json(this.fullUrl?{upload_full_url:this.url+'/full/upload?k='+body.filekey}:{upload_param:'UP+/='+body.filekey});}
    if(p.endsWith('/upload')){
      const st=this.uploadStatus.shift();if(st){s.writeHead(st===200?200:st);return s.end();}
      const k='DL+/'+this.uploads.length;this.uploads.push({r,raw});this.cdn.set(k,raw);s.writeHead(200,{'x-encrypted-param':k});return s.end();}
    if(p.endsWith('/download')){const b=this.cdn.get(r.q.encrypted_query_param);if(!b){s.writeHead(404);return s.end();}s.writeHead(200);return s.end(b);}
    if(p==='/ilink/bot/getconfig')return json({ret:0,typing_ticket:'TICKET=='});
    if(p==='/ilink/bot/sendtyping')return this.typingFail?json({},500):json({ret:0});
    if(p.includes('/msg/notify'))return this.notifyFail?json({},500):json({ret:0});
    s.writeHead(404);s.end();
  }
}
export const U='owner@im.wechat',BOT='bot1@im.bot',TOK='SECRET-bot-token-xyz';
let seq=1;
export const mkMsg=(id,items,x={})=>{const {mid,...rest}=x;const base={from_user_id:U,to_user_id:BOT,create_time_ms:1790000000000+seq++,message_type:1,message_state:2,context_token:'CTX-'+id,item_list:typeof items==='string'?[{type:1,text_item:{text:items}}]:items,...rest};return JSON.stringify(base).replace(/^\{/,`{"message_id":${id},`);};
export function cfg(b,o={}){return {apiBaseUrl:b.url,cdnBaseUrl:b.url+'/c2c',acctBaseUrl:b.url,trustedHosts:['127.0.0.1'],reconnectBaseMs:30,reconnectMaxMs:120,accountPollMs:50,partIntervalMs:0,requestTimeoutMs:1500,...o};}
export class Sink{constructor(){this.msgs=[];this.acts=[];this.states=[];this.order=[];}
  async message(m){if(this.onMsg)await this.onMsg(m);this.msgs.push(m);this.order.push(m.id);}
  async action(a){if(this.onAct)await this.onAct(a);this.acts.push(a);}
  state(s){this.states.push(s);} get last(){return this.states.at(-1);} }
