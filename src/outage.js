import {alertKey,fresh,general,intro} from "./alerts.js";
const TIMEOUT=5000, DAY=86400000;
export const confirmation=(bot,x)=>[bot,x.update,x.type,x.uid,x.mid].join("/");

export function circuit() {
  return {generation:0,until:0,failures:0,delay:0,reason:"",leases:new Set(),
    faults:new Map(),actors:new Map(),uncertain:new Map(),checks:new Map()};
}

function remember(map,key,value) {
  if(map.size>=128 && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key,value);
}

function trip(c,now,ms,reason,shared=false) {
  c.generation++;
  c.until=now+ms;
  c.delay=ms;
  c.reason=reason;
  if(reason==="daily") c.stopDay=Math.floor(now/DAY);
  c.followUp=undefined;
  c.shared=shared;
  c.probing=false;
}

function failed(c,lease,x,r,overloaded) {
  const now=Date.now(), key=x.update;
  const hint=r?.headers?.get("X-TP-Limit");
  const retry=Number(r?.headers?.get("Retry-After"));
  const hinted=(r?.status===503 || r?.status===429) && Number.isSafeInteger(retry) && retry>0;
  if(hint==="local") {
    // A local budget refusal is not evidence of a shared outage. Keep
    // it out of the fault quorum and release a half-open probe immediately.
    x.edge.local=true;
    remember(c.local??=new Map(),key,now+1000);
    if(lease.probe && lease.generation===c.generation) {
      c.probing=false;
      c.until=now;
    }
    return;
  }
  if(!hinted && !overloaded && r?.status!==429) {
    x.edge.uncertain=true;
    remember(c.uncertain,key,now+120000);
  }
  if(lease.generation!==c.generation) return;
  if(!hinted && !overloaded && r?.status!==429 && !lease.probe) {
    // Retries of one failed update cannot close intake for other users.
    for(const [id,e] of c.faults) if(now-e.at>30000) c.faults.delete(id);
    const count=(c.faults.get(key)?.count||0)+1;
    remember(c.faults,key,{uid:x.uid,at:now,count,
      until:count<2?0:now+Math.min(30000,1000*2**Math.min(5,count-2))});
    c.failures=c.faults.size;
    if(c.failures<3) return;
    if(new Set([...c.faults.values()].map(e=>e.uid)).size===1) {
      if(!x.edge.control) remember(c.actors,x.uid,now+5000);
      return;
    }
  }
  if(hint==="refill" && c.reason!=="binding") {
    const ms=Number(r.headers.get("X-TP-Wait"));
    return trip(c,now,ms>0 && ms<=1000 ? ms : 1000,"refill");
  }
  const reason=c.reason==="binding" || hint==="binding" ? "binding" :
    hint==="daily" ? "daily" : "temporary";
  // Repeated confirmed daily stops need far fewer probes. Never extend
  // across the actual reset or beyond the delay reported by the singleton.
  const cap=reason==="daily" && c.reason==="daily" ? Math.min(900,Math.max(60,c.delay/500)) : 60;
  const delay=hinted ? Math.min(cap,retry)*1000 : Math.min(60000,Math.max(5000,c.delay*2));
  const mode=x.edge.permit;
  trip(c,now,delay,reason,mode==="private" || mode==="shared");
}

export function unavailable(c) {
  const seconds=Math.max(1,Math.min(c.reason==="daily"?900:60,Math.ceil((c.until-Date.now())/1000)));
  return new Response(null,{status:503,headers:{"Retry-After":String(seconds),"Cache-Control":"no-store"}});
}

// Admission and the occasional check for a lost ACK share the same cap.
// No timer-driven requests. Abandoned leases also expire after cancellation.
function enter(c,x,now) {
  const edge=x.edge;
  for(const lease of c.leases) {
    if(lease.expires>now) break;
    c.leases.delete(lease);
  }
  if(c.local?.get(x.update)>now) {edge.local=true;return;}
  if(c.leases.size>=16 || c.actors.get(x.uid)>now || c.faults.get(x.update)?.until>now) return;
  // A duplicate at the UTC rollover may consume the first probe. Give
  // another sender a single exclusive check, never an admission grant.
  const followUp=c.followUp && c.followUp.uid!==x.uid && c.followUp.update!==x.update;
  const probe=!!c.until && (c.until<=now || followUp);
  if(c.until>now && !probe) {
    if(c.probing || c.reason==="refill" || c.reason==="binding") return;
    if(!edge.control && c.uncertain.get(x.update)>now && !(c.checkAt>now)) {
      c.uncertain.delete(x.update);
      c.checkAt=now+5000;
      edge.inspect=true;
    } else if(c.shared && edge.user && !(c.checks.get(x.uid)>now)) {
      // Bounded exception for new senders. No normal admission on this path.
      const day=Math.floor(now/DAY);
      if(c.askDay!==day) {c.askDay=day;c.asks=0;c.times=[];}
      while(c.times.length && c.times[0]<=now-60000) c.times.shift();
      if(c.asks>=30 || c.times.length>=5 || c.times.at(-2)>now-1000) return;
      c.asks++;c.times.push(now);
      edge.noticeOnly=true;
    } else return;
  }
  if(probe) {
    c.followUp=undefined;
    c.generation++;
    c.probing=true;
    c.until=now+TIMEOUT+1000;
  }
  const lease={generation:c.generation,expires:now+TIMEOUT+1000,probe};
  c.leases.add(lease);
  return lease;
}

export async function admit(env,c,x) {
  const edge=x.edge??={};
  const lease=enter(c,x,Date.now());
  if(!lease) return;
  const controller=new AbortController();
  let timer;
  try {
    const stub=env.BOT.get(env.BOT.idFromName("singleton"));
    const deadline=new Promise(resolve=>{
      timer=setTimeout(()=>{resolve(null);controller.abort();},TIMEOUT);
    });
    const r=await Promise.race([stub.fetch("https://internal/accept",{method:"POST",
      body:JSON.stringify(x),redirect:"manual",signal:controller.signal}),deadline]);
    if(r?.status===200 && r.headers.get("X-TP-Ack")===confirmation(x.botId,x)) {
      c.uncertain.delete(x.update);
      c.faults.delete(x.update);
      if(lease.generation===c.generation && !edge.inspect && !edge.noticeOnly) {
        const busy=r.headers.get("X-TP-Limit");
        if(busy) trip(c,Date.now(),Math.min(60,Number(r.headers.get("Retry-After"))||1)*1000,busy,c.shared);
        else if(r.headers.get("X-TP-Ready")==="1") {
          c.until=c.failures=c.delay=0;
          c.reason="";
          c.shared=c.probing=false;
          c.faults.clear();
          const credits=r.headers.get("X-TP-Tickets");
          if(credits && !edge.control) {
            const [day,users,admin]=credits.split("/").map(Number);
            if(day===Math.floor(Date.now()/DAY) && users>=0 && users<=2 && (admin===0 || admin===2)) {
              const old=c.tickets?.day===day ? c.tickets : {};
              c.tickets={day,users:(old.users||0)+users,admin:admin || old.admin,owner:true};
            }
          }
        } else if(lease.probe) {
          // A policy denial or a duplicate is final for this update only.
          c.probing=false;
          const now=Date.now(),day=Math.floor(now/DAY);
          if(c.reason==="daily" && c.stopDay<day) {
            c.stopDay=day;
            c.followUp={uid:x.uid,update:x.update};
            c.delay=1000;
          }
          c.until=now+Math.min(60000,c.delay || 1000);
        }
      }
      return r;
    }
    r?.body?.cancel().catch(()=>{});
    if(r?.status===403) {
      if(c.generation===lease.generation) trip(c,Date.now(),5000,"binding");
      return new Response(null,{status:403});
    }
    edge.permit=r?.headers?.get("X-TP-Alert");
    if(edge.permit && edge.user) remember(c.checks,x.uid,Date.now()+300000);
    if(!edge.inspect && !edge.noticeOnly) failed(c,lease,x,r);
  } catch(e) {
    if(!edge.inspect && !edge.noticeOnly) failed(c,lease,x,null,e?.overloaded===true);
  } finally {
    clearTimeout(timer);
    c.leases.delete(lease);
  }
}

export function plan(ctx,c,x,now,control) {
  const enabled=!!ctx?.waitUntil && !control;
  const edge={control,enabled};
  if(!enabled) return edge;
  const day=Math.floor(now/DAY);
  if(c.tickets?.day!==day) c.tickets={day,users:0,admin:0};
  if(!c.tickets.users && !(c.reserveAt>now) && !c.until) {
    edge.reserve=true;
    edge.owner=c.tickets.owner && c.tickets.day;
    c.reserveAt=now+60000;
  }
  edge.user=!!(fresh(x,now) && !(c.quiet>now) && !(c.users?.get(x.uid)>now) &&
    !(c.seen?.get(x.update)>now) && !(c.seen?.get(alertKey(x))>now));
  return edge;
}

// No credit, no external call. A cold Worker with an unreachable DO can
// still protect intake and return a retryable response.
export function warn(ctx,env,c,x,send) {
  const now=Date.now(),edge=x.edge,kind=c.reason;
  if(!edge.enabled || edge.local || kind==="binding" || kind==="refill" || c.probing ||
     c.quiet>now || c.tickets?.day!==Math.floor(now/DAY)) return;
  const offline=!c.shared && !edge.inspect && !edge.noticeOnly &&
    (kind==="temporary" || edge.permit==="offline" || edge.uncertain);
  const tickets=c.tickets;
  if(offline && kind && tickets.admin) {
    const permits=tickets.admin;
    tickets.admin=0;
    dispatch(general(env,kind),permits);
  }
  if(!edge.user || !(edge.permit==="private" || (offline && c.tickets.users>0))) return;
  const key=alertKey(x);
  c.users??=new Map();c.seen??=new Map();
  if(c.users.get(x.uid)>now || c.seen.get(x.update)>now || c.seen.get(key)>now) return;
  if(edge.permit!=="private") c.tickets.users--;
  remember(c.users,x.uid,now+300000);
  remember(c.seen,x.update,now+DAY);
  remember(c.seen,key,now+DAY);
  const text=intro(kind)+(x.group?"本相册部分消息的接收结果尚未确认。":"本条消息的接收结果尚未确认。")+
    "Telegram 可能重试，请暂勿重复发送。恢复后请先核对，再补发缺少的内容。";
  dispatch({chat_id:x.uid,disable_notification:true,protect_content:true,
    reply_parameters:{message_id:x.mid,allow_sending_without_reply:false},text});

  function dispatch(body,adminPermits=0) {
    const task=send(env,"sendMessage",body).then(r=>{
      if(r.retry && adminPermits>1 && c.tickets===tickets) tickets.admin=adminPermits-1;
      const delay=r.retry || (r.issue==="E110" || r.blocked ? 3600 : r.unknown ? 60 : 0);
      if(delay) c.quiet=Math.max(c.quiet||0,Date.now()+delay*1000);
    }).catch(()=>{c.quiet=Math.max(c.quiet||0,Date.now()+60000);});
    try { ctx.waitUntil(task); } catch { /* response must remain retryable */ }
  }
}
