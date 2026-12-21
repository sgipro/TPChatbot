import test from "node:test";
import assert from "node:assert/strict";
import {rig} from "./fixture.js";

function setup(t,verified=false) {
  const h=rig();
  t.mock.method(Date,"now",h.now);
  t.mock.method(console,"warn",()=>{});
  if(verified) h.seed(11,81);
  h.tick=async ms=>{h.advance(ms);await h.pump();};
  h.batch=async n=>{for(let i=1;i<=n;i++)assert.equal(await h.send(h.pm(11,i)),200);};
  h.notices=()=>h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===11 && c.reply_parameters);
  h.quizzes=()=>h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===11 && c.reply_markup);
  h.sent=()=>h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id);
  return h;
}

test("a 429 quiz waits for the original mute to expire without losing any pending IDs",async t=>{
  const h=setup(t);
  h.override=(m,b)=>m==="sendMessage" && b.reply_markup ? {retry:5}:null;
  await h.batch(8);
  const original=h.db.user(11).challenge;
  assert.ok(h.db.quiet(11));assert.equal(h.count("sendMessage"),1);
  h.override=undefined;h.restart();await h.tick(5000);
  assert.deepEqual(h.db.user(11).pending.map(v=>v.mid),[1,2,3]);
  assert.equal(h.db.user(11).challenge.until,original.until);
  await h.tick(54999);assert.equal(h.quizzes().length,1);assert.deepEqual(h.sent(),[]);
  h.restart();await h.tick(1);
  const c=h.db.user(11).challenge;
  assert.equal(h.quizzes().length,2);assert.equal(c.token,original.token);
  assert.equal(c.until,original.until);assert.ok(c.mid);
  await h.send(h.answer(11,c));await h.tick(2000);
  assert.deepEqual(h.sent(),[1,2,3]);assert.equal(h.db.next(),undefined);
});

test("a mute longer than the quiz lifetime cancels the matching buffer once",async t=>{
  const h=setup(t);
  h.override=(m,b)=>m==="sendMessage" && b.reply_markup ? {retry:5}:null;
  await h.batch(3);
  h.db.tx(()=>h.db.saveFlood(11,{...h.db.flood(11),until:h.now()+600000},h.now()));
  h.restart();await h.tick(5000);await h.tick(600000);
  assert.equal(h.quizzes().length,1);assert.deepEqual(h.sent(),[]);
  assert.equal(h.db.user(11).challenge,undefined);assert.deepEqual(h.db.user(11).pending,[]);
  assert.equal(h.notices().length,1);assert.equal(h.notices()[0].reply_parameters.message_id,1);
  assert.match(h.notices()[0].text,/未转发.*3 项.*取消/);
});

for(const fresh of [false,true])test("a paused create only cancels its own buffer, even if fresh intake wins: "+fresh,async t=>{
  const h=setup(t);
  h.override=m=>m==="createForumTopic"?{retry:5}:null;
  await h.batch(3);await h.send(h.answer(11,h.db.user(11).challenge));
  assert.equal(h.db.user(11).pending.length,3);
  await h.send(h.admin(0,"/pause"));await h.send(h.admin(0,"/resume"));
  h.restart();h.override=undefined;
  await h.tick(2100);
  if(fresh)await h.send(h.pm(11,4));
  await h.tick(3000);await h.tick(1100);
  assert.deepEqual(h.sent(),fresh?[4]:[]);
  assert.equal(h.count("createForumTopic"),fresh?2:1);
  assert.equal(h.notices().length,1);
  assert.match(h.notices()[0].text,/未转发.*暂停.*3 项.*取消/);
  assert.equal(h.notices()[0].reply_parameters.message_id,1);
  assert.equal(h.db.next(),undefined);
});

test("quiz capacity exhaustion cannot leave an orphan buffer after explicit failures",async t=>{
  const h=setup(t);
  h.override=(m,b)=>m==="sendMessage" && b.reply_markup ? {ok:false}:null;
  for(let i=1;i<=3;i++) {
    await h.send(h.pm(11,i));await h.tick(2000);
    assert.equal(h.notices().at(-1).reply_parameters.message_id,i);
    assert.match(h.notices().at(-1).text,/未转发.*1 项.*取消/);
  }
  h.override=undefined;
  for(let i=4;i<=5;i++) {
    await h.send(h.pm(11,i));await h.tick(2000);
    assert.deepEqual(h.db.user(11).pending,[]);assert.equal(h.db.user(11).challenge,undefined);
  }
  assert.ok(h.notices().some(c=>c.reply_parameters.message_id===4 && /未转发.*出题/.test(c.text)));
  h.restart();await h.tick(101000);await h.send(h.pm(11,6));
  await h.send(h.answer(11,h.db.user(11).challenge));
  assert.deepEqual(h.sent(),[6]);
});

test("expired verification buffer is reported exactly once before a new quiz",async t=>{
  const h=setup(t);
  await h.batch(3);const old=h.db.user(11).challenge;
  await h.tick(181000);await h.send(h.pm(11,4));
  const next=h.db.user(11).challenge;
  assert.notEqual(next.token,old.token);assert.deepEqual(h.db.user(11).pending.map(x=>x.mid),[4]);
  assert.equal(h.notices().length,1);assert.match(h.notices()[0].text,/过期.*3 项.*取消/);
  await h.send(h.answer(11,next));assert.deepEqual(h.sent(),[4]);
});

test("an uncertain topic creation still requires manual recovery, with one quoted cancellation",async t=>{
  const h=setup(t);
  h.override=m=>m==="createForumTopic"?{unknown:true}:null;
  await h.batch(3);await h.send(h.answer(11,h.db.user(11).challenge));await h.tick(1000);
  assert.ok(h.db.user(11).blockedUntil>h.now());assert.deepEqual(h.db.user(11).pending,[]);
  assert.equal(h.notices().length,1);assert.equal(h.notices()[0].reply_parameters.message_id,1);
  assert.match(h.notices()[0].text,/未转发.*结果不明.*3 项.*取消.*任务/);
  assert.deepEqual(h.sent(),[]);assert.equal(h.count("createForumTopic"),1);
});

test("an alarm takes a fresh snapshot after a warning is merged during watchdog installation",async t=>{
  const h=setup(t,true);
  await h.batch(7);h.advance(1000);await h.ctx.storage.deleteAlarm();
  const before=JSON.parse(h.db.next().data);
  assert.deepEqual(before.refs,[5,6,7]);
  const incoming=h.pm(11,8);
  await Promise.all([h.bot.drain(),h.bot.accept({type:"private",uid:11,mid:8,update:incoming.update_id,botId:"555"})]);
  await h.tick(1100);
  assert.equal(h.db.next(),undefined);assert.ok(h.db.quiet(11));
  const last=h.notices().at(-1);
  assert.ok(last.text.includes("8"));assert.match(last.text,/暂停接收.*分钟/);
  assert.equal(h.notices().length,2);
});

test("a rejection retried during a manual pause does not ask for an immediate resend",async t=>{
  const h=setup(t,true);
  h.override=(m,b)=>m==="sendMessage" && b.chat_id===11 && h.notices().length===1?{retry:5}:null;
  await h.batch(4);await h.send(h.admin(0,"/pause"));h.restart();await h.tick(5000);
  assert.equal(h.notices().length,2);
  const last=h.notices().at(-1);
  assert.equal(last.reply_parameters.message_id,4);assert.match(last.text,/未转发.*暂停|暂停.*未转发/);
  assert.doesNotMatch(last.text,/请重发|请立即重发/);
});

test("a delayed media cap warning cannot override a newer administrator ban",async t=>{
  const h=setup(t,true);h.db.tx(m=>m.media=800);
  h.override=(m,b)=>m==="sendMessage" && b.chat_id===11 && h.notices().length===1?{retry:5}:null;
  await h.send(h.pm(11,1,"a"));await h.send(h.admin(81,"/ban"));
  h.restart();await h.tick(5000);await h.tick(1100);
  const last=h.notices().at(-1);
  assert.equal(last.reply_parameters.message_id,1);
  assert.match(last.text,/封禁.*未转发/);assert.doesNotMatch(last.text,/仍可发文字|补发|重发/);
});

test("a cold DO with an active mute never suggests sending text at the media cap",async t=>{
  const h=setup(t,true);await h.batch(8);await h.tick(2100);
  h.db.tx(m=>m.media=800);h.restart();
  const before=h.notices().length;
  await h.bot.accept({type:"private",media:true,uid:11,mid:9,update:9,botId:"555"});
  await h.tick(1000);
  assert.ok(h.db.quiet(11));
  for(const note of h.notices().slice(before))assert.doesNotMatch(note.text,/仍可发文字|补发|重发/);
});

test("a private notice shares a persisted receipt backoff but other users do not",async t=>{
  const h=setup(t,true);h.seed(12,82);
  h.override=(m,b)=>m==="sendMessage" && b.chat_id===11 && h.notices().length===1?{retry:10}:null;
  await h.batch(4);h.restart();await h.tick(2000);
  await h.send(h.pm(11,5,"","/start"));await h.send(h.pm(12,1,"","/start"));
  const privateNotices=()=>h.calls.filter(c=>c.chat_id===11 && c.method==="sendMessage" && !c.reply_parameters);
  assert.equal(privateNotices().length,0);
  assert.ok(h.calls.some(c=>c.chat_id===12 && c.text?.includes("验证有效")));
  await h.tick(7999);assert.equal(privateNotices().length,0);
  await h.tick(1);assert.equal(privateNotices().length,1);assert.equal(h.notices().length,2);
});
