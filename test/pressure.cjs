// Optional multi-day regression. Real local workerd SQLite, simulated clock
// and Telegram, no live bindings. Invocations are batched for test speed.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {Miniflare,convertV4MiniflareOptions}=require("miniflare");
const root=path.resolve(__dirname,"..");
const contents=`import {DurableObject} from "cloudflare:workers";
import {Engine} from "./src/bot.js";
import {DAY} from "./src/store.js";
import {changeService} from "./src/service.js";
export default {fetch(req,env){
  return env.BOT.get(env.BOT.idFromName(new URL(req.url).pathname)).fetch(req);
}};
export class Load extends DurableObject {
  constructor(ctx,env){
    super(ctx,env);
    this.clock=(Math.floor(Date.now()/DAY)+1)*DAY;
    this.id=0;
    this.jobs=[];
    const local={storage:ctx.storage,waitUntil:p=>this.jobs.push(p)};
    const conf={BOT_TOKEN:"555:"+"A".repeat(32),ADMIN_IDS:"33",SUPERGROUP_ID:"-100123",
      LEGACY_MODE:"fresh",FREE_PLAN_CONFIRMED:"yes"};
    this.forwards=[];
    this.restart=()=>new Engine(local,conf,()=>this.clock,async (_,method,b)=>{
      if(method.startsWith("forward")) this.forwards.push([b.from_chat_id,b.message_id]);
      if(method==="closeForumTopic" || method==="reopenForumTopic") return {ok:true,result:true};
      if(method==="createForumTopic") return {unknown:true};
      if(method==="getChatMember")return {ok:true,result:{user:{id:b.user_id},status:"administrator"}};
      return {ok:true,result:{message_id:this.id||1,chat:{id:b.chat_id},message_thread_id:b.message_thread_id}};
    });
    this.bot=this.restart();
  }
  async alarm(){await this.bot.drain();}
  async history(mode) {
    if(!this.id) {
      // Recover 10,800 updates before midnight, beyond both old failure points.
      this.clock+=22.5*3600000;
      this.start=this.clock;
      const db=this.bot.db;
      if(mode==="/pause" || mode==="/many") {
        changeService(db,{cmd:"/pause",mid:1},this.start-46000000);
        changeService(db,{cmd:"/resume",mid:2},this.start-5000);
      }
      db.tx(()=>{
        for(const uid of [mode==="/many"?100:11,12]) db.save({uid,thread:uid+80,epoch:1,verified:"trusted",
          ban:false,closed:false,albums:{},pending:[],closeRanges:uid===11 && mode==="/closed" ?
            [[this.start/1000-46000,this.start/1000-5]]:undefined});
      });
      if(mode==="/cycles"){
        for(const [cmd,mid,age] of [["/ban",151,46000000],["/unban",152,410000],
          ["/ban",153,300000],["/unban",154,15000],["/trust",155,5000]]) {
          this.clock=this.start-age;
          const r=await this.bot.accept({type:"admin",botId:"555",uid:33,thread:91,
            sent:Math.floor(this.clock/1000),update:100000+mid,mid,cmd});
          if(r.status!==200)throw Error("control failed");
          await Promise.all(this.jobs.splice(0));
        }
        const user=db.user(11);
        if(user.ban || user.verified!=="trusted" || user.restrictions?.length!==1)
          throw Error("missing previous ban");
        this.clock=this.start;
      }
    }
    const deliver=async (uid,mid,sent)=>{
      const r=await this.bot.accept({type:"private",uid,mid,update:mid,botId:"555",sent});
      if(r.status!==200) throw Error(mode+" HTTP "+r.status+" at "+mid);
      await Promise.all(this.jobs.splice(0));
      if(this.bot.db.due()<=this.clock) await this.bot.drain();
    };
    const sender=n=>mode==="/many"?100+(n-1)%300:11;
    for(let i=0;i<100;i++){
      const n=++this.id;
      if(n===10801) this.bot=this.restart();
      await deliver(sender(n),n,this.start/1000-45500+3*n);
      this.clock+=500;
    }
    const db=this.bot.db;
    const stats=()=>JSON.parse(db.run("SELECT usage FROM config").usage);
    if(this.id===10800) this.previous=stats();
    if(this.id===15000) {
      await deliver(sender(9999),9999,this.start/1000-45500+3*9999);
      await deliver(12,90000,this.clock/1000);
      await deliver(sender(1),90001,this.clock/1000);
    }
    const m=stats();
    return Response.json({first:this.previous?.write,second:m.write,pending:m.pending,received:m.received,
      registered:this.previous?.denials?.late,cost:this.previous?.historyCost,
      secondLate:m.denials?.late||0,forwards:this.forwards});
  }
  async run(x) {
    const r=await this.bot.accept({...x,botId:"555"});
    await Promise.all(this.jobs.splice(0));
    if(this.bot.db.due()<=this.clock)await this.bot.drain();
    if(r.status!==200)throw Error("Unexpected "+r.status+" for "+x.mid);
  }
  seed(users=[11,12]) {
    this.bot.db.tx(()=>{
      for(const uid of users)this.bot.db.save({uid,thread:uid+80,epoch:1,verified:"trusted",ban:false,closed:false,albums:{},pending:[]});
    });
  }
  async control(mode,k) {
    if(mode.startsWith("/gate-")) {
      const buffer=mode==="/gate-full" || mode==="/gate-blocked";
      if(k===201)this.seed(buffer?[12]:[11,12]);
      if(!buffer && k===(mode==="/gate-before"?1850:300))
        await this.run({type:"admin",uid:33,thread:91,cmd:"/close",mid:k,update:100000+k,sent:this.clock/1000});
      if(mode==="/gate-reopen" && k===1910)
        await this.run({type:"admin",uid:33,thread:91,cmd:"/open",mid:k,update:100000+k,sent:this.clock/1000});
      if(buffer && k===1968) {
        for(let i=0;i<(mode==="/gate-full"?5:1);i++)
          await this.run({type:"private",uid:11,mid:19990+i,update:19990+i,group:"initial",media:true,sent:this.clock/1000});
        if(mode==="/gate-blocked") {
          const q=this.bot.db.user(11).challenge;
          await this.run({type:"answer",uid:11,mid:q.mid,choice:q.correct,token:q.token,cb:"bc",update:19999,sent:this.clock/1000});
        }
      }
      return;
    }
    if(k===201)this.seed();
    if(mode.startsWith("/mute")) {
      const burst=mode==="/mute-flow"?1968:mode==="/mute-mid"?1492:1960;
      if(k===burst) {
        for(let i=0;i<8;i++)await this.run({type:"private",uid:11,mid:19990+i,update:19990+i,
          sent:(this.start+2*DAY)/1000+15000});
        this.clock+=4000;
        await this.bot.drain();
        const v=this.bot.db.flood(11);
        if(v.until!==v.mutedAt+60000)throw Error("Missing automatic mute");
      }
      return;
    }
    if(mode!=="/cooldown") {
      let cmd;
      if(k===1850 || (mode!=="/before" && k===300))cmd="/ban";
      if(k===1910 || (mode!=="/before" && k===(mode==="/inside"?1820:400)))cmd="/unban";
      if(k===1920)cmd="/trust";
      if(cmd)await this.run({type:"admin",uid:33,thread:91,cmd,mid:k,update:100000+k,sent:Math.floor(this.clock/1000)});
    } else if(k===1850) {
      const send=async p=>{
        await this.run({...p,sent:Math.floor(this.clock/1000)});
        this.clock+=1200;
      };
      await send({type:"admin",uid:33,thread:91,cmd:"/reset",mid:1850,update:90001});
      await send({type:"private",uid:11,mid:30005,update:90002});
      const q=this.bot.db.user(11).challenge;
      for(let i=0;i<3;i++)await send({type:"answer",uid:11,mid:q.mid,choice:(q.correct+1)%4,token:q.token,cb:String(99001+i),update:99001+i});
      if(!this.bot.db.user(11).cooldown)throw Error("no cooldown");
    }
  }
  async replay(mode) {
    const db=this.bot.db;
    const stats=()=>JSON.parse(db.run("SELECT usage FROM config").usage);
    const gate=mode.startsWith("/gate-"),low=mode==="/gate-mid";
    const media=mode.startsWith("/media"),mute=mode.startsWith("/mute"),midLoad=mode==="/mute-mid";
    if(!this.seq) {
      this.seq=0;
      this.prior=stats();
      const u=db.user(11);
      if(gate) {
        if(mode==="/gate-full" ? u.pending.length!==5 : mode==="/gate-blocked" ?
          !(u.blockedUntil>this.clock) : u.closed===(mode==="/gate-reopen")) throw Error("Bad gate "+mode);
      } else if(media || mute) {
        const v=db.flood(11);
        if(media && (v.media.count!==100 || v.mediaStop!==this.start+2*DAY))
          throw Error("Missing personal media cap");
        if(mute && db.quiet(11)!==(mode==="/mute-flow"))throw Error("Bad mute timing");
        // The three accepted messages before the penalty are not replays.
        if(mute && this.forwards.length!==3)throw Error("Unexpected burst delivery");
        if(media && this.forwards.length!==100)throw Error("Unexpected media delivery");
        this.forwards=[];
      } else {
        // Original sends span seconds 15030..42000 of day three.
        const first=this.start+2*DAY+15030000,last=first+899*30000;
        const prior=u.restrictions?.[0];
        if(mode==="/cooldown" ? !(u.cooledAt>last && u.cooldown<=this.clock) :
          u.ban || u.verified!=="trusted" || !(u.restrictedAt>last) ||
          (mode==="/inside" && !(prior?.[0]<first && prior[1]>last)) ||
          (mode==="/gap" && !(prior?.[1]<first)) || (mode==="/before" && prior))
          throw Error("Bad interval fixture "+mode);
      }
    }
    for(let j=0;j<100;j++) {
      const n=++this.seq,mid=20000+n;
      let sent=(this.start+2*DAY)/1000+15000+(midLoad?7:30)*n;
      if(media)sent=(this.start+DAY)/1000+(mode==="/media-inside"?76200:60200)+10*n;
      if(mode==="/mute-inside")sent=(this.start+2*DAY)/1000+58771+Math.floor(n/16);
      if(low)sent=(this.start+2*DAY)/1000+9500+5*n;
      if(mode==="/gate-six" || mode==="/gate-four")sent=Math.floor(this.clock/1000)-(mode==="/gate-six"?6:4);
      const item={type:"private",uid:11,mid,update:mid,sent,media};
      if(["/gate-before","/gate-blocked","/gate-full"].includes(mode)) {
        const r=await this.bot.accept({...item,botId:"555"});
        if(r.status!==503 || r.headers.get("X-TP-Limit")!=="local" || r.headers.has("X-TP-Ack"))
          throw Error("Expected local retry, got "+r.status+" at "+mid);
      } else await this.run(item);
      this.clock+=mode==="/gate-full"?150:mode==="/gate-six" || mode==="/gate-four"?2500:500;
    }
    if(this.seq<(low?4800:midLoad?3600:900))return Response.json({step:this.seq});
    const end=stats();
    if(low && (end.denials.closed!==32 || !(end.historyCost>0 && end.historyCost<=12800)))
      throw Error("Unbounded active closure");
    if(midLoad && (end.denials.late!==32 || !(end.historyCost>0 && end.historyCost<=12800)))
      throw Error("Unbounded earlier refusals");
    if(end.pending || end.received!==this.prior.received || (!low && !midLoad && end.api!==this.prior.api))
      throw Error("Historical messages consumed live admissions or queued work");
    const write=end.write;
    const x={type:"private",uid:12,mid:32000,update:32000,sent:Math.floor(this.clock/1000)};
    await this.run(x);
    const live=this.forwards.slice();
    this.bot=this.restart();
    this.clock+=10000;
    await this.run(x);
    this.clock=this.start+3*DAY+2100;
    this.bot=this.restart();
    await this.run(x);
    this.clock+=5000;
    await this.run(x);
    return Response.json({seq:this.seq,prior:this.prior.write,write,live,final:this.forwards,pending:stats().pending});
  }
  async fetch(req){
    const mode=new URL(req.url).pathname;
    const media=mode.startsWith("/media");
    const recovered=mode.startsWith("/gate-") || media || mode.startsWith("/mute") || ["/before","/gap","/cooldown","/inside"].includes(mode);
    if(!recovered && mode!=="/load") return this.history(mode);
    if(!this.id)this.start=this.clock;
    // Reach the last 4,096 rows of headroom by normal traffic, never by
    // seeding usage counters. Leave enough daily admissions for live users.
    const dayThree=2*2880,stop=dayThree+(mode==="/gate-mid"?1200:mode==="/mute-mid"?1500:1968);
    if(recovered && this.id===stop)return this.replay(mode);
    for(let j=0;j<96 && (!recovered || this.id<stop);j++){
      const n=++this.id;
      if(recovered && !media && n>dayThree)await this.control(mode,n-dayThree);
      const msg={type:"private",uid:n+100,mid:n,update:n,botId:"555",sent:Math.floor(this.clock/1000)};
      // Shift the last 100 day-two admissions so all simulated photo
      // updates will be less than 24 hours old during next-day replay.
      if(media && n>2880+1900 && n<=2880+2000) {
        if(n===2880+1901){this.seed();this.clock=this.start+DAY+73000000;}
        Object.assign(msg,{uid:11,mid:25000+n,media:true,sent:this.clock/1000});
      }
      let res=await this.bot.accept({...msg});
      // Daily backoff includes a one-second safety margin. Retry that same
      // update after the margin and keep subsequent samples on the clock.
      if(n>1 && (n-1)%2880===0) {
        if(res.status!==503) throw Error("Expected UTC rollover guard");
        this.clock+=1100;
        res=await this.bot.accept({...msg});
      }
      await Promise.all(this.jobs.splice(0));
      const expected=(n-1)%2880<2000 ? 200:503;
      if(res.status!==expected)throw Error("Unexpected status "+res.status+" for item "+n);
      this.clock=Math.floor(this.clock/30000)*30000+30000;
      // Keep the first over-budget request to exercise the UTC retry guard.
      if(media && n===2880+2001){this.id=dayThree;this.clock=this.start+2*DAY;}
    }
    const m=JSON.parse(this.bot.db.run("SELECT usage FROM config").usage);
    return Response.json({received:m.received,api:m.api,write:m.write,kinds:m.writeKinds,pending:m.pending});
  }
}`;
async function main(){
  const convert=convertV4MiniflareOptions|| (x=>x);
  const create=()=>new Miniflare(convert({
    modulesRoot:root,compatibilityDate:"2025-10-01",
    modules:[{path:path.join(root,"local-pressure.js"),type:"ESModule",contents},
      ...fs.readdirSync(path.join(root,"src")).filter(n=>n.endsWith(".js")).map(n=>
        ({type:"ESModule",path:path.join(root,"src",n)}))],
    durableObjects:{BOT:{className:"Load",useSQLite:true}},
    outboundService:async()=>{throw Error("Network disabled");}
  }));
  // Bound the local workerd process to a handful of independent SQLite
  // fixtures at a time. Never reset an instance within a replay.
  let mf=create();
  try {
    for(let day=1;day<=3;day++){
      let stats;
      for(let i=0;i<30;i++){
        const res=await mf.dispatchFetch("https://example.invalid/load");
        if(!res.ok)throw Error((await res.text()).slice(0,300));
        stats=await res.json();
      }
      assert.equal(stats.received,2000);
      assert.equal(stats.api,2000);
      assert.equal(stats.pending,0);
      assert.ok(stats.write<59280);
      assert.equal(Object.values(stats.kinds).reduce((a,b)=>a+b,0),stats.write);
      console.log("PASS day",day,stats);
    }
    for(const mode of ["gate-active","gate-mid","gate-reopen","gate-before","gate-full","gate-blocked","gate-four","gate-six",
      "mute","mute-mid","mute-flow","mute-inside","media","media-inside","before","gap","cooldown","inside"]) {
      if(["gate-active","gate-full","mute","media","gap"].includes(mode)) {
        await mf.dispose();
        mf=create();
      }
      let stats;
      const midLoad=mode==="mute-mid" || mode==="gate-mid",count=mode==="gate-mid"?4800:midLoad?3600:900;
      for(let i=0;i<150 && stats?.seq!==count;i++) {
        const res=await mf.dispatchFetch("https://example.invalid/"+mode);
        if(!res.ok)throw Error((await res.text()).slice(0,300));
        stats=await res.json();
      }
      assert.equal(stats.seq,count);
      assert.equal(stats.prior<59280-4096,midLoad);
      assert.ok(stats.write<59280 && stats.write>=stats.prior);
      assert.ok(stats.write-stats.prior<=(midLoad?1000:10));
      assert.deepEqual(stats.live,[[12,32000]]);
      assert.deepEqual(stats.final,stats.live);
      assert.equal(stats.pending,0);
      console.log("PASS delayed replay",mode,stats);
    }
    await mf.dispose();
    mf=create();
    for(const mode of ["pause","closed","many","cycles"]){
      let stats;
      for(let i=0;i<150;i++){
        const res=await mf.dispatchFetch("https://example.invalid/"+mode);
        if(!res.ok)throw Error((await res.text()).slice(0,300));
        stats=await res.json();
      }
      if(mode==="many")assert.ok(stats.registered>=250 && stats.registered<1000);
      else assert.equal(stats.registered,32);
      assert.ok(stats.cost<=12800);
      assert.equal(stats.secondLate,0);
      assert.deepEqual(stats.forwards,[[12,90000],[mode==="many"?100:11,90001]]);
      assert.equal(stats.received,2);
      assert.equal(stats.pending,0);
      assert.ok(stats.first<(mode==="many"?13000:1000) && stats.second<1000);
      console.log("PASS 15000 delayed across UTC rollover",mode,stats);
    }
  } finally {await mf.dispose();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
