import test from "node:test";
import assert from "node:assert/strict";
import {rig} from "./fixture.js";
import {webhook} from "../src/edge.js";
import {admit,circuit,confirmation} from "../src/outage.js";
import {DAY} from "../src/store.js";

function setup(t) {
  const h=rig();t.mock.method(Date,"now",h.now);
  h.seed(11,81);h.seed(12,82);
  h.fresh=(uid,mid,text)=>{
    const x=h.pm(uid,mid,"",text);
    x.message.date=Math.floor(h.now()/1000);return x;
  };
  h.cold=async data=>{
    const res=await webhook(new Request("https://test.invalid/webhook",{
      method:"POST",headers:{"content-type":"application/json","X-Telegram-Bot-Api-Secret-Token":h.env.WEBHOOK_SECRET},
      body:JSON.stringify(data)}),{...h.env});
    await h.pump();return res;
  };
  h.usage=()=>JSON.parse(h.raw.prepare("SELECT usage FROM config").get().usage);
  h.forwards=()=>h.calls.filter(x=>x.method==="forwardMessage").map(x=>x.message_id);
  return h;
}

for(const known of [true,false]) test("a denied /start target has an exact, short negative hint, known identity="+known,async t=>{
  const h=setup(t);
  if(known)h.db.tx(m=>m.botName="oursbot");
  for(let i=1;i<=500;i++) {
    assert.equal(await h.request(h.fresh(11,i,i%2?"/start@OtherBot":"/start@OTHERBOT")),200);
  }
  assert.equal(h.stubCalls,1);assert.equal(h.usage().received,0);
  assert.equal(h.lastResponse.headers.get("X-TP-Other-Bot"),null);
  assert.equal(await h.send(h.fresh(11,501,known?"/start@OursBot":"/start")),200);
  assert.equal(h.stubCalls,2);assert.equal(h.usage().received,1);
  assert.equal(await h.send(h.fresh(11,502,"/start@ThirdBot")),200);
  assert.equal(h.stubCalls,3);
  h.advance(1000);await h.send(h.fresh(11,503,"/start@OtherBot"));
  assert.equal(h.stubCalls,4);assert.equal(h.usage().received,1);
});

test("a successful help refresh invalidates a cached previous /start recipient",async t=>{
  const h=setup(t);
  await h.send(h.fresh(11,1,"/start@OursBot"));
  h.override=method=>method==="getMe"?{ok:true,result:{is_bot:true,id:555,username:"OursBot"}}:null;
  await h.send(h.fresh(33,2,"/help"));
  assert.equal(h.usage().botName,"oursbot");
  const before=h.usage().received;
  await h.send(h.fresh(11,3,"/start@OursBot"));
  assert.equal(h.usage().received,before+1);
});

test("confirmed pause rechecks new IDs in memory and isolates older replays and unknown dates",async t=>{
  const h=setup(t);await h.send(h.admin(0,"/pause"));
  h.advance(100);const start=h.stubCalls;
  await h.send(h.fresh(11,1));
  assert.equal((await h.lastResponse.json()).method,"sendMessage");
  assert.equal(h.lastResponse.headers.get("X-TP-Paused"),null);
  const ops=h.db.operations;
  for(let i=2;i<=500;i++)assert.equal(await h.request(h.fresh(11,i)),200);
  assert.equal(h.stubCalls,start+500);
  assert.equal(h.db.operations,ops);
  const old=h.fresh(11,501);old.message.date-=5;
  await h.send(old);
  assert.ok(h.calls.some(c=>c.chat_id===11 && c.reply_parameters?.message_id===501));
  await h.send(h.pm(11,502));await h.send(h.fresh(12,503));
  assert.equal(h.stubCalls,start+503);
  await h.cold(h.admin(0,"/resume"));h.advance(1000);
  await h.send(h.fresh(11,504));assert.deepEqual(h.forwards(),[504]);
});

test("an exact pause boundary never gives permission to discard a new message after cross-isolate resume",async t=>{
  const h=setup(t);await h.send(h.admin(0,"/pause"));
  await h.send(h.fresh(11,1));await h.cold(h.admin(0,"/resume"));
  await h.send(h.fresh(11,2));
  assert.deepEqual(h.forwards(),[2]);
});

test("a same-isolate resume invalidates the pause hint and preserves the boundary notice",async t=>{
  const h=setup(t);await h.send(h.admin(0,"/pause"));h.advance(100);
  await h.send(h.fresh(11,1));await h.send(h.admin(0,"/resume"));
  const before=h.stubCalls;
  await h.send(h.fresh(11,2));assert.equal(h.stubCalls,before+1);
  assert.match((await h.lastResponse.json()).text,/恢复.*未转发/);
  h.advance(1000);await h.send(h.fresh(11,3));assert.deepEqual(h.forwards(),[3]);
});

test("stale quiz hints require a trusted ACK and isolate UID, token, message ID and TTL",async t=>{
  const h=setup(t);let calls=0;
  h.env.BOT.get=()=>({fetch:async(_url,init)=>{
    const x=JSON.parse(init.body);calls++;
    return new Response(null,{headers:{"X-TP-Ack":calls===1?"wrong":confirmation(x.botId,x),"X-TP-Stale-Quiz":"1"}});
  }});
  const quiz={mid:1,token:"a".repeat(32),correct:0};
  assert.equal(await h.send(h.answer(11,quiz)),503);
  assert.equal(await h.send(h.answer(11,quiz)),200);
  for(let i=0;i<30;i++)assert.equal(await h.send(h.answer(11,quiz,i%4)),200);
  assert.equal(calls,2);
  await h.send(h.answer(11,{...quiz,mid:2}));await h.send(h.answer(12,quiz));
  await h.send(h.answer(11,{...quiz,token:"b".repeat(32)}));
  assert.equal(calls,5);
  h.advance(179999);await h.send(h.answer(11,quiz));assert.equal(calls,5);
  h.advance(1);await h.send(h.answer(11,quiz));assert.equal(calls,6);
});

test("a duplicate taking the UTC reset probe leaves a fresh user one immediate recovery check",async t=>{
  const h=setup(t);h.advance(DAY-h.now()%DAY-120000);
  const old=h.fresh(11,1);await h.send(old);h.advance(1000);
  h.db.tx(m=>m.received=2000);
  assert.equal(await h.send(h.fresh(11,2)),503);
  h.advance(60000);assert.equal(await h.send(h.fresh(11,3)),503);
  h.advance(60500);assert.equal(await h.send(old),200);
  assert.equal(await h.send(h.fresh(12,4)),200);
  assert.deepEqual(h.forwards(),[1,4]);assert.equal(h.usage().received,1);
});

test("the UTC reset follow-up is exclusive and never reopens the lane on a second denial",async t=>{
  const h=setup(t),lane=circuit(),started=Promise.withResolvers(),hold=Promise.withResolvers();
  h.advance(DAY-h.now()%DAY-30000);let calls=0;
  h.env.BOT.get=()=>({fetch:async(_url,init)=>{
    calls++;const x=JSON.parse(init.body);
    if(calls===1)return new Response(null,{status:503,headers:{"X-TP-Limit":"daily","Retry-After":"31"}});
    if(calls===3){started.resolve();await hold.promise;}
    return new Response(null,{headers:{"X-TP-Ack":confirmation(x.botId,x)}});
  }});
  const submit=(uid,update)=>admit(h.env,lane,{uid,mid:update,update,botId:"555",type:"private"});
  await submit(11,1);h.advance(31000);await submit(11,2);
  assert.equal(await submit(11,3),undefined);assert.equal(calls,2);
  const pending=submit(12,4);await started.promise;
  assert.equal(await submit(13,5),undefined);assert.equal(calls,3);
  hold.resolve();assert.equal((await pending).status,200);
  assert.equal(await submit(13,6),undefined);
  assert.equal(calls,3);assert.ok(lane.until>h.now() && lane.until<=h.now()+1000);
});

test("a new Telegram second rechecks a ban released on another isolate before the hint TTL",async t=>{
  const h=setup(t);await h.send(h.admin(81,"/ban"));h.advance(100);
  await h.send(h.fresh(11,1));const calls=h.stubCalls;
  const ops=h.db.operations;
  await h.request(h.fresh(11,2));assert.equal(h.stubCalls,calls+1);
  assert.equal(h.db.operations,ops);
  await h.cold(h.admin(81,"/unban"));await h.cold(h.admin(81,"/trust"));
  h.advance(1000);await h.send(h.fresh(11,3));
  assert.deepEqual(h.forwards(),[3]);
});

test("exact pause boundaries recheck live service state without a SQL lookup per repeat",async t=>{
  const h=setup(t);await h.send(h.admin(0,"/pause"));
  await h.send(h.fresh(11,1));const ops=h.db.operations;
  for(let i=2;i<=50;i++)assert.equal(await h.request(h.fresh(11,i)),200);
  assert.equal(h.db.operations,ops);
  await h.cold(h.admin(0,"/resume"));await h.send(h.fresh(11,51));
  assert.deepEqual(h.forwards(),[51]);
});

test("a release at an exact second cannot be masked by another isolate's cooldown hint",async t=>{
  const h=setup(t);
  h.db.tx(()=>{const u=h.db.user(11);u.cooldown=h.now()+60000;h.db.save(u);});
  await h.send(h.fresh(11,1));await h.cold(h.admin(81,"/trust"));
  await h.send(h.fresh(11,2));assert.deepEqual(h.forwards(),[2]);
});
