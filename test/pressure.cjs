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
  async fetch(req){
    const mode=new URL(req.url).pathname;
    if(mode!=="/load") return this.history(mode);
    for(let j=0;j<96;j++){
      const n=++this.id;
      const msg={type:"private",uid:n+100,mid:n,update:n,botId:"555",sent:Math.floor(this.clock/1000)};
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
    }
    const m=JSON.parse(this.bot.db.run("SELECT usage FROM config").usage);
    return Response.json({received:m.received,api:m.api,write:m.write,kinds:m.writeKinds,pending:m.pending});
  }
}`;
async function main(){
  const convert=convertV4MiniflareOptions|| (x=>x);
  const mf=new Miniflare(convert({
    modulesRoot:root,compatibilityDate:"2025-10-01",
    modules:[{path:path.join(root,"local-pressure.js"),type:"ESModule",contents},
      ...fs.readdirSync(path.join(root,"src")).filter(n=>n.endsWith(".js")).map(n=>
        ({type:"ESModule",path:path.join(root,"src",n)}))],
    durableObjects:{BOT:{className:"Load",useSQLite:true}},
    outboundService:async()=>{throw Error("Network disabled");}
  }));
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
