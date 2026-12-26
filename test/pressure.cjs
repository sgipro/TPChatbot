// Optional three-day regression. Real local workerd SQLite, simulated clock
// and Telegram, no live bindings. Invocations are batched for test speed.
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const {Miniflare,convertV4MiniflareOptions}=require("miniflare");
const root=path.resolve(__dirname,"..");
const contents=`import {DurableObject} from "cloudflare:workers";
import {Engine} from "./src/bot.js";
import {DAY} from "./src/store.js";
export default {fetch(req,env){return env.BOT.get(env.BOT.idFromName("local")).fetch(req);}};
export class Load extends DurableObject {
  constructor(ctx,env){
    super(ctx,env);
    this.clock=(Math.floor(Date.now()/DAY)+1)*DAY;
    this.id=0;
    this.jobs=[];
    const local={storage:ctx.storage,waitUntil:p=>this.jobs.push(p)};
    const conf={BOT_TOKEN:"555:"+"A".repeat(32),ADMIN_IDS:"33",SUPERGROUP_ID:"-100123",
      LEGACY_MODE:"fresh",FREE_PLAN_CONFIRMED:"yes"};
    this.bot=new Engine(local,conf,()=>this.clock,
      async (_,method,b)=>({ok:true,result:{message_id:this.id,chat:{id:b.chat_id}}}));
  }
  async alarm(){await this.bot.drain();}
  async fetch(){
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
  } finally {await mf.dispose();}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
