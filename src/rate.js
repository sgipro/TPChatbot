// A single indexed row per sender holds the bucket, rolling windows and
// strike history. All times except Telegram's "sent" are milliseconds.
const STEP=2000, BURST=3, BUFFER=15000;
const SPARE=(BURST-1)*STEP;
const PERIODS=[60000,300000,3600000];
const ORDINARY=[25,60,150], TRUSTED=[30,90,240];
export const MAX_MUTE=7200000;

// A delayed Telegram batch may reserve future tokens, never spend them
// immediately. Check the source cadence as well as the real release clock.
function delayed(line,x,now) {
  if(!line.length || !x.sent || x.sent*1000>now || x.sent*1000<now-86400000) return false;
  let full=0, last=0, late=false;
  const batch=[...line,{mid:x.mid,sent:x.sent,t:now}].sort((a,b)=>a.mid-b.mid);
  for(const slot of batch) {
    const at=slot.sent*1000;
    if(!at || at>now || at<now-86400000 || at<last || at<full-SPARE) return false;
    if(slot.t-at>=STEP) late=true;
    last=at;
    full=Math.max(at,full)+STEP;
  }
  return late;
}

export function nextLimit(v,now,trusted) {
  // fullAt is the instant at which the bucket will be full again.
  // Never round a partial token or move this clock on a rejected request.
  const release=(v.fullAt||0)-SPARE;
  const times=v.times??=[], caps=trusted?TRUSTED:ORDINARY;
  let until=now, window;
  for(let i=0;i<caps.length;i++) {
    if(times.length<caps[i]) continue;
    const expiry=(v.base||0)+times[times.length-caps[i]]+PERIODS[i];
    if(expiry>until) { until=expiry; window=PERIODS[i]; }
  }
  return {window,wait:Math.max(until,release)-now};
}

export function ratePlan(v,x,now,verified,trusted) {
  const {window,wait}=nextLimit(v,now,trusted);
  if(window) return {reason:"window",window,wait};
  // After a full refill there are no source dependencies on the last burst.
  // Keep any outstanding reservations and the independent rolling counters.
  const line=v.fullAt<=now && !(v.at>now) ? [] :
    (v.line||[]).filter(s=>s.at>now || s.t>now-BUFFER-STEP*BURST);
  if(wait && (x.group || !delayed(line,x,now))) return {reason:"tokens",wait};
  const hold=verified && !x.start && x.sent*1000<now-60000 && x.sent*1000>=now-86400000;
  const at=x.group ? now : Math.max(now+wait,v.at>now?v.at+1000:hold?now+400:now);
  if(at>now+BUFFER) return {reason:"backlog"};
  return {line,at};
}

export function chargeRate(v,x,now,plan) {
  v.fullAt=Math.max(now,v.fullAt||0)+STEP;
  const times=v.times??=[];
  // Millisecond offsets keep up to 240 admissions compact without
  // rounding at the minute, hour, or UTC day boundary.
  const cutoff=now-(v.base||0)-3600000;
  if(times.length && times[0]<=cutoff) {
    let n=1;
    while(n<times.length && times[n]<=cutoff) n++;
    times.splice(0,n);
  }
  if(!times.length) v.base=now;
  times.push(now-(v.base||0));
  delete v.left; delete v.sent; delete v.mid;
  const slot={mid:x.mid,sent:x.sent||0,t:now,at:plan.at};
  v.line=plan.line;
  v.line.push(slot);
  v.at=Math.max(v.at||0,plan.at);
  return slot;
}

// All denials still stand. At the penalty threshold (3, 5 or 8 samples),
// a compressed batch may explain fast arrivals. Require plausible Telegram
// dates in message-ID order, including when retries arrived out of order.
// Missing dates and pre-upgrade records cannot excuse a burst.
export function compressed(samples,period) {
  const ordered=samples.slice().sort((a,b)=>a[2]-b[2]);
  let last=0, mid=0;
  for(const [received,sent,id] of ordered) {
    if(!Number.isSafeInteger(sent) || sent<=0 || sent>received || sent<received-86400000 ||
       !Number.isSafeInteger(id) || id<=mid || sent<last) return false;
    last=sent;
    mid=id;
  }
  return last-ordered[0][1]>=period;
}

// Count a rapid flood separately when admission is already unavailable.
export function strike(v,x,now,unavailable) {
  if(unavailable) {
    const retries=v.retries=(v.retries||[]).filter(r=>r[0]>now-10000).slice(-7);
    retries.push([now,(x.sent||0)*1000,x.mid]);
    if(retries.length<8 || compressed(retries,10000)) return;
  } else {
    v.hits=v.hits.filter(h=>h[2]>now-10000).slice(-4);
    v.hits.push([x.mid,x.update,now,(x.sent||0)*1000]);
    if(v.hits.length<5 || compressed(v.hits.map(h=>[h[2],h[3],h[0]]),10000)) return;
  }
  const penalties=v.penalties=(v.penalties||[]).filter(t=>t>now-86400000).slice(-4);
  penalties.push(now);
  const recent=penalties.filter(t=>t>now-1800000).length;
  const duration=penalties.length>=5 ? MAX_MUTE : recent>=3 ? 1800000 : recent===2 ? 600000 : 60000;
  v.mutedAt=now;
  v.until=now+duration;
  v.hits=[];
  delete v.retries;
}
