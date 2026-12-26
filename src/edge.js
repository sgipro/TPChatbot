import {MAX_MUTE} from "./rate.js";
import {BAN_HINT_MS,MEDIA,isMedia,mediaBlock,cacheBlock,blockKey} from "./media.js";
import { rejection, validGroup, validAdmins } from "./issues.js";
import { admit, circuit, plan, unavailable, warn } from "./outage.js";
import { protectedCommand } from "./service.js";
import { setup, recoveryPage, destination } from "./setup.js";

// Best effort only, scoped to one environment. The DO remains authoritative.
// Never acknowledge a duplicate here until its earlier admission succeeded.
const recent = new WeakMap();
const MAX_BODY = 256 * 1024;
const id = n => Number.isSafeInteger(n) && n > 0;
const commands = new Set(["/open","/close","/ban","/unban","/reset","/trust","/info","/cleanup","/usage"]);
const ok = () => new Response("OK");
const reject = status => new Response(null, {status});
export function configured(env,skipGroup=false) {
  return env.FREE_PLAN_CONFIRMED === "yes" && env.BOT &&
    /^[1-9]\d*:[\w-]{20,}$/.test(env.BOT_TOKEN || "") &&
    (skipGroup || validGroup(env.SUPERGROUP_ID)) &&
    /^[\w-]{32,256}$/.test(env.WEBHOOK_SECRET || "") &&
    validAdmins(env.ADMIN_IDS) &&
    (env.LEGACY_MODE === "fresh" || (env.LEGACY_MODE === "import" && env.TOPIC_MAP));
}

const encoder=new TextEncoder();
const decoder=new TextDecoder("utf-8",{fatal:true});
function edgeState(env) {
  const c=recent.get(env);
  if(c && c.token===env.BOT_TOKEN && c.secret===env.WEBHOOK_SECRET &&
     c.adminIds===env.ADMIN_IDS && c.group===env.SUPERGROUP_ID && c.mode===env.LEGACY_MODE &&
     c.apiLimit===env.DAILY_API_LIMIT && c.updateLimit===env.DAILY_UPDATE_LIMIT &&
     c.binding===env.BOT && c.map===env.TOPIC_MAP && env.FREE_PLAN_CONFIRMED==="yes") return c;
  if(!configured(env,true)) return;
  const state={token:env.BOT_TOKEN,secret:env.WEBHOOK_SECRET,expected:encoder.encode(env.WEBHOOK_SECRET),
    adminIds:env.ADMIN_IDS,admins:new Set(env.ADMIN_IDS.split(",")),group:env.SUPERGROUP_ID,
    groupValid:validGroup(env.SUPERGROUP_ID),mode:env.LEGACY_MODE,binding:env.BOT,map:env.TOPIC_MAP,
    hintsEpoch:0,
    botId:env.BOT_TOKEN.split(":")[0],ids:new Map(),buckets:new Map(),bans:new Map(),cooldowns:new Map(),recheckUntil:0,
    apiLimit:env.DAILY_API_LIMIT,updateLimit:env.DAILY_UPDATE_LIMIT,intake:circuit(),controls:circuit()};
  recent.set(env,state);
  return state;
}

function matches(a, expected) {
  if (!a || a.length !== expected.length || !/^[\w-]+$/.test(a)) return false;
  const x = encoder.encode(a);
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(x,expected);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ expected[i];
  return diff === 0;
}

// Only pass identifiers and the small set of supported control fields to storage.
function normalize(u, env, cache) {
  const q = u.callback_query, m = q ? q.message : u.message;
  if (!m || !id(m.message_id) || !m.chat || (!q && m.has_protected_content)) return;
  const actor = q ? q.from : m.from;
  if (!actor || actor.is_bot || !id(actor.id) || m.sender_chat) return;
  const priv = m.chat.type === "private" && m.chat.id === actor.id;
  const mid = m.message_id, uid = actor.id;
  const sent = id(m.date) ? m.date : undefined;
  if (q) {
    const stop=typeof q.data==="string" && /^(sd|mg):([yn]):([0-9a-f]{32})$/.exec(q.data);
    if(stop) {
      if(!priv || !cache.admins.has(String(uid)) ||
         m.from?.id!==Number(cache.botId) || typeof q.id!=="string" ||
         !/^[\w-]{1,128}$/.test(q.id)) return;
      return {type:"admin",cmd:stop[1]==="mg"?"/migrate":"/shutdown",uid,mid,cb:q.id,action:stop[2],nonce:stop[3]};
    }
    const match = typeof q.data === "string" && /^v:([0-9a-f]{32}):([0-3])$/.exec(q.data);
    if (m.has_protected_content || !priv || !match || typeof q.id !== "string" || !/^[\w-]{1,128}$/.test(q.id) ||
        m.from?.id !== Number(cache.botId)) return;
    return {type:"answer", uid, mid, cb:q.id, token:match[1], choice:Number(match[2])};
  }
  if (!priv && (m.chat.type !== "supergroup" || String(m.chat.id) !== env.SUPERGROUP_ID)) return;
  const text = typeof m.text === "string" ? m.text.trim() : "";
  const group = m.media_group_id ?? "";
  if (typeof group !== "string" || !/^[\w-]{0,128}$/.test(group)) return;
  const attachment=m.photo || m.video || m.voice || m.audio || m.document || m.animation ||
    m.sticker || m.video_note || m.live_photo;
  const content=text || attachment || m.contact || m.location || m.venue || m.poll || m.dice;
  const help=text==="/" || text==="/help";
  const probe=priv && /^\/diagnose(?: ([1-9]\d{0,15}))?$/.exec(text);
  const indirect=m.forward_origin || m.is_automatic_forward || m.forward_date || m.forward_from ||
    m.forward_from_chat || m.forward_sender_name || m.via_bot || m.sender_business_bot || m.business_connection_id;
  if(help || probe) {
    if(!sent || !cache.admins.has(String(uid)) || group || indirect ||
       (probe?.[1] && !id(Number(probe[1])))) return;
    return {type:"diagnose",help,uid,mid,sent,task:probe?.[1]?Number(probe[1]):undefined};
  }
  if (priv) {
    if (!content || (text.startsWith("/") && text !== "/start")) return;
    return {type:"private",uid,mid,sent,group,media:attachment || group ? true : undefined,start:text === "/start"};
  }
  if (!cache.admins.has(String(uid))) return;
  const thread = m.message_thread_id ?? 0;
  const recovery = /^\/recover ([1-9]\d{0,15})$/.exec(text);
  const pause = /^\/pause(?: ([1-9]\d{0,5}))?$/.exec(text);
  if (pause && Number(pause[1])>525600) return;
  const cmd = pause ? "/pause" : recovery ? "/recover" : text.startsWith("/") ? text : "";
  if(cmd && indirect) return;
  if (thread !== 0 && !id(thread)) return;
  const migration=/^\/migrate(?: ([1-9]\d{0,15}))?$/.exec(text);
  if(migration) {
    const nextBot=migration[1] ? Number(migration[1]) : null;
    if(thread>1 || env.LEGACY_MODE!=="fresh" ||
       (nextBot!==null && (!id(nextBot) || nextBot===Number(cache.botId)))) return;
    return {type:"admin",uid,mid,sent,cmd:"/migrate",nextBot};
  }
  if (cmd==="/shutdown" || cmd==="/usage" || pause || cmd==="/resume" || cmd==="/status") {
    if(thread>1) return;
    return {type:"admin",uid,mid,sent,cmd,minutes:pause ? Number(pause[1]||0) : undefined};
  }
  const unban=/^\/unban ([1-9]\d{0,15})$/.exec(text);
  if(unban) {
    if(thread>1 || !id(Number(unban[1]))) return;
    return {type:"admin",uid,mid,sent,cmd:"/unban",inherited:Number(unban[1])};
  }
  if (recovery) {
    if (thread > 1 || !id(Number(recovery[1]))) return;
    return {type:"admin",uid,mid,sent,cmd,task:Number(recovery[1])};
  }
  if (cmd && !commands.has(cmd)) return;
  if (cmd !== "/cleanup" && (!id(thread) || thread === 1)) return;
  const event = m.forum_topic_closed ? "closed" : m.forum_topic_reopened ? "opened" : "";
  if (!content && !event) return;
  return {type:"admin",uid,mid,sent,thread,cmd,event,group};
}

const quizKey=x=>"quiz:"+x.uid+":"+x.mid+":"+x.token;

// Reuse only authenticated, per-event policy decisions. A pause has no
// forward-looking TTL: a different Worker may already have resumed service.
function policyHit(cache,item,update,now) {
  if(item.type==="answer") return cache.buckets.get(quizKey(item))>now;
  if(item.type!=="private") return false;
  if(item.recipient && cache.others?.get(item.recipient)>now) return true;
  // Only a limit that also applies to permanent trust is stable across
  // role changes. Albums, controls and unresolved submissions stay with the DO.
  const bound=cache.windows?.get(item.uid);
  if(bound && !item.group && !item.recipient && item.sent>=bound.from && item.sent<bound.end &&
     item.sent*1000<=now && now<bound.end*1000 && !(cache.intake.uncertain.get(update)>now)) return true;
  const pause=cache.pauses?.get(item.uid);
  return pause?.until>now && !item.recipient && item.sent>=pause.from && item.sent<pause.end &&
    !(cache.intake.uncertain.get(update)>now);
}

function policyHints(cache,item,headers,now,epoch) {
  if(item.type==="admin" && (item.cmd==="/pause" || item.cmd==="/resume")) {
    cache.windows?.clear();
    cache.pauses?.clear();
    cache.hintsEpoch++;
  } else if(item.type==="diagnose") {
    // /help can refresh the bot username. Ignore late stale responses too.
    cache.others?.clear();
    cache.hintsEpoch++;
  } else if(item.type==="answer" && headers.get("X-TP-Stale-Quiz")==="1") {
    cacheBlock(cache.buckets,quizKey(item),now+180000);
  } else if(item.type==="private" && epoch===cache.hintsEpoch) {
    if(item.recipient) {
      const name=headers.get("X-TP-Other-Bot");
      if(name && name!==item.recipient && (name==="-" || /^[a-z0-9_]{5,32}$/.test(name)))
        cacheBlock(cache.others??=new Map(),item.recipient,now+1000);
    }
    const pause=headers.get("X-TP-Paused");
    if(pause && /^\d{1,13}\/\d{1,13}$/.test(pause)) {
      const [from,end]=pause.split("/").map(Number);
      if(from>0 && from<end && end*1000<=Date.now() && now+BAN_HINT_MS>Date.now())
        cacheBlock(cache.pauses??=new Map(),item.uid,{from,end,until:now+BAN_HINT_MS});
    }
    const window=headers.get("X-TP-Window");
    if(window && /^\d{1,13}\/\d{1,13}$/.test(window)) {
      const [from,end]=window.split("/").map(Number);
      if(from>0 && from<end && end-from<=3600 && from*1000<=Date.now()+1000 && now<end*1000)
        cacheBlock(cache.windows??=new Map(),item.uid,{from,end});
    }
  }
}

export async function webhook(request, env, ctx) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/restore/") || url.pathname.startsWith("/migrate/")) return recoveryPage(request,url,env,configured(env));
  if (url.pathname === "/setup" || (url.pathname === "/" && request.method === "GET")) {
    return setup(request, url, env, configured(env));
  }
  if (url.pathname !== "/webhook") return reject(404);
  if (request.method !== "POST") return reject(405);
  const cache=edgeState(env);
  if (!cache) return reject(503);
  if (!matches(request.headers.get("x-telegram-bot-api-secret-token"),cache.expected)) return reject(403);
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) return reject(415);
  let u;
  try { u=await boundedJSON(request,MAX_BODY); }
  catch(e) { return reject(e instanceof BodyTooLarge ? 413 : 400); }
  if (!Number.isSafeInteger(u?.update_id) || u.update_id < 0 || (u.message && u.callback_query)) return reject(400);
  const duplicate=cache.ids.get(u.update_id)>Date.now();
  if(duplicate && cache.groupValid) return ok();
  const text=typeof u.message?.text==="string" ? u.message.text.trim() : "";
  const addressed=/^(\/[a-z]+)@([a-zA-Z0-9_]{5,32})(?= |$)/.exec(text);
  if(addressed) u.message.text=addressed[1]+text.slice(addressed[0].length);
  const item = normalize(u, env, cache);
  if(item?.type!=="diagnose" && !cache.groupValid) return reject(503);
  if (!item || duplicate) return ok();
  if(addressed) item.recipient=addressed[2].toLowerCase();
  if(item.type==="diagnose") {
    const now=Date.now();
    if(item.sent*1000>now+5000 || item.sent*1000<=now-60000) return ok();
    item.target=destination(url,env);
  }
  if(item.cmd==="/shutdown" || item.cmd==="/migrate") {
    item.target=destination(url,env);
    if(!item.target || url.search) return ok();
  }
  try {
    const botId=cache.botId, now=Date.now(),epoch=cache.hintsEpoch;
    if(policyHit(cache,item,u.update_id,now)) return ok();
    // Only cache a *confirmed* empty DO bucket. Never cache access grants.
    // Private messages, answers and usage queries have independent refill times.
    const bucket=item.type==="diagnose" ? (item.help?"help":"diagnose") : item.type==="admin" ? (item.cmd==="/usage"?"usage:"+item.uid:null) : item.type+":"+item.uid;
    const personal=item.type==="private" || item.type==="answer";
    const maintenance=protectedCommand(item);
    const lane=maintenance?cache.controls:cache.intake;
    // A different isolate can release a ban or cooldown immediately. For
    // dated messages never extend that hint into a new Telegram second.
    const revocable=cache.bans.get(item.uid);
    const cooling=item.type==="private" && cache.cooldowns.get(item.uid);
    const confirmed=hint=>hint?.until>now && (!item.sent || (item.sent+1)*1000<=hint.at);
    if(confirmed(cooling) ||
       (personal && (confirmed(revocable) || cache.buckets.get("mute:"+item.uid)>now)) ||
       (bucket && cache.buckets.get(bucket)>now) || mediaBlock(cache.buckets,item,now)) {
      if(isMedia(item)) {
        const day=Math.floor(now/86400000);
        if(cache.dropDay!==day) { cache.dropDay=day; cache.drops=0; }
        cache.drops++;
      }
      return ok();
    }
    // Coalesce only identical concurrent retries. A cancelled request cannot
    // leave the next handler waiting indefinitely or authorize a new message.
    const key=item.type==="private" ? u.update_id : undefined;
    if(key!==undefined) {
      const pending=cache.inflight?.get(key);
      if(pending && pending.uid===item.uid && pending.mid===item.mid && pending.until>now) {
        let timer;
        try {
          const timeout=new Promise(resolve=>{timer=setTimeout(()=>resolve(false),pending.until-now);});
          return await Promise.race([pending.done,timeout]) ? ok() : unavailable(lane);
        } finally {clearTimeout(timer);}
      }
    }
    const edge=plan(ctx,lane,item,now,maintenance);
    const submission={...item,botId,update:u.update_id,edge};
    // Best effort, aggregate only. Never contact storage to report a cache hit.
    // normalize() does not copy any client-supplied telemetry fields.
    if(cache.drops && !(lane.until>now)) {
      if(cache.dropDay===Math.floor(now/86400000)) submission.edgeDrops=[cache.dropDay,cache.drops];
      cache.drops=0;
    }
    let entry,finish;
    if(key!==undefined && (cache.inflight?.size||0)<16) {
      const done=new Promise(resolve=>{finish=resolve;});
      entry={done,uid:item.uid,mid:item.mid,until:now+5500};
      (cache.inflight??=new Map()).set(key,entry);
    }
    let result;
    try { result=await admit(env,lane,submission); }
    finally {
      if(finish) {
        if(cache.inflight.get(key)===entry) cache.inflight.delete(key);
        finish(result?.status===200);
      }
    }
    if(!result) {
      warn(ctx,env,lane,submission,telegram);
      return unavailable(lane);
    }
    if(result.status===200) {
      policyHints(cache,item,result.headers,now,epoch);
      // These commands can change the authoritative pause or storage state.
      // Allow a single early recheck, never treat a status query as recovery.
      if(maintenance && cache.intake.until && !cache.intake.leases.size &&
         ["/pause","/resume","/cleanup"].includes(item.cmd))
        cache.intake.until=Date.now();
      // An unban may address a thread, not an explicit UID. Discard only
      // negative hints. Recheck storage even if an old response arrives late.
      if(item.type==="admin" && ["/unban","/reset","/trust"].includes(item.cmd)) {
        cache.windows?.clear();
        cache.hintsEpoch++;
        cache.bans.clear();
        cache.cooldowns.clear();
        cache.recheckUntil=Date.now()+BAN_HINT_MS;
      } else if(personal && now>=cache.recheckUntil &&
                Number(result.headers.get("X-Ban-Wait"))===BAN_HINT_MS && now+BAN_HINT_MS>Date.now()) {
        cacheBlock(cache.bans,item.uid,{at:now,until:now+BAN_HINT_MS});
      }
      const cooldown=Number(result.headers.get("X-Cooldown-Wait"));
      if(item.type==="private" && now>=cache.recheckUntil && cooldown>0)
        cacheBlock(cache.cooldowns,item.uid,{at:now,until:now+Math.min(cooldown,BAN_HINT_MS)});
      if(isMedia(item)) {
        const scope=result.headers.get("X-Media-Block"),ms=Number(result.headers.get("X-Media-Wait"));
        const daily=scope==="all" || scope==="user";
        if((daily || scope===(item.group?"group":"item")) &&
           ms>0 && ms<=(daily?86400000:MEDIA.period) && now+ms>Date.now())
          cacheBlock(cache.buckets,blockKey(item,scope),now+ms);
      }
      const wait=Number(result.headers.get("X-Bucket-Wait"));
      // Never infer a mute from a retry time. An ordinary refusal must not
      // swallow the next valid message or remaining items of an album.
      const muted=personal && result.headers.get("X-TP-Muted")==="1";
      if(bucket && (muted || item.type!=="private") && wait>0 && wait<=(muted?MAX_MUTE:60000) && now+wait>Date.now())
        cacheBlock(cache.buckets,muted?"mute:"+item.uid:bucket,now+wait);
      if(cache.ids.size>=256) cache.ids.delete(cache.ids.keys().next().value);
      cache.ids.set(u.update_id,Date.now()+60000);
      if(item.type!=="admin" && result.headers.get("content-type")?.includes("application/json"))
        return new Response(result.body,{headers:{"content-type":"application/json"}});
      return ok();
    }
    return result;
  } catch { return reject(503); }
}

class BodyTooLarge extends Error {}
// Both directions enforce the actual byte count, even without Content-Length.
// Decode once, synchronously. No streaming decoder state is shared between requests.
async function boundedJSON(r,max) {
  if(Number(r.headers.get("content-length"))>max) {
    r.body?.cancel().catch(()=>{});
    throw new BodyTooLarge();
  }
  const reader=r.body.getReader();
  let bytes=0, data;
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(done) return JSON.parse(decoder.decode(data?.length===bytes ? data : data?.subarray(0,bytes)));
      const end=bytes+value.byteLength;
      if(end>max) throw new BodyTooLarge();
      if(!data) data=value;
      else {
        if(end>data.length) {
          const buffer=new Uint8Array(Math.min(max,Math.max(1024,end,data.length*2)));
          buffer.set(data);
          data=buffer;
        }
        data.set(value,bytes);
      }
      bytes=end;
    }
  } catch(e) {
    reader.cancel().catch(()=>{});
    throw e;
  }
}

// Never follow redirects, log URLs or retry a write with an ambiguous outcome.
export async function telegram(env, method, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6500);
  try {
    const r = await fetch("https://api.telegram.org/bot" + env.BOT_TOKEN + "/" + method, {
      method:"POST",redirect:"manual",headers:{"content-type":"application/json"},
      body:JSON.stringify(body),signal:controller.signal
    });
    if (r.status >= 300 && r.status < 400) {
      r.body?.cancel().catch(()=>{});
      return {blocked:true};
    }
    if (r.status>=500 || r.status===408) {
      r.body?.cancel().catch(()=>{});
      return {unknown:true};
    }
    const j=await boundedJSON(r,512*1024);
    if (r.ok && j.ok === true) return {ok:true, result:j.result};
    if (j.ok!==false || j.error_code>=500) return {unknown:true};
    if (r.status === 429 || j.error_code === 429) {
      const seconds=Number(j.parameters?.retry_after ?? 5);
      return Number.isSafeInteger(seconds) && seconds>0 && seconds<=86400 ?
        {retry:seconds} : {unknown:true};
    }
    if(method==="editMessageText" && r.status===400 && j.error_code===400 &&
       typeof j.description==="string" && /^(?:Bad Request: )?message to edit not found$/i.test(j.description))
      return {rejected:true,editMissing:true};
    const issue=rejection(method,body,r.status,j);
    return {rejected:true,issue,missing:issue==="E201"};
  } catch { return {unknown:true}; }
  finally { clearTimeout(timer); }
}
