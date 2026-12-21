import test from "node:test";
import assert from "node:assert/strict";
import {rig} from "./fixture.js";
import {DAY} from "../src/store.js";

function setup(t,seed=true) {
  const h=rig();
  t.mock.method(Date,"now",h.now);
  t.after(()=>h.raw.close());
  if(seed) h.seed(11,81);
  h.fresh=(mid,age=0,group="",uid=11)=>{
    const p=h.pm(uid,mid,group);
    p.message.date=Math.floor(h.now()/1000)-age;
    if(group) p.message.photo=[{file_id:"sample"}];
    return p;
  };
  h.tick=async ms=>{h.advance(ms);await h.pump();};
  h.meta=()=>JSON.parse(h.raw.prepare("SELECT usage FROM config").get().usage);
  h.sent=()=>h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id);
  h.notes=()=>h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===11 && c.reply_parameters);
  return h;
}

test("persistent refusals are read-only across restart and stop on reopen without replaying old messages",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/close"));
  for(let i=1;i<=8;i++){await h.send(h.fresh(i));await h.tick(2000);}
  const before=h.meta().write;
  const old=h.fresh(9);
  await h.send(old);
  h.restart();
  for(let i=10;i<110;i++){await h.request(h.fresh(i));h.advance(2000);}
  assert.equal(h.meta().write,before);
  assert.equal(h.db.quiet(11),false);
  await h.tick(123);
  await h.send(h.admin(81,"/open"));
  await h.send(h.fresh(110));await h.tick(1100);
  assert.match(h.notes().at(-1).text,/状态已变更.*重发/);
  h.restart();await h.send(old);await h.send(h.fresh(111));
  assert.deepEqual(h.sent(),[111]);
});

for(const trust of [false,true]) test("rolling denials preserve role changes and isolate other senders, trust="+trust,async t=>{
  const h=setup(t);h.seed(12,82);
  if(!trust)h.db.tx(()=>{const u=h.db.user(11);u.verified=h.now()+DAY;h.db.save(u);});
  const start=h.now(),cap=trust?90:60;
  for(let i=1;i<=cap+8;i++){await h.send(h.fresh(i));await h.tick(3000);}
  assert.equal(h.sent().length,cap);
  const before=h.meta().write, calls=h.stubCalls;
  const old=h.fresh(201);
  await h.send(old);
  assert.equal(h.meta().write,before);
  assert.equal(h.stubCalls-calls,trust?0:1);
  await h.send(h.fresh(202,0,"",12));
  assert.equal(h.sent().at(-1),202);
  if(!trust) {
    h.advance(1000);await h.send(h.admin(81,"/trust"));
  } else h.advance(start+300000-h.now());
  h.restart();await h.send(old);await h.send(h.fresh(203));
  assert.deepEqual(h.sent().slice(cap),[202,203]);
});

test("the same expired challenge has only one inline hint across restarts and no business debit",async t=>{
  const h=setup(t,false);
  await h.send(h.fresh(1));const q=h.db.user(11).challenge;
  await h.tick(181000);
  const before=h.meta();
  await h.send(h.answer(11,{...q,mid:q.mid+1}));
  assert.equal(h.meta().api,before.api);
  await h.send(h.answer(11,q));
  assert.match((await h.lastResponse.json()).text,/已过期/);
  const write=h.meta().write;
  for(let i=0;i<8;i++){h.restart();h.advance(181000);await h.send(h.answer(11,q));}
  assert.equal(h.meta().write,write);
  assert.equal(h.meta().api,before.api+1);
  assert.equal(h.meta().received,before.received);
  assert.equal(h.meta().pending,0);
  assert.ok(!h.db.user(11).verified);
});

test("a delayed summary identifies only the rejected items in an interleaved burst",async t=>{
  const h=setup(t);
  for(let i=1;i<=24;i++){await h.send(h.fresh(i));await h.tick(1250);}
  h.restart();await h.tick(16000);
  assert.deepEqual(h.notes().map(c=>c.reply_parameters.message_id),[7,10,12,15,18,20]);
  assert.match(h.notes().at(-1).text,/合计 2 条（消息编号 20、23）/);
  assert.deepEqual(h.sent(),[1,2,3,4,5,6,8,9,11,13,14,16,17,19,21,22,24]);
  assert.equal(h.meta().pending,0);
});

test("a throttled warning cannot consume the separate first-contact credit",async t=>{
  const h=setup(t);
  h.db.tx(m=>{m.rejectionsSent=199;const u=h.db.user(11);u.closed=true;h.db.save(u);});
  await h.send(h.fresh(1));await h.tick(2000);await h.send(h.fresh(2));
  assert.equal(h.meta().denialSkipped,1);
  assert.equal(h.raw.prepare("SELECT value FROM rates WHERE id='first:11'").get(),undefined);
  await h.send(h.admin(81,"/open"));await h.tick(2000);
  for(let i=3;i<=6;i++)await h.send(h.fresh(i));
  assert.equal(h.meta().firstAlerts,1);
  assert.equal(h.notes().at(-1).reply_parameters.message_id,6);
  assert.match(h.bot.usage(),/拒绝未提示 1/);
});

test("combined buffer warnings do not reuse the saved count from a different album",async t=>{
  const h=setup(t,false);
  for(const [i,a] of [[1,"A"],[7,"B"],[2,"A"],[3,"A"],[4,"A"],[5,"A"],[6,"A"],[8,"C"]])
    await h.send(h.fresh(i,0,a));
  await h.tick(1200);await h.tick(1200);
  const text=h.notes().at(-1).text;
  assert.match(text,/暂存已满.*6、8/);
  assert.doesNotMatch(text,/本相册已暂存/);
  assert.deepEqual(h.db.user(11).pending.map(p=>p.mid),[1,2,3,4,5]);
});

test("the unban second produces a durable rejection, the next second admits a fresh message",async t=>{
  const h=setup(t);await h.send(h.admin(81,"/ban"));await h.tick(1123);
  await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));
  const old=h.fresh(10);await h.send(old);await h.tick(1100);
  assert.match(h.notes().at(-1).text,/未转发.*重发/);
  h.restart();await h.send({...old,update_id:100});await h.send(h.fresh(11));
  assert.deepEqual(h.sent(),[11]);
});

for(const cap of [false,true])test("a delayed first arrival predating a restriction is explained once, daily media="+cap,async t=>{
  const h=setup(t);
  if(cap)h.advance(DAY-h.now()%DAY-20000);
  const old=h.fresh(42,cap?0:10,cap?"before":"");
  if(cap){
    h.db.tx(m=>m.media=800);await h.send(h.fresh(1,0,"cap"));
  } else for(let i=1;i<=8;i++)await h.send(h.fresh(i));
  await h.tick(1200);await h.tick(62000);h.restart();
  await h.send(old);await h.tick(1000);await h.send({...old,update_id:100});
  const notes=h.notes().filter(c=>c.reply_parameters.message_id===42);
  assert.equal(notes.length,1);assert.match(notes[0].text,/未转发.*延迟/);
  assert.ok(!h.sent().includes(42));
});

test("a cached cooldown cannot be bypassed by replaying a message after re-verification",async t=>{
  const h=setup(t,false);await h.send(h.fresh(1));const c=h.db.user(11).challenge;
  for(let i=0;i<3;i++)await h.send(h.answer(11,c,(c.correct+1)%4));
  await h.tick(2000);await h.send(h.fresh(2));const old=h.fresh(3);await h.send(old);
  await h.tick(301000);await h.send(h.fresh(4));await h.send(h.answer(11,h.db.user(11).challenge));
  h.restart();await h.send(old);await h.tick(2000);
  assert.deepEqual(h.sent(),[4]);
});

for(const step of [2000,3000]) test("an hour of sustained retries leaves room for other senders, ms="+step,async t=>{
  const h=setup(t);
  h.seed(12,82);
  h.db.tx(()=>{const u=h.db.user(11);u.verified=h.now()+DAY;h.db.save(u);});
  for(let i=1;i<=3600000/step;i++){
    assert.equal(await h.send(h.fresh(i)),200);
    if(i%300===0){
      h.restart();
      assert.equal(await h.send(h.fresh(10000+i,0,"",12)),200);
      assert.equal(h.sent().at(-1),10000+i);
    }
    h.advance(step);
  }
  assert.equal(h.sent().filter(mid=>mid<10000).length,150);
  assert.equal(h.db.quiet(11),false);
  // This fixture counts SQLite changes, not billable rows.
  assert.ok(h.meta().write<3000);
});

test("a third refused album gets a deferred warning after the per-user alert bucket refills",async t=>{
  const h=setup(t);
  for(let i=0;i<6;i++){
    for(let j=0;j<2;j++)await h.send(h.fresh(i*2+j+1,600-i*57,"g"+i));
    await h.tick(3000);
  }
  assert.equal(h.db.quiet(11),false);
  assert.equal(h.meta().pending,1);
  h.restart();await h.tick(30000);
  assert.deepEqual(h.notes().map(c=>c.reply_parameters.message_id),[7,9,11]);
  assert.equal(h.meta().pending,0);
});
