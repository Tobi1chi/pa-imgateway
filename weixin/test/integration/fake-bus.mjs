import { appendFileSync } from 'node:fs';
export const name='fake-channels';
const log=(kind,detail)=>appendFileSync(process.env.WX_EVENTS,JSON.stringify({kind,detail})+'\n');
export function apply(ctx){
  const svc={register(a){log('registered',{id:a.id,caps:a.capabilities});
    a.start({async message(m){log('message',m);await a.typing?.(m.conversation);const r=await a.send({key:'r:'+m.id,conversation:m.conversation,text:'收到 **'+m.text+'**',...(m.text==='按钮'?{buttons:[{id:'k1.yes',label:'同意'},{id:'k1.no',label:'拒绝'}]}:{})});log('reply',r);},async action(x){log('action',x)},state(s){log('state',s)}}).catch(e=>log('start-error',String(e)));
    return ()=>{log('unregistered',a.id)};},unavailable(id,d){log('unavailable',{id,d});return()=>{}},status(){return[]}};
  const delay=Number(process.env.BUS_DELAY||0);
  if(delay)ctx.effect(()=>{const t=setTimeout(()=>ctx.provide('paImGateway',svc),delay);return()=>clearTimeout(t)});else ctx.provide('paImGateway',svc);
  log('bus-loaded');
}
