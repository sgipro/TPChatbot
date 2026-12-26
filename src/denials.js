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
        if(u.closedCount) last[2]=Math.min(32,(last[2]||0)+u.closedCount);
      }
      else ranges.push(u.closedCount ? [from,end,u.closedCount] : [from,end]);
    }
    if(ranges.length>128) u.closeCutoff=ranges.shift()[1];
    u.closeRanges=ranges;
    delete u.closedAt;
    delete u.closedCount;
  }
  u.closed=closed;
}

export function duringClosure(u,sent) {
  if(!sent || !u) return false;
  if(sent<u.closeCutoff) return true;
  const ranges=u.closeRanges;
  return sent<ranges?.at(-1)?.[1] && ranges.findLast(([a,b])=>a<=sent && sent<b);
}

// Maintain the legacy cutoff for ambiguous seconds. The archive is
// evidence of a specific past restriction, never permission to forward.
export function endRestriction(u,from,end,kind,now) {
  if(!(end>0)) return;
  const latest=end>=(u.rejectBefore||0);
  const prior=latest ? [u.restrictedAt,u.rejectBefore,u.restrictionKind] : [from,end,kind];
  if(prior[0]>0 && prior[1]>prior[0] && prior[1]>now-86400000) {
    const history=(u.restrictions||[]).filter(r=>r[1]>now-86400000);
    if(!history.some(r=>r[0]===prior[0] && r[1]===prior[1] && r[2]===prior[2])) history.push(prior);
    u.restrictions=history.slice(-64);
  }
  if(latest) {
    u.rejectBefore=end;
    u.restrictedAt=from;
    u.restrictionKind=kind;
  }
}

export function restrictionAt(u,sent,now) {
  if(!u || !sent) return;
  const cooldown=u.cooldown<=now ? u.cooldown||0 : 0;
  const end=Math.max(u.rejectBefore||0,cooldown);
  const at=sent*1000;
  if(at>=end) return;
  const next=at+1000;
  if(u.restrictedAt>0 && at>u.restrictedAt && next<=u.rejectBefore)
    return [u.restrictedAt,u.rejectBefore,u.restrictionKind];
  if(u.cooledAt>0 && at>u.cooledAt && next<=cooldown)
    return [u.cooledAt,cooldown,"cooldown"];
  // Preserve the start second and a partial recovery second, even after
  // another cycle. A cutoff alone says nothing about the sender's status.
  const overlaps=(a,b)=>(a>=at && a<next) || (b>at && b<next);
  let boundary=overlaps(u.restrictedAt,u.rejectBefore) || (cooldown && overlaps(u.cooledAt,cooldown));
  // Use the earliest applicable cutoff so a newer ban cannot erase
  // evidence that a refusal already applied before a subsequent pause.
  let cutoff=end;
  if(u.rejectBefore>=next)cutoff=Math.min(cutoff,u.rejectBefore);
  if(cooldown>=next)cutoff=Math.min(cutoff,cooldown);
  const archive=u.restrictions;
  for(let i=(archive?.length||0)-1;i>=0;i--) {
    const [a,b]=archive[i];
    if(at>a && next<=b)return archive[i];
    if(overlaps(a,b))boundary=true;
    if(b>=next && b<cutoff)cutoff=b;
  }
  return boundary || end>now ? "boundary" : {cutoff};
}

// Only an entire Telegram second before a recorded, completed limit
// qualifies for the original-send-day budget. No inference for legacy
// records without a start, or either partial transition second.
export function beforeLimit(sent,start,end,now) {
  return sent>0 && Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
    sent+1000<=start && start<end && end<=now;
}

// Within the existing admission budget, reserve headroom for live traffic.
// Charge actual intake writes plus config and a margin for each new receipt.
// Only final rejections after the identity and transition checks qualify.
// For a pre-cutoff message the decision covers just its own complete second.
const HISTORY_COST=12800, LIVE_HEADROOM=4096;
function room(m,ceiling) {
  return (m.historyCost||0)+64<=HISTORY_COST && m.write<ceiling-LIVE_HEADROOM;
}

// Only closedAt proves an interval that survives a later reopen. A full
// buffer, a topic under review and a pre-close send require exact identity.
// Keep album markers atomic with the item, even for older continuations.
// Exclude both the send second and the possible reopen boundary.
function closedHistory(u,x,now) {
  return u?.closed && !x.group && u.closedAt>0 && x.sent*1000>u.closedAt &&
    (x.sent+2)*1000<=now;
}

export function closedQuiet(u,x,m,now) {
  return (x.sent<m.historyThrough || (u?.closedCount>=32 && x.sent*1000<now-5000)) &&
    closedHistory(u,x,now);
}

export function gateNotice(db,u,x,kind,now,ceiling) {
  const m=db.meter;
  if(kind==="closed" && closedHistory(u,x,now)) {
    if(closedQuiet(u,x,m,now)) return "held";
    if(!room(m,ceiling)) return stopHistory(m);
    if(x.sent*1000>=now-5000) return {before:m.write};
    // The end is still moving. Store the count alongside the transition,
    // independent of rates GC, then carry it into the archive on reopen.
    const before=m.write;
    u.closedCount=(u.closedCount||0)+1;
    db.save(u);
    return {before,last:u.closedCount===32};
  }
  return room(m,ceiling) ? {before:m.write} : "retry";
}

function stopHistory(m) {
  // Persist the cutoff once, including across cold UTC rollover retries.
  m.historyThrough=(m.day+1)*86400;
  return "stop";
}

export function historyNotice(db,x,reason,from,end,ceiling,initial=0) {
  if(!(from>0 && x.sent>=from && x.sent<end && end*1000<=db.now())) return;
  const m=db.meter;
  if(initial>=32 || x.sent<m.historyThrough) return "held";
  if(!room(m,ceiling)) return stopHistory(m);
  // A later ban must not reset a prior-message cap. Bucket by original
  // send day, not arrival day or a moving cutoff. Never use it for admission.
  const bucket=reason==="prior" ? Math.floor(x.sent/86400) : from+":"+end;
  const key="history:"+db.seenPrefix+x.uid+":"+reason+":"+bucket;
  const n=db.run("SELECT value FROM rates WHERE id=?",key)?.value||initial;
  if(n>=32) return "held";
  const before=m.write;
  db.run("INSERT INTO rates VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
    key,n+1,db.now());
  return {before,last:n===31};
}
