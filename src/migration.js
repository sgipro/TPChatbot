import {inspectBot} from "./diagnostics.js";
import {describe} from "./issues.js";
import {DAY, LIMITS} from "./store.js";

const closed=()=>["Not found",404];
const busy=()=>["正在更换或限流中，请至少等待 60 秒再刷新。",429];
const failed=()=>["更换未确认，服务仍停用。请核对配置并至少等待 60 秒再从原换机页重试。",502];

// Only a verified, private /migrate confirmation can authorize crossing the
// stored bot boundary. All ordinary transactions still require the live scope.
export async function migrate(bot,{id,target,newBot,issued},setup,hook) {
  const {env,db}=bot, now=bot.now();
  const cfg=db.run("SELECT scope,usage FROM config WHERE id=1");
  const stop=JSON.parse(cfg.usage).service?.offline;
  const plan=stop?.migration;
  if(!plan || stop.id!==id || stop.phase!=="stopped" || stop.target!==target ||
     cfg.scope!==plan.from+":"+env.SUPERGROUP_ID+":fresh" ||
     db.scope!==newBot+":"+env.SUPERGROUP_ID+":fresh" || plan.from===newBot) return closed();
  if(plan.to && String(plan.to)!==newBot) return ["E109 新机器人 ID 与私聊确认的目标不符。",409];
  if(!env.ADMIN_IDS.split(",").includes(String(stop.uid))) return ["发起人已不在管理员名单内。",403];
  if(plan.started && (plan.started.bot!==newBot || plan.started.hook!==hook))
    return ["注册结果待核对，请使用原申请的新机器人和消息密钥重试。",409];
  if(!plan.started && now-stop.since>DAY) return ["申请已过期，请恢复旧机器人后重新申请。",410];
  if([plan.hook,stop.setup].includes(hook) || [hook,plan.hook,stop.setup].includes(setup))
    return ["请使用两把独立的全新密钥。",403];
  if(bot.installing || bot.restoring || stop.next>now) return busy();
  if(issued<stop.since || issued<=(stop.issued||0)) return ["请刷新换机页后重试。",403];

  // Limit the exception to the exact old scope and a single durable lease.
  const tx=fn=>db.tx(fn,false,cfg.scope);
  const claim=tx(m=>{
    const s=m.service?.offline;
    if(s?.id!==id || s.phase!=="stopped" || !s.migration || s.next>now ||
       s.issued!==stop.issued || m.pending || db.due()!==undefined) return closed();
    if(db.run("SELECT 1 FROM used_setup_keys WHERE digest IN (?,?)",setup,hook)) return closed();
    const count=7; // identity, group, bot role, human role, hook check, register, verify
    if(m.api+count>db.limits.api || m.write>LIMITS.writes-64 || m.read>LIMITS.reads-128 ||
       db.sql.databaseSize>=LIMITS.pressure) return ["用量或存储受限，暂不能更换。",503];
    for(let i=0;i<count;i++) if(!db.take("out",24,1000)) return busy();
    m.api+=count;
    s.issued=issued;
    s.next=now+60000;
    return null;
  });
  if(claim) return claim;

  // Never cache an old-scope service in the new Engine, even on failure.
  const persist=fn=>tx(m=>{
    const s=m.service?.offline;
    if(s?.id!==id || s.issued!==issued || !s.migration || s.phase!=="stopped") throw Error("migration changed");
    return fn(s,m);
  });
  const call=async(method,body={})=>{
    const r=await bot.api(env,method,body);
    if(r.retry) persist(s=>{s.next=Math.max(s.next,bot.now()+1000*r.retry);});
    return r;
  };
  bot.restoring=true;
  try {
    const identity={};
    const issue=await inspectBot(bot,call,identity);
    if(issue) return [describe(issue),403];
    const admin=await call("getChatMember",{chat_id:bot.group,user_id:stop.uid});
    if(!admin.ok || admin.result?.user?.id!==stop.uid ||
       !["creator","administrator"].includes(admin.result.status)) return ["无法确认发起人的管理员身份。",403];
    const current=await call("getWebhookInfo");
    if(!current.ok || typeof current.result?.url!=="string") return failed();
    if(current.result.url && (!plan.started || current.result.url!==target))
      return ["新机器人已有 Webhook，未覆盖。请核对机器人和回调归属。",409];

    // Once setWebhook may have reached Telegram, never reopen the old bot.
    // A retry must use the same bot and secret and must not drop updates twice.
    const first=!plan.started;
    if(first) persist(s=>{
      if(bot.now()-s.since>DAY) throw Error("migration expired");
      s.migration.started={bot:newBot,hook};
    });
    const result=await call("setWebhook",{url:target,secret_token:env.WEBHOOK_SECRET,
      allowed_updates:["message","callback_query"],drop_pending_updates:first,max_connections:4});
    if(!result.ok || result.result!==true) {
      if(first && (result.retry || result.rejected))
        persist(s=>{delete s.migration.started;});
      return failed();
    }
    const info=await call("getWebhookInfo");
    if(!info.ok || info.result?.url!==target) return failed();
    db.serviceCache=persist((s,m)=>{
      if(s.migration.started?.bot!==newBot || s.migration.started.hook!==hook ||
         m.pending || db.due()!==undefined) throw Error("unexpected migration state");
      db.run("CREATE TABLE IF NOT EXISTS retired_topics (thread INTEGER PRIMARY KEY,uid INTEGER,generation INTEGER)");
      db.run("INSERT INTO used_setup_keys VALUES(?)",setup);
      db.run("INSERT OR IGNORE INTO used_setup_keys VALUES(?)",plan.hook);
      if(stop.setup) db.run("INSERT OR IGNORE INTO used_setup_keys VALUES(?)",stop.setup);
      db.run("UPDATE config SET scope=? WHERE id=1",db.scope);
      const at=bot.now();
      m.setup={key:setup,phase:"done",issued,day:Math.floor(at/DAY)};
      m.service={epoch:m.service.epoch,mid:m.service.mid,until:at,restoredAt:at,
        cutover:at,generation:(m.service.generation||0)+1};
      // No old-bot alert identity, retry or offline owner crosses cutover.
      // Keep all charges and daily counters.
      if(m.alerts) {
        delete m.alerts.recent;
        delete m.alerts.daily;
        delete m.alerts.temporary;
        delete m.alerts.quiet;
        delete m.alerts.offlineAdmin;
      }
      delete m.alertDay;
      m.botName=identity.username;
      delete m.menu;
      delete m.diagnostic;
      delete m.shutdownRequest;
      return m.service;
    });
    bot.installStatus=null;
    bot.noticeUntil.clear();
    db.bans.clear();
    db.cooldowns.clear();
    bot.mutedUntil.clear();
    return ["更换成功，已核对新 Webhook。已保留封禁，旧话题已隔离。请等一秒后私聊新机器人并重新验证。",200];
  } catch {
    return failed();
  } finally { bot.restoring=false; }
}
