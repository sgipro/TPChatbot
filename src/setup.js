import {preflight} from "./diagnostics.js";
import {describe,scopeIssue,validAdmins,validGroup} from "./issues.js";
import { migrate } from "./migration.js";
import { LIMITS } from "./store.js";
// Registration is a separate, authenticated operation. Never accept a destination
// URL from form data, query parameters, forwarded headers or the browser.
const production = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.workers\.dev$/;
const encoder = new TextEncoder();
const headers = {
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
};

function reply(message, status) {
  return new Response(message, {status, headers:{...headers,"Content-Type":"text/plain; charset=utf-8"}});
}

export function destination(url, env) {
  if (url.protocol !== "https:" || url.port || url.username || url.password) return null;
  if (env.WEBHOOK_ORIGIN) {
    if (url.origin !== env.WEBHOOK_ORIGIN.replace(/\/$/,"") || !/^[a-z0-9.-]+$/.test(url.hostname)) return null;
  } else if (!production.test(url.origin) || url.hostname.split(".")[0].includes("--")) {
    return null;
  }
  return url.origin + "/webhook";
}

// Display a public, short-lived challenge. The input has no form action or
// name. Only the domain-bound HMAC travels from the browser to the Worker.
function page(target, recovery="", newBot="") {
  const restore=!!recovery;
  const action=newBot?"更换机器人":restore?"恢复服务":"注册 Webhook";
  const credential=!newBot && recovery && recovery!=="owner"?"私聊中的一次性恢复码":restore?"全新的 SETUP_SECRET":"一次性安装密钥";
  const path=newBot ? "/migrate/"+recovery : restore ? "/restore/"+recovery : "/setup";
  const purpose=newBot ? migrationPurpose(recovery,newBot) : restore ? "tpchatbot:restore:v1|"+recovery : "tpchatbot:register:v2";
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const issued = Date.now();
  const html = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${newBot?"一次性换机助手":restore?"停服恢复":"一次性安装助手"} · TPChatbot</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;color:#152e3b;background:#eff5f5;font:16px/1.65 system-ui,"Microsoft YaHei",sans-serif}
main{max-width:580px;margin:8vh auto;padding:20px}header{display:flex;gap:10px;align-items:center;font-weight:700;letter-spacing:.04em;color:#08675d}
svg{width:34px;height:34px}section{margin-top:22px;border:1px solid #d6e1e5;border-radius:20px;background:white;padding:clamp(20px,5vw,36px);box-shadow:0 12px 42px #15343f0a}
h1{font-size:26px;line-height:1.3;margin:0 0 12px}p{color:#49616d;margin:8px 0 18px}
label,small{display:block;font-size:14px}label{font-weight:650}small{color:#536874;margin:8px 0 18px}
code{display:block;overflow-wrap:anywhere;background:#eff6f6;padding:12px;border-radius:8px;color:#04554e;font-size:14px;margin:6px 0 22px}
input,button{display:block;border-radius:9px;width:100%;padding:13px;font:inherit}
input{margin-top:6px;border:1px solid #9fb1b9}input:focus{outline:2px solid #008579}
button{border:0;background:#006b60;color:#fff;font-weight:650;cursor:pointer}button:hover{background:#00584d}
button:disabled{opacity:.7;cursor:default}#result:empty{display:none}#result{padding:14px;margin:16px 0 0;border-radius:9px;background:#fff2e6;color:#813800}
#result.good{background:#e9f8ef;color:#12543a}
</style></head><body><main>
<header><svg viewBox="0 0 36 36" aria-hidden="true"><rect width="36" height="36" rx="10" fill="#006b60"/><path d="M7 9h22v15H17l-6 5v-5H7z" fill="white"/><path d="M12 14h12M12 19h8" stroke="#006b60" stroke-width="2"/></svg>TPChatbot</header>
<section><h1>${newBot?"更换 TPChatbot 机器人":restore?"恢复 TPChatbot 服务":"一次性注册 Telegram Webhook"}</h1>
<p>请核对下方地址属于你的正式 Worker。${newBot?"请核对新机器人 ID 为 "+newBot+"。更换将丢弃积压更新，保留封禁，隔离旧话题并要求重新验证。注册新机器人后不可通过旧恢复页回退。":restore?"恢复将重新注册 Webhook，丢弃停服期间的所有待处理更新，保留用户资料和话题映射。":"先核对机器人、管理群、话题权限和管理员名单。通过后会替换原 Webhook，保留待处理更新。"}</p>
<label for="target">接收地址</label><code id="target">${target}</code>
<label for="secret">${credential}</label>
<input type="password" id="secret" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="32" placeholder="粘贴${restore?credential:"部署时设置的 SETUP_SECRET"}">
<small>页面有效期 60 秒，过期请刷新。请勿输入 Bot Token 或消息密钥。${newBot?"换机成功后该凭据失效。":restore?"恢复码在成功后失效。":"注册成功后入口自动关闭。"}</small>
<button type="button" id="register" disabled>一键${action}</button>
<noscript>请开启 JavaScript 后刷新页面。</noscript>
<p id="result" role="status" aria-live="polite"></p></section>
</main><script nonce="${nonce}">
const field = document.getElementById("secret");
const button = document.getElementById("register");
const result = document.getElementById("result");
const target = document.getElementById("target").textContent;
const issued = "${issued}";
button.disabled = false;
button.onclick = async () => {
  if (button.disabled) return;
  const secret = field.value.trim();
  field.value = "";
  if (!/^[0-9a-f]{32}$/.test(secret)) {
    result.textContent = "请填写${restore?credential:"部署时配置的 SETUP_SECRET"}。";
    field.focus();
    return;
  }
  button.disabled = true;
  button.textContent = "正在${action}并核对…";
  result.textContent = "";
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
    const payload = "${purpose}|" + target + "|" + issued;
    const mac = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
    const proof = Array.from(new Uint8Array(mac), b => b.toString(16).padStart(2,"0")).join("");
    const response = await fetch("${path}", {method:"POST", mode:"same-origin", credentials:"same-origin",
      redirect:"error", cache:"no-store", headers:{"X-Setup-Time":issued,"X-Setup-Proof":proof}});
    const message = await response.text();
    if (!response.headers.get("content-type")?.startsWith("text/plain")) throw Error();
    result.textContent = message;
    if (response.ok) {
      result.className = "good";
      field.disabled = true;
      button.textContent = "${newBot?"已更换机器人":restore?"已恢复服务":"注册成功"}";
      return;
    }
  } catch {
    result.textContent = "无法确认操作结果。请核对网络和 Worker 状态后刷新页面。";
  }
  button.textContent = "一键${action}";
  button.disabled = false;
};
</script></body></html>`;
  return new Response(html,{headers:{...headers,"Content-Type":"text/html; charset=utf-8",
    "Content-Security-Policy":headers["Content-Security-Policy"]+
      "; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'"}});
}

async function authorized(request, secret, target, purpose="tpchatbot:register:v2") {
  const time=request.headers.get("X-Setup-Time");
  const proof=request.headers.get("X-Setup-Proof");
  if (!/^\d{13}$/.test(time) || !/^[0-9a-f]{64}$/.test(proof)) return false;
  const age=Date.now()-Number(time);
  if (age< -2000 || age>60000) return false;
  const key=await crypto.subtle.importKey("raw",encoder.encode(secret),{name:"HMAC",hash:"SHA-256"},false,["verify"]);
  const mac=Uint8Array.from(proof.match(/../g), pair=>parseInt(pair,16));
  return crypto.subtle.verify("HMAC",key,mac,encoder.encode(purpose+"|"+target+"|"+time));
}

// Only a confirmed, permanent lock may be cached. Never cache an open decision.
const locked = new WeakSet();
const visits = new WeakMap();
function allowPage(env) {
  // Limit public status reads without adding an IP table or another binding.
  const now=Date.now();
  let burst=visits.get(env);
  if (!burst || burst.reset<=now) {
    burst={left:6,reset:now+10000};
    visits.set(env,burst);
  }
  if (!burst.left) return false;
  burst.left--;
  return true;
}
function enabled(env) {
  return env.DISABLE_WEBHOOK_SETUP!=="yes" && /^[0-9a-f]{32}$/.test(env.SETUP_SECRET || "") &&
    env.SETUP_SECRET!==env.WEBHOOK_SECRET?.toLowerCase();
}
const cleanupNotice = "验收后务必在 Cloudflare 删除 SETUP_SECRET 并重新部署，保留 WEBHOOK_SECRET。";
const closed = () => reply("Not found",404);
const unavailable = () => reply("无法核实安装状态。请先检查机器人收发和 Worker 配置。",503);

async function emptyRequest(request) {
  if (request.headers.has("Content-Length") && request.headers.get("Content-Length")!=="0") return false;
  if (!request.body) return true;
  const reader=request.body.getReader();
  try {
    const {done}=await reader.read();
    if (!done) reader.cancel().catch(()=>{});
    return done;
  } catch { return false; }
}

export async function setup(request,url,env,ready) {
  if (!enabled(env) || locked.has(env)) return closed();
  if (request.method!=="GET" && request.method!=="POST") return reply("Method not allowed",405);
  const target=destination(url,env);
  if (!target || url.search) return reply("请核对 WEBHOOK_ORIGIN 与当前正式 HTTPS 域名，移除查询参数，勿用预览地址。",400);
  const configError=!validGroup(env.SUPERGROUP_ID)?"E101":!validAdmins(env.ADMIN_IDS)?"E107":"";
  if (!ready && !configError) return unavailable();
  const post=request.method==="POST";
  if (!post && !allowPage(env)) return reply("访问频繁，请在 10 秒后刷新。",429);
  if (post && (request.headers.get("Origin")!==url.origin ||
      !await authorized(request,env.SETUP_SECRET,target) || !await emptyRequest(request))) {
    return reply("验证失败或页面已过期。请刷新后使用独立的安装密钥。",403);
  }
  // Malformed settings are reported only after proof, without initializing storage.
  if(configError) return post?reply(describe(configError)+" 未注册。",400):page(target);
  try {
    const stub=env.BOT.get(env.BOT.idFromName("singleton"));
    const headers={"Origin":url.origin};
    if (post) for (const name of ["X-Setup-Time","X-Setup-Proof"]) headers[name]=request.headers.get(name);
    const res=await stub.fetch("https://internal/setup",{method:request.method,headers});
    if (res.status===204 && !post) return page(target);
    if (res.status===404 || (post && res.status===200)) locked.add(env);
    return res;
  } catch { return unavailable(); }
}

const retry = () => reply("请等待至少 60 秒，刷新页面后再试。如 Telegram 要求更长时间，请稍后重试。",429);
const uncertain = () => reply("注册结果未确认，入口已锁定。请先测试收发，必要时更换 SETUP_SECRET 后再部署。",502);

// Executed only in the existing singleton. Persist the claim before sending
// anything to Telegram. A crash or ambiguous write must not release the claim.
export async function register(bot,request) {
  if(bot.db.serviceCache?.offline) return closed();
  if(request.method!=="POST") return install(bot,request);
  if(bot.installing) return retry();
  bot.installing=true;
  try { return await install(bot,request); }
  finally { bot.installing=false; }
}
async function install(bot,request) {
  const {env,db}=bot;
  if (!enabled(env)) return closed();
  const target=destination(new URL(request.headers.get("Origin")),env);
  if (!target) return unavailable();
  const post=request.method==="POST";
  if (post && !await authorized(request,env.SETUP_SECRET,target)) return reply("请刷新后重试。",403);
  const key=await setupDigest(env);
  const now=bot.now(), day=Math.floor(now/86400000);
  function check(m) {
    const s=m.setup;
    if (s?.key===key && s.phase==="done") return closed();
    if (s?.key===key && s.phase==="claimed") return uncertain();
    if (s?.day===day) return reply("今日已完成注册，请在 UTC 次日再试。",429);
    if (s?.next>now) return retry();
  }
  // Avoid a SQL read for every public page view. This mirror is only for GET.
  // POST always checks the current record inside the admission transaction.
  if (bot.installStatus?.key!==key || post) {
    const cfg=db.run("SELECT scope,usage FROM config WHERE id=1");
    const usage=JSON.parse(cfg.usage);
    if(usage.service?.offline) return closed();
    bot.installStatus={key,scope:cfg.scope,provisional:usage.provisional===true,setup:usage.setup,
      used:!!db.run("SELECT 1 FROM used_setup_keys WHERE digest=?",key)};
  }
  if (bot.installStatus.used && bot.installStatus.setup?.key!==key) return closed();
  const denial=check(bot.installStatus);
  if (denial) return denial;
  if (!post) return new Response(null,{status:204});
  const {scope,provisional}=bot.installStatus;
  if(scope!==db.scope && !provisional) {
    const code=scopeIssue(scope,db.scope);
    const ids=code==="E102" ? " 当前配置 "+env.SUPERGROUP_ID+"，原绑定 "+scope.split(":")[1]+"。" : "";
    return reply(describe(code)+ids+" 已停止注册。",409);
  }
  const issued=Number(request.headers.get("X-Setup-Time"));
  const rejected=db.tx(m=>{
    if(m.service?.offline || (scope!==db.scope && !m.provisional)) return closed();
    const denied=check(m);
    if (denied) return denied;
    // Strictly increasing signed page times consume all older proofs, even on rejection.
    if (issued<=(m.setup?.issued||0)) return reply("请刷新后重试。",403);
    // Four read-only checks plus registration and URL confirmation.
    if(m.api+6>db.limits.api || m.write>LIMITS.writes-40 || m.read>LIMITS.reads-64) return unavailable();
    for(let i=0;i<6;i++) if(!db.take("out",24,1000)) return retry();
    // Retain fingerprints across rotations so that rolling back secrets cannot reopen a used key.
    if (db.run("SELECT 1 FROM used_setup_keys WHERE digest=?",key)) return closed();
    db.run("INSERT INTO used_setup_keys VALUES(?)",key);
    m.api+=6;
    m.setup={phase:"claimed",key,issued,next:now+60000};
  },false,scope,true);
  bot.installStatus=null;
  if (rejected) return rejected;
  const identity={};
  function finish(phase,delay=0,expected=db.scope) {
    db.tx(m=>{
      const s=m.setup;
      if (s.key!==key || s.issued!==issued || s.phase!=="claimed") throw Error("registration changed");
      if (phase==="retry") db.run("DELETE FROM used_setup_keys WHERE digest=?",key);
      s.phase=phase;
      s.next=Math.max(s.next,bot.now()+delay);
      if (phase==="done") {
        s.day=Math.floor(bot.now()/86400000);
        if(identity.username) m.botName=identity.username;
      }
    },false,expected,true);
    bot.installStatus=null;
  }
  let delay=0,issue;
  try {
    issue=await preflight(bot,async(method,body)=>{
      const r=await bot.api(env,method,body);
      if(r.retry) delay=r.retry*1000;
      return r;
    },identity);
  } catch { issue="E209"; }
  if(issue) {
    finish("retry",delay,scope);
    return reply(describe(issue)+" 安装检查未通过，未注册。请修正后至少等待 60 秒再刷新。",delay?429:502);
  }
  if(provisional) {
    // A typo on a first visit must not bind an empty installation forever.
    // Seal only a still-unused store, before the first external write.
    db.tx(m=>{
      if(!m.provisional || m.service?.offline || m.setup?.key!==key ||
         m.setup.issued!==issued || m.setup.phase!=="claimed") throw Error("installation changed");
      if(scope!==db.scope) db.run("UPDATE config SET scope=? WHERE id=1",db.scope);
      if(identity.username) m.botName=identity.username;
      delete m.provisional;
    },false,scope,true);
  }
  const result=await bot.api(env,"setWebhook",{url:target,secret_token:env.WEBHOOK_SECRET,
    allowed_updates:["message","callback_query"],drop_pending_updates:false,max_connections:4});
  if (result.unknown || result.blocked) return uncertain();
  if (!result.ok) {
    finish("retry",(result.retry||0)*1000);
    return result.retry ? retry() : reply("Telegram 拒绝注册。请核对配置，等待 60 秒后刷新页面。",502);
  }
  if (result.result!==true) return uncertain();
  const info=await bot.api(env,"getWebhookInfo",{});
  if (!info.ok || typeof info.result?.url!=="string") return uncertain();
  if(info.result.url!==target) return reply(describe("E111")+" 注册结果未确认，入口已锁定。",502);
  finish("done");
  return reply("机器人、管理群、话题权限及管理员名单检查通过。注册成功，安装入口已关闭。请私聊机器人并测试话题回复。" + cleanupNotice,200);
}

// The random path identifies one stop. The separately delivered code never
// appears in the URL, HTML, SQLite or browser request. No GET touches storage.
const hex=buffer=>Array.from(new Uint8Array(buffer),b=>b.toString(16).padStart(2,"0")).join("");
export async function digestOf(value) {
  return hex(await crypto.subtle.digest("SHA-256",encoder.encode(value)));
}
export async function setupDigest(env) {
  return env.SETUP_SECRET ? digestOf(env.SETUP_SECRET) : "";
}
export async function recoveryCode(env,target,id) {
  const key=await crypto.subtle.importKey("raw",encoder.encode(env.WEBHOOK_SECRET),
    {name:"HMAC",hash:"SHA-256"},false,["sign"]);
  return hex(await crypto.subtle.sign("HMAC",key,
    encoder.encode("tpchatbot:recovery-key:v1|"+target+"|"+id))).slice(0,32);
}
const migrationPurpose=(id,botId)=>"tpchatbot:migrate:v1|"+id+"|"+botId;
const recoveryPath=/^\/restore\/(owner|[0-9a-f]{32})$/;
async function checkRecovery(request,env,url) {
  const migration=/^\/migrate\/([0-9a-f]{32})$/.exec(url.pathname);
  const id=migration?.[1] || recoveryPath.exec(url.pathname)?.[1];
  const newBot=migration ? env.BOT_TOKEN.split(":")[0] : "";
  if(migration && (!enabled(env) || env.LEGACY_MODE!=="fresh" || !/^[1-9]\d{0,15}$/.test(newBot) ||
    !Number.isSafeInteger(Number(newBot)) || !/^[0-9a-f]{32}$/.test(env.WEBHOOK_SECRET))) return closed();
  if(!id || (id==="owner" && !enabled(env))) return closed();
  const target=destination(url,env);
  if(!target || url.search) return reply("请使用正式 HTTPS 恢复地址，不附加参数。",400);
  if(request.method==="GET") return page(target,id,newBot);
  if(request.method!=="POST") return reply("Method not allowed",405);
  if(request.headers.get("Origin")!==url.origin) return reply("来源不匹配。",403);
  const secret=migration || id==="owner" ? env.SETUP_SECRET : await recoveryCode(env,target,id);
  const purpose=migration ? migrationPurpose(id,newBot) : "tpchatbot:restore:v1|"+id;
  if(!await authorized(request,secret,target,purpose) || !await emptyRequest(request))
    return reply("恢复凭据无效或页面已过期。请刷新并重新核对。",403);
  return {id,target,newBot,issued:Number(request.headers.get("X-Setup-Time"))};
}
export async function recoveryPage(request,url,env,ready) {
  if(!ready) return unavailable();
  const checked=await checkRecovery(request,env,url);
  if(checked instanceof Response) return checked;
  try {
    const stub=env.BOT.get(env.BOT.idFromName("singleton"));
    const headers={Origin:url.origin};
    for(const name of ["X-Setup-Time","X-Setup-Proof"]) headers[name]=request.headers.get(name);
    return await stub.fetch("https://internal"+url.pathname,{method:"POST",headers});
  } catch { return unavailable(); }
}

// Independent from the one-time installation lock. An owner who loses the
// private message may deploy a fresh unused SETUP_SECRET for /restore/owner.
export async function restore(bot,request) {
  const {env,db}=bot;
  if(request.method!=="POST" || env.FREE_PLAN_CONFIRMED!=="yes") return closed();
  const url=new URL(request.headers.get("Origin"));
  url.pathname=new URL(request.url).pathname;
  const checked=await checkRecovery(request,env,url);
  if(checked instanceof Response) return checked;
  const {id,target,issued}=checked;
  if(checked.newBot) {
    const [message,status]=await migrate(bot,checked,await setupDigest(env),await digestOf(env.WEBHOOK_SECRET));
    return reply(message+(status===200?cleanupNotice:""),status);
  }
  const owner=id==="owner";
  const digest=owner ? await setupDigest(env) : "";
  const now=bot.now();
  const offline=db.service.offline;
  if(offline?.migration?.started) return closed();
  if(!offline || (owner ? digest===offline.setup : id!==offline.id || target!==offline.target))
    return closed();
  if(!owner && !env.ADMIN_IDS.split(",").includes(String(offline.uid)))
    return reply("发起人已不在名单内，请由部署者通过全新安装密钥恢复。",403);
  if(bot.installing || bot.restoring || offline.next>now) return retry();
  if(issued<offline.since || issued<=(offline.issued||0)) return reply("请刷新恢复页后再试。",403);
  // Lease and proof watermark survive eviction. A failed verification cannot
  // grant admission or cause the same proof to issue a second setWebhook.
  const claim=db.tx(m=>{
    const stop=m.service?.offline;
    if(stop?.id!==offline.id || stop.migration?.started || stop.next>now) return closed();
    if(owner && db.run("SELECT 1 FROM used_setup_keys WHERE digest=?",digest)) return closed();
    const count=owner?3:4;
    if(m.api+count>db.limits.api || m.write>LIMITS.writes-32 || m.read>LIMITS.reads-64) return unavailable();
    for(let i=0;i<count;i++) if(!db.take("out",24,1000)) return retry();
    m.api+=count;
    stop.issued=issued;
    stop.next=now+60000;
    return m.service;
  });
  if(claim instanceof Response) return claim;
  db.serviceCache=claim;
  bot.restoring=true;
  try {
    const call=(method,body)=>bot.api(env,method,body);
    const failed=r=>{
      if(r.retry) {
        db.serviceCache=db.tx(m=>{
          const stop=m.service.offline;
          stop.next=Math.max(stop.next,bot.now()+r.retry*1000);
          return m.service;
        });
        return retry();
      }
      return reply("恢复未确认，本地仍停服。请检查配置，至少 60 秒后刷新并重试。",502);
    };
    if(!owner) {
      const role=await call("getChatMember",{chat_id:bot.group,user_id:offline.uid});
      if(!role.ok) return failed(role);
      if(role.result?.user?.id!==offline.uid || !["creator","administrator"].includes(role.result?.status))
        return reply("发起人已无管理权限，请由部署者通过全新安装密钥恢复。",403);
    }
    const current=await call("getWebhookInfo",{});
    if(!current.ok || typeof current.result?.url!=="string") return failed(current);
    if(current.result.url && current.result.url!==target)
      return reply("已存在其他 Webhook，未覆盖。请先核对机器人及正式域名。",409);
    // Re-registering the old bot can succeed even when its response is lost.
    // Revoke the switch before that external write so both bots cannot go live.
    if(offline.migration) {
      db.serviceCache=db.tx(m=>{
        const state=m.service,stop=state.offline;
        if(stop?.id!==offline.id || stop.issued!==issued || stop.migration?.started)
          throw Error("restore changed");
        delete stop.migration;
        return state;
      });
    }
    const result=await call("setWebhook",{url:target,secret_token:env.WEBHOOK_SECRET,
      allowed_updates:["message","callback_query"],drop_pending_updates:true,max_connections:4});
    if(!result.ok || result.result!==true) return failed(result);
    const info=await call("getWebhookInfo",{});
    if(!info.ok || info.result?.url!==target) return failed(info);
    db.serviceCache=db.tx(m=>{
      const state=m.service;
      if(state.offline?.id!==offline.id || state.offline.issued!==issued) throw Error("restore changed");
      if(owner) db.run("INSERT INTO used_setup_keys VALUES(?)",digest);
      delete state.offline;
      state.until=state.restoredAt=bot.now();
      return state;
    });
    bot.installStatus=null;
    bot.noticeUntil.clear();
    return reply("服务已恢复，已核对 Webhook。恢复凭据已失效。请等一秒后测试收发，使用 /status 查看接收额度。" +
      (owner ? cleanupNotice : ""),200);
  } finally { bot.restoring=false; }
}
