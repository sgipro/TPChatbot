import test from "node:test";
import assert from "node:assert/strict";
import {webhook} from "../src/edge.js";
import {rig} from "./fixture.js";

function setup(t,seed=true) {
  const h=rig();
  t.mock.method(Date,"now",h.now);
  t.mock.method(console,"warn",()=>{});
  t.after(()=>h.raw.close());
  if(seed) h.seed(11,81);
  h.tick=async ms=>{h.advance(ms);await h.pump();};
  h.meta=()=>JSON.parse(h.raw.prepare("SELECT usage FROM config").get().usage);
  h.fresh=(mid,group="",uid=11)=>{
    const p=h.pm(uid,mid,group,group?"":"hello");
    p.message.date=Math.floor(h.now()/1000);
    if(group) p.message.photo=[{file_id:"sample"}];
    return p;
  };
  h.cold=async p=>{
    const res=await webhook(new Request("https://test.invalid/webhook",{
      method:"POST",headers:{"content-type":"application/json",
      "x-telegram-bot-api-secret-token":h.env.WEBHOOK_SECRET},body:JSON.stringify(p)}),{...h.env});
    await h.pump();return res;
  };
  h.notes=(uid=11)=>h.calls.filter(c=>c.chat_id===uid && c.method==="sendMessage");
  h.sent=()=>h.calls.filter(c=>c.method.startsWith("forward")).flatMap(c=>c.message_ids||[c.message_id]);
  h.copied=()=>h.calls.filter(c=>c.method.startsWith("copy")).flatMap(c=>c.message_ids||[c.message_id]);
  return h;
}

for(const group of ["","album"]) test("late private content cannot cross two close intervals: "+group,async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/close"));await h.tick(2000);
  const old=h.fresh(1,group);
  const lookup=h.db.unseenSignature;
  h.db.unseenSignature=()=>{throw Error("interrupted")};
  assert.equal(await h.send(old),503);h.db.unseenSignature=lookup;
  await h.tick(3000);await h.send(h.admin(81,"/open"));await h.tick(2000);
  const gap=h.fresh(2);
  await h.tick(2000);await h.send(h.admin(81,"/close"));await h.tick(3000);
  const older=h.fresh(3);await h.tick(2300);await h.send(h.admin(81,"/open"));h.restart();
  await h.cold(old);await h.cold(old);await h.cold(gap);await h.cold(older);
  await h.tick(5000);await h.send(h.fresh(4));await h.tick(60000);
  assert.deepEqual(h.sent(),[2,4]);
  assert.equal(h.notes().filter(x=>x.reply_parameters?.message_id===1 && x.text.includes("未转发")).length,1);
});
for(const cmd of ["/pause","/ban","/close"])test("rejected protected command is final after refill: "+cmd,async t=>{
  const h=setup(t);
  for(let i=0;i<12;i++)await h.send(h.admin(0,"/status"));
  const x=h.admin(cmd==="/pause"?0:81,cmd);
  assert.equal(await h.send(x),200);
  await h.tick(7000);h.restart();await h.cold(x);await h.tick(2000);
  const changed=()=>!!(h.db.service.until||h.db.user(11).ban||h.db.user(11).closed);
  assert.equal(changed(),false);
  assert.equal(h.meta().staffLimited,1);
  assert.equal(h.notes(33).filter(m=>m.text.includes(cmd+" 未执行")).length,1);
  await h.send(h.admin(cmd==="/pause"?0:81,cmd));assert.equal(changed(),true);
});
for(const cmd of ["/pause","/close","/ban","/reset","/trust","/open","/unban"])test("in-flight staff album on "+cmd,async t=>{
  const h=setup(t);
  for(let i=0;i<3;i++){
    const p=h.admin(81,"",33,"a");p.message.photo=[{}];await h.send(p);
  }
  await h.send(h.admin(cmd==="/pause"?0:81,cmd,44));
  await h.tick(4500);await h.tick(1500);
  if(["/trust","/open","/unban"].includes(cmd)){
    assert.deepEqual(h.copied(),[1,2,3]);assert.equal(h.notes(33).length,0);
  }else{
    assert.deepEqual(h.copied(),[]);assert.equal(h.notes(33).length,1);
    assert.match(h.notes(33)[0].text,/未发送.*取消.*1、2、3/);
    assert.equal(h.notes(44).length,0);assert.equal(h.meta().staffCancelled,1);
  }
});
for(const revoked of [true,false])test("paused staff reply after 429 checks live role before cancellation report "+revoked,async t=>{
  const h=setup(t);h.override=m=>m==="copyMessage"?{retry:10}:null;
  await h.send(h.admin(81,"hi"));await h.send(h.admin(0,"/pause",44));
  if(revoked)h.roles.delete(33);
  h.restart();await h.tick(12000);await h.tick(1500);
  assert.equal(h.count("copyMessage"),1);
  assert.equal(h.notes(33).length,revoked?0:1);assert.equal(h.meta().staffCancelled,1);
  assert.equal(h.meta().staffUnreported||0,revoked?1:0);
});
for(const mode of ["ban","pause","timer"])test("late arrival after "+mode+" has one outcome across replays",async t=>{
  const h=setup(t);
  await h.send(mode==="ban"?h.admin(81,"/ban"):h.admin(0,mode==="timer"?"/pause 1":"/pause"));
  await h.tick(2000);const p=h.fresh(1);await h.tick(60000);
  if(mode==="ban"){await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));}
  if(mode==="pause")await h.send(h.admin(0,"/resume"));
  await h.tick(2000);await h.send(p);await h.tick(2000);h.restart();await h.cold(p);
  await h.send(h.fresh(2));assert.deepEqual(h.sent(),[2]);
  const notes=h.notes().filter(c=>c.reply_parameters?.message_id===1);
  assert.equal(notes.length,1);assert.match(notes[0].text,/未转发/);
});
for(const missing of [true,false])test("one action for a lost or ambiguous topic "+missing,async t=>{
  const h=setup(t);
  h.override=m=>m==="forwardMessage"?(missing?{rejected:true,missing:true,issue:"E201"}:
    {ok:true,result:{message_id:99,chat:{id:-100123},message_thread_id:555}}):null;
  await h.send(h.fresh(1));await h.tick(2000);
  assert.equal(h.notes().length,1);
  assert.match(h.notes()[0].text,missing?/未转发.*话题.*验证/:/核对/);
  if(!missing)assert.doesNotMatch(h.notes()[0].text,/重新发送|请重发/);
  assert.equal(h.db.user(11).thread,null);
});

test("topic events and ambiguous reopening seconds fence old arrivals",async t=>{
  const h=setup(t);
  const event=async closed=>{
    const p=h.admin(81,"");p.message[closed?"forum_topic_closed":"forum_topic_reopened"]={};
    p.message.date=Math.floor(h.now()/1000);await h.send(p);
  };
  await event(true);await h.tick(3000);const old=h.fresh(1);await h.tick(2200);
  await event(false);await h.send(h.fresh(2));await h.tick(1500);await h.cold(old);
  await h.send(h.fresh(3));assert.deepEqual(h.sent(),[3]);
  assert.match(h.notes()[0].text,/状态已变更|刚恢复/);
});

test("a real closed-topic rejection permits manual recovery",async t=>{
  const h=setup(t);h.override=m=>m==="forwardMessage"?{rejected:true,issue:"E202"}:null;
  await h.send(h.fresh(1));assert.equal(h.db.user(11).closed,true);
  h.override=null;await h.tick(1500);await h.send(h.admin(81,"/open"));
  assert.equal(h.count("reopenForumTopic"),1);await h.tick(2000);await h.send(h.fresh(2));
  assert.deepEqual(h.sent(),[1,2]);assert.equal(h.notes().length,1);
});

test("legacy quiz tokens survive migration without an extra rates write",async t=>{
  const h=setup(t,false);
  h.db.tx(()=>h.db.run("INSERT INTO rates VALUES(?,?,?)","quiz:11",0,h.now()));
  await h.send(h.fresh(1));assert.equal(h.db.user(11).challenge,undefined);
  await h.tick(100000);await h.send(h.fresh(2));
  const u=h.db.user(11);assert.ok(u.challenge);assert.equal(u.quizBudget.value,0);
  h.restart();assert.deepEqual(h.db.user(11).quizBudget,u.quizBudget);
  assert.ok(h.db.run("SELECT stamp FROM rates WHERE id='quiz:11'").stamp<h.now());
  const m=h.meta();assert.ok(m.writeKinds.intake && m.writeKinds.delivery && m.writeKinds.cleanup);
  assert.equal(Object.values(m.writeKinds).reduce((a,b)=>a+b,0),m.write);
  assert.match(h.bot.usage(),/写入分项.*接收.*投递.*清理.*距接收保护线/);
});

for(const ok of [true,false])test("in-flight duplicate shares only a verified outcome "+ok,async t=>{
  const h=setup(t);const p=h.fresh(1);
  const original=h.bot.accept.bind(h.bot);let release;
  const delay=new Promise(resolve=>{release=resolve;});
  h.bot.accept=async x=>{await delay;return ok?original(x):new Response(null,{status:200});};
  const jobs=Array.from({length:8},()=>h.request(p));
  await new Promise(resolve=>setImmediate(resolve));release();
  assert.deepEqual(await Promise.all(jobs),Array(8).fill(ok?200:503));
  await h.pump();assert.equal(h.stubCalls,1);assert.deepEqual(h.sent(),ok?[1]:[]);
});

test("a confirmed pause only suppresses completed seconds for this sender",async t=>{
  const h=setup(t);
  await h.send(h.admin(0,"/pause"));await h.tick(2000);
  const batch=Array.from({length:30},(_,i)=>h.fresh(i+1));
  await h.tick(2000);const start=h.stubCalls;
  for(const p of batch)await h.request(p);
  assert.equal(h.stubCalls-start,1);
  await h.send(h.fresh(31,"",12));assert.equal(h.stubCalls-start,2);
  await h.cold(h.admin(0,"/resume"));await h.send(h.fresh(32));
  assert.deepEqual(h.sent(),[32]);
});

test("no false ACK if control rejection could not be committed",async t=>{
  const h=setup(t);h.db.tx(m=>{m.controlDrops=240;h.db.take("maintenance:33",1,60000);});
  const p=h.admin(81,"/ban");
  assert.equal(await h.send(p),503);
  assert.ok(h.db.unseenSignature({type:"admin",mid:p.message.message_id,update:p.update_id}));
  await h.tick(6000);await h.cold(p);assert.equal(h.db.user(11).ban,true);
});

test("mixed delayed notices list only refused messages, surviving a restart",async t=>{
  const h=setup(t);
  let id=10;
  for(const [close,open,thread] of [["/close","/open",81],["/pause","/resume",0],["/ban","/unban",81]]){
    await h.send(h.admin(thread,close));await h.tick(2000);
    const old=h.fresh(id++);await h.tick(2000);await h.send(h.admin(thread,open));
    if(open==="/unban")await h.send(h.admin(81,"/trust"));
    await h.tick(1500);await h.send(old);await h.send(h.fresh(id++));await h.tick(1500);
  }
  h.restart();await h.tick(60000);
  assert.deepEqual(h.sent(),[11,13,15]);
  const results=h.notes().filter(c=>c.reply_parameters);
  assert.equal(results.length,2);
  assert.match(results[1].text,/未转发.*12、14/);
  assert.equal(h.meta().pending,0);
});

test("genuine trust changes still revoke a buffered reply and report only to the sender",async t=>{
  const h=setup(t);
  h.db.tx(()=>{const u=h.db.user(11);u.verified=h.now()+60000;h.db.save(u);});
  const x=h.admin(81,"",33,"g");x.message.photo=[{}];await h.send(x);
  await h.send(h.admin(81,"/trust",44));await h.tick(4000);await h.tick(1000);
  assert.deepEqual(h.copied(),[]);assert.equal(h.notes(44).length,0);
  assert.match(h.notes(33)[0].text,/相册.*未发送.*取消/);
});
