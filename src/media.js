import {compressed} from "./rate.js";

// Only private inbound attachments use this budget. Never retain a file identifier.
export const BAN_HINT_MS=3000;
export const MEDIA=Object.freeze({
  daily:800,personal:100,minute:30,groups:3,unverifiedGap:10000,window:3000,idle:1500,hard:6000,items:10,
  pending:3,strikes:3,period:30000,mute:900000
});
export const isMedia=x=>x.type==="private" && !!(x.media || x.group);
export const blockKey=(x,scope)=>scope==="all" ? "media" :
  scope==="user" ? "media:"+x.uid : scope==="group" ?
    "album:"+x.uid+":"+x.group : "item:"+x.uid+":"+x.mid;

// Negative entries only. Eviction and cold starts fall back to SQL.
export function cacheBlock(map,key,until) {
  if(map.size>=512 && !map.has(key)) map.delete(map.keys().next().value);
  map.set(key,until);
}
const albumScopes=["all","user","group"], singleScopes=["all","user","item"];
export function mediaBlock(map,x,now) {
  if(!map.size || !isMedia(x)) return;
  for(const scope of x.group?albumScopes:singleScopes) {
    const key=blockKey(x,scope), until=map.get(key);
    if(until>now) return {scope,ms:until-now};
    if(until!==undefined) map.delete(key);
  }
}

// Reuse the per-user flood record. The rolling windows survive restarts and UTC rollover.
export function admitMedia(v,m,x,now,eligible,onBlock,verified) {
  const a=v.media??={items:[],groups:[],hits:[]};
  if(a.day!==m.day) { a.day=m.day; a.count=0; }
  if(a.count>=MEDIA.personal) { onBlock("user"); return null; }
  while(a.items.length && a.items[0]<=now-60000) a.items.shift();
  while(a.groups.length && a.groups[0][1]<=now-60000) a.groups.shift();
  while(a.hits.length && a.hits[0][2]<=now-MEDIA.period) a.hits.shift();
  const hit=a.hits.find(h=>h[0]===x.mid || h[1]===x.update || (x.group && h[3]===x.group));
  if(hit) {
    if(x.group && hit[3]===x.group) onBlock("group",hit[2]+MEDIA.period-now);
    else if(!x.group && hit[0]===x.mid) onBlock("item",hit[2]+MEDIA.period-now);
    return null;
  }
  const group=x.group && a.groups.find(g=>g[0]===x.group);
  // A late item still belongs to the original rolling group. A closed batch
  // can be followed by another delivery, but never renews the per-group cap.
  const blocked=x.group && (group ? group[2]>=MEDIA.items :
    a.groups.length>=MEDIA.groups || (!verified && a.groups.length &&
      now-a.groups.at(-1)[1]<MEDIA.unverifiedGap));
  if(blocked || a.items.length>=MEDIA.minute) {
    if(group && !group[3]) {
      group[3]=1;
      m.mediaClipped=(m.mediaClipped||0)+1;
    }
    const why=!blocked ? "items" : group ? "oversize" : a.groups.length>=MEDIA.groups ? "groups" : "unverified";
    // A single oversize selection may have many trailing group identifiers.
    // Do not punish it repeatedly, or write a rate row per rejected item.
    if(x.group && !group && a.tailUntil>now) {
      onBlock("group",MEDIA.period,why);
      return "tail";
    }
    if(x.group) a.tailUntil=now+MEDIA.window;
    if(a.hits.length>=MEDIA.strikes) a.hits.shift();
    a.hits.push([x.mid,x.update,now,x.group||"",(x.sent||0)*1000]);
    if(a.hits.length>=MEDIA.strikes && !compressed(a.hits.map(h=>[h[2],h[4],h[0]]),MEDIA.period)) {
      v.mutedAt=now;
      v.until=now+MEDIA.mute;
      a.hits=[];
    } else {
      onBlock(x.group?"group":"item",MEDIA.period,why);
    }
    return false;
  }
  // An exhausted shared bucket is not a second media offence.
  if(!eligible) {
    if(!x.group) onBlock("item",MEDIA.period);
    return "rate";
  }
  let current=group;
  if(group) group[2]++;
  else if(x.group) {
    current=[x.group,now,1];
    a.groups.push(current);
    m.mediaGroups=(m.mediaGroups||0)+1;
  }
  a.items.push(now);
  a.count++;
  m.media=(m.media||0)+1;
  // Record the first instant the cap applies, even when subsequent items
  // are suppressed by a warm edge or only arrive after UTC midnight.
  if(a.count===MEDIA.personal) {
    v.mediaStoppedAt=now;
    v.mediaStop=(m.day+1)*86400000;
  }
  if(m.media===MEDIA.daily) {
    m.mediaStoppedAt=now;
    m.mediaStop=(m.day+1)*86400000;
  }
  // Telegram supplies no expected size. Flag a possible truncation once,
  // even if the edge will absorb every remaining item of this selection.
  if(current && current[2]<MEDIA.items && !current[3] &&
     (m.media>=MEDIA.daily || a.count>=MEDIA.personal)) {
    current[3]=1;
    m.mediaClipped=(m.mediaClipped||0)+1;
  }
  return true;
}
