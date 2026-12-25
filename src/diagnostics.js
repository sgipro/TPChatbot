import {menus} from "./commands.js";
import {BudgetError,DAY,LIMITS,intakeLimit} from "./store.js";
import {describe,scopeIssue,validGroup,failureCode} from "./issues.js";

const admin=m=>m?.user?.is_bot!==true && ["creator","administrator"].includes(m?.status);
const error=(r,fallback)=>r.retry?"E210":r.unknown||r.blocked?"E209":
  r.issue && r.issue!=="E208"?r.issue:fallback;

// Three read-only calls. A missing chat is not proof that its ID changed.
export async function inspectBot(bot,call,identity={}) {
  const me=await call("getMe",{});
  if(!me.ok) return error(me,"E110");
  if(me.result?.is_bot!==true || !Number.isSafeInteger(me.result.id)) return "E209";
  if(String(me.result.id)!==bot.env.BOT_TOKEN.split(":")[0]) return "E109";
  if(typeof me.result.username==="string" && /^[a-zA-Z0-9_]{5,32}$/.test(me.result.username))
    identity.username=me.result.username.toLowerCase();
  const group={chat_id:bot.group};
  const chat=await call("getChat",group);
  if(!chat.ok) return error(chat,"E103");
  if(!Number.isSafeInteger(chat.result?.id)) return "E209";
  if(chat.result.id!==bot.group) return "E102";
  if(chat.result.type!=="supergroup") return "E104";
  if(chat.result.is_forum!==true) return "E105";
  const self=await call("getChatMember",{...group,user_id:me.result.id});
  if(!self.ok) return error(self,"E106");
  if(self.result?.user?.id!==me.result.id) return "E209";
  if(self.result.status!=="administrator" || self.result.can_manage_topics!==true) return "E106";
}

// Verify the whole whitelist with one request regardless of its size.
export async function preflight(bot,call,identity) {
  const issue=await inspectBot(bot,call,identity);
  if(issue) return issue;
  const list=await call("getChatAdministrators",{chat_id:bot.group});
  if(!list.ok) return error(list,"E107");
  if(!Array.isArray(list.result)) return "E209";
  const live=new Set(list.result.filter(admin).map(m=>String(m.user?.id)));
  if(!bot.env.ADMIN_IDS.split(",").every(id=>live.has(id))) return "E107";
}

function failure(db,task,state,now) {
  const since=Math.max(now-7*DAY,state.cutover||0);
  const row=task ?
    db.run("SELECT id,phase,data FROM tasks WHERE id=? AND due IS NULL AND born>=?",task,since) :
    db.run("SELECT id,phase,data FROM tasks WHERE due IS NULL AND born>=? ORDER BY born DESC,id DESC LIMIT 1",since);
  if(!row) return task?"未找到该编号的近期失败记录。":"近 7 天未找到失败记录。";
  const data=JSON.parse(row.data);
  if((data.generation||0)!==(state.generation||0)) return "未找到本机器人的近期失败记录。";
  const label=({create:"创建话题",send:"转发或回复",quiz:"发送验证题",topic:"管理话题",
    admin:"管理操作",notice:"发送通知"})[data.type]||"消息处理";
  return "任务 "+row.id+" · "+label+"\n"+describe(failureCode(row.phase,data.code));
}

// A private, read-only probe. Never queue it, install alarms or update the
// binding. Only the original bot can check the original group's live role.
export function diagnose(bot,x) {
  const {env,db}=bot,now=bot.now();
  const reply=(ms=0)=>new Response(null,{headers:ms?{"X-Bucket-Wait":String(ms)}:{}});
  if(!env.ADMIN_IDS.split(",").includes(String(x.uid)) || x.botId!==env.BOT_TOKEN.split(":")[0] ||
     !x.sent || x.sent*1000>now+5000 || x.sent*1000<=now-60000) return reply();
  const cfg=db.run("SELECT scope,usage FROM config WHERE id=1");
  const [id,bound,mode]=cfg.scope.split(":");
  const usage=JSON.parse(cfg.usage),state=usage.service||{};
  if(id!==x.botId || mode!==env.LEGACY_MODE || !validGroup(bound) || state.offline ||
     x.sent*1000<=(state.cutover||0) || bot.installing || bot.restoring) return reply();
  const key=x.help?"menu":"diagnostic";
  if(x.recipient && x.recipient!==usage.botName) return reply();
  if(usage[key]?.next>now) return reply(usage[key].next-now);
  const mismatch=validGroup(env.SUPERGROUP_ID)?scopeIssue(cfg.scope,db.scope):"E101";
  // When the configured group is wrong, this transaction may only spend
  // the shared budget against the existing binding, never authorize traffic.
  const granted=db.tx(m=>{
    const count=mismatch?2:x.help?5:6; // actor, identity, chat, bot role, webhook, private report
    if(m.service?.offline || m[key]?.next>now || m[key]?.update===x.update) return false;
    if(m.api+count>db.limits.api || m.read>LIMITS.reads-32 || m.write>LIMITS.writes-16)
      throw new BudgetError(true);
    const limited=intakeLimit(m,db.sql.databaseSize,db.limits);
    if(limited && m.reserved>=LIMITS.reserve) throw new BudgetError(true);
    for(let i=0;i<count;i++) if(!db.take("out",24,1000)) throw new BudgetError(false,1000,"refill");
    if(limited || !db.take("global",120,60000)) {
      if(m.reserved>=LIMITS.reserve) throw new BudgetError(true);
      m.reserved++;
    } else m.received++;
    m.api+=count;
    m[key]={update:x.update,next:now+60000};
    return true;
  },false,cfg.scope);
  if(!granted) return reply();
  bot.ctx.waitUntil(report().catch(()=>console.warn("diagnose_interrupted")));
  const accepted=reply(60000);
  accepted.headers.set("X-TP-Ready","1");
  return accepted;

  async function report() {
    const call=async(method,body)=>{
      const r=await bot.api(env,method,body);
      if(r.retry) {
        db.tx(m=>{
          if(m[key]?.update===x.update)
            m[key].next=Math.max(m[key].next,bot.now()+r.retry*1000);
        },false,cfg.scope);
        // Telegram asks us to stop. Do not send a second request to report it.
        console.warn("diagnose_rate_limited","E210");
        throw Error("retry later");
      }
      return r;
    };
    const role=await call("getChatMember",{chat_id:Number(bound),user_id:x.uid});
    if(!role.ok || role.result?.user?.id!==x.uid || !admin(role.result)) return;
    if(x.help && !mismatch) {
      const me=await call("getMe",{});
      if(!me.ok || me.result?.is_bot!==true || me.result.id!==Number(id) ||
         !/^[a-zA-Z0-9_]{5,32}$/.test(me.result.username||"")) return;
      const username=me.result.username.toLowerCase();
      if(username!==usage.botName) db.tx(m=>{m.botName=username;});
      const text=await menus(call,x.uid,bot.group,mode==="import");
      const live=()=>{
        const current=db.run("SELECT scope,usage FROM config WHERE id=1");
        const m=JSON.parse(current.usage);
        return current.scope===cfg.scope && !m.service?.offline && m.menu?.update===x.update &&
          bot.now()-now<60000;
      };
      if(!live()) return;
      // Keep only an administrator's private message ID, scoped to this bot
      // generation. Existing rate cleanup removes the reference after a day.
      const card="help:"+id+":"+(state.generation||0)+":"+x.uid;
      const row=db.run("SELECT value,stamp FROM rates WHERE id=?",card);
      const content=text+"\n刷新时间（北京时间） "+new Date(now+28800000).toISOString().slice(0,16).replace("T"," ");
      if(row && row.stamp>now-DAY && Number.isSafeInteger(row.value) && row.value>0) {
        const edited=await call("editMessageText",{chat_id:x.uid,message_id:row.value,text:content});
        // Never fall back to a fresh send on an ambiguous edit or a 429.
        if(!edited.editMissing || !live()) return;
        const extra=db.tx(m=>{
          if(m.api>=db.limits.api || !db.take("out",24,1000)) return "limited";
          m.api++;
          return true;
        });
        if(extra!==true) return;
      }
      const sent=await call("sendMessage",{chat_id:x.uid,protect_content:true,text:content});
      const mid=sent.result?.message_id;
      if(sent.ok && sent.result?.chat?.id===x.uid && Number.isSafeInteger(mid) && mid>0 && live())
        db.tx(()=>db.run("INSERT OR REPLACE INTO rates(id,value,stamp) VALUES(?,?,?)",card,mid,now));
      return;
    }
    const identity={};
    let issue=mismatch || await inspectBot(bot,call,identity);
    if(!issue) {
      const info=await call("getWebhookInfo",{});
      if(!info.ok) issue=error(info,"E209");
      else if(!x.target || info.result?.url!==x.target) issue="E111";
    }
    const current=db.run("SELECT scope,usage FROM config WHERE id=1");
    const m=JSON.parse(current.usage);
    if(current.scope!==cfg.scope || m.service?.offline || m[key]?.update!==x.update ||
       bot.now()-now>=60000) return;
    if(!issue && identity.username && m.botName!==identity.username)
      db.tx(usage=>{usage.botName=identity.username;});
    const text=["TPChatbot 私聊诊断",issue?describe(issue):
      "机器人身份、管理群、管理话题权限、当前管理员和 Webhook 地址均已核对。",
      failure(db,x.task,state,bot.now())].join("\n");
    await call("sendMessage",{chat_id:x.uid,protect_content:true,text});
  }
}
