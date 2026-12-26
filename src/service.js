export const control = x => x.type==="admin" && ["/pause","/resume","/status"].includes(x.cmd);
// Only these commands can draw from the common reserve. Never grant it to
// replies, trust changes, unbans or topic reopens.
export const protectedCommand = x => x.type==="diagnose" || x.type==="admin" &&
  (control(x) || ["/shutdown","/migrate","/ban","/close","/usage","/cleanup","/recover"].includes(x.cmd));
export const paused = (state,now) => state.until===-1 || state.until>now;

export function business(x) {
  if(x.type==="admin") return !x.cmd && !x.event;
  if(x.type==="notice") return x.chat>0;
  return !["remove","topic","receipt","staffResult"].includes(x.type);
}

// The last accepted command wins even when an older role check or reply retries.
export function changeService(db,x,now) {
  const old=db.service;
  if(x.cmd==="/status" || x.mid<=(old.mid||0)) return old;
  const next={...old,mid:x.mid};
  if(x.cmd==="/pause") {
    if(!paused(old,now) || !old.pausedAt) {
      next.pausedAt=now;
      delete next.staffWarned;
    }
    next.epoch=(old.epoch||0)+1;
    next.until=x.minutes ? Math.ceil(now/1000)*1000+x.minutes*60000 : -1;
  } else if(paused(old,now)) next.until=now;
  db.tx(m=>{ m.service=next; });
  db.serviceCache=next;
  return next;
}

export function report(state,now) {
  if(!paused(state,now)) return "机器人服务已开启。发送 /pause 可暂停。";
  if(state.until===-1) return "机器人已暂停服务（无限期）。发送 /resume 恢复。";
  const end=new Date(state.until+8*3600000).toISOString().slice(0,19).replace("T"," ");
  const seconds=Math.floor((state.until-now)/1000);
  return "机器人已暂停服务，剩余约 "+Math.max(1,Math.ceil(seconds/60))+
    " 分钟。北京时间 "+end+" 自动恢复，发送 /resume 可提前恢复。";
}
