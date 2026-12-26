// An already refused, sustained stream need not allocate one seen row per
// message. Only complete Telegram seconds within a durable decision qualify.
// Never infer authorization, suppress a callback or drop an album continuation.
export function covers(range,x,now) {
  return range && x.type==="private" && !x.pausedReject &&
    (!x.group || (range.groups && !range.keep?.includes(x.group))) &&
    (!x.start || range.kind!=="full") && x.sent>=range.from && x.sent<range.end && x.sent*1000<=now;
}

export function rememberWait(db,u,v,x,kind,until,now) {
  if(!u || !x.sent || (x.group && kind==="window") || v.until>now || x.sent*1000>now || x.sent*1000<now-5000) return;
  const streak=v.refused;
  // First retain normal per-message outcomes and the full 8-in-10s
  // strike check. Coalescing itself never changes a quota or adds a strike.
  if(!streak || streak.kind!==kind || now-streak.at>=120000)
    v.refused={kind,at:now,n:1};
  else if(streak.n<8) streak.n++;
  if(v.refused.n<8 || now-v.refused.at<10000) return;
  const from=Math.ceil(now/1000),end=Math.floor(until/1000);
  if(end<=from+1) return;
  const history=(u.refusals||[]).filter(r=>r.end*1000>now-86400000);
  if(history.length>=192 || history.at(-1)?.end>from) return;
  const range={from,end,kind};
  if(kind==="window") range.trusted=u.verified==="trusted" && !u.blockedUntil;
  // Only a closed gate applies to new albums. The rolling bucket never
  // decides a continuation, and already buffered groups need item accounting.
  if(kind==="closed" || kind==="blocked" || kind==="full") {
    range.groups=true;
    if(kind==="full" && u.pending.some(p=>p.group))
      range.keep=[...new Set(u.pending.map(p=>p.group).filter(Boolean))];
  }
  history.push(range);
  u.refusals=history;
  delete v.refused;
  db.save(u);
  return range;
}

// A successful state change terminates a revocable decision, including
// after restart. Preserve the covered seconds so a replay cannot slip through.
export function shortenWait(u,now,reset=false) {
  const r=u.refusals?.at(-1);
  if(!r || r.end*1000<=now) return;
  if(reset || u.ban || (r.kind==="closed" && !u.closed) ||
      (r.kind==="blocked" && !(u.blockedUntil>now)) ||
      (r.kind==="full" && u.pending.length<((u.verified==="trusted" || u.verified>now)?10:5)) ||
      (r.kind==="window" && (u.closed || u.blockedUntil>now || (!r.trusted && u.verified==="trusted")))) {
    r.end=Math.min(r.end,Math.ceil(now/1000));
    if(now%1000) r.changed=true;
  }
}

// Store only transitions, never message contents. Telegram's seconds make
// both partial boundary seconds ambiguous. Overflow fails closed for old IDs.
export function setClosed(u,closed,now) {
  if(closed) {
    u.closedAt??=u.closed ? now-86400000 : now;
  } else if(u.closed) {
    const from=Math.floor((u.closedAt??now-86400000)/1000), end=Math.ceil(now/1000);
    const ranges=(u.closeRanges||[]).filter(r=>r[1]*1000>now-86400000);
    if(from<end) {
      const last=ranges.at(-1);
      if(last && last[1]>=from) {
        last[0]=Math.min(last[0],from);
        last[1]=Math.max(last[1],end);
      }
      else ranges.push([from,end]);
    }
    if(ranges.length>128) u.closeCutoff=ranges.shift()[1];
    u.closeRanges=ranges;
    delete u.closedAt;
  }
  u.closed=closed;
}

export function duringClosure(u,sent) {
  if(!sent || !u || u.closed) return false;
  if(sent<u.closeCutoff) return true;
  const ranges=u.closeRanges;
  return sent<ranges?.at(-1)?.[1] && ranges.findLast(([a,b])=>a<=sent && sent<b);
}

// Only called after deduplication and a definitive historical refusal.
// Never use this counter to decide whether a message can be delivered.
// The first 32 distinct updates retain exact IDs. Later ones in the same
// interval need no extra seen row or task mutation, even after a restart.
export function historyNotice(db,x,reason,from,end) {
  if(!(from>0 && x.sent>=from && x.sent<end && end*1000<=db.now())) return;
  const key="history:"+db.seenPrefix+x.uid+":"+reason+":"+from+":"+end;
  const n=db.run("SELECT value FROM rates WHERE id=?",key)?.value||0;
  if(n>=32) return "held";
  db.run("INSERT INTO rates VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
    key,n+1,db.now());
  if(n===31) return "last";
}
