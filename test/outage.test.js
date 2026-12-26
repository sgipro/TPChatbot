import test from "node:test";
import assert from "node:assert/strict";
import {rig} from "./fixture.js";
import {webhook} from "../src/edge.js";
import {admit,circuit} from "../src/outage.js";
import {DAY} from "../src/store.js";

function scenario(t) {
  const h=rig();
  t.mock.method(Date,"now",h.now);
  const out=h.out=[];
  t.mock.method(globalThis,"fetch",async(url,init)=>{
    out.push({url,redirect:init.redirect,...JSON.parse(init.body)});
    return h.result ? h.result() : Response.json({ok:true,result:{message_id:99}});
  });
  h.fresh=(uid,mid,g="")=>{
    const x=h.pm(uid,mid,g);
    x.message.date=Math.floor(h.now()/1000);
    return x;
  };
  h.post=(x,env=h.env,key=env.WEBHOOK_SECRET)=>webhook(new Request("https://test.invalid/webhook",{
    method:"POST",headers:{"content-type":"application/json","x-telegram-bot-api-secret-token":key},
    body:JSON.stringify(x)}),env,h.ctx);
  h.warm=async()=>{
    // The actual healthy Worker receives prepaid offline permits with its ACK.
    const p=h.fresh(90,1);
    assert.equal((await h.post(p)).status,200);
    await h.pump();h.calls.length=0;
  };
  h.real=h.env.BOT.get().fetch;
  h.mock=fetch=>{h.env.BOT.get=()=>({fetch});};
  h.general=()=>out.filter(o=>o.chat_id===-100123);
  h.private=()=>out.filter(o=>o.chat_id>0);
  return h;
}

test("daily limit: one General alert, private reply, empty 503, no fake ack or extra DO calls",async t=>{
  const h=scenario(t);
  h.db.tx(m=>m.received=2000);
  const x=h.fresh(111111,765432);
  for(let i=0;i<50;i++) {
    const r=await h.post(x);
    assert.equal(r.status,503);
    assert.equal(r.headers.get("Retry-After"),"60");
    assert.equal(r.headers.get("Cache-Control"),"no-store");
    assert.equal(await r.text(),"");
  }
  await h.pump();
  assert.equal(h.stubCalls,1);
  assert.equal(h.general().length,1);assert.equal(h.private().length,1);
  const a=h.general()[0],u=h.private()[0];
  assert.equal(a.message_thread_id,undefined);assert.equal(a.reply_parameters,undefined);
  assert.match(a.text,/额度已达上限.*已暂停接收.*08:00.*status.*usage/);
  assert.doesNotMatch(a.text,/111111|765432|private-sample/);
  assert.equal(u.chat_id,111111);
  assert.deepEqual(u.reply_parameters,{message_id:765432,allow_sending_without_reply:false});
  assert.match(u.text,/已暂停接收.*尚未确认.*可能重试/);
  assert.doesNotMatch(u.text,/未转发|已转发|未送达|private-sample/);
  for(const body of h.out) {
    assert.equal(body.url,"https://api.telegram.org/bot"+h.env.BOT_TOKEN+"/sendMessage");
    assert.equal(body.redirect,"manual");assert.equal(body.protect_content,true);
  }
  assert.equal(h.db.run("SELECT count(*) n FROM seen").n,0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
  assert.equal((await h.post(h.admin(0,"/status"))).status,200);await h.pump();
  assert.equal((await h.post(x)).status,503);assert.equal(h.stubCalls,2);
  const second={...h.env};
  assert.equal((await h.post(h.fresh(12,25),second)).status,503);
  assert.equal(h.general().length,1); // same warm singleton, different edge
  h.advance(61000);
  assert.equal((await h.post(x)).status,503);assert.equal(h.general().length,1);
  h.restart();
  assert.equal((await h.post(h.fresh(91,2),{...h.env})).status,503);
  assert.equal(h.general().length,1);
  h.advance(DAY);
  const accepted=await h.post(x);assert.equal(accepted.status,200);
  assert.equal(accepted.headers.get("X-TP-Ack"),null);
  await h.pump();assert.equal(h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===111111).length,1);
});

test("no 2xx without the correct internal confirmation, even with forged headers in the update",async t=>{
  const h=scenario(t);
  for(const [status,ack] of [[200,""],[201,""],[202,""],[204,""],[302,""],[429,""],[500,""],[503,""],
      [200,"777/1/private/11/1"],[200,"555/2/private/11/1"],[200,"555/1/private/12/1"]]) {
    const x=h.fresh(11,1);x.update_id=1;x.ack="555/1/private/11/1";
    const env={...h.env};
    h.mock(async()=>new Response(status===204?null:"secret",{status,headers:{
      "X-TP-Ack":ack,"Retry-After":"Infinity","Location":"https://bad.invalid/"}}));
    const r=await h.post(x,env);
    assert.equal(r.status,503);assert.equal(await r.text(),"");
    assert.equal(r.headers.get("Location"),null);assert.equal(r.headers.get("X-TP-Ack"),null);
    h.advance(61000);h.mock(h.real);
    assert.equal((await h.post(x,env)).status,200);
  }
  assert.equal(h.stubCalls,11);
});

test("overload opens immediately; probe is exclusive and backs off until a confirmed admission",async t=>{
  const h=scenario(t);await h.warm();let n=0;
  h.mock(async()=>{n++;throw Object.assign(Error("full"),{overloaded:true});});
  const x=h.fresh(11,1);
  assert.equal((await h.post(x)).headers.get("Retry-After"),"5");
  for(let i=0;i<20;i++) assert.equal((await h.post(x)).status,503);
  assert.equal(n,1);assert.equal(h.general().length,1);
  h.advance(5000);
  assert.equal((await h.post(x)).headers.get("Retry-After"),"10");
  h.advance(10000);
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  h.mock(async(...args)=>{n++;started.resolve();await gate.promise;return h.real(...args);});
  const probe=h.post(x);await started.promise;
  assert.equal((await h.post(h.fresh(12,2))).status,503);assert.equal(n,3);
  gate.resolve();assert.equal((await probe).status,200);
  assert.equal((await h.post(h.fresh(12,2))).status,200);assert.equal(n,4);
  assert.equal(h.general().length,1);await h.pump();
});

test("three failures open the circuit; a stale concurrent confirmation cannot clear it",async t=>{
  const h=scenario(t);await h.warm();let n=0;
  const gate=Promise.withResolvers(),started=Promise.withResolvers();
  h.mock(async(...args)=>{
    n++;
    if(n===1) {started.resolve();await gate.promise;return h.real(...args);}
    throw Error("network");
  });
  const first=h.post(h.fresh(11,1));await started.promise;
  for(let i=0;i<3;i++) assert.equal((await h.post(h.fresh(12+i,i+2))).status,503);
  gate.resolve();assert.equal((await first).status,200);
  assert.equal((await h.post(h.fresh(11,10))).status,503);
  assert.equal(h.general().length,1);assert.equal(n,4);
  await h.pump();
});

test("stuck stub is aborted even if fetch ignores the signal; late success is inert",async t=>{
  const h=scenario(t),c=circuit();
  t.mock.timers.enable({apis:["setTimeout"]});
  const gate=Promise.withResolvers();
  let signal;
  h.mock((url,init)=>{signal=init.signal;return gate.promise;});
  const p=admit(h.env,c,{botId:"555",update:1,type:"private",uid:11,mid:1});
  t.mock.timers.tick(5001);
  assert.equal(await p,undefined);assert.ok(signal.aborted);
  gate.resolve(new Response(null,{headers:{"X-TP-Ack":"555/1/private/11/1"}}));
  await gate.promise;
  assert.equal(c.failures,1);assert.equal(c.leases.size,0);
});

test("commit followed by lost response, quota reached, duplicate confirmed without a second forward",async t=>{
  const h=scenario(t);await h.warm();h.seed(11,81);
  const x=h.fresh(11,1);h.db.tx(m=>m.received=1999);
  h.mock(async(...args)=>{await h.real(...args);throw Error("response lost");});
  assert.equal((await h.post(x)).status,503);
  await h.pump();assert.equal(h.count("forwardMessage"),1);
  assert.match(h.private()[0].text,/尚未确认/);
  h.mock(h.real);
  assert.equal((await h.post(h.fresh(12,2))).status,503);
  h.advance(60000);
  assert.equal((await h.post(x)).status,200);
  const n=h.stubCalls;
  assert.equal((await h.post(h.fresh(13,3))).status,503);
  // The new sender gets one bounded alert check, not ordinary admission.
  assert.equal(h.stubCalls,n+1);assert.equal(h.private().at(-1).chat_id,13);
  assert.equal((await h.post(h.fresh(13,4))).status,503);
  assert.equal(h.stubCalls,n+1);
  h.restart();
  assert.equal((await h.post(x,{...h.env})).status,200);
  await h.pump();assert.equal(h.count("forwardMessage"),1);
});

test("alerts stay bounded for concurrent albums, multiple users, replays, and Telegram 429",async t=>{
  const h=scenario(t);h.db.tx(m=>m.write=61000);
  h.result=()=>Response.json({ok:false,error_code:429,parameters:{retry_after:120}},{status:429});
  const burst=Array.from({length:10},(_,i)=>h.fresh(11,i+1,"album"));
  assert.ok((await Promise.all(burst.map(x=>h.post(x)))).every(r=>r.status===503));
  await h.pump();
  assert.equal(h.private().length,1);assert.match(h.private()[0].text,/相册/);
  assert.equal(h.general().length,1);
  h.result=null;h.advance(61000);
  assert.equal((await h.post(h.fresh(12,11))).status,503);
  assert.equal(h.out.length,2);
  h.advance(60000);
  for(let i=0;i<12;i++) await h.post(h.fresh(20+i,1));
  assert.equal(h.private().length,3);
  for(let i=0;i<10;i++) {h.advance(1500);await h.post(h.fresh(50+i,1));}
  assert.equal(h.private().length,6);
  h.advance(300000);
  await h.post(h.fresh(11,30,"album"));assert.equal(h.private().length,6);
  assert.equal(h.general().length,2); // the first attempt was explicitly refused with 429
});

test("invalid inputs never dispatch alerts; no private fallback to groups, callbacks or stale messages",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  const x=h.fresh(11,1);
  assert.equal((await h.post(x,h.env,"invalid")).status,403);
  const other=h.fresh(11,2);other.message.chat.id=12;
  assert.equal((await h.post(other)).status,200);
  assert.equal(h.stubCalls,0);assert.equal(h.out.length,0);
  x.message.date-=400;assert.equal((await h.post(x)).status,503);
  assert.equal((await h.post(h.admin(81,"reply"))).status,503);
  assert.equal((await h.post(h.answer(11,{mid:3,token:"a".repeat(32),correct:0}))).status,503);
  const targeted=h.fresh(11,4);targeted.message.text="/start@OtherBot";
  assert.equal((await h.post(targeted)).status,503);
  assert.equal(h.private().length,0);assert.equal(h.general().length,1);
});

test("binding mismatch fails closed without alerting another group or bot",async t=>{
  const h=scenario(t);
  t.mock.method(console,"warn",()=>{});
  h.env.SUPERGROUP_ID="-100456";h.restart();
  for(let i=0;i<6;i++) assert.equal((await h.post(h.fresh(11,1))).status,503);
  assert.equal(h.out.length,0);
});

test("failed or redirected notifications cannot acknowledge or replay a webhook",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  h.result=()=>Response.redirect("https://bad.invalid/");
  const x=h.fresh(11,1);
  assert.equal((await h.post(x)).status,503);await h.pump();
  assert.equal((await h.post(x)).status,503);
  assert.equal((await h.post(h.fresh(12,2))).status,503);
  assert.equal(h.out.length,2);assert.equal(h.stubCalls,1);
});

function adminHelp(t) {
  const h=scenario(t);
  h.override=m=>m==="getMe"?{ok:true,result:{id:555,is_bot:true,username:"DemoTestBot"}}:
    m==="setMyCommands"?{ok:true,result:true}:h.edit?.(m);
  h.help=(uid,mid)=>{
    const x=h.fresh(uid,mid);x.message.text="/help";
    return x;
  };
  return h;
}
test("help retries across edges and aliases refresh only the original private help message",async t=>{
  const h=adminHelp(t), x=h.help(33,12);
  await Promise.all([h.post(x),h.post(x,{...h.env}),h.post(h.help(33,13))]);await h.pump();
  assert.equal(h.count("sendMessage"),1);assert.equal(h.count("setMyCommands"),2);
  h.advance(61000);h.restart();
  const group=h.admin(0,"/help@DemoTestBot");group.message.date=Math.floor(h.now()/1000);
  await h.post(group);await h.pump();
  assert.equal(h.count("sendMessage"),1);
  const edit=h.calls.at(-1);
  assert.equal(edit.method,"editMessageText");assert.equal(edit.chat_id,33);
  assert.equal(edit.message_id,1);assert.match(edit.text,/管理员指令/);
  assert.match(edit.text,/暂停全局.*\/resume/);
  assert.match(edit.text,/\/close .*\/open.*\/ban .*\/unban/);
  assert.match(edit.text,/不暂存.*不自动补发/);
  assert.ok(edit.text.length<4096);
  h.advance(61000);await h.post(h.help(44,14));await h.pump();
  assert.equal(h.count("sendMessage"),2);assert.equal(h.calls.at(-1).chat_id,44);
  h.advance(61000);h.roles.delete(33);await h.post(h.help(33,15));await h.pump();
  assert.equal(h.count("editMessageText"),1);assert.equal(h.count("sendMessage"),2);
  assert.equal(h.out.length,0);assert.equal(h.count("forwardMessage"),0);
});
test("only a definitive missing edit can send replacement help, with a budget check",async t=>{
  const h=adminHelp(t);await h.post(h.help(33,1));await h.pump();
  for(const result of [{unknown:true},{rejected:true},{rejected:true,editMissing:true}]) {
    h.advance(61000);
    h.edit=m=>m==="editMessageText"?result:null;
    await h.post(h.help(33,2+h.stubCalls));await h.pump();
    assert.equal(h.count("sendMessage"),result.editMissing?2:1);
  }
  h.advance(61000);h.db.tx(m=>m.api=7995);
  await h.post(h.help(33,20));await h.pump();
  assert.equal(h.count("sendMessage"),2);
  assert.equal(JSON.parse(h.db.run("SELECT usage FROM config").usage).api,8000);
});
test("Telegram edit errors are classified narrowly and never exposed",async t=>{
  const h=scenario(t);
  const {telegram}=await import("../src/edge.js");
  for(const description of ["Bad Request: message to edit not found","Bad Request: message is not modified","Bad Request: chat not found"]) {
    h.result=()=>Response.json({ok:false,error_code:400,description},{status:400});
    const out=await telegram(h.env,"editMessageText",{chat_id:33,message_id:1,text:"sample"});
    assert.equal(!!out.editMissing,description.endsWith("edit not found"));
    assert.ok(!JSON.stringify(out).includes(description));
  }
});

test("SQL hard stop survives failed daily notice accounting and never replays the update as accepted",async t=>{
  const h=scenario(t);
  await h.warm();
  h.db.tx(m=>m.write=78000);
  const x=h.fresh(11,1);
  for(let i=0;i<4;i++) {
    assert.equal((await h.post(x)).status,503);
    h.advance(60000);
  }
  await h.pump();
  assert.equal(h.general().length,1);assert.equal(h.private().length,1);
  assert.equal(h.db.run("SELECT count(*) n FROM seen WHERE update_id=?",x.update_id).n,0);
  assert.equal(h.db.run("SELECT count(*) n FROM tasks").n,0);
});
test("alert limits survive a user burst; an ordinary alert cannot consume the daily management slot",async t=>{
  const h=scenario(t);h.env.DAILY_API_LIMIT="100";h.restart();await h.warm();
  h.mock(async()=>{throw Error("disconnected");});
  for(let i=0;i<3;i++) assert.equal((await h.post(h.fresh(11+i,i+1))).status,503);
  assert.equal(h.private().length,1);assert.equal(h.general().length,1);
  h.db.tx(m=>m.received=2000);
  h.mock(h.real);h.advance(6000);
  assert.equal((await h.post(h.fresh(21,9))).status,503);
  assert.equal(h.general().length,2);assert.match(h.general()[1].text,/今日处理额度/);
  assert.equal(h.private().length,1);
});
test("a protective command has an independent circuit and cannot fake ordinary recovery",async t=>{
  const h=scenario(t);
  h.mock(async()=>new Response(null,{status:429,headers:{"Retry-After":"999999"}}));
  assert.equal((await h.post(h.fresh(11,1))).headers.get("Retry-After"),"60");
  h.mock(h.real);
  assert.equal((await h.post(h.admin(0,"/usage"))).status,200);
  await h.pump();assert.equal(h.count("getChatMember"),1);
  assert.equal((await h.post(h.fresh(12,1))).status,503);
  assert.equal(h.stubCalls,1);
  h.advance(60001);
  assert.equal((await h.post(h.fresh(12,2))).status,200);
});
test("temporary failures back off at most 60 seconds and reset after a healthy request",async t=>{
  const h=scenario(t);await h.warm();
  const fail=async()=>{throw Object.assign(Error(),{overloaded:true});};
  h.mock(fail);
  for(const wait of [5,10,20,40,60,60]) {
    const r=await h.post(h.fresh(11,2));
    assert.equal(r.headers.get("Retry-After"),String(wait));
    h.advance(wait*1000);
  }
  assert.equal(h.general().length,1);
  h.mock(h.real);assert.equal((await h.post(h.fresh(11,3))).status,200);
  h.mock(fail);assert.equal((await h.post(h.fresh(11,4))).headers.get("Retry-After"),"5");
});

test("a later transport failure cannot override a confirmed binding mismatch",async t=>{
  const h=scenario(t);t.mock.method(console,"warn",()=>{});
  h.env.SUPERGROUP_ID="-100456";h.restart();
  assert.equal((await h.post(h.fresh(11,1))).status,503);
  h.advance(60001);
  h.mock(async()=>{throw Error("down");});
  assert.equal((await h.post(h.fresh(11,2))).status,503);
  assert.equal(h.out.length,0);
});
test("parallel slow admissions have an upper bound, with no timer-driven probes",async t=>{
  const h=scenario(t),c=circuit(),gate=Promise.withResolvers();
  let n=0;h.mock(async()=>{n++;return gate.promise;});
  const inFlight=Array.from({length:16},(_,i)=>admit(h.env,c,{uid:i+1,update:i}));
  assert.equal(await admit(h.env,c,{}),undefined);assert.equal(n,16);
  gate.resolve(null);await Promise.all(inFlight);
  assert.equal(c.leases.size,0);assert.ok(c.until>h.now());
  h.advance(120000);assert.equal(n,16);
});

const overload=async()=>{throw Object.assign(Error("unavailable"),{overloaded:true});};
const meter=h=>JSON.parse(h.db.run("SELECT usage FROM config").usage);
const sent=h=>h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id);
const settle=async(h,n=1)=>{
  await h.pump();
  for(let i=0;i<n;i++){h.advance(1000);await h.pump();}
};

for(const age of [20,90,86000]) test("delayed replay preserves seven spaced messages after "+age+" seconds",async t=>{
  const h=scenario(t);h.seed(11,81);h.mock(overload);
  const batch=[];
  for(let i=0;i<7;i++) {
    const x=h.fresh(11,100+i);batch.push(x);
    assert.equal((await h.post(x)).status,503);h.advance(2000);
  }
  h.advance(age*1000);h.mock(h.real);
  for(const x of batch) {
    assert.equal((await h.post(x)).status,200);h.advance(30);await h.pump();
  }
  h.restart();await settle(h,10);
  assert.deepEqual(sent(h),batch.map(x=>x.message.message_id));
  assert.equal(h.db.quiet(11),false);assert.equal(h.count("sendMessage"),0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("shuffled old messages sort within pending slots, deduplicate, and stay behind the rate gate",async t=>{
  const h=scenario(t);h.seed(11,81);
  const batch=[5,2,6,1,3,4,3].map(i=>{
    const x=h.fresh(11,i);
    x.message.date-=150-i*2;
    return x;
  });
  for(const x of batch) assert.equal((await h.post(x)).status,200);
  assert.equal(meter(h).pending,6);h.restart();
  for(let i=1;i<=6;i++) {
    await settle(h);assert.deepEqual(sent(h),Array.from({length:i},(_,j)=>j+1));
  }
  assert.equal(h.db.quiet(11),false);
});
test("old same-second flood is still punished and stale timestamps never create tokens",async t=>{
  const h=scenario(t);h.seed(11,81);
  for(let i=1;i<=8;i++) {
    const x=h.fresh(11,i);x.message.date-=120;
    await h.post(x);
  }
  assert.ok(h.db.quiet(11));await settle(h,3);
  assert.deepEqual(sent(h),[1,2,3]);
});
test("a verified arrival overtaken by pause never receives a false resend request",async t=>{
  const h=scenario(t);h.seed(11,81);
  const x=h.fresh(11,1);
  h.mock(async(...args)=>{await h.real(...args);throw Error("lost response");});
  assert.equal((await h.post(x)).status,503);await settle(h,2);
  assert.deepEqual(sent(h),[1]);
  h.mock(h.real);await h.post(h.admin(0,"/pause"));await settle(h);
  h.restart();
  const r=await h.post(x);
  assert.equal(r.status,200);assert.equal(await r.text(),"OK");
  await h.post(h.admin(0,"/resume"));await settle(h);
  assert.equal(await (await h.post(x,{...h.env})).text(),"OK");
  assert.equal(h.calls.filter(c=>c.chat_id===11 && c.text).length,0);
  assert.deepEqual(sent(h),[1]);
});
test("unseen pre-pause replay has one durable refusal after resume, even across restarts",async t=>{
  const h=scenario(t);h.seed(11,81);
  const x=h.fresh(11,7);
  h.mock(overload);assert.equal((await h.post(x)).status,503);
  h.mock(h.real);h.advance(6000);
  await h.post(h.admin(0,"/pause"));await settle(h);
  await h.post(h.admin(0,"/resume"));await settle(h);
  h.restart();assert.equal((await h.post(x)).status,200);await settle(h);
  h.restart();await h.post(x,{...h.env});await settle(h);
  assert.equal(h.db.run("SELECT count(*) n FROM seen WHERE update_id=?",x.update_id).n,1);
  const alerts=h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===11);
  assert.equal(alerts.length,1);assert.equal(alerts[0].reply_parameters.message_id,7);
  assert.match(alerts[0].text,/未转发.*暂停/);assert.deepEqual(sent(h),[]);
});
test("manual pause may use remaining notice budget after a daily intake stop",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  await h.post(h.fresh(11,1));await h.post(h.admin(0,"/pause"));await settle(h);
  const r=await h.post(h.fresh(12,2));
  assert.equal(r.status,200);assert.match((await r.json()).text,/暂停期间/);
  assert.equal(meter(h).pauseNotices,1);
});
test("one bad update or user never pauses unrelated healthy senders",async t=>{
  const h=scenario(t);h.seed(12,82);
  let broken=0;
  h.mock(async(...args)=>{
    if(JSON.parse(args[1].body).uid===11) {broken++;throw Error("one sender");}
    return h.real(...args);
  });
  const x=h.fresh(11,1);
  for(let i=0;i<20;i++) assert.equal((await h.post(x)).status,503);
  assert.equal(broken,2);
  for(let i=2;i<10;i++) assert.equal((await h.post(h.fresh(11,i))).status,503);
  assert.ok(broken<=4);
  assert.equal((await h.post(h.fresh(12,40))).status,200);await settle(h);
  assert.deepEqual(sent(h),[40]);assert.equal(h.general().length,0);
});
test("daily alerts stay unique across independent Workers and restarted SQLite",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  const x=h.fresh(11,72,"album");
  for(let i=0;i<4;i++){
    if(i===2) h.restart();
    assert.equal((await h.post(x,{...h.env})).status,503);await h.pump();
  }
  assert.equal(h.private().length,1);assert.equal(h.general().length,1);
  assert.equal(meter(h).api,2);
  h.advance(301000);await h.post(h.fresh(11,73,"album"),{...h.env});
  assert.equal(h.private().length,1);
});
test("same rejected update needs no additional SQL even across one hundred cold edge caches",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);const x=h.fresh(11,72);
  await h.post(x);await h.pump();
  const before=h.db.operations;
  for(let i=0;i<100;i++) assert.equal((await h.post(x,{...h.env})).status,503);
  assert.equal(h.db.operations,before);assert.equal(h.out.length,2);
});
test("lost daily response cannot suppress the admin send or retry an unknown result",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  h.result=()=>new Response(null,{status:502});
  h.mock(async(...args)=>{await h.real(...args);throw Error("lost reply");});
  const x=h.fresh(11,2);await h.post(x);await h.pump();
  h.mock(h.real);
  for(let i=0;i<4;i++){h.advance(61000);h.restart();await h.post(x);await h.pump();}
  assert.equal(h.general().length,1);
  assert.equal(meter(h).alerts.daily.state,"unknown");
});
test("admin 429 survives restart, waits and succeeds once, charged to shared budget",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  h.result=()=>Response.json({ok:false,error_code:429,parameters:{retry_after:80}},{status:429});
  const x=h.fresh(11,2);await h.post(x);await h.pump();
  h.restart();h.advance(61000);
  h.result=()=>Response.json({ok:true,result:{chat:{id:-100123},message_id:4}});
  await h.post(x);await h.pump();assert.equal(h.general().length,1);
  h.advance(61000);await h.post(x);await h.pump();
  assert.equal(h.general().length,2);assert.equal(meter(h).alerts.daily.state,"sent");
  assert.equal(meter(h).api,3);assert.match(h.bot.usage(),/日告警 已发送/);
});
test("a short bucket refill sends no pause alert and the next valid request proceeds",async t=>{
  const h=scenario(t);h.seed(11,81);
  h.db.tx(m=>m.buckets={global:{value:0,stamp:h.now()}});
  const x=h.fresh(11,13);
  assert.equal((await h.post(x)).status,503);h.advance(600);
  assert.equal((await h.post(x)).status,200);await settle(h);
  assert.equal(h.out.length,0);assert.deepEqual(sent(h),[13]);
});
test("a muted probe is not proof of recovery and fresh users only get an alert check",async t=>{
  const h=scenario(t);h.seed(11,81);
  const other={...h.env};
  for(let round=0;round<2;round++) {
    if(round) h.advance(60000);
    for(let i=1;i<=8;i++) {await h.post(h.fresh(11,round*8+i),other);await h.pump();}
  }
  assert.ok(h.db.quiet(11));
  h.advance(3100);h.db.tx(m=>m.received=2000);
  await h.post(h.fresh(12,1));h.advance(61000);
  assert.equal((await h.post(h.fresh(11,17))).status,200);
  const before=h.stubCalls;
  assert.equal((await h.post(h.fresh(12,2))).status,503);
  assert.equal(h.stubCalls,before);
});
test("lost ACK may be reconciled behind an active daily circuit without reopening it",async t=>{
  const h=scenario(t);h.seed(11,81);const x=h.fresh(11,1);
  h.mock(async(...a)=>{await h.real(...a);throw Error("lost");});
  await h.post(x);await settle(h);
  h.mock(h.real);h.db.tx(m=>m.received=2000);
  const other=h.fresh(12,7);await h.post(other);
  assert.equal((await h.post(x)).status,200);
  const n=h.stubCalls;assert.equal((await h.post(other)).status,503);
  assert.equal(h.stubCalls,n);assert.deepEqual(sent(h),[1]);
});
test("offline tickets are prepaid, limited across cold Workers and expire on UTC rollover",async t=>{
  const h=scenario(t);await h.warm();
  const used=meter(h).api;
  assert.equal(meter(h).alerts.issued,4);
  h.mock(overload);
  for(let i=0;i<10;i++) await h.post(h.fresh(11+i,1));
  assert.equal(h.general().length,1);assert.equal(h.private().length,2);
  for(let i=0;i<10;i++) await h.post(h.fresh(51+i,1),{...h.env});
  assert.equal(h.out.length,3);assert.equal(meter(h).api,used);
  h.advance(DAY);await h.post(h.fresh(100,1));assert.equal(h.out.length,3);
});
test("an exhausted command budget does not acknowledge /help or call Telegram",async t=>{
  const h=scenario(t);h.db.tx(m=>m.api=8000);
  const x=h.fresh(33,12);x.message.text="/help";
  assert.equal((await h.post(x)).status,503);
  assert.equal(h.out.length,0);assert.equal(h.calls.length,0);
});

test("only one warm isolate holds offline permits, independent of retry fan-out",async t=>{
  const h=scenario(t),envs=Array.from({length:4},()=>({...h.env}));
  for(let i=0;i<4;i++) {
    await h.post(h.fresh(20+i,1),envs[i]);await h.pump();
  }
  assert.equal(meter(h).alerts.issued,4);
  h.mock(overload);
  const x=h.fresh(11,2);
  for(const env of envs) {
    assert.equal((await h.post(x,env)).status,503);
    assert.equal((await h.post(x,env)).status,503);
  }
  assert.equal(h.general().length,1);assert.equal(h.private().length,1);
});
test("budget of one cannot fund offline, daily or user alerts once exhausted",async t=>{
  const h=scenario(t);h.env.DAILY_API_LIMIT="1";h.restart();
  h.db.tx(m=>m.api=1);
  for(let i=0;i<10;i++) assert.equal((await h.post(h.fresh(11+i,7))).status,503);
  assert.equal(meter(h).api,1);assert.equal(h.out.length,0);
});
test("a thousand senders during one daily stop cause bounded notice checks and zero admissions",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  for(let uid=100;uid<1100;uid++) {
    assert.equal((await h.post(h.fresh(uid,1))).status,503);
    h.advance(40);
  }
  await h.pump();assert.ok(h.stubCalls<=6);
  assert.equal(h.general().length,1);assert.ok(h.private().length<=5);
  assert.equal(meter(h).received,2000);assert.equal(meter(h).pending||0,0);
  assert.equal(meter(h).api,h.out.length);
});
test("same daily outage lengthens probes without crossing UTC reset or swallowing new work",async t=>{
  const h=scenario(t);h.db.tx(m=>m.received=2000);
  const x=h.fresh(11,1);
  for(const seconds of [60,120,240,480,900,900]) {
    const r=await h.post(x);
    assert.equal(r.status,503);assert.equal(r.headers.get("Retry-After"),String(seconds));
    h.advance(seconds*1000);
  }
  h.advance(DAY-h.now()%DAY+1001);
  assert.equal((await h.post(h.fresh(11,2))).status,200);await h.pump();
  assert.equal(meter(h).received,1);
});
test("prepaid admin fallback only retries an explicit 429 and never spends an uncharged call",async t=>{
  const h=scenario(t);await h.warm();
  const before=meter(h).api;
  h.mock(overload);
  h.result=()=>Response.json({ok:false,error_code:429,parameters:{retry_after:15}},{status:429});
  await h.post(h.fresh(11,2));await h.pump();
  h.advance(6000);await h.post(h.fresh(11,2));await h.pump();
  assert.equal(h.general().length,1);
  h.advance(11000);await h.post(h.fresh(11,2));await h.pump();
  h.advance(60000);await h.post(h.fresh(11,2));await h.pump();
  assert.equal(h.general().length,2);assert.equal(meter(h).api,before);
});

test("a pause-second notice is final across resume, restart and another edge",async t=>{
  const h=scenario(t);h.seed(11,81);
  await h.post(h.admin(0,"/pause"));await h.pump();
  const x=h.fresh(11,77);
  const notice=await h.post(x);
  assert.match((await notice.json()).text,/暂时停止服务/);
  await settle(h,2);await h.post(h.admin(0,"/resume"));await settle(h);
  h.restart();
  assert.equal(await (await h.post(x,{...h.env})).text(),"OK");await settle(h);
  assert.deepEqual(sent(h),[]);assert.equal(h.calls.filter(c=>c.chat_id===11).length,0);
  assert.equal(h.db.run("SELECT count(*) n FROM seen WHERE update_id=?",x.update_id).n,1);
});

test("local retries do not trip the shared circuit or strand a probe",async t=>{
  const h=scenario(t),c=circuit();
  const post=(uid,mid)=>admit(h.env,c,{type:"private",botId:"555",uid,mid,update:mid,edge:{}});
  h.mock(async()=>new Response(null,{status:503,headers:{"X-TP-Limit":"local"}}));
  for(let i=1;i<=8;i++) await post(11,i);
  assert.equal(c.faults.size,0);
  h.mock(async()=>new Response(null,{status:503}));
  await post(12,9);
  assert.equal(c.until,0);
  c.until=h.now()-1;
  h.mock(async()=>new Response(null,{status:503,headers:{"X-TP-Limit":"local"}}));
  await post(11,10);
  assert.equal(c.probing,false);
  h.mock(h.real);
  h.seed(12,82);
  assert.equal((await post(12,11)).status,200);
  await h.pump();assert.equal(h.count("forwardMessage"),1);
  assert.equal(h.out.length,0);
});
