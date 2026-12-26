import {quote,banNotice,feedbackLimit,firstLimit,apiCeiling,outcome,receiptBody,closedText} from "./feedback.js";
import {setClosed} from "./denials.js";
import {staffBody,staffReport} from "./staff.js";
import {MAX_MUTE,nextLimit} from "./rate.js";
import {BAN_HINT_MS,MEDIA,mediaBlock,cacheBlock,blockKey} from "./media.js";
import {diagnose} from "./diagnostics.js";
import {shutdown} from "./shutdown.js";
import {business,control,protectedCommand,paused,pauseAt,changeService,report} from "./service.js";
import {coordinate,prepay} from "./alerts.js";
import {confirmation} from "./outage.js";
import {telegram} from "./edge.js";
import {Store, ScopeError, BudgetError, QueueFull, InvalidUser, DAY, LIMITS, intakeLimit} from "./store.js";
import {Logic} from "./logic.js";
export {webhook} from "./edge.js";

class OutboundBusy extends Error {}
class Delay extends Error {
  constructor(ms) { super("defer without retry"); this.ms=ms; }
}
const response = status => new Response(null,{status});
const waiting = (ms,muted=false) => new Response(null,{headers:{"X-Bucket-Wait":String(ms),
  ...(muted?{"X-TP-Muted":"1"}:{})}});
const blockedMedia = ({scope,ms}) => new Response(null,{headers:{
  "X-Media-Block":scope,"X-Media-Wait":String(ms)
}});
function banHint(res) {
  res.headers.set("X-Ban-Wait",String(BAN_HINT_MS));
  return res;
}
// Work estimate, independent of network latency. Never interrupt a delivery in progress.
const BATCH_SQL=128;
export class Engine extends Logic {
  constructor(ctx,env,now=Date.now,api=telegram) {
    super();
    this.ctx=ctx;
    this.env=env;
    this.group=Number(env.SUPERGROUP_ID);
    this.now=now;
    this.api=api;
    this.db=new Store(ctx,env,now);
    this.noticeUntil=new Map();
    this.mutedUntil=new Map();
  }
  // Serialize alarm changes. Always read the head after awaiting storage so
  // a concurrent admission cannot be stranded by a stale "queue empty" decision.
  schedule(mode,deadline=Infinity) {
    if(mode==="cover" && this.covering && this.covering===this.scheduling) return this.covering;
    const sync=async()=>{
      const storage=this.ctx.storage, prior=await storage.getAlarm(), now=this.now();
      if(mode==="cover") {
        // One watchdog for a whole batch, including its outbound requests.
        const at=this.resumeAt>now ? this.resumeAt : now+30000;
        if(prior===null || prior>at || prior<now+1000) await storage.setAlarm(at);
        return;
      }
      if(mode==="repair" && prior!==null && prior<=deadline) return;
      const due=this.db.due();
      if(due===undefined) {
        if(prior!==null) await storage.deleteAlarm();
        return;
      }
      const at=Math.max(now+100,this.resumeAt||0,due);
      if(prior!==at) await storage.setAlarm(at);
    };
    const job=(this.scheduling||Promise.resolve()).then(sync,sync).then(
      ()=>{this.db.checkAlarm=false;},
      error=>{this.db.checkAlarm=true;throw error;}
    );
    this.scheduling=job;
    if(mode==="cover") {
      this.covering=job;
      const clear=()=>{ if(this.covering===job) this.covering=null; };
      job.then(clear,clear);
    }
    return job;
  }
  busy(x,edge,duplicate=false) {
    const now=this.now(), ms=Math.max(1,this.busyUntil-now);
    const kind=this.dailyUntil===this.busyUntil ? "daily" :
      this.refillUntil===this.busyUntil ? "refill" : "temporary";
    const headers={"Retry-After":String(Math.ceil(ms/1000)),"X-TP-Limit":kind};
    if(kind==="refill") headers["X-TP-Wait"]=String(ms);
    else if(edge.enabled && !duplicate) {
      const key=confirmation(x.botId,x);
      const prior=this.busyChecks?.get(key);
      if(prior?.until>now && prior.stop===this.busyUntil) headers["X-TP-Alert"]=prior.mode;
      else {
        const mode=coordinate(this,x,kind,telegram,edge);
        headers["X-TP-Alert"]=mode;
        // Short, negative decisions only. No per-replay SQL/notification
        // when the same rejected update reaches multiple edge isolates.
        this.busyChecks??=new Map();
        cacheBlock(this.busyChecks,key,{until:Math.min(now+60000,edge.retry||Infinity),stop:this.busyUntil,
          mode:mode==="offline"?"silent":"shared"});
      }
    }
    if(edge.retry>now) headers["Retry-After"]=String(Math.max(1,Math.ceil(Math.min(ms,edge.retry-now)/1000)));
    return new Response(null,{status:duplicate?200:503,headers});
  }
  pauseHint(result,state,x,now) {
    // Only complete seconds already inside a confirmed pause are immutable.
    const first=Math.ceil(state.pausedAt/1000), end=Math.floor(now/1000);
    if(x.type==="private" && x.sent>=first && first>0 && first<end &&
       this.noticeUntil.get("pause:"+x.uid)>=now+BAN_HINT_MS)
      result.headers.set("X-TP-Paused",first+"/"+end);
    return result;
  }
  async pausedStaff(x,sig,period,late) {
    if(period.staffWarned?.includes(x.uid) || period.staffWarned?.length>=60) return response(200);
    const db=this.db;
    const {queued,service}=db.tx(m=>{
      const service=m.service;
      const current=late ? pauseAt(service,x.sent,this.now()) : service;
      if(!current || current.pausedAt!==period.pausedAt) throw Error("pause changed");
      (current.staffWarned??=[]).push(x.uid);
      db.remember(x,sig);
      return {queued:staffReport(db,x,late?"pauseLate":"pauseFirst"),service};
    },true);
    db.serviceCache=service;
    if(queued) {
      await this.schedule("cover");
      if(!this.running && !(this.resumeAt>this.now()))
        this.ctx.waitUntil(this.drain(true).catch(()=>console.warn("drain_interrupted")));
    }
    return response(200);
  }
  pauseResponse(x,now,sig,boundary=false) {
    const silent=()=>response(200);
    // Only suppress duplicate notices here, after checking the authoritative
    // service state. A different isolate may have already resumed the bot.
    const key=(boundary?"resume:":"pause:")+x.uid;
    if(this.noticeUntil.get(key)>now || this.quietUntil>now) return silent();
    if(this.busyUntil>now && !x.sent) return silent();
    const db=this.db;
    try {
      const result=db.tx(m=>{
        if(m.api>=apiCeiling(db.limits,"outcome")) throw new BudgetError(true);
        if((m.pauseNotices||0)>=LIMITS.pauseNotices) {
          this.quietUntil=this.tomorrow();
          return "limited";
        }
        const u=db.user(x.uid);
        if(u?.ban || u?.cooldown>now || db.quiet(x.uid) || (!u && this.env.LEGACY_MODE==="import") ||
           !db.take("pauseOut",5,1000) || !db.take("out",24,1000) || !db.take(key,1,60000)) return "limited";
        // If the same-second update returns after resume, the disposition
        // is already final. Store identifiers only, inside the notice budget.
        if(x.type==="private" && x.sent && sig) db.remember(x,sig);
        m.pauseNotices=(m.pauseNotices||0)+1;
        m.api++;
        return "notify";
      },!x.sent);
      if(this.noticeUntil.size>=512) this.noticeUntil.delete(this.noticeUntil.keys().next().value);
      this.noticeUntil.set(key,now+(result==="notify"?60000:3000));
      if(result!=="notify") return silent();
    } catch(e) {
      if(e instanceof BudgetError && x.sent) throw e;
      if(e instanceof BudgetError) this.quietUntil=e.daily ? this.tomorrow() : now+5000;
      else if(!(e instanceof InvalidUser)) throw e;
      return silent();
    }
    const text=boundary ? "服务刚恢复，本条未转发，请稍后重发。" : "【未转发】机器人暂时停止服务。暂停期间不暂存消息。恢复后不会自动补发，请重新发送。";
    return Response.json(x.type==="answer" ?
      {method:"answerCallbackQuery",callback_query_id:x.cb,text} :
      {method:"sendMessage",chat_id:x.uid,...quote(x.mid),text});
  }
  async accept(x) {
    const ack=confirmation(this.env.BOT_TOKEN.split(":")[0],x);
    const edge=x.edge||{};
    delete x.edge;
    const result=await this.handleUpdate(x,edge);
    if(result.status===200) result.headers.set("X-TP-Ack",ack);
    return result;
  }
  async handleUpdate(x,edge) {
    try {
      // Repair before consulting any denial cache, including a cold start
      // after a durable commit whose alarm write was interrupted.
      if(x.edgeDrops) {
        const [day,n]=x.edgeDrops;
        delete x.edgeDrops;
        if(day===Math.floor(this.now()/DAY) && Number.isSafeInteger(n) && n>0) this.db.noteReject(null,n);
      }
      if(x.type==="diagnose") return diagnose(this,x);
      let state=this.db.service;
      if(!state.offline && this.db.checkAlarm && !this.running) {
        await this.schedule("repair");
        state=this.db.service;
      }
      const now=this.now();
      if(state.offline) return response(200);
      // Reject requests forwarded by an edge still running the previous deployment.
      if((x.botId || state.generation) && x.botId!==this.env.BOT_TOKEN.split(":")[0]) return response(403);
      if(edge.noticeOnly && !(this.busyUntil>now)) return response(503);
      if(edge.inspect) {
        // An edge with a lost confirmation may check committed identity
        // without admitting any new work or declaring the service healthy.
        if(this.db.unseenSignature(x)!==null) return response(503);
        if(!this.running) await this.schedule("repair");
        return response(200);
      }
      if(state.cutover && x.sent && x.sent*1000<=state.cutover) return response(200);
      if(x.type==="admin" && (x.cmd || x.event) && x.sent && x.sent*1000<state.restoredAt) return response(200);
      if(x.type==="private" || x.type==="answer") {
        if(this.db.bans.get(x.uid)>now) {
          this.db.noteReject(x);
          return banHint(x.group ? blockedMedia({scope:"group",ms:MEDIA.period}) : response(200));
        }
        if(x.type==="private" && this.db.cooldowns.get(x.uid)>now) {
          this.db.noteReject(x);
          return new Response(null,{headers:{"X-Cooldown-Wait":String(this.db.cooldowns.get(x.uid)-now)}});
        }
        const until=this.mutedUntil.get(x.uid);
        if(until>now) { this.db.noteReject(x); return waiting(until-now,true); }
        if(until!==undefined) this.mutedUntil.delete(x.uid);
      }
      const blocked=mediaBlock(this.mutedUntil,x,now);
      if(blocked) { this.db.noteReject(x); return blockedMedia(blocked); }
      if(business(x)) {
        const active=paused(state,now), old=x.sent && x.sent*1000<state.until;
        // A confirmed, active pause and an already suppressed reminder have
        // the same result for both duplicates and new in-pause messages.
        // Keep older or ambiguous submissions on the reconciliation path.
        if(active && x.type==="private" && state.pausedAt>0 && x.sent*1000>=state.pausedAt &&
            x.sent*1000<=now && this.noticeUntil.get("pause:"+x.uid)>now)
          return this.pauseHint(response(200),state,x,now);
        const sig=active || old ? this.db.unseenSignature(x) : undefined;
        if(sig===null) {
          if(!this.running) await this.schedule("repair");
          return response(200);
        }
        // Reconcile older cycles before the current pause. Never treat
        // an unconfirmed pre-pause submission as a completed rejection.
        const period=(active || old) && pauseAt(state,x.sent,now);
        if(x.type==="admin" && (period || active))
          return await this.pausedStaff(x,sig,period||state,!!period);
        if(x.type==="private" && period && x.sent*1000>period.pausedAt) {
          x={...x,pausedReject:"late"};
        } else if(x.type==="private" && x.sent && (active || old) &&
           (x.sent+1)*1000<=(active ? state.pausedAt : state.until) &&
           x.sent*1000<=state.pausedAt && x.sent*1000>(state.restoredAt||0)) {
          x={...x,pausedReject:true};
        } else if(active) {
          return this.pauseHint(this.pauseResponse(x,now,sig),state,x,now);
        } else if(old) {
          if((x.sent+1)*1000<=state.until) {
            if(x.type!=="private") return response(200);
            x={...x,pausedReject:"late"};
          } else {
            // The recovery second is ambiguous. Recheck the administrator
            // before issuing any group notice.
            if(x.type!=="admin") return this.pauseResponse(x,now,sig,true);
            x={...x,boundary:true};
          }
        }
      }
      const maintenance=protectedCommand(x);
      if(this.busyUntil>now && !maintenance) {
        // A response can be lost just before the last quota slot is used.
        // Acknowledge only durable duplicates, without reopening intake.
        const prior=this.busyChecks?.get(confirmation(x.botId,x));
        if(prior?.until>now && prior.stop===this.busyUntil) return this.busy(x,edge);
        const known=this.db.unseenSignature(x)===null;
        if(known && !this.running) await this.schedule("repair");
        return this.busy(x,edge,known);
      }
      // An empty queue has no alarm. Let incoming traffic drive a bounded
      // sweep before admission rejects it, even if the last sweep was normal.
      if(!maintenance && !(this.pressureCheck>now) && this.db.sql.databaseSize>=LIMITS.pressure) {
        this.pressureCheck=this.gc=this.db.collect();
      }
      let wait=0, muted=false, media, tickets;
      const status=this.db.admit(x,(item,head,user)=>{
        const before=this.db.meter.write;
        try { return this.inlinePrivate(item,head,user); }
        catch(e) {
          // Quarantine malformed identities through the queue. Never keep
          // a partial album mutation if inline handling already wrote data.
          if(e instanceof InvalidUser && this.db.meter.write===before) return false;
          throw e;
        }
      },(ms,flood)=>{wait=ms;muted=flood;},(scope,ms)=>{media={scope,ms};},edge.enabled && edge.reserve ?
        m=>{tickets=prepay(this.db,m,edge.owner===m.day);} : undefined);
      // Publish denials only after commit and successful alarm coverage.
      const accepted=(healthy=true)=>{
        if(media) cacheBlock(this.mutedUntil,blockKey(x,media.scope),now+media.ms);
        const r=wait ? waiting(wait,muted) : media ? blockedMedia(media) : response(200);
        if(healthy) r.headers.set("X-TP-Ready","1");
        if(tickets) r.headers.set("X-TP-Tickets",tickets);
        return r;
      };
      const denied=status.denied||status;
      if(status.denied || denied==="banned" || denied==="limited") {
        this.db.noteReject(x);
        if(denied==="banned") {
          if(x.type==="private") cacheBlock(this.db.bans,x.uid,now+60000);
          // This immutable album can outlive the short, revocable ban hint.
          if(x.group) media={scope:"group",ms:MEDIA.period};
        }
        // A closed gate decided this immutable group. Keep the hint scoped
        // to this sender and group, never to future groups or ordinary text.
        if(denied==="held" && status.range?.groups && x.group)
          media={scope:"group",ms:MEDIA.period};
        if(denied==="cooldown") cacheBlock(this.db.cooldowns,x.uid,now+status.wait);
        if(status.queued==="merged") {
          // Same durable row and due time. Never advance an existing retry.
          if(this.scheduling) await this.scheduling;
        } else if(status.queued) {
          await this.schedule("cover");
          if(!this.running && !(this.resumeAt>this.now()))
            this.ctx.waitUntil(this.drain(true).catch(()=>console.warn("drain_interrupted")));
        } else if(media && this.scheduling) await this.scheduling;
        // Remember only committed automatic penalties. A miss always falls back to SQLite.
        if(muted && wait>0 && wait<=MAX_MUTE) cacheBlock(this.mutedUntil,x.uid,now+wait);
        const base=status.explain ? Response.json({method:"answerCallbackQuery",callback_query_id:x.cb,
          text:"验证题已过期，请重新发消息。"}) : accepted(false);
        if(denied==="stale") base.headers.set("X-TP-Stale-Quiz","1");
        if(status.range?.trusted && status.range.end*1000>now)
          base.headers.set("X-TP-Window",status.range.from+"/"+status.range.end);
        if(denied==="recipient" && x.type==="private") base.headers.set("X-TP-Other-Bot",status.botName||"-");
        if(denied==="banned" && x.type==="private") banHint(base);
        if(denied==="cooldown") base.headers.set("X-Cooldown-Wait",String(status.wait));
        return base;
      }
      if(status==="handled") {
        if(!this.gc || this.gc<=this.now()) this.gc=this.db.collect();
        return accepted();
      }
      if(status.sleepUntil) {
        // Only the task payload changed. Repair missing or late alarms on restart.
        await this.schedule("repair",status.sleepUntil);
        return accepted();
      }
      if(status==="delayed") {
        await this.schedule("settle");
        return accepted();
      }
      if(status==="duplicate") {
        // A prior storage commit can succeed even if installing its alarm failed.
        if(!this.running) await this.schedule("repair");
        return response(200);
      }
      await this.schedule("cover");
      if(!this.running && !(this.resumeAt>this.now())) {
        this.ctx.waitUntil(this.drain(true).catch(()=>console.warn("drain_interrupted")));
      }
      return accepted();
    } catch(e) {
      if(e instanceof ScopeError) return new Response(null,{status:503,headers:{"X-TP-Limit":"binding","Retry-After":"60"}});
      if(!(e instanceof BudgetError)) return response(503);
      if(protectedCommand(x) || e.reason==="notice")
        return new Response(null,{status:503,headers:{"X-TP-Limit":"local"}});
      this.busyUntil=e.daily ? this.tomorrow() : this.now()+e.delay;
      this.dailyUntil=e.daily ? this.busyUntil : 0;
      this.refillUntil=e.reason==="refill" ? this.busyUntil : 0;
      return this.busy(x,edge);
    }
  }
  tomorrow() { return this.now()+DAY-this.now()%DAY+1000; }
  drain(covered=false) {
    if(!this.running) this.running=this.pump(covered).finally(()=>{ this.running=null; });
    return this.running;
  }
  async pump(covered) {
    const db=this.db, start=this.now(), startOps=db.operations;
    if(this.env.FREE_PLAN_CONFIRMED!=="yes" ||
       db.run("SELECT scope FROM config WHERE id=1").scope!==db.scope) return;
    if(db.service.offline) return this.schedule("settle");
    let row=db.next();
    if(!row || row.due>start || this.resumeAt>start) return this.schedule("settle");
    // Alarm handlers have no pending watchdog on entry. Install one before I/O.
    if(!covered) {
      await this.schedule("cover");
      // Intake may have merged a warning or inserted a priority command
      // while we awaited alarm storage. Never dispatch the pre-await copy.
      row=db.next();
      if(!row || row.due>this.now() || this.resumeAt>this.now()) return this.schedule("settle");
    }
    try {
      // Priority commands (due=0) must remain available if optional GC fails.
      // /cleanup runs a single explicit batch only after the live role check.
      if(row.due!==0 && (!this.gc || start>=this.gc)) this.gc=db.collect();
      for(let i=0;i<16 && this.now()-start<12000;i++) {
        // Shared DO work (including concurrent intake) can only shorten the batch.
        // The final settle below schedules the remaining head, including priority jobs.
        if(i && (db.idleHint || db.operations-startOps>=BATCH_SQL)) break;
        if(i) row=db.next();
        if(!row || row.due>this.now()) break;
        try { await this.step(row); }
        catch(e) {
          if(e instanceof Delay) {
            db.delivery(()=>db.defer(row,e.ms,false));
            continue;
          }
          if(e instanceof OutboundBusy) {
            // No network request took place. Pause this batch without consuming
            // the job's delivery retries or churning every other task.
            this.resumeAt=this.now()+1000;
            break;
          }
          if(e instanceof BudgetError) throw e;
          this.recoverStep(row,e);
        }
      }
      this.storageFailures=0;
    } catch(e) {
      if(e instanceof BudgetError) {
        this.resumeAt=e.daily ? this.tomorrow() : this.now()+10000;
      } else {
        this.storageFailures=Math.min((this.storageFailures||0)+1,7);
        this.resumeAt=this.now()+Math.min(3600000,60000*2**(this.storageFailures-1));
        this.busyUntil=Math.max(this.busyUntil||0,this.resumeAt);
        console.warn("worker_storage_error");
      }
    }
    await this.schedule("settle");
  }
  recoverStep(row,error) {
    const db=this.db;
    db.delivery(()=>{
      const current=db.run("SELECT * FROM tasks WHERE id=?",row.id);
      if(!current || current.due===null) return;
      let job;
      try { job=JSON.parse(current.data); } catch { /* quarantine below */ }
      if(!job || typeof job.type!=="string" || error instanceof InvalidUser)
        return db.finish(current,"invalid");
      // Check the committed phase, not the pre-I/O snapshot. Never repeat an
      // ambiguous write, even if recording its result failed.
      if(current.phase==="sending") {
        if(!(error instanceof QueueFull) && db.meter.pending<319)
          return this.fail(current,job,"unknown");
        db.finish(current,"unknown");
        if(job.type==="create") {
          const u=db.user(job.uid,true);
          if(u?.creating===job.ticket) {
            u.blockedUntil=this.now()+7*DAY;
            this.cancelBuffer(u,"建话题结果不明",current.id);
            db.save(u);
          }
        } else this.releaseClaim(job);
      } else if(error instanceof QueueFull) {
        db.finish(current,"capacity");
        this.releaseClaim(job);
      } else {
        if(!db.defer(current,5000*2**current.tries)) this.releaseClaim(job);
      }
    });
  }
  async call(method,body,write,tier="admin",notification=false) {
    this.db.delivery(m=>{
      if(m.api>=this.db.limits.api) throw new BudgetError(true);
      if(m.api>=apiCeiling(this.db.limits,tier)) throw new Delay(this.tomorrow()-this.now());
      if(notification) {
        let wait;
        if(!this.db.take("receipt:"+body.chat_id,1,1000,ms=>wait=ms)) throw new Delay(wait);
      }
      if(!this.db.take("out",24,1000)) throw new OutboundBusy();
      m.api++;
      if(write) this.db.run("UPDATE tasks SET phase='sending' WHERE id=?",write.id);
    });
    return this.api(this.env,method,body);
  }
  async role(uid,tier) {
    if(!this.env.ADMIN_IDS.split(",").includes(String(uid))) return {denied:true};
    const r=await this.call("getChatMember",{chat_id:this.group,user_id:uid},undefined,tier);
    if(!r.ok) return r;
    return {ok:r.result?.user?.id===uid && ["creator","administrator"].includes(r.result?.status)};
  }
  async step(row) {
    const db=this.db,x=JSON.parse(row.data);
    const fail=(reason,code)=>db.delivery(()=>this.fail(row,x,reason,code));
    const retry=(seconds,target,identity=false)=>db.delivery(()=>{
      if(target) db.run("INSERT INTO rates VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=max(value,excluded.value),stamp=excluded.stamp",
        "retry:"+target,this.now()+seconds*1000,this.now());
      if(!db.defer(row,seconds*1000)) {
        this.releaseClaim(x,"重试已停止",row.id);
        if(identity) return staffReport(db,x,"identity",row.id,Math.max(15000,seconds*1000));
        if(x.type==="send") {
          const cause=!x.actor ? "【Telegram 限流】本次未转发。" : "";
          const text=cause+"投递重试已停止，任务 "+row.id+"，请核对后重发。";
          if(x.actor) this.notify(this.group,text,x.thread,x.ids?.[0]);
          else outcome(db,x.uid,text,x.ids?.[0]);
        }
      }
    });
    if(row.phase==="sending") return fail("unknown");
    if(business(x) && (paused(db.service,this.now()) ||
       (x.serviceEpoch||0)!==(db.service.epoch||0))) return db.delivery(()=>this.cancel(row,x,"服务暂停"));
    if(this.now()-row.born>DAY) return fail("expired");
    // Observe a short quiet period only at wake-up. Keep an absolute deadline
    // and avoid rewriting the due index or moving the alarm for every item.
    if((x.type==="flush" || x.type==="staffAlbum") && x.last && !row.tries && x.ids?.length<MEDIA.items) {
      const until=Math.min(row.born+MEDIA.hard,x.last+MEDIA.idle);
      if(until>this.now()) return db.delivery(()=>db.defer(row,until-this.now(),false));
    }
    // Flush only constructs a local send job. Recheck the actor at actual delivery.
    // Share a destination's 429 across ordinary posts and edits. Callback
    // acknowledgements and urgent management controls have separate scopes.
    const target=x.type==="staffResult" ? x.actor :
      x.type==="send" ? (x.actor?x.uid:this.group) :
      x.type==="notice" && x.chat>0 ? x.chat :
      ["receipt","quiz","answered"].includes(x.type) ? x.uid : undefined;
    if(target) {
      const until=db.run("SELECT value FROM rates WHERE id=?","retry:"+target)?.value;
      if(until>this.now()) throw new Delay(until-this.now());
    }
    if(x.type==="receipt") {
      if(x.kind==="ban" || x.kind==="banned") {
        const current=db.user(x.uid);
        if(!current?.ban) {
          if(x.kind==="ban") return db.delivery(()=>db.finish(row));
          x.text="【封禁（BAN）】封禁期间未转发。现已解封，不会自动补发。";
        }
      }
      const tier=x.kind==="ban"?"admin":x.kind==="outcome"?"outcome":"ordinary";
      // Recheck actionable advice at dispatch, including after 429 or
      // restart. Never replace the actual outcome of an earlier delivery.
      let current;
      const now=this.now();
      if(!["ban","banned","outcome"].includes(x.kind)) {
        const u=db.user(x.uid), v=db.flood(x.uid);
        current={ban:u?.ban,closed:u?.closed,until:v?.until,paused:paused(db.service,now),
          dayChanged:Math.floor(row.born/DAY)!==Math.floor(now/DAY),
          cooldown:u?.cooldown,blockedUntil:u?.blockedUntil,
          full:u && (u.verified==="trusted" || u.verified>now ? u.pending.length>=10 :
            u.challenge?.until>now && u.pending.length>=5)};
        if(x.retryAt && x.kind!=="quizWait" && v) current.retryAt=now+nextLimit(v,now,u?.verified==="trusted").wait;
      }
      const r=await this.call("sendMessage",receiptBody(x,now,current),row,tier,true);
      if(r.retry) return retry(r.retry,x.uid);
      if(!r.ok) return fail(r.unknown?"unknown":"failed",r.issue);
      if(!Number.isSafeInteger(r.result?.message_id) || r.result.message_id<=0 || r.result.chat?.id!==x.uid)
        return fail("unknown");
      return db.delivery(()=>db.finish(row));
    }
    const actor=x.type==="admin" ? x.uid : x.type==="flush" ? 0 : x.actor;
    if(actor) {
      const role=await this.role(actor,protectedCommand(x)?"admin":"ordinary");
      if(role.retry || role.unknown) {
        // A failure notice gets one fresh role check. Do not start another
        // series of role retries when the original lookup already exhausted.
        if(x.type==="staffResult") return fail("exhausted");
        return retry(role.retry || 3,undefined,true);
      }
      if(!role.ok) return fail("denied",role.issue);
    }
    if(x.type==="staffResult") {
      // A further denial may have joined while awaiting the role check.
      // Re-read before call() claims the task synchronously for delivery.
      const live=db.run("SELECT data FROM tasks WHERE id=? AND phase='ready' AND due IS NOT NULL",row.id);
      if(!live) return;
      const job=JSON.parse(live.data);
      if(job.type!=="staffResult" || job.actor!==actor || !actor || job.key!==x.key) return fail("invalid");
      const r=await this.call("sendMessage",staffBody(job),row,"ordinary",true);
      if(r.retry) return retry(r.retry,actor);
      if(!r.ok) return fail(r.unknown?"unknown":"failed",r.issue);
      if(r.result?.chat?.id!==actor || !Number.isSafeInteger(r.result?.message_id) ||
        r.result.message_id<=0) return fail("unknown");
      return db.delivery(()=>db.finish(row));
    }
    if(x.type==="staffAlbum") {
      // The role check above applies to this entire immutable batch. A fresh
      // second check runs on the send job, including after any Telegram retry.
      if(!actor || !Array.isArray(x.ids) || !x.ids.length || x.ids.length>MEDIA.items)
        return fail("invalid");
      return db.delivery(()=>{
        const u=db.user(x.uid);
        if(!u || u.thread!==x.thread || u.epoch!==x.epoch || u.ban || u.closed ||
           x.ids.some(mid=>mid<=(u.lastControl||0))) return this.cancel(row,x,"会话状态已改变");
        db.sendAlbum(row.id,x,x.ids);
      });
    }
    if(x.type==="admin" && (x.cmd==="/shutdown" || x.cmd==="/migrate")) return shutdown(this,row,x);
    if(control(x) || (x.type==="admin" && x.cmd==="/usage")) {
      const now=this.now();
      const text=x.cmd==="/usage" ? this.usage() : this.status(changeService(db,x,now),now);
      const result=await this.call("sendMessage",{chat_id:this.group,text},row);
      if(result.retry) return retry(result.retry);
      if(!result.ok) return fail(result.unknown?"unknown":"failed");
      return db.delivery(()=>db.finish(row));
    }
    if(x.type==="admin" && x.boundary) {
      return db.delivery(()=>{
        db.finish(row);
        if(db.take("boundary:"+x.uid,1,60000))
          this.notify(this.group,"服务刚恢复，本条回复未转发，请稍后重发。",x.thread);
      });
    }
    if(x.type==="admin" && x.cmd==="/unban" && x.inherited) {
      return db.delivery(()=>{
        db.finish(row);
        const u=db.service.generation && db.user(x.inherited);
        if(!db.inheritedBan(u))
          return this.notify(this.group,"未找到继承的封禁。当前话题请在话题内使用 /unban。");
        u.ban=false;
        u.rejectBefore=this.now();
        u.restrictionKind="ban";
        db.save(u);
        this.notify(this.group,"已解除用户 "+u.uid+" 的继承封禁，仍需重新验证。");
      });
    }
    if(x.type==="admin" && x.cmd==="/cleanup") return this.cleanup(row,x);
    if(x.type==="admin" && x.cmd==="/recover") return this.recover(row,x);
    if(["answer","private","admin"].includes(x.type)) {
      let u;
      try { u=await this.load(x.uid,x.thread); }
      catch(e) { if(e instanceof InvalidUser) throw e; return retry(5); }
      if(!u) return fail("unmapped");
      db.delivery(()=>{
        if(x.type==="private" && (u.ban || (x.pacedEpoch && x.pacedEpoch!==u.epoch))) {
          if(!u.lastActive && !db.inheritedBan(u)) db.save(u);
          if(u.ban && this.env.LEGACY_MODE==="import") return db.finish(row);
          return this.cancel(row,x,"会话状态已改变");
        }
        if(x.type==="admin" && !x.cmd && !x.event && !this.canReply(u,x))
          return this.cancel(row,x,"会话状态已改变");
        if(x.type==="admin" && !x.cmd && !x.event && !x.group &&
          db.promote(row,{type:"send",uid:u.uid,epoch:u.epoch,thread:u.thread,actor:x.uid,ids:[x.mid]})) {
          // Persist the initial mapping when importing a legacy conversation.
          if(!u.lastActive) db.save(u);
          return;
        }
        if(x.type==="admin") {
          const before=u.ban;
          if(this.superseded(u,x)) {
            if(x.event) return db.finish(row);
            db.finish(row,"cancelled");
            return staffReport(db,x,"superseded",row.id);
          }
          db.finish(row);
          this.manage(u,x);
          db.save(u);
          if(!before && u.ban) banNotice(db,u);
          return;
        }
        db.finish(row);
        if(x.type==="private") {
          if(u.lastActive && u.cooldown>this.now() && !u.closed) {
            if(!x.start) outcome(db,u.uid,"【未转发】验证进入冷却，请稍后重新验证。",x.mid);
            return;
          }
          if(this.incoming(u,x)) return;
        } else if(x.type==="answer") {
          if(!this.answer(u,x)) return;
        }
        db.save(u);
      });
      return;
    }
    // A retried confirmation must not contradict a newer moderation action.
    if(x.type==="notice" && x.topicUid) {
      const current=db.user(x.topicUid);
      if(!current || current.thread!==x.topicId ||
         (x.topicMid ? current.controlOrder?.topic!==x.topicMid || current.closed!==x.closed : current.epoch!==x.epoch))
        return db.delivery(()=>db.finish(row));
    }
    // A ban or silence can overtake queued private replies in the pump.
    const uid=x.type==="notice" ? x.chat : x.uid;
    let u=uid>0 ? db.user(uid) : undefined;
    if(uid>0 && ["quiz","notice","answerNotice","answered"].includes(x.type)) {
      const until=u?.ban?0:db.flood(uid)?.until;
      if(u?.ban || until>this.now()) {
        // A quiz rejected with 429 was never sent. Keep its original expiry
        // and defer only while this same challenge can still be answered.
        if(x.type==="quiz" && !u?.ban && u?.challenge?.token===x.token && until<u.challenge.until)
          return db.delivery(()=>db.defer(row,until-this.now(),false));
        return db.delivery(()=>{
          db.finish(row);
          if(x.type==="quiz") this.releaseClaim(x,"验证未完成");
        });
      }
    }
    if(x.type==="flush") {
      db.delivery(()=>{
        const a=u?.albums[x.k];
        if(!a || u.epoch!==x.epoch || (a.task && a.task!==row.id)) return this.cancel(row,x,"会话状态已改变");
        delete u.albums[x.k];
        db.save(u);
        const ids=a.task?x.ids:a.ids;
        if(!Array.isArray(ids) || !ids.length || ids.length>MEDIA.items ||
           (a.task && a.private!==(x.actor===0))) return db.finish(row,"invalid");
        db.sendAlbum(row.id,x,ids);
      });
      return;
    }
    const plan=this.plan(x,u);
    if(!plan && x.type==="send") return db.delivery(()=>this.cancel(row,x,"会话已改变或验证过期"));
    if(!plan && x.type==="topic" && x.mid && u?.thread===x.thread && u.controlOrder?.topic>x.mid)
      return db.delivery(()=>{
        db.finish(row,"cancelled");
        return staffReport(db,{type:"admin",uid:x.actor,mid:x.mid,thread:x.thread,cmd:x.closed?"/close":"/open"},
          "superseded",row.id);
      });
    if(!plan) return fail("cancelled");
    const tier=x.type==="notice" && x.chat===this.group || x.type==="topic"?"admin":"ordinary";
    const result=await this.call(...plan,row,tier);
    if(result.retry) return retry(result.retry,target);
    db.delivery(()=>{
      // Intake can commit a refusal interval while Telegram is answering.
      // Only reload paths which can persist a user after the network call.
      if(u && (x.type==="quiz" || x.type==="create" || result.missing || result.issue==="E202")) u=db.user(uid);
      if(!result.ok) {
        if(result.issue==="E202" && u && x.type==="send" && !x.actor && x.thread===u.thread) {
          setClosed(u,true,this.now());
          db.save(u);
        }
        if(result.missing && u && x.thread===u.thread && !x.actor && x.type==="send") {
          this.lost(u,false); db.save(u);
        }
        this.fail(row,x,result.unknown?"unknown":"failed",result.issue);
        return;
      }
      const r=result.result;
      if(x.type==="topic") {
        if(r!==true) return this.fail(row,x,"unknown");
        db.finish(row);
        return this.topicResult(x,true);
      }
      if(x.type==="quiz") {
        if(!Number.isSafeInteger(r?.message_id) || r.message_id<=0) return this.fail(row,x,"unknown");
        u.challenge.mid=r.message_id;
        db.save(u);
      }
      if(x.type==="create") {
        const t=r?.message_thread_id;
        if(!Number.isSafeInteger(t)||t<=1||db.threadTaken(t)) return this.fail(row,x,"unknown");
        u.thread=t;
        delete u.creating;
        this.release(u);
        db.save(u);
      }
      if(x.type==="send") {
        const list=x.ids.length>1?r:[r];
        if(!Array.isArray(list) || list.length!==x.ids.length ||
          new Set(list.map(item=>item?.message_id)).size!==list.length ||
          list.some(item=>!Number.isSafeInteger(item?.message_id) || item.message_id<=0))
          return this.fail(row,x,"partial",undefined,Array.isArray(list) && list.length<x.ids.length &&
            new Set(list.map(item=>item?.message_id)).size===list.length &&
            list.every(item=>Number.isSafeInteger(item?.message_id) && item.message_id>0)?list.length:undefined);
        // Telegram batch methods return MessageId only. Check any extra routing
        // evidence when supplied, never infer a successful route from partial results.
        if(!x.actor && list.some(item=>
          ((x.ids.length===1 || item.chat!==undefined) && item.chat?.id!==this.group) ||
          ((x.ids.length===1 || item.message_thread_id!==undefined) && item.message_thread_id!==u.thread))) {
          for(const item of list) if(item.chat?.id===this.group) db.push({type:"remove",mid:item.message_id});
          u=db.user(uid);
          this.lost(u,false); db.save(u);
          const wrongGroup=list.some(item=>Number.isSafeInteger(item.chat?.id) && item.chat.id!==this.group);
          return this.fail(row,x,"misrouted",wrongGroup?"E102":"E206");
        }
      }
      db.finish(row);
    });
  }

  status(state,now) {
    const db=this.db, size=db.sql.databaseSize;
    const m=JSON.parse(db.run("SELECT usage FROM config WHERE id=1").usage);
    const pending=Math.max(0,(m.pending||0)-1);
    const reason=intakeLimit({...m,read:m.read+db.outsideReads,pending},size,db.limits);
    const causes=[];
    if(paused(state,now)) causes.push("管理员暂停");
    if(reason) causes.push(reason);
    if(size>LIMITS.bytes && reason!=="存储") causes.push("存储");
    const global=m.buckets?.global;
    if(global && global.value+Math.max(0,now-global.stamp)*120/60000<1)
      causes.push("全局限流");
    if(!causes.length && this.busyUntil>now) causes.push("暂时限流或存储退避");
    const lines=[report(state,now),
      "实际接收 · "+(causes.length?"暂停（"+causes.join("、")+"）":"可接收"),
      "业务更新 "+m.received+" / "+db.limits.updates+"，管理预留 "+m.reserved+" / "+LIMITS.reserve,
      "待处理 "+pending+"，存储 "+(size/1048576).toFixed(2)+" / "+LIMITS.bytes/1048576+" MiB"];
    if(reason && reason!=="队列" && reason!=="存储")
      lines.push("每日额度于北京时间 08:00 重置。");
    if(size>=LIMITS.pressure) lines.push("存储压力较高。用 /cleanup 清理。若无改善请检查 Cloudflare 存储用量。");
    return lines.join("\n");
  }

  usage() {
    const db=this.db;
    const m=JSON.parse(db.run("SELECT usage FROM config WHERE id=1").usage);
    const day=Math.floor(this.now()/DAY);
    const today=m.day===day;
    const d=today && m.denials || {};
    const writes=today && m.writeKinds || {};
    const writeLimit=Math.floor(LIMITS.writes*LIMITS.ingress);
    const writeLeft=Math.max(0,writeLimit-(today?m.write:0));
    const alerts=m.alerts?.day===day ? m.alerts : {};
    const date=new Date(day*DAY).toISOString().slice(0,10);
    return [
      "TPChatbot 用量 · "+date+" UTC",
      "业务更新 "+(today?m.received:0)+" / "+db.limits.updates,
      "私聊媒体 "+(today?m.media||0:0)+" / "+MEDIA.daily+" 项，含相册 "+(today?m.mediaGroups||0:0)+" 组",
      "媒体拒绝 "+((today?m.mediaRejected||0:0)+(db.rejectDay===day?db.rejects:0))+
        "（含边缘估算），相册疑似缺项 "+(today?m.mediaClipped||0:0)+"，接口部分成功 "+(today?m.mediaPartial||0:0),
      "拒绝提示入队 "+(today?m.rejectionsSent||0:0)+" / "+feedbackLimit(db)+"（常规池）",
      "首次提示补充池 "+(today?m.firstAlerts||0:0)+" / "+firstLimit(db)+"，未完成通知 "+(today?m.unreported||0:0),
      "私聊拒绝（已登记） · 超速 "+(d.limited||0)+"，窗口 "+(d.window||0)+"，暂存满 "+(d.full||0)+
        "，相册 "+(d.album||0)+"，媒体日限 "+(d.daily||0)+"，封禁 "+(d.banned||0)+
        "，暂停 "+((d.muted||0)+(d.pause||0))+"，关闭 "+(d.closed||0)+"，待核对 "+(d.blocked||0)+
        "，积压 "+(d.backlog||0)+"，验证 "+((d.quizWait||0)+(d.cooldown||0))+"，迟到或边界 "+((d.boundary||0)+(d.late||0)),
      "管理限流 "+(today?m.staffLimited||0:0)+"，管理任务失败 "+(today?m.staffFailed||0:0)+
        "，管理提醒未完成 "+(today?m.staffUnreported||0:0),
      "管理取消 "+(today?m.staffCancelled||0:0)+"，保护指令限流 "+(today?m.controlDrops||0:0),
      "拒绝未提示 "+(today?m.denialSkipped||0:0)+"（DO 因额度或节流跳过）",
      "API 普通上限 "+apiCeiling(db.limits)+"，结果预留 "+(apiCeiling(db.limits,"outcome")-apiCeiling(db.limits))+
        "，管理预留 "+(db.limits.api-apiCeiling(db.limits,"outcome")),
      "管理指令共用预留 "+(today?m.reserved||0:0)+" / "+LIMITS.reserve,
      "最近用户清理 · 扫描 "+(m.gcStats?.scanned||0)+"，移除 "+(m.gcStats?.removed||0),
      "停服和恢复提示 "+(today?m.pauseNotices||0:0)+" / "+LIMITS.pauseNotices,
      "Telegram API 预算已用 "+(today?m.api:0)+" / "+db.limits.api+"（含预扣）",
      "故障提醒 · 私聊授权 "+((alerts.users||0)-(alerts.offline||0))+"，离线预扣 "+(alerts.issued||0)+
        "，管理群尝试 "+(alerts.attempts||0)+"，日告警 "+(({sending:"结果待核对",retry:"等待重试",sent:"已发送",
          failed:"失败",unknown:"未确认"})[alerts.daily?.state]||"无"),
      "SQL 估算读取 "+(today?m.read+db.outsideReads:0)+" / "+LIMITS.reads+" 行",
      "SQL 估算写入 "+(today?m.write:0)+" / "+LIMITS.writes+" 行",
      "写入分项 · 接收 "+(writes.intake||0)+"，投递 "+(writes.delivery||0)+"，清理 "+(writes.cleanup||0)+
        "，其他 "+(writes.other||0)+"。距接收保护线 "+writeLeft+" 行",
      "暂停接收阈值 · 读 "+Math.floor(LIMITS.reads*LIMITS.ingress)+" 行，写 "+Math.floor(LIMITS.writes*LIMITS.ingress)+" 行",
      "数据库 "+(db.sql.databaseSize/1048576).toFixed(2)+" / "+LIMITS.bytes/1048576+" MiB",
      "其他待处理任务 "+Math.max(0,m.pending-1),
      "仅本机器人应用估算，非账户账单。每日计数在 UTC 00:00 重置。"
    ].join("\n");
  }

  releaseClaim(x,cause,task) {
    if(x.type==="topic") return this.topicResult(x,false);
    const db=this.db;
    if(!["create","quiz","flush"].includes(x.type)) return;
    // Read the original buffer before service-epoch normalization. A stale
    // retry must never clear a newer challenge or topic creation.
    const u=db.user(x.uid,x.type!=="flush");
    if(!u) return;
    if(x.type==="flush") delete u.albums[x.k];
    else {
      if(x.type==="create") {
        if(!x.ticket || u.creating!==x.ticket) return;
        delete u.creating;
      } else {
        if(!x.token || u.challenge?.token!==x.token) return;
        delete u.challenge;
        if(!u.pending.length && task && !u.ban)
          outcome(db,u.uid,"验证题未确认，请核对任务 "+task+"。");
      }
      this.cancelBuffer(u,cause||(x.type==="quiz"?"验证未完成":"话题创建未完成"),task);
    }
    db.save(u);
  }
  cancel(row,x,cause) {
    const db=this.db;
    if(x.type==="quiz" || x.type==="create") {
      db.finish(row);
      return this.releaseClaim(x,cause);
    }
    if(x.actor || x.type==="admin") {
      db.finish(row,"cancelled");
      return staffReport(db,x,cause==="服务暂停"?"paused":"changed",row.id);
    }
    if(!(x.type==="send" || x.type==="flush" || (x.type==="private" && !x.start))) return db.finish(row);
    const ids=x.ids||[x.mid];
    db.finish(row,"cancelled");
    outcome(db,x.uid,"【未转发】"+cause+"，本批 "+ids.length+" 项已取消。任务 "+row.id,Math.min(...ids));
  }
  fail(row,x,reason,code,count) {
    if(reason==="partial" && x.type==="send" && x.ids?.length>1) {
      const m=this.db.meter;
      m.mediaPartial=(m.mediaPartial||0)+1;
    }
    this.db.finish(row,reason,code);
    if(reason==="expired") {
      // The sending phase was handled first. These jobs never reached the API.
      this.releaseClaim(x,"任务已过期",row.id);
      if(x.type==="admin" || x.actor) return staffReport(this.db,x,"expired",row.id);
      if(x.type==="send" || x.type==="flush" || (x.type==="private" && !x.start)) {
        const ids=x.ids||[x.mid];
        outcome(this.db,x.uid,"【未转发】任务已过期，本批 "+ids.length+" 项已取消。任务 "+row.id,Math.min(...ids));
      }
      return;
    }
    // Don't treat an ambiguous create as safe to repeat. The ticket is the topic suffix.
    if(reason!=="unknown" || x.type!=="create") this.releaseClaim(x,undefined,row.id);
    else {
      const u=this.db.user(x.uid,true);
      if(u?.creating===x.ticket) {
        u.blockedUntil=this.now()+7*DAY;
        this.cancelBuffer(u,"建话题结果不明",row.id);
        this.db.save(u);
        this.notify(this.group,"建话题结果不明，任务 "+row.id+"。请核对并处置未关联话题「会话 "+
          x.ticket.slice(0,10)+"」，再在 General 用 /recover "+row.id+" 重置。");
      }
    }
    if(reason!=="cancelled" && reason!=="denied" && x.type==="send") {
      const text=reason==="partial" && x.ids?.length>1 ?
        "本批 "+x.ids.length+" 项未能确认全部投递，可能部分已送达。"+
        (count===undefined?"返回编号异常。":"Telegram 仅返回 "+count+" 项，无法确定具体缺项。")+
        "引用首项仅用于定位，请先核对，勿整组重发。" :
        reason==="failed" && code==="E202" ? closedText(x.ids?.length>1) :
        reason==="failed" && code==="E201" ? "【未转发】原话题已失效，请重新验证后补发。" :
        reason==="failed" && x.type==="send" ? "【转发失败】Telegram 拒绝转发，请联系管理员核对。" :
        "未能确认投递，请联系管理员核对。";
      if(x.actor) this.notify(this.group,text+"任务 "+row.id,x.thread,x.ids?.[0]);
      else outcome(this.db,x.uid,text+"任务 "+row.id,x.ids?.[0]);
    }
  }

  // Authorized, single-use reset. Do not guess the destination or resend old IDs.
  recover(row,x) {
    const db=this.db;
    db.tx(()=>{
      db.finish(row);
      const record=db.run("SELECT data FROM tasks WHERE id=? AND phase='unknown'",x.task);
      const task=record && JSON.parse(record.data);
      const u=task?.type==="create" && db.user(task.uid);
      if(!u || u.thread || !u.creating || u.creating!==task.ticket) {
        return this.notify(this.group,"没有匹配的待核对任务。");
      }
      delete u.creating;
      delete u.blockedUntil;
      db.run("DELETE FROM tasks WHERE id=?",x.task);
      this.lost(u);
      db.save(u);
      this.notify(this.group,"任务已重置，未重放消息。");
    });
  }

  // Scheduled passes only reclaim expired local records. Never probe Telegram.
  scheduledCleanup() {
    if(this.env.FREE_PLAN_CONFIRMED!=="yes" || this.installing || this.restoring) return;
    const cfg=this.db.run("SELECT scope,usage FROM config WHERE id=1");
    if(cfg.scope!==this.db.scope) return;
    const m=JSON.parse(cfg.usage);
    if(m.provisional || m.service?.offline) return;
    if(m.pending && !this.running) return this.schedule("repair");
    if(!(m.nextGc>this.now())) this.pressureCheck=this.gc=this.db.collect();
  }

  async cleanup(row,x) {
    const db=this.db;
    if(db.sql.databaseSize>=LIMITS.pressure) {
      const started=this.now();
      try {
        this.pressureCheck=this.gc=db.collect(true);
      } catch(e) {
        if(e instanceof BudgetError) throw e;
        return db.tx(()=>{
          db.finish(row);
          this.notify(this.group,"清理失败，存储状态未确认。请检查 Cloudflare 存储和错误记录。",x.thread||undefined);
        });
      }
      const stats=JSON.parse(db.run("SELECT usage FROM config WHERE id=1").usage).gcStats;
      const size=db.sql.databaseSize;
      if(size<=LIMITS.bytes && this.busyUntil<=this.now()+5000) this.busyUntil=0;
      return db.tx(()=>{
        db.finish(row);
        const detail=stats?.at>=started ? "扫描 "+stats.scanned+" 条，移除 "+stats.removed+" 条。" :
          "已检查清理预算。";
        this.notify(this.group,"清理检查完成。"+detail+"存储 "+(size/1048576).toFixed(2)+" MiB。"+
          (size>LIMITS.bytes?"仍超限，请核对 Cloudflare 存储用量，勿连续重试。":"存储未超限。"),x.thread||undefined);
      });
    }
    const m=JSON.parse(db.run("SELECT usage FROM config WHERE id=1").usage);
    const target=db.run("SELECT uid,thread FROM users WHERE uid>? ORDER BY uid LIMIT 1",m.cursor||0);
    let probe;
    if(target?.thread && (!m.service?.generation || db.lookup(target.thread)===target.uid)) {
      probe=await this.call("sendChatAction",{chat_id:this.group,message_thread_id:target.thread,action:"typing"});
      if(probe.retry) return db.tx(()=>db.defer(row,probe.retry*1000));
    }
    db.tx(budget=>{
      db.finish(row);
      budget.cursor=target?.uid||0;
      let text=target?"本次检查 1 条，未清除。再次执行可继续。":"已完成一轮检查。";
      if(probe?.missing) {
        const u=db.user(target.uid);
        if(u?.thread===target.thread) {
          this.lost(u);
          db.save(u);
          text="已重置 1 条失效映射，保留封禁记录。";
        }
      }
      this.notify(this.group,text,x.thread||undefined);
    });
  }
}
