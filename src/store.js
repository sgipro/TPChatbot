import {chargeRate,ratePlan,strike} from "./rate.js";
import {beforeLimit,duringClosure,closedQuiet,gateNotice,historyNotice,restrictionAt,covers,rememberWait,shortenWait} from "./denials.js";
import {staffReport} from "./staff.js";
import {apiCeiling,rejection,outcome,closedText,pastClosed} from "./feedback.js";
import {failureCode,scopeIssue} from "./issues.js";
import {MEDIA,admitMedia,isMedia} from "./media.js";
import {protectedCommand,pauseAt} from "./service.js";
export const DAY = 86400000;
export const LIMITS = Object.freeze({
  reads:3000000,writes:78000,ingress:0.76,updates:2000,api:8000,bytes:256*1024*1024,queue:256,
  reserve:60,pauseNotices:300,pressure:230*1024*1024
});
function cap(value,maximum) {
  if(value===undefined) return maximum;
  if(!/^[1-9]\d*$/.test(value) || Number(value)>maximum) throw Error("invalid daily budget");
  return Number(value);
}
export function intakeLimit(m,size,limits=LIMITS) {
  if(m.write>=LIMITS.writes*LIMITS.ingress) return "SQL 写入";
  if(m.read>=LIMITS.reads*LIMITS.ingress) return "SQL 读取";
  if(m.received>=limits.updates) return "业务更新";
  if(m.api+(m.pending||0)>=apiCeiling(limits)) return "Telegram API";
  if(size>LIMITS.bytes) return "存储";
  if((m.pending||0)>=LIMITS.queue) return "队列";
  return "";
}
export class BudgetError extends Error {
  constructor(daily=false,delay=5000,reason="temporary") {
    super("budget"); this.daily=daily; this.delay=delay; this.reason=reason;
  }
}
export class ScopeError extends Error {}
export class QueueFull extends Error {}
export class InvalidUser extends Error {}
const encode = JSON.stringify;
const SKIP=Symbol("no maintenance due");

export class Store {
  constructor(ctx,env,now) {
    this.ctx=ctx;
    this.limits={updates:cap(env.DAILY_UPDATE_LIMIT,LIMITS.updates),api:cap(env.DAILY_API_LIMIT,LIMITS.api)};
    this.sql=ctx.storage.sql;
    this.now=now;
    this.outsideReads=0;
    this.operations=0;
    this.loaded=new WeakMap();
    this.waits=new Map();
    this.bans=new Map();
    this.cooldowns=new Map();
    this.rejects=0;
    this.scope=env.BOT_TOKEN.split(":")[0]+":"+env.SUPERGROUP_ID+":"+env.LEGACY_MODE;
    for (const ddl of [
      "CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY, scope TEXT, usage TEXT)",
      "CREATE TABLE IF NOT EXISTS used_setup_keys (digest TEXT PRIMARY KEY)",
      "CREATE TABLE IF NOT EXISTS users (uid INTEGER PRIMARY KEY, thread INTEGER UNIQUE, data TEXT)",
      "CREATE TABLE IF NOT EXISTS rates (id TEXT PRIMARY KEY, value REAL, stamp INTEGER)",
      "CREATE INDEX IF NOT EXISTS rates_t ON rates(stamp)",
      "CREATE TABLE IF NOT EXISTS seen (update_id INTEGER PRIMARY KEY, sig TEXT UNIQUE, stamp INTEGER)",
      "CREATE INDEX IF NOT EXISTS seen_t ON seen(stamp)",
      "CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, due INTEGER, born INTEGER, tries INTEGER, phase TEXT, data TEXT)",
      "CREATE INDEX IF NOT EXISTS tasks_due ON tasks(due) WHERE due IS NOT NULL",
      "CREATE INDEX IF NOT EXISTS tasks_old ON tasks(born) WHERE due IS NULL"
    ]) this.sql.exec(ddl);
    // Only a brand-new store can be provisional. The first ordinary
    // transaction or approved installation seals its scope permanently.
    this.sql.exec("INSERT OR IGNORE INTO config VALUES (1,?, ?)",this.scope,
      env.SETUP_SECRET ? encode({provisional:true}) : "{}");
  }

  get service() {
    if(!this.serviceCache) {
      const cfg=this.run("SELECT scope,usage FROM config WHERE id=1");
      if(cfg.scope!==this.scope) {
        if(!this.reportedScope) {
          this.reportedScope=true;
          console.warn("binding_error",scopeIssue(cfg.scope,this.scope));
        }
        throw new ScopeError("scope mismatch");
      }
      const usage=JSON.parse(cfg.usage);
      this.checkAlarm=!!usage.pending;
      this.serviceCache=usage.service||{};
    }
    return this.serviceCache;
  }

  run(sql,...args) {
    this.operations++;
    const cursor=this.sql.exec(sql,...args);
    const rows=cursor.toArray();
    if(this.meter) {
      this.meter.read+=cursor.rowsRead;
      this.meter.write+=cursor.rowsWritten;
    } else {
      const day=Math.floor(this.now()/DAY);
      if(this.readDay!==day) { this.readDay=day; this.outsideReads=0; }
      this.outsideReads+=cursor.rowsRead;
    }
    return rows[0];
  }

  // One serialized SQL accounting record per bot. Allow a reserve for draining and GC.
  // These are local circuit breakers; only the provider enforces account-wide quotas.
  // Explicit scopes are limited to setup, migration and diagnostic accounting.
  tx(fn,ingress=false,expectedScope=this.scope,preflight=false,category="other") {
    let idle,folded=0;
    const committed=this.ctx.storage.transactionSync(()=>{
      const cfg=this.run("SELECT * FROM config WHERE id=1");
      if(cfg.scope!==expectedScope) throw new ScopeError("scope mismatch");
      const m=JSON.parse(cfg.usage), day=Math.floor(this.now()/DAY);
      if(m.day!==day) Object.assign(m,{day,alerts:undefined,historyCost:0,read:0,write:0,received:0,api:0,reserved:0,pauseNotices:0,media:0,mediaGroups:0,
        rejectionsSent:0,firstAlerts:0,denialSkipped:0,unreported:0,denials:undefined,
        staffCancelled:0,controlDrops:0,writeKinds:undefined,staffLimited:0,staffFailed:0,staffReports:0,staffUnreported:0,mediaRejected:0,mediaClipped:0,mediaPartial:0});
      // Count earlier control admissions once when upgrading during a UTC day.
      m.reserved??=(m.controls||0)+(m.resumes||0);
      delete m.controls;
      delete m.resumes;
      const extra=this.outsideReads;
      m.read+=extra;
      const ratio=ingress ? LIMITS.ingress : 1;
      if(m.write>=LIMITS.writes*ratio || m.read>=LIMITS.reads*ratio ||
        (ingress && (m.received>=this.limits.updates || m.api>=apiCeiling(this.limits)))) throw new BudgetError(true);
      if(ingress && this.sql.databaseSize>LIMITS.bytes) throw new BudgetError();
      const before=m.read, beforeWrite=m.write;
      this.meter=m;
      try {
        if(!preflight) delete m.provisional;
        const result=fn(m);
        // Read-only rejection or maintenance check. Carry reads to the next tx.
        if(m.write===beforeWrite && (result==="limited" || result==="banned" || result?.denied==="held" || result?.denied==="stale" || result?.denied==="recipient" || result===SKIP)) {
          this.outsideReads+=m.read-before;
          return result;
        }
        // Fold denial telemetry into a normal commit, never write just to count a drop.
        folded=this.rejectDay===day ? this.rejects : 0;
        if(folded) m.mediaRejected=(m.mediaRejected||0)+folded;
        m.read++;
        m.write+=2;
        const kinds=m.writeKinds??={};
        kinds[category]=(kinds[category]||0)+m.write-beforeWrite;
        this.operations++;
        this.sql.exec("UPDATE config SET usage=? WHERE id=1",encode(m));
        this.outsideReads-=extra;
        idle=m.pending===0;
        return result;
      } finally { this.meter=null; }
    });
    // Hint only after commit. Alarm settlement always re-reads the actual queue.
    this.rejects-=folded;
    this.idleHint=idle;
    return committed;
  }

  // Token buckets with fractional refill, all updates in the same SQLite transaction.
  delivery(fn) {
    return this.tx(fn,false,this.scope,false,"delivery");
  }

  take(key,capacity,period,onWait,checkOnly=false,reserve,quizOwner) {
    const now=this.now();
    // Shared counters change on many tasks. Store them in the
    // existing budget commit. Seed from old rates exactly once on upgrade.
    const shared=key==="out" || key==="global" || key==="pauseOut" || key==="feedbackOut";
    const buckets=shared ? (this.meter.buckets??={}) : null;
    // Fold the quiz bucket into the same atomic user save as the challenge.
    // On upgrade consume the remaining tokens from the old row once.
    const r=quizOwner?.quizBudget ?? buckets?.[key] ?? this.run("SELECT value,stamp FROM rates WHERE id=?",key);
    const left=r ? Math.min(capacity,r.value+Math.max(0,now-r.stamp)*capacity/period) : capacity;
    // A pending summary may book the next refill, never a second one.
    if(left<1 && reserve && left>=0) reserve(Math.ceil((1-left)*period/capacity));
    else if(left<1) {
      onWait?.(Math.ceil((1-left)*period/capacity));
      return false;
    }
    const remaining=left-1;
    if(remaining<1 && onWait) onWait(Math.ceil((1-remaining)*period/capacity));
    if(checkOnly) return true;
    if(quizOwner) quizOwner.quizBudget={value:remaining,stamp:now};
    else if(shared) buckets[key]={value:remaining,stamp:now};
    else this.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
      key,remaining,now);
    return true;
  }

  // One indexed rate row replaces the old private token bucket. The five
  // distinct rejected messages are bounded even under sustained flooding.
  flood(uid) {
    const row=this.run("SELECT value FROM rates WHERE id=?","flood:"+uid);
    return row && JSON.parse(row.value);
  }
  saveFlood(uid,v,now) {
    this.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
      "flood:"+uid,encode(v),now);
  }
  quiet(uid,onWait) {
    const remaining=(this.flood(uid)?.until||0)-this.now();
    if(remaining>0) onWait?.(remaining,true);
    return remaining>0;
  }
  noteReject(x,n=1) {
    if(x && !isMedia(x)) return;
    const day=Math.floor(this.now()/DAY);
    if(this.rejectDay!==day) { this.rejectDay=day; this.rejects=0; }
    this.rejects+=n;
  }
  // Only true admits an update. A reason identifies a fresh denial, null
  // suppresses a duplicate or a penalty already in force.
  allowPrivate(x,onWait,onBlock,u,onPaced,onLimit) {
    const now=this.now();
    const media=isMedia(x),m=this.meter;
    const block=(scope,ms,why)=>onBlock?.(scope,ms??((m.day+1)*DAY-now),why);
    const v=this.flood(x.uid)??{hits:[]};
    if(v.until>now) { onWait?.(v.until-now,true); return null; }
    // A Telegram timestamp identifies only a second. Do not replay an item
    // of uncertain origin across a mute, or silently lose a fresh one.
    const sent=x.sent*1000;
    if(sent<v.until) {
      if(sent+1000>v.until) return "boundary";
      if(beforeLimit(sent,v.mutedAt,v.until,now)) return "prior";
      return !v.mutedAt || sent<=v.mutedAt ? "late" : "expired";
    }
    if(media && m.media>=MEDIA.daily) {
      m.mediaStop=(m.day+1)*DAY;
      // Only admitMedia knows when the cap was reached. A later
      // rejection cannot supply a missing start time for older records.
      block("user",undefined,"global");return "daily";
    }
    if(media && v.media?.day<m.day && v.media.count>=MEDIA.personal)
      v.mediaStop=(v.media.day+1)*DAY;
    for(const ledger of media?[v,m]:[]) {
      if(now>=ledger.mediaStop && sent<ledger.mediaStop) {
        if(beforeLimit(sent,ledger.mediaStoppedAt,ledger.mediaStop,now)) return "prior";
        return !ledger.mediaStoppedAt || sent<=ledger.mediaStoppedAt ? "late" : "expired";
      }
    }
    const verified=u && (u.verified==="trusted" || u.verified>now) && !u.closed && !u.blockedUntil && !(u.cooldown>now);
    // The first admitted item pays for the group. Even with zero tokens,
    // later items must still reach their own media and attachment checks.
    const continuation=x.group && v.media?.groups?.some(g=>g[0]===x.group && now-g[1]<60000);
    const plan=continuation?null:ratePlan(v,x,now,verified,verified && u.verified==="trusted");
    const eligible=!plan?.reason;
    const accepted=media ? admitMedia(v,m,x,now,eligible,block,verified) : eligible || "rate";
    if(accepted===null) return null;
    if(accepted==="tail") return "groups";
    if(accepted===true && plan) {
      delete v.refused;
      const slot=chargeRate(v,x,now,plan);
      if(slot.at>now) {
        // Rotate only future, first-attempt slots. Reordering changes neither
        // the set of release times nor the number of reserved tokens.
        const later=v.line.filter(s=>s.id && s.at>now && s.mid>x.mid).sort((a,b)=>a.at-b.at);
        if(later.length) {
          const args=[];
          for(let i=later.length-1;i>=0;i--) {
            const s=later[i];
            args.push(s.id,slot.at);
            [s.at,slot.at]=[slot.at,s.at];
          }
          this.run("UPDATE tasks SET due=CASE id "+later.map(()=>"WHEN ? THEN ?").join(" ")+
            " END WHERE phase='ready' AND tries=0 AND due>? AND id IN ("+later.map(()=>"?").join(",")+")",
            ...args,now,...later.map(s=>s.id));
        }
        x.readyAt=slot.at;
        onPaced(task=>{slot.id=task;this.saveFlood(x.uid,v,now);});
        return true;
      }
    } else if(accepted==="rate") {
      if(plan.reason==="backlog") return "backlog";
      strike(v,x,now,plan.window);
      if(plan.window) plan.range=rememberWait(this,u,v,x,"window",now+plan.wait,now);
      onLimit(plan);
    }
    if(v.until>now) {
      v.hits=[];
      delete v.retries;
      onWait?.(v.until-now,true);
    }
    this.saveFlood(x.uid,v,now);
    return accepted===true || (accepted==="rate"?plan.reason:"media");
  }

  get seenPrefix() { return this.service.generation ? this.service.generation+"|" : ""; }

  unseenSignature(x,prefix=this.seenPrefix) {
    // Telegram may reuse update IDs and private message IDs on another bot.
    const sig=prefix+(x.cb ? "cb:"+x.cb : (x.type==="admin"?"a":"u:"+x.uid)+":"+x.mid);
    const seen=prefix ?
      this.run("SELECT 1 FROM seen WHERE (update_id=? AND substr(sig,1,?)=?) OR sig=?",
        x.update,prefix.length,prefix,sig) :
      this.run("SELECT 1 FROM seen WHERE update_id=? OR sig=?",x.update,sig);
    if(seen) {
      if(this.run("SELECT scope FROM config WHERE id=1").scope!==this.scope) throw new ScopeError("scope mismatch");
      return null;
    }
    return sig;
  }

  remember(x,sig) {
    this.run("INSERT INTO seen VALUES(?,?,?) ON CONFLICT(update_id) DO UPDATE SET sig=excluded.sig,stamp=excluded.stamp",
      x.update,sig,this.now());
  }

  admit(x,inline,onWait,onBlock,onCommit) {
    const prefix=this.seenPrefix;
    const guard=this.waits.get(x.uid);
    if(guard && !guard.range.changed && !x.recipient && guard.epoch===(this.service.epoch||0) && guard.prefix===prefix &&
        covers(guard.range,x,this.now())) return {denied:"held",range:guard.range};
    const sig=this.unseenSignature(x,prefix);
    if(!sig) return "duplicate";
    const maintenance=protectedCommand(x);
    let wait=0, muted=false, scope, reason, savePaced, limit, user, range;
    const waiting=(ms,flood)=>{ wait=ms; muted=flood; onWait?.(ms,flood); };
    const blocked=(s,ms,why)=>{ scope=s; reason=why; onBlock?.(s,ms); };
    const groupKey=x.group && x.type==="private" ? "reject:"+prefix+x.uid+":"+x.group : "";
    const historical=(reason,from,end,initial)=>historyNotice(this,x,reason,from,end,LIMITS.writes*LIMITS.ingress,initial);
    const deny=(kind,detail,history)=>{
      if(history==="stop") return {denied:"historyStop"};
      if(history==="held") return {denied:"held"};
      if(x.type!=="private") return kind==="banned"?"banned":"limited";
      // Unavailable conversations return before the normal bucket. Bound
      // repeated abuse here too, without charging tokens or media items.
      if(kind==="full" || kind==="closed" || kind==="blocked") {
        const now=this.now(), v=this.flood(x.uid)??{hits:[]};
        if(v.until>now) { waiting(v.until-now,true);return "limited"; }
        if(x.sent && (x.sent+1)*1000<=v.until) return "limited";
        history=gateNotice(this,user,x,kind,now,LIMITS.writes*LIMITS.ingress);
        if(history==="retry") return SKIP;
        if(history==="held") return {denied:"held"};
        if(history==="stop") return {denied:"historyStop"};
        strike(v,x,now,true);
        let until=now+900000;
        if(kind==="full") until=Math.min(until,user.challenge?.until??until);
        if(kind==="blocked") until=Math.min(until,user.blockedUntil);
        range=rememberWait(this,user,v,x,kind,until,now);
        this.saveFlood(x.uid,v,now);
        if(v.until>now) {
          waiting(v.until-now,true);
          kind="muted";detail=undefined;
        }
      }
      // Final rejection and the notification are atomic. A 503 rolls back
      // both. A new message ID remains eligible after the restriction ends.
      this.remember(x,sig);
      if(groupKey) {
        this.run("INSERT OR IGNORE INTO rates VALUES(?,?,?)",groupKey,1,this.now());
        if(!scope && !muted) blocked("group",MEDIA.period);
      }
      const queued=rejection(this,x,kind,wait,scope,reason,detail,limit,history?.last);
      if(history) {
        const m=this.meter;
        m.historyCost=(m.historyCost||0)+m.write-history.before+2+(queued===true?32:0);
      }
      return {denied:kind,queued,wait,range:range||limit?.range};
    };
    const result=this.tx(m=>{
      if(x.recipient && x.recipient!==m.botName)
        return x.type==="private"?{denied:"recipient",botName:m.botName||""}:"limited";
      if(x.cmd==="/shutdown" || x.cmd==="/migrate") {
        const prompt=m.shutdownRequest;
        if(x.cb && (!prompt || (prompt.cmd||"/shutdown")!==x.cmd || prompt.uid!==x.uid || prompt.mid!==x.mid || prompt.nonce!==x.nonce ||
           prompt.target!==x.target || prompt.expires<=this.now())) return "limited";
        if(!x.cb && (x.mid<=(m.shutdownMid||0) || x.mid<=(m.service?.mid||0))) return "limited";
      }
      if(x.type==="private" || x.type==="answer") {
        try { user=this.user(x.uid); }
        catch(e) { if(!(e instanceof InvalidUser)) throw e; user=null; }
        if(groupKey && this.run("SELECT 1 FROM rates WHERE id=?",groupKey)) {
          blocked("group",MEDIA.period);return "limited";
        }
        // Only older dated messages can belong to a prior completed
        // restriction. They still face the ban below before any admission.
        if(user?.ban && !(x.type==="private" && x.sent && (x.sent+1)*1000<=user.bannedAt))
          return deny("banned");
        if(x.type==="answer") {
          // A genuine answer can race the quiz API response. When only the
          // Telegram message ID is still unknown, queue and recheck at delivery.
          const c=user?.challenge, now=this.now();
          if(this.quiet(x.uid,onWait)) return "limited";
          if(user?.cooldown>now || user?.closed || !c || c.until<=now ||
              c.token!==x.token || (c.mid && c.mid!==x.mid)) {
            const stale={denied:"stale"};
            // A single bounded, inline callback hint per expired quiz.
            // Fabricated and already-consumed buttons receive no response.
            if(c?.mid===x.mid && c.token===x.token && c.until<=now && !user.closed &&
              !c.expiryNoticed && !(user.cooldown>now) && m.api<apiCeiling(this.limits) &&
              this.take("out",24,1000)) {
              c.expiryNoticed=true;
              this.save(user);
              m.api++;stale.explain=true;
            }
            return stale;
          }
        }
        let pausedFlood;
        if(x.pausedReject) {
          if((!user && this.scope.endsWith(":import")) || user?.cooldown>this.now()) return "limited";
          pausedFlood=this.flood(x.uid);
          if(pausedFlood?.until>this.now()) return "limited";
          if(x.pausedReject==="late") {
            const p=pauseAt(m.service,x.sent,this.now());
            return deny("late","【未转发】发送时服务暂停。不会自动补发，请核对后重发。",
              p && historical("pause",Math.floor(p.pausedAt/1000)+1,Math.floor(p.until/1000)));
          }
        }
        if(x.type==="private" && x.sent) {
          // A later pause or ban must not turn a proven earlier refusal
          // into an unknown pre-pause submission or an ambiguous boundary.
          if(user?.closed && closedQuiet(user,x,m,this.now()))
            return {denied:"held"};
          const restriction=restrictionAt(user,x.sent,this.now());
          if(Array.isArray(restriction)) {
            const [start,end,why]=restriction;
            return deny("late",why==="cooldown"?"【未转发】发送时处于验证冷却期，请核对后补发。":
              why==="ban"?"【未转发】发送时已被封禁。不会自动补发，请核对后重发。":
              "【未转发】发送时接收受限，请核对后补发。",
              historical("restriction",Math.floor(start/1000)+1,Math.floor(end/1000)));
          }
          if(x.sent<user?.refusals?.at(-1)?.end) {
            const period=user.refusals.findLast(r=>covers(r,x,this.now()));
            if(period?.changed && x.sent===period.end-1)
              return deny("boundary","【未转发】接收状态已变更，请重发。");
            if(period) return {denied:"held",range:period};
          }
          const closure=duringClosure(user,x.sent);
          if(closure)
            return deny("late",pastClosed,
              Array.isArray(closure) && historical("closed",closure[0]+1,closure[1]-1,closure[2]));
          // An older, completed cutoff is final even across a later pause
          // or ban. A pre-pause submission without that proof still needs
          // the normal notification transaction below.
          if(restriction?.cutoff && (!x.pausedReject || restriction.cutoff<=m.service?.pausedAt))
            return deny("boundary","【未转发】接收状态已变更，请核对后补发。",
              historical("prior",x.sent,x.sent+1));
          if(user?.ban) return deny("banned");
          if(x.pausedReject) {
            // A later pause must not restart writes for an older final
            // refusal. A limit ending after the pause is not such proof.
            const at=m.service?.pausedAt, sent=x.sent*1000;
            const priorMute=beforeLimit(sent,pausedFlood?.mutedAt,pausedFlood?.until,at);
            const priorMedia=isMedia(x) && (beforeLimit(sent,pausedFlood?.mediaStoppedAt,pausedFlood?.mediaStop,at) ||
              beforeLimit(sent,m.mediaStoppedAt,m.mediaStop,at));
            if(restriction!=="boundary" && (priorMute || priorMedia))
              return deny("late","【未转发】消息延迟到达，请核对后补发。",historical("prior",x.sent,x.sent+1));
            const r=deny("pause","【未转发】本条因服务暂停未完成接收，请确认服务已恢复后补发。");
            if(!r.queued) throw new BudgetError(false,60000,"notice");
            return r;
          }
          if(restriction==="boundary")
            return deny("boundary","【未转发】接收状态已变更，请重发。");
        }
        if(x.type==="private" && user?.cooldown>this.now() && !user.closed) {
          wait=user.cooldown-this.now();
          return deny("cooldown");
        }
      }
      if((m.pending||0)>=LIMITS.queue+(maintenance?8:0)) throw new BudgetError();
      if(m.api>=this.limits.api) throw new BudgetError(true);
      if(!maintenance && m.api+(m.pending||0)>=apiCeiling(this.limits)) throw new BudgetError();
      const limited=maintenance && intakeLimit(m,this.sql.databaseSize,this.limits);
      if(x.cmd==="/usage" && !this.take("usage:"+x.uid,1,60000,onWait)) return "limited";
      if(maintenance) {
        if(!this.take("maintenance:"+x.uid,12,60000)) {
          // Refused controls cannot come back to life after a refill. Protect
          // the drain reserve too if an allowlisted account floods controls.
          if((m.controlDrops||0)>=240) throw new BudgetError(true);
          m.controlDrops=(m.controlDrops||0)+1;
          this.remember(x,sig);
          return {denied:"staff",queued:staffReport(this,x,"limit")};
        }
      } else if(x.type==="private") {
        const now=this.now();
        if(user?.closed) return deny("closed",closedText(x.group));
        if(user?.blockedUntil>now) return deny("blocked","正在核对话题，本条未转发，请稍后重发。");
        if(user && !x.start) {
          const verified=user.verified==="trusted" || user.verified>now;
          if((verified || user.challenge?.until>now) && user.pending.length>=(verified?10:5)) {
            if(x.group && !verified) {
              const kept=user.pending.filter(item=>item.group===x.group).length;
              if(kept) m.mediaClipped=(m.mediaClipped||0)+1;
              return deny("full","【未转发】验证前暂存已满。本相册已暂存 "+kept+" 项，请先答题。");
            }
            return deny("full","待发消息已满，本条未转发，请稍后重发。");
          }
        }
        const allowed=this.allowPrivate(x,waiting,blocked,user,save=>{savePaced=save;},plan=>{limit=plan;});
        if(allowed==="boundary") return deny("boundary","【限流】未转发。暂停刚结束，请重发本条。");
        if(allowed==="late" || allowed==="prior")
          return deny("late","【未转发】消息延迟到达，请核对后补发。",
            allowed==="prior" ? historical("prior",x.sent,x.sent+1) : undefined);
        if(allowed==="backlog") return deny("backlog","【积压】未转发。请稍后补发。");
        // A retry or an existing penalty must not generate another alert.
        if(allowed==="expired" || (allowed===null && scope!=="user")) return "limited";
        if(allowed!==true) {
          reason??=allowed;
          return deny(muted?"muted":"limited");
        }
      } else if(!this.take(x.type+":"+x.uid,x.type==="answer"?8:45,60000,onWait)) {
        if(x.type!=="admin" || x.event) return "limited";
        // A dropped item must never be admitted on a cold retry after refill.
        this.remember(x,sig);
        return {denied:"staff",queued:staffReport(this,x,"limit")};
      }
      // Normal traffic cannot spend the reserve. Charge an eligible command
      // only once, after deduplication, in the same commit as its queue row.
      let refill=500;
      if(limited || !this.take("global",120,60000,ms=>refill=ms)) {
        if(!maintenance) throw new BudgetError(false,refill,"refill");
        if(m.reserved>=LIMITS.reserve) throw new BudgetError(true);
        m.reserved++;
      } else m.received++;
      this.remember(x,sig);
      if(!maintenance) onCommit?.(m);
      if(x.readyAt) {
        // Do not release ahead of an earlier private message. Check the
        // conversation generation again before processing delayed items.
        x.pacedEpoch=user?.epoch||1;
        savePaced(this.push(x,Math.max(0,x.readyAt-this.now())));
        return "delayed";
      }
      // Buffer only references from the allowlisted group. No user mutation,
      // permission grant or outgoing action until the whole batch is checked.
      if(x.type==="admin" && x.group && !x.cmd && !x.event && !x.boundary &&
         this.scope.endsWith(":fresh")) return this.stageStaff(x);
      // No active/ready job may be overtaken. A sleeping album can absorb
      // further private items in the same transaction as admission.
      const head=x.type==="private" && x.group && m.pending ? this.next() : null;
      const handled=(!m.pending || head?.due>this.now()) && inline && inline(x,head,user);
      if(handled) {
        if(handled==="appended" && head) return {sleepUntil:head.due};
        if(!m.pending) return "handled";
        if(x.group && this.due()>this.now()) return "delayed";
        return "queued";
      }
      this.push(x);
      return "queued";
    },!maintenance,this.scope,false,"intake");
    // No denial was committed. Preserve read accounting but never publish
    // a success, a mute, or a service-wide outage for this update.
    if(result===SKIP) throw new BudgetError(false,60000,"notice");
    if(result?.range && result.range.end*1000>this.now()) {
      if(this.waits.size>=512 && !this.waits.has(x.uid)) this.waits.delete(this.waits.keys().next().value);
      this.waits.set(x.uid,{range:result.range,epoch:this.service.epoch||0,prefix});
    }
    return result;
  }

  stageStaff(x) {
    const now=this.now(), state=this.meter.service;
    const key="staff:"+JSON.stringify([state?.generation||0,state?.epoch||0,x.uid,x.thread,x.group]);
    // Indexed pointer in the existing expiring rate table. Only an unstarted
    // batch can change. Never append during a live role check or a retry.
    const row=this.run("SELECT t.id,t.due,t.data FROM rates r JOIN tasks t ON t.id=r.value WHERE r.id=? AND t.phase='ready' AND t.tries=0 AND t.due>?",key,now);
    if(row) {
      const job=JSON.parse(row.data);
      if(job.type==="staffAlbum" && job.key===key && job.actor===x.uid && job.thread===x.thread &&
         job.ids.length<MEDIA.items) {
        job.ids.push(x.mid);
        job.last=now;
        if(job.ids.length===MEDIA.items) {
          this.run("UPDATE tasks SET data=?,due=? WHERE id=?",encode(job),now,row.id);
          return "queued";
        }
        this.run("UPDATE tasks SET data=? WHERE id=?",encode(job),row.id);
        return {sleepUntil:row.due};
      }
    }
    let u;
    try { u=this.byThread(x.thread); }
    catch(e) { if(e instanceof InvalidUser) return "handled"; throw e; }
    if(!u) return "handled";
    if(u.ban || u.closed || x.mid<=(u.lastControl||0)) {
      this.meter.staffCancelled=(this.meter.staffCancelled||0)+1;
      return {denied:"staff",queued:staffReport(this,x,"changed")};
    }
    const task=this.push({type:"staffAlbum",key,uid:u.uid,epoch:u.epoch,actor:x.uid,
      thread:x.thread,group:x.group,ids:[x.mid]},MEDIA.window);
    this.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
      key,task,now);
    return "delayed";
  }

  promote(row,job) {
    // Reuse only the sole active row. Otherwise normal tail insertion preserves order.
    if(this.meter.pending!==1) return false;
    if(this.meter.service?.epoch) job.serviceEpoch=this.meter.service.epoch;
    this.run("UPDATE tasks SET data=?,tries=0 WHERE id=?",encode(job),row.id);
    return true;
  }
  // The user record links to a single durable buffer. Keep item IDs in
  // the task so additional photos change neither the user nor the due index.
  album(id,u,k,actor=0,head) {
    const row=head?.id===id ? head : this.run("SELECT phase,data FROM tasks WHERE id=? AND due IS NOT NULL",id);
    if(row?.phase!=="ready") throw new InvalidUser();
    const job=JSON.parse(row.data);
    if(job.type!=="flush" || job.k!==k || job.actor!==actor || job.uid!==u.uid || job.epoch!==u.epoch ||
       job.thread!==u.thread || (job.serviceEpoch||0)!==(this.meter.service?.epoch||0) ||
       !Array.isArray(job.ids) || !job.ids.length || job.ids.length>=MEDIA.items) throw new InvalidUser();
    return job;
  }
  sendAlbum(id,job,ids) {
    const data={...job,type:"send",ids:ids.sort((a,b)=>a-b)};
    delete data.k;
    delete data.key;
    delete data.last;
    if(this.meter.pending===1) {
      this.run("UPDATE tasks SET data=?,due=?,tries=0 WHERE id=?",encode(data),this.now(),id);
    } else {
      // Keep existing moderation and other ready work ahead of this delivery.
      this.finish({id});
      this.push(data);
    }
  }
  push(data,delay=0) {
    const m=this.meter;
    if((m.pending||0)>=320) throw new QueueFull();
    if(m.service?.epoch) data={...data,serviceEpoch:m.service.epoch};
    m.pending=(m.pending||0)+1;
    // Prioritize new service commands in FIFO order, without changing retry deadlines.
    const now=this.now(), due=protectedCommand(data) ? 0 : now+delay;
    const sql="INSERT INTO tasks(due,born,tries,phase,data) VALUES(?,?,0,'ready',?)";
    const link=data.readyAt || data.type==="flush" || data.type==="staffAlbum" || data.type==="receipt" || data.type==="staffResult";
    return this.run(link?sql+" RETURNING id":sql,due,now,encode(data))?.id;
  }
  due() {
    return this.run("SELECT due FROM tasks WHERE due IS NOT NULL ORDER BY due,id LIMIT 1")?.due;
  }
  next() {
    return this.run("SELECT * FROM tasks WHERE due IS NOT NULL ORDER BY due,id LIMIT 1");
  }
  finish(row, failure="",issue) {
    this.meter.pending--;
    if(failure) {
      // Retain only delivery references, never the callback, question or message body.
      const {type,uid,ids,mid,thread,update,ticket,actor}=failure==="invalid" ? {} : JSON.parse(row.data);
      if(type==="receipt") this.meter.unreported=(this.meter.unreported||0)+1;
      if(type==="staffResult") this.meter.staffUnreported=(this.meter.staffUnreported||0)+1;
      else if(type==="admin" || type==="staffAlbum" || (actor && ["send","flush","topic"].includes(type))) {
        if(failure==="cancelled") this.meter.staffCancelled=(this.meter.staffCancelled||0)+1;
        else this.meter.staffFailed=(this.meter.staffFailed||0)+1;
      }
      const code=failureCode(failure,issue),generation=this.meter.service?.generation;
      this.run("UPDATE tasks SET due=NULL,phase=?,data=? WHERE id=?",failure,
        encode({type,uid,ids,mid,thread,update,ticket,code,generation}),row.id);
      console.warn("delivery_"+failure,row.id,code);
    } else this.run("DELETE FROM tasks WHERE id=?",row.id);
  }
  defer(row,ms,attempt=true) {
    if(attempt && (row.tries>=3 || this.now()+ms-row.born>3600000)) {
      this.finish(row,"exhausted");
      return false;
    }
    this.run("UPDATE tasks SET due=?,tries=tries+?,phase='ready' WHERE id=?",
      this.now()+ms,attempt?1:0,row.id);
    return true;
  }
  user(uid,raw=false) {
    return this.decodeUser(uid,this.run("SELECT thread,data FROM users WHERE uid=?",uid),raw);
  }
  byThread(thread) {
    const row=this.run("SELECT uid,thread,data FROM users WHERE thread=?",thread);
    if(!row) return;
    const user=this.decodeUser(row.uid,row);
    if(user.thread===thread) return user;
  }
  decodeUser(uid,row,raw=false) {
    if(!row) return;
    let user;
    try { user=JSON.parse(row.data); } catch { throw new InvalidUser(); }
    if(!user || user.uid!==uid || !Array.isArray(user.pending) ||
       !user.albums || typeof user.albums!=="object" || Array.isArray(user.albums)) throw new InvalidUser();
    if((user.thread??null)!==row.thread) throw new InvalidUser();
    // Keep the cutover independent of table size. Materialize a fresh
    // identity only on save. Even recovery reads cannot use retired state.
    const generation=this.service.generation;
    if(generation && user.generation!==generation) {
      row.retired=user.generation||0;
      user={uid,thread:null,epoch:1,verified:0,closed:false,ban:!!user.ban,albums:{},pending:[],generation};
    }
    this.loaded.set(user,row);
    // Invalidate old buffers lazily, without a table sweep or touching trust/ban.
    const epoch=this.service.epoch||0;
    if(!raw && (user.serviceEpoch||0)!==epoch) {
      row.normalized=true;
      shortenWait(user,this.service.pausedAt||this.now(),true);
      user.pending=[];
      user.albums={};
      delete user.challenge;
      if(!user.blockedUntil) delete user.creating;
      user.serviceEpoch=epoch;
    }
    return user;
  }
  stableMapping(u) {
    const row=this.loaded.get(u);
    return u.thread && u.lastActive && row?.thread===u.thread && !row.normalized;
  }
  inheritedBan(u) {
    return u?.ban && !u.thread && this.loaded.get(u)?.retired!==undefined;
  }
  lookup(thread) {
    const generation=this.service.generation;
    if(!generation) return this.run("SELECT uid FROM users WHERE thread=?",thread)?.uid;
    return this.run("SELECT uid FROM users WHERE thread=? AND json_extract(data,'$.generation')=?",thread,generation)?.uid;
  }
  threadTaken(thread) {
    return !!this.run("SELECT 1 FROM users WHERE thread=?",thread) ||
      (this.service.generation && !!this.run("SELECT 1 FROM retired_topics WHERE thread=?",thread));
  }
  save(u) {
    // Eviction is safe even on rollback. Never cache an authorization.
    this.waits.delete(u.uid);
    this.bans.delete(u.uid);
    this.cooldowns.delete(u.uid);
    const original=this.loaded.get(u), now=this.now();
    if(original?.normalized && original.retired===undefined) {
      const pending=JSON.parse(original.data).pending;
      if(pending?.length) outcome(this,u.uid,"【未转发】服务暂停，暂存的 "+pending.length+" 项已取消。",pending[0].mid);
    }
    if(u.refusals) {
      shortenWait(u,now);
      if(u.refusals[0]?.end*1000<=now-DAY) {
        u.refusals=u.refusals.filter(r=>r.end*1000>now-DAY);
        if(!u.refusals.length) delete u.refusals;
      }
    }
    if(original?.retired!==undefined && original.thread) {
      this.run("INSERT INTO retired_topics(thread,uid,generation) VALUES(?,?,?)",original.thread,u.uid,original.retired);
    }
    if(this.meter.service?.generation) u.generation=this.meter.service.generation;
    if(!original && !u.lastActive && this.meter.service?.epoch) u.serviceEpoch=this.meter.service.epoch;
    if(original && original.thread===(u.thread??null)) {
      // Only unlinked accounts expire. Avoid updating the unique thread index
      // and lastActive on every ordinary message or read-only command.
      if(u.lastActive && (u.thread || now-u.lastActive<DAY) && encode(u)===original.data) return;
      u.lastActive=now;
      this.run("UPDATE users SET data=? WHERE uid=?",encode(u),u.uid);
      this.loaded.delete(u);
      return;
    }
    this.loaded.delete(u);
    u.lastActive=now;
    this.run("INSERT INTO users VALUES(?,?,?) ON CONFLICT(uid) DO UPDATE SET thread=excluded.thread,data=excluded.data",
      u.uid,u.thread||null,encode(u));
  }
  collect(manual=false) {
    const now=this.now(), pressure=this.sql.databaseSize>=LIMITS.pressure;
    let next;
    this.tx(m=>{
      const urgent=pressure && (!m.pressureAt || now>=m.pressureAt);
      if(!manual && !urgent && m.nextGc>now) { next=m.nextGc; return SKIP; }
      // Leave headroom for drain, diagnostics and a bounded batch of index writes.
      if(m.write>LIMITS.writes-600 || m.read>LIMITS.reads-2000) {
        next=now+300000;
        return SKIP;
      }
      let scanned=0, removed=0;
      if(this.scope.endsWith(":fresh") && (manual || urgent || !m.sweepAt || now>=m.sweepAt)) {
        // The existing UNIQUE(thread) index also orders NULL entries by rowid (uid).
        const batch=pressure ? 96 : 48;
        const expired=[];
        let changes=0;
        this.operations++;
        const cursor=this.sql.exec("SELECT uid,data FROM users WHERE thread IS NULL AND uid>? ORDER BY uid LIMIT ?",m.sweep||0,batch);
        const rows=cursor.toArray();
        m.read+=cursor.rowsRead;
        for(const row of rows) {
          // Bound both deletes and legacy timestamp repairs. Resume at the first unread row.
          if(changes>=24) break;
          scanned++;
          m.sweep=row.uid;
          let u;
          try { u=JSON.parse(row.data); } catch { continue; }
          if(!u || u.uid!==row.uid || u.thread || u.ban) continue;
          if(m.service?.generation && u.generation!==m.service.generation) {
            if(Number.isSafeInteger(u.lastActive) && u.lastActive>0 && u.lastActive<=now-30*DAY) {
              expired.push(row.uid);
              changes++;
            }
            continue;
          }
          if(u.closed || u.creating ||
             u.verified==="trusted" || u.verified>now || u.blockedUntil>now ||
             u.cooldown>now || u.challenge?.until>now) continue;
          if(!u.lastActive) { u.lastActive=now; this.save(u); changes++; continue; }
          if(!Number.isSafeInteger(u.lastActive) || u.lastActive<0 || u.lastActive>now-30*DAY) continue;
          expired.push(row.uid);
          changes++;
        }
        // Selection and deletion share this transaction. Bind all IDs, including retired users.
        removed=expired.length;
        if(removed) this.run("DELETE FROM users WHERE thread IS NULL AND uid IN ("+
          expired.map(()=>"?").join(",")+")",...expired);
        if(scanned===rows.length && rows.length<batch) m.sweep=0;
        m.sweepAt=now+(m.sweep || pressure ? 300000 : 3600000);
        m.gcStats={at:now,scanned,removed};
      }
      const writes=m.write;
      this.run("DELETE FROM seen WHERE update_id IN (SELECT update_id FROM seen WHERE stamp<? ORDER BY stamp LIMIT 24)",now-2*DAY);
      this.run("DELETE FROM rates WHERE rowid IN (SELECT rowid FROM rates WHERE stamp<? ORDER BY stamp LIMIT 24)",now-DAY);
      this.run("DELETE FROM tasks WHERE id IN (SELECT id FROM tasks WHERE due IS NULL AND born<? ORDER BY born LIMIT 16)",now-7*DAY);
      // No alarm loop. Back off when cleanup has no effect even after restart.
      const progress=removed>0 || m.write>writes;
      if(pressure) m.pressureAt=now+(progress?60000:900000);
      next=m.nextGc=pressure ? m.pressureAt : now+(m.write-writes>=16?60000:300000);
    },false,this.scope,false,"cleanup");
    return next;
  }
}
