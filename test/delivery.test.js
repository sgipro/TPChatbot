import test from "node:test";
import assert from "node:assert/strict";
import {rig} from "./fixture.js";
import {DAY} from "../src/store.js";

const base=t=>{
  const h=rig();t.mock.method(Date,"now",h.now);t.mock.method(console,"warn",()=>{});
  h.seed(11,81);h.seed(12,82);return h;
};
const cfg=h=>JSON.parse(h.raw.prepare("SELECT usage FROM config").get().usage);
const notes=(h,uid=11)=>h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===uid);
const files=(h,uid,id,group="")=>{
  const p=h.pm(uid,id,group,"");p.message.document={file_id:"private-fixture"};return p;
};
const sent=h=>h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id);
const burst=async(h,uid=11)=>{for(let mid=1;mid<=3;mid++)await h.send(h.pm(uid,mid));};
const later=async(h,ms=1100)=>{h.advance(ms);await h.pump();};

for(const kind of ["rate","banned","muted","daily","album","closed","cooldown"]) {
  test("a final refusal survives delayed redelivery and a new DO engine: "+kind,async t=>{
    const h=base(t);
    if(kind==="rate" || kind==="muted") await burst(h);
    if(kind==="muted") for(let i=4;i<=7;i++) await h.send(h.pm(11,i));
    if(kind==="banned") await h.send(h.admin(81,"/ban"));
    if(kind==="closed") await h.send(h.admin(81,"/close"));
    if(kind==="daily") h.db.tx(m=>m.media=800);
    if(kind==="album") for(let i=1;i<=3;i++)await h.send(files(h,11,i,"a"+i));
    if(kind==="cooldown") h.db.tx(()=>{const u=h.db.user(11);u.cooldown=h.now()+60000;h.db.save(u);});
    const p=kind==="daily"||kind==="album"?files(h,11,42,kind==="album"?"no":""):h.pm(11,42);
    p.message.date=h.now()/1000;await h.send(p);
    if(kind==="banned"){await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));}
    if(kind==="closed")await h.send(h.admin(81,"/open"));
    await later(h,kind==="daily"?DAY-h.now()%DAY+1000:601000);
    await h.send(h.pm(11,43));await later(h,2000);h.restart();await h.send(p);
    await later(h,4100);
    assert.ok(!sent(h).includes(42));assert.ok(sent(h).includes(43));
  });
}
for(const action of ["/pause","/close","/reset","/ban"]) {
  test("explicit cancellation for a waiting album on "+action,async t=>{
    const h=base(t);
    for(let i=1;i<=3;i++)await h.send(files(h,11,i,"album"));
    await h.send(h.admin(action==="/pause"?0:81,action));
    await later(h,4000);await later(h);
    assert.equal(h.count("forwardMessages")+h.count("forwardMessage"),0);
    assert.ok(notes(h).some(c=>c.reply_parameters?.message_id===1 && /3 项.*取消|取消.*3 项/.test(c.text)));
    assert.equal(cfg(h).pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });
}
test("an ambiguous in-flight forward still reports the task after a later mute",async t=>{
  const h=base(t);let ready,finish;
  const start=new Promise(resolve=>ready=resolve);
  h.override=m=>{if(m==="forwardMessage" && h.count(m)===1){ready();return new Promise(resolve=>finish=resolve);}};
  await h.request(h.pm(11,1));await start;
  for(let i=2;i<=8;i++)await h.request(h.pm(11,i));
  finish({unknown:true});await h.pump();
  for(let i=0;i<6;i++)await later(h);
  assert.ok(notes(h).some(c=>/未能确认.*任务/.test(c.text) && c.reply_parameters.message_id===1));
  assert.deepEqual(sent(h),[1,2,3]);assert.ok(h.db.quiet(11));
});
for(const type of ["text","media","backlog"])test("two-second cadence with jitter preserves order: "+type,async t=>{
  const h=base(t),start=h.now();
  const n=type==="backlog"?10:13;
  for(let i=0;i<n;i++){
    const delay=type==="backlog"?18000-i*1995:i%2===0?70:10;
    h.advance(start+i*2000+delay-h.now());await h.pump();
    const p=type==="media"?files(h,11,i+1):h.pm(11,i+1);
    p.message.date=start/1000+i*2;await h.send(p);
  }
  for(let i=0;i<15;i++)await later(h,1000);
  assert.equal(h.db.quiet(11),false);assert.deepEqual(sent(h),Array.from({length:n},(_,i)=>i+1));
  assert.equal(notes(h).length,0);
});
test("first rejection per user and admin bans survive noisy neighbours",async t=>{
  const h=base(t);for(let i=1;i<=6;i++)await h.send(h.pm(11,i));
  await burst(h,12);await h.send(h.pm(12,4));await later(h);
  assert.ok(notes(h,12).some(c=>c.reply_parameters?.message_id===4));
  h.db.tx(m=>m.rejectionsSent=200);await h.send(h.admin(82,"/ban"));await later(h);
  assert.ok(notes(h,12).some(c=>c.text.includes("BAN")));
});
test("each affected sender learns about the shared media cap",async t=>{
  const h=base(t);h.db.tx(m=>m.media=800);
  for(const uid of [11,12])await h.send(files(h,uid,1));
  for(const uid of [11,12])assert.ok(notes(h,uid).some(c=>c.text.includes("媒体限流")));
});
test("partial batch reports counts without guessing missing items",async t=>{
  const h=base(t);h.override=m=>m==="forwardMessages"?{ok:true,result:[{message_id:100}]}:null;
  for(let i=1;i<=2;i++)await h.send(files(h,11,i,"a"));await later(h,4000);
  assert.match(notes(h)[0].text,/2 项.*1 项.*无法确定/);
  assert.equal(h.count("forwardMessages"),1);
});
for(const state of ["closed","full"])test("no media or update debit for undeliverable traffic: "+state,async t=>{
  const h=base(t);
  h.db.tx(()=>{const u=h.db.user(11);if(state==="closed")u.closed=true;
    else {u.verified=0;u.challenge={until:h.now()+180000};u.pending=Array.from({length:5},(_,i)=>({mid:i+1}));}h.db.save(u);});
  const before=cfg(h);
  for(let i=10;i<30;i++) {await h.send(i%2?h.pm(11,i):files(h,11,i));await later(h,1000);}
  assert.equal(cfg(h).received,before.received);assert.equal(cfg(h).media,0);
  assert.ok(notes(h).length>0 && notes(h).length<=2);
});
test("quiz cooldown is cheap and a live trust command invalidates it",async t=>{
  const h=base(t);
  h.db.tx(()=>{const u=h.db.user(11);u.cooldown=h.now()+60000;h.db.save(u);});
  for(let i=1;i<=100;i++)await h.send(h.pm(11,i));
  assert.equal(h.stubCalls,1);await h.send(h.admin(81,"/trust"));await h.send(h.pm(11,101));
  assert.deepEqual(sent(h),[101]);
});
test("stop ordinary intake before the API ceiling and retain a real role check",async t=>{
  const h=base(t);h.db.tx(m=>m.api=7900);
  assert.equal(await h.send(h.pm(11,1)),503);
  assert.equal(await h.send(h.admin(81,"/ban")),200);assert.ok(h.db.user(11).ban);
  assert.equal(h.count("getChatMember"),1);assert.ok(cfg(h).api<=8000);
});
test("transient global deficit does not disable all conversations for five seconds",async t=>{
  const h=base(t);h.db.tx(m=>m.buckets={global:{value:0,stamp:h.now()}});
  assert.equal(await h.send(h.pm(11,1)),503);
  h.advance(1500);assert.equal(await h.send(h.pm(12,42)),200);assert.deepEqual(sent(h),[42]);
});
test("a Telegram 429 pauses the destination across DO restarts but not controls",async t=>{
  const h=base(t);h.override=m=>m==="forwardMessage" && h.count(m)===1?{retry:30}:null;
  await h.send(h.pm(11,1));h.restart();await later(h);
  await h.send(h.pm(12,2));assert.deepEqual(sent(h),[1]);
  await h.send(h.admin(0,"/status"));assert.equal(h.count("getChatMember"),1);
  await later(h,30000);assert.deepEqual(sent(h),[1,1,2]);
});

test("a 429 on the exception notification retries only the notification after restart",async t=>{
  const h=base(t);
  h.override=(method,b)=>method==="sendMessage" && b.chat_id===11 && notes(h).length===1?{retry:5}:null;
  await burst(h);await h.send(h.pm(11,4));assert.equal(notes(h).length,1);
  const row=h.db.next();assert.equal(JSON.parse(row.data).type,"receipt");
  assert.equal(row.phase,"ready");assert.equal(row.due,h.now()+5000);
  h.restart();await later(h,4999);assert.equal(notes(h).length,1);
  await later(h,1);assert.equal(notes(h).length,2);assert.deepEqual(sent(h),[1,2,3]);
  assert.equal(notes(h)[1].reply_parameters.message_id,4);
  assert.equal(cfg(h).pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
});
for(const r of [{unknown:true},{ok:true,result:{chat:{id:12},message_id:60}},{rejected:true}])
  test("notification delivery failure never resends body or produces another receipt "+JSON.stringify(r),async t=>{
    const h=base(t);h.override=m=>m==="sendMessage"?r:null;
    await burst(h);await h.send(h.pm(11,4));h.restart();await later(h,61000);
    assert.equal(cfg(h).unreported,1);assert.equal(notes(h).length,1);assert.deepEqual(sent(h),[1,2,3]);
    assert.equal(cfg(h).pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
  });
test("failed rejection commit never sends a receipt before a successful retry",async t=>{
  const h=base(t);await burst(h);const x=h.pm(11,4);
  const sql=h.ctx.storage.sql,exec=sql.exec;
  sql.exec=(s,...a)=>{if(s.startsWith("UPDATE config"))throw Error("disk");return exec(s,...a);};
  assert.equal(await h.request(x),503);sql.exec=exec;assert.equal(notes(h).length,0);
  assert.equal(h.raw.prepare("SELECT COUNT(*) n FROM seen").get().n,3);
  assert.equal(await h.send(x),200);assert.equal(notes(h).length,1);
});
test("durable denial recovers its notification after alarm failure",async t=>{
  const h=base(t);await burst(h);const x=h.pm(11,4);
  const s=h.ctx.storage,set=s.setAlarm;s.setAlarm=async()=>{throw Error("alarm blocked");};
  assert.equal(await h.request(x),503);assert.equal(notes(h).length,0);
  s.setAlarm=set;h.restart();assert.equal(await h.request(x),200);await later(h);
  assert.equal(notes(h).length,1);assert.deepEqual(sent(h),[1,2,3]);assert.equal(cfg(h).pending,0);
});
test("late private queue cannot overtake a newly applied ban",async t=>{
  const h=base(t);
  const a=h.pm(11,1),b=h.pm(11,2);a.message.date=h.now()/1000-92;b.message.date=h.now()/1000-90;
  await h.send(a);await h.send(b);await later(h,500);assert.deepEqual(sent(h),[1]);
  await h.send(h.admin(81,"/ban"));await later(h,2000);await later(h);
  assert.deepEqual(sent(h),[1]);assert.ok(notes(h).some(c=>c.reply_parameters?.message_id===2 && c.text.includes("取消")));
});
test("buffered messages awaiting validation receive a single cancellation on reset",async t=>{
  const h=base(t);await h.send(h.admin(81,"/reset"));await h.send(h.pm(11,13));
  assert.equal(h.db.user(11).pending.length,1);await h.send(h.admin(81,"/reset"));
  assert.ok(notes(h).some(c=>c.reply_parameters?.message_id===13 && c.text.includes("取消")));
  assert.equal(h.db.user(11).pending.length,0);
});
test("cooldown cache hits cannot be replayed after expiry",async t=>{
  const h=base(t);h.db.tx(()=>{const u=h.db.user(11);u.cooldown=h.now()+60000;h.db.save(u);});
  const p=h.pm(11,2);p.message.date=h.now()/1000;
  h.advance(1); // The confirmation must be later than this Telegram second's start.
  await h.send(h.pm(11,1));await h.send(p);assert.equal(h.stubCalls,1);
  await later(h,62000);h.restart();await h.send(p);await h.send(h.pm(11,3));assert.deepEqual(sent(h),[3]);
});
test("an independent tail group is reported but does not add an extra penalty",async t=>{
  const h=base(t);
  for(let i=1;i<=5;i++)await h.send(files(h,11,i,"g"+i));
  await later(h);assert.equal(notes(h).length,2);assert.deepEqual(notes(h).map(c=>c.reply_parameters.message_id),[4,5]);
  const v=JSON.parse(h.raw.prepare("SELECT value FROM rates WHERE id='flood:11'").get().value);
  assert.equal(v.media.hits.length,1);await later(h,4000);assert.deepEqual(sent(h),[1,2,3]);
});
test("first warning pool and emergency role checks remain independent",async t=>{
  const h=base(t);h.db.tx(m=>m.rejectionsSent=200);
  await burst(h);await h.send(h.pm(11,4));
  assert.equal(notes(h).length,1);assert.equal(cfg(h).firstAlerts,1);
  h.db.tx(m=>{m.firstAlerts=50;m.api=7900;});h.roles.delete(33);
  await h.send(h.admin(81,"/ban"));assert.equal(h.db.user(11).ban,false);
  assert.equal(h.count("getChatMember"),1);
  await h.send(h.admin(81,"/ban",44));await later(h);
  assert.equal(h.db.user(11).ban,true);assert.ok(notes(h).some(c=>c.text.includes("BAN")));
  assert.ok(cfg(h).api<=8000);
});
test("429 on one private target does not delay another user's reply",async t=>{
  const h=base(t);h.override=(method,b)=>method==="copyMessage" && b.chat_id===11?{retry:15}:null;
  await h.send(h.admin(81,"first"));await h.send(h.admin(82,"second"));
  assert.deepEqual(h.calls.filter(c=>c.method==="copyMessage").map(c=>c.chat_id),[11,12]);
});
