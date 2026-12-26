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

for(const [first,next,field] of [["/ban","/open","ban"],["/close","/unban","closed"],
  ["/ban","/trust","ban"],["/close","/reset","closed"]])
  for(const actor of [33,44])test("role retry survives "+first+" then "+next+" by "+actor,async t=>{
    const h=setup(t);
    h.override=m=>m==="getChatMember"?{retry:4}:null;
    await h.send(h.admin(81,first));h.override=null;
    await h.tick(1000);await h.send(h.admin(81,next,actor));
    h.restart();await h.tick(5000);await h.send(h.fresh(301));
    assert.equal(h.db.user(11)[field],true);
    assert.deepEqual(h.sent(),[]);assert.equal(h.meta().staffCancelled,0);
  });

for(const [first,next] of [["/ban","/unban"],["/close","/open"],["/reset","/trust"],["/trust","/ban"]])
  test("superseded "+first+" before "+next+" has one private outcome",async t=>{
    const h=setup(t),p=h.admin(81,first);
    h.override=m=>m==="getChatMember"?{retry:4}:null;
    await h.send(p);h.override=null;
    await h.tick(1000);await h.send(h.admin(81,next,44));
    h.restart();await h.tick(5000);await h.cold(p);
    assert.equal(h.meta().staffCancelled,1);assert.equal(h.notes(44).length,0);
    assert.equal(h.notes(33).length,1);assert.match(h.notes(33)[0].text,/未执行.*取代/);
    assert.equal(h.db.user(11).ban,next==="/ban");assert.equal(h.db.user(11).closed,false);
    assert.equal(h.db.user(11).verified,next==="/ban"?0:"trusted");
  });

for(const next of ["/reset","/open"])test("topic API retry after "+next,async t=>{
  const h=setup(t);
  h.override=m=>m==="closeForumTopic"?{retry:4}:null;
  await h.send(h.admin(81,"/close"));h.override=null;
  await h.tick(1000);await h.send(h.admin(81,next,44));h.restart();await h.tick(5000);
  assert.equal(h.count("closeForumTopic"),next==="/reset"?2:1);
  assert.equal(h.db.user(11).closed,next==="/reset");
  assert.equal(h.notes(33).filter(c=>c.text.includes("取代")).length,next==="/reset"?0:1);
});

for(const cmd of ["/trust","/reset","quiz","legacy"])test("historical verification reason after "+cmd,async t=>{
  const h=setup(t);
  h.db.tx(()=>{
    const u=h.db.user(11);u.verified=0;u.cooledAt=h.now();u.cooldown=h.now()+60000;h.db.save(u);
  });
  await h.tick(2000);const old=h.fresh(1);await h.tick(61000);
  if(cmd==="quiz") {
    await h.send(h.fresh(2));await h.send(h.answer(11,h.db.user(11).challenge));
  } else if(cmd==="legacy") h.db.tx(()=>{
    const u=h.db.user(11);u.restrictedAt=u.cooledAt;u.rejectBefore=u.cooldown;delete u.cooldown;h.db.save(u);
  });
  else await h.send(h.admin(81,cmd));
  h.restart();await h.cold(old);await h.cold(old);
  const notes=h.notes().filter(c=>c.reply_parameters?.message_id===1);
  assert.equal(notes.length,1);assert.match(notes[0].text,cmd==="legacy"?/接收受限/:/验证冷却/);
  assert.doesNotMatch(notes[0].text,/封禁|重新验证/);assert.ok(!h.sent().includes(1));
});

test("paused staff receive at most one private alert each per continuous pause",async t=>{
  const h=setup(t);
  await h.send(h.admin(0,"/pause",44));await h.tick(2000);
  const p=h.admin(81,"hi");p.message.date=h.now()/1000;
  await h.send(p);h.restart();await h.cold(p);await h.send(h.admin(0,"/pause",44));
  await h.send(h.admin(81,"again"));
  for(let i=0;i<3;i++) {
    const a=h.admin(81,"",44,"album");a.message.photo=[{}];await h.send(a);
  }
  for(const id of [33,44]){
    assert.equal(h.notes(id).length,1);assert.match(h.notes(id)[0].text,/未发送.*暂停/);
  }
  await h.send(h.admin(0,"/resume"));await h.tick(2000);await h.cold(p);
  await h.send(h.admin(0,"/pause"));await h.send(h.admin(81,"again"));
  assert.equal(h.notes(33).length,2);assert.deepEqual(h.copied(),[]);
});
test("revoked staff never receive a pause alert or execute retried controls",async t=>{
  const h=setup(t);
  h.override=m=>m==="getChatMember"?{retry:4}:null;
  await h.send(h.admin(81,"/ban"));h.override=null;h.roles.delete(33);
  await h.send(h.admin(0,"/pause",44));await h.send(h.admin(81,"hi"));await h.tick(5000);
  assert.equal(h.notes(33).length,0);assert.equal(h.db.user(11).ban,false);
  assert.deepEqual(h.copied(),[]);
});

test("an unrelated verification reset cannot swallow a retried close confirmation",async t=>{
  const h=setup(t);
  h.override=m=>m==="sendMessage"?{retry:5}:null;
  await h.send(h.admin(81,"/close"));h.override=null;
  await h.send(h.admin(81,"/reset"));h.restart();await h.tick(5500);
  assert.match(h.calls.at(-1).text,/已确认关闭/);
});

test("legacy action watermark applies to each family only once",async t=>{
  const h=setup(t);
  h.db.tx(()=>{
    const u=h.db.user(11);u.lastAction=2;u.lastControl=1;h.db.save(u);
  });
  const old=h.admin(81,"/ban");h.admin(81,"/open");
  const delayed=h.admin(81,"/ban");
  await h.send(h.admin(81,"/open"));h.restart();await h.cold(old);
  assert.equal(h.db.user(11).ban,false);await h.cold(delayed);
  assert.equal(h.db.user(11).ban,true);
  assert.deepEqual(h.db.user(11).controlOrder,{topic:4,verify:3,ban:3});
});

for(const mode of ["pause","closed","ban","cooldown"])
  test("bounded historical refusals keep exact references and recovery boundaries: "+mode,async t=>{
    const h=setup(t);
    await h.send(h.fresh(99));await h.tick(2000);
    if(mode==="cooldown") h.db.tx(()=>{
      const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+60000;h.db.save(u);
    });
    else await h.send(h.admin(mode==="pause"?0:81,mode==="closed"?"/close":"/"+mode));
    await h.tick(2500);
    const old=Array.from({length:40},(_,i)=>h.fresh(100+i));
    await h.tick(3000);
    const boundary=h.fresh(140);
    if(mode!=="cooldown") await h.send(h.admin(mode==="pause"?0:81,
      mode==="closed"?"/open":mode==="pause"?"/resume":"/unban"));
    if(mode==="cooldown" || mode==="ban")await h.send(h.admin(81,"/trust"));
    await h.tick(1500);h.calls.length=0;
    // Duplicate of a previously accepted identity must not appear in any receipt.
    const accepted=h.fresh(99);accepted.message.date=old[0].message.date;
    await h.cold(accepted);
    for(const p of old.slice(0,32))assert.equal((await h.cold(p)).status,200);
    h.restart();await h.tick(62000);
    const before=h.meta().write;
    for(const p of old.slice(32))assert.equal((await h.cold(p)).status,200);
    await h.cold(old[0]);await h.cold(old[39]);
    assert.equal(h.meta().write,before);assert.equal(h.meta().denials.late,32);
    assert.equal(h.notes().length,2);assert.equal(h.notes()[0].reply_parameters.message_id,100);
    assert.match(h.notes()[1].text,/不再逐条提醒/);
    assert.ok(h.notes()[1].text.includes(old.slice(1,32).map(p=>p.message.message_id).join("、")));
    assert.doesNotMatch(h.notes()[1].text,/99|132/);
    const reply=await h.cold(boundary);await h.tick(62000);
    if(mode==="pause"){
      const inline=await reply.json();
      assert.equal(inline.reply_parameters.message_id,140);assert.match(inline.text,/刚恢复/);
    } else assert.ok(h.notes().some(c=>c.reply_parameters.message_id===140));
    await h.send(h.fresh(141));assert.deepEqual(h.sent(),[141]);
  });
test("interrupted history commit cannot acknowledge or suppress the first receipt",async t=>{
  const h=setup(t);await h.send(h.admin(0,"/pause"));await h.tick(3000);
  const p=h.fresh(11);await h.tick(3000);await h.send(h.admin(0,"/resume"));
  h.db.remember=()=>{throw Error("rollback")};
  assert.equal(await h.send(p),503);
  assert.equal(h.db.run("SELECT value FROM rates WHERE id LIKE 'history:%'"),undefined);
  h.restart();await h.cold(p);await h.cold(p);
  assert.equal(h.notes().length,1);assert.deepEqual(h.sent(),[]);
});

for(const kind of ["pause","ban","cooldown"])test("a prior "+kind+" keeps its refusal interval after another cycle",async t=>{
  const h=setup(t);
  const begin=async()=>{
    if(kind==="cooldown") h.db.tx(()=>{
      const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+300000;u.verified=0;h.db.save(u);
    });
    else await h.send(h.admin(kind==="pause"?0:81,"/"+kind));
    await h.tick(2200);
  };
  const end=async()=>{
    await h.tick(2500);
    if(kind==="pause")await h.send(h.admin(0,"/resume"));
    else {
      if(kind==="ban")await h.send(h.admin(81,"/unban"));
      await h.send(h.admin(81,"/trust"));
    }
    await h.tick(2000);
  };
  await begin();
  const old=Array.from({length:36},(_,i)=>h.fresh(100+i));
  await end();
  for(const msg of old)assert.equal((await h.cold(msg)).status,200);
  await h.tick(65000);
  const gap=h.fresh(150);await h.send(gap);await h.tick(2000);
  await begin();const newer=h.fresh(160);
  h.restart();const active=h.notes().length;
  await h.cold(old[35]);await h.tick(1200);
  assert.equal(h.notes().length,active);
  await end();
  h.restart();h.calls.length=0;
  const before=h.meta().write;
  for(const msg of [old[0],...old.slice(32),gap])assert.equal((await h.cold(msg)).status,200);
  assert.equal(h.meta().write,before);assert.equal(h.notes().length,0);
  await h.cold(newer);await h.tick(65000);await h.send(h.fresh(170));
  assert.deepEqual(h.sent(),[170]);assert.equal(h.notes().length,1);
  assert.equal(h.notes()[0].reply_parameters.message_id,160);
  assert.match(h.notes()[0].text,kind==="cooldown"?/冷却/:kind==="pause"?/暂停/:/封禁/);
});

for(const mode of ["normal","already","revoked","timer","newPause"])
  test("late staff album is scoped to its original pause: "+mode,async t=>{
    const h=setup(t);
    await h.send(h.admin(0,mode==="timer"?"/pause 1":"/pause",44));await h.tick(2100);
    if(mode==="already")await h.send(h.admin(81,"during"));
    const old=Array.from({length:3},()=>{
      const p=h.admin(81,"",33,"late");
      p.message.photo=[{}];p.message.date=Math.floor(h.now()/1000);return p;
    });
    await h.tick(mode==="timer"?61000:2500);
    if(mode!=="timer")await h.send(h.admin(0,"/resume",44));
    await h.tick(2100);
    if(mode==="newPause")await h.send(h.admin(0,"/pause",44));
    if(mode==="revoked")h.roles.delete(33);
    h.restart();
    for(const msg of old)assert.equal((await h.cold(msg)).status,200);
    await h.tick(5000);h.restart();await h.cold(old[0]);await h.tick(2500);
    assert.deepEqual(h.copied(),[]);assert.equal(h.notes(44).length,0);
    assert.equal(h.notes(33).length,mode==="revoked"?0:1);
    if(!["already","revoked"].includes(mode))assert.match(h.notes(33)[0].text,/未发送.*发送时服务已暂停/);
    if(mode==="newPause"){
      await h.send(h.admin(81,"new"));await h.tick(1500);assert.equal(h.notes(33).length,2);
    }
  });

for(const stop of ["history","headroom"])
  test("history stop preserves live intake, dedup and boundary checks across UTC: "+stop,async t=>{
    const h=setup(t);h.seed(12,82);
    await h.send(h.admin(0,"/pause"));await h.tick(2200);
    const old=h.fresh(10),other=h.fresh(11,"",12);
    await h.tick(2100);const boundary=h.fresh(12);await h.send(h.admin(0,"/resume"));
    await h.tick(2000);
    h.db.tx(m=>{if(stop==="history")m.historyCost=12800;else m.write=56000;});
    await h.cold(old);const before=h.meta().write;
    assert.ok(h.meta().historyThrough);assert.equal((await h.cold(other)).status,200);
    assert.equal(h.meta().write,before);assert.equal(h.notes().length,0);
    assert.match((await (await h.cold(boundary)).json()).text,/刚恢复/);
    await h.send(h.fresh(20,"",12));assert.deepEqual(h.sent(),[20]);
    await h.tick(86400000-h.now()%86400000+1100);h.restart();
    await h.cold(old);await h.cold(other);
    await h.send(h.fresh(21));assert.deepEqual(h.sent(),[20,21]);
    assert.equal(h.notes().length,0);assert.equal(h.meta().historyCost,0);
    await h.send(h.admin(0,"/pause"));await h.tick(2100);
    const today=h.fresh(22);await h.tick(2100);await h.send(h.admin(0,"/resume"));
    await h.tick(2000);await h.cold(today);assert.equal(h.notes().length,1);
  });

for(const prior of ["ban","closed"])test("later pause respects "+prior+" refusals and earlier successful IDs",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,prior==="ban"?"/ban":"/close"));await h.tick(2000);
  const old=Array.from({length:34},(_,i)=>h.fresh(i+10));
  await h.tick(2500);await h.send(h.admin(81,prior==="ban"?"/unban":"/open"));
  if(prior==="ban")await h.send(h.admin(81,"/trust"));
  await h.tick(2000);
  for(const p of old)await h.send(p);
  await h.tick(65000);const gap=h.fresh(100);await h.send(gap);
  await h.tick(2500);await h.send(h.admin(0,"/pause"));await h.tick(2500);
  await h.send(h.admin(0,"/resume"));await h.tick(2000);h.restart();
  const before=h.meta().write;
  for(const p of [old[32],old[33],gap])assert.equal((await h.cold(p)).status,200);
  assert.equal(h.meta().write,before);
  await h.send(h.fresh(101));assert.deepEqual(h.sent(),[100,101]);
});

test("expired cooldown retains earlier ban before the next quiz succeeds",async t=>{
  const h=setup(t);
  await h.send(h.admin(81,"/ban"));await h.tick(2200);
  const old=h.fresh(21);await h.tick(2200);await h.send(h.admin(81,"/unban"));await h.tick(2000);
  h.db.tx(()=>{
    const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+300000;h.db.save(u);
  });
  await h.tick(301000);h.restart();await h.cold(old);
  assert.match(h.notes().at(-1).text,/发送时已被封禁/);assert.deepEqual(h.sent(),[]);
});

async function banCycle(h) {
  await h.tick(2200);await h.send(h.admin(81,"/ban"));
  await h.tick(2300);await h.send(h.admin(81,"/unban"));
  await h.send(h.admin(81,"/trust"));await h.tick(2000);
}

for(const mode of ["before","gap","cooldown"])test("stale cutoff has bounded, accurate receipts: "+mode,async t=>{
  const h=setup(t);
  if(mode==="gap")await banCycle(h);
  const delivered=h.fresh(99);
  await h.send(delivered);
  const old=Array.from({length:35},(_,i)=>h.fresh(100+i));
  if(mode==="cooldown") {
    await h.tick(2100);
    h.db.tx(()=>{
      const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+60000;h.db.save(u);
    });
    await h.tick(62000);
  } else await banCycle(h);
  h.calls.length=0;h.restart();
  await h.cold(delivered);
  await Promise.all([h.cold(old[0]),h.cold(old[0])]);
  assert.equal(h.notes().length,1);
  assert.equal(h.notes()[0].reply_parameters.message_id,100);
  assert.equal(h.notes()[0].text,"【未转发】接收状态已变更，请核对后补发。");
  for(const x of old.slice(1,32))await h.cold(x);
  await h.tick(62000);
  assert.equal(h.notes().length,2);
  assert.match(h.notes()[1].text,/不再逐条提醒/);
  assert.ok(h.notes()[1].text.includes(old.slice(1,32).map(p=>p.message.message_id).join("、")));
  assert.doesNotMatch(h.notes()[1].text,/99|132|封禁|冷却/);
  assert.ok(h.meta().historyCost>0 && h.meta().historyCost<=12800);
  await h.cold(old[32]);await h.send(h.fresh(150));await banCycle(h);
  await h.send(h.admin(0,"/pause"));await h.tick(2200);await h.send(h.admin(0,"/resume"));await h.tick(2200);
  // The latest cutoff now follows the pause, but a prior one predates it.
  await banCycle(h);
  await h.tick(86400000-h.now()%86400000+1100);h.restart();
  const write=h.meta().write,notes=h.notes().length;
  for(const p of [old[0],...old.slice(32)])assert.equal((await h.cold(p)).status,200);
  assert.equal(h.meta().write,write);assert.equal(h.notes().length,notes);
  await h.send(h.fresh(151));assert.deepEqual(h.sent(),[150,151]);
});

test("history cutoff never consumes transition seconds, new updates or uncertain confirmations",async t=>{
  const h=setup(t);h.seed(12,82);
  const old=h.fresh(11),other=h.fresh(12,"old");
  await h.tick(2100);
  const start=h.fresh(13);await h.send(h.admin(81,"/ban"));
  await h.tick(2100);const end=h.fresh(14);await h.send(h.admin(81,"/unban"));
  await h.send(h.admin(81,"/trust"));await banCycle(h);
  h.calls.length=0;
  h.db.tx(m=>{m.historyCost=12800;});
  await h.cold(old);assert.ok(h.meta().historyThrough);
  h.restart();const write=h.meta().write;
  const inspect=p=>h.bot.accept({type:"private",uid:11,botId:"555",update:p.update_id,
    mid:p.message.message_id,sent:p.message.date,edge:{inspect:true}});
  assert.equal((await inspect(other)).status,503);
  assert.equal((await h.cold(other)).status,200);
  assert.equal(h.meta().write,write);
  for(const p of [start,end]){
    await h.cold(p);await h.tick(62000);
    assert.equal(h.notes().at(-1).reply_parameters.message_id,p.message.message_id);
  }
  assert.equal(h.notes().length,2);
  const live=h.fresh(15);
  await h.send(live);assert.equal((await inspect(live)).status,200);
  await h.send(h.fresh(16,"",12));assert.deepEqual(h.sent(),[15,16]);
});

test("prior album rejection rolls back all charges, markers and reminders on error",async t=>{
  const h=setup(t);
  const old=h.fresh(51,"old"),part=h.fresh(52,"old");
  await banCycle(h);h.calls.length=0;
  const push=h.db.push;
  h.db.push=()=>{throw Error("rollback");};
  assert.equal(await h.send(old),503);h.db.push=push;
  assert.equal(h.db.run("SELECT value FROM rates WHERE id LIKE 'history:%' OR id LIKE 'reject:%'"),undefined);
  assert.equal(h.meta().historyCost||0,0);
  h.restart();await h.cold(old);await h.cold(part);await h.cold(old);
  assert.ok(h.meta().historyCost>0);
  assert.equal(h.notes().length,1);assert.equal(h.notes()[0].reply_parameters.message_id,51);
  await h.send(h.fresh(53,"new"));await h.tick(6000);
  assert.deepEqual(h.sent(),[53]);
});

test("a later cutoff cannot silently acknowledge an unresolved pre-pause message",async t=>{
  const h=setup(t);
  const p=h.fresh(77);
  await h.tick(2200);await h.send(h.admin(0,"/pause"));
  await h.tick(2200);await h.send(h.admin(0,"/resume"));
  await banCycle(h);h.calls.length=0;
  h.db.tx(m=>{m.historyCost=12800;m.rejectionsSent=200;m.firstAlerts=50;});
  assert.equal((await h.cold(p)).status,503);
  assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",p.update_id),undefined);
  h.db.tx(m=>{m.firstAlerts=0;});
  h.restart();assert.equal((await h.cold(p)).status,200);
  await h.cold(p);assert.equal(h.notes().length,1);
  assert.match(h.notes()[0].text,/未转发.*暂停/);
  assert.deepEqual(h.sent(),[]);
});

test("mixed cutoff and transition reminders never claim a ban or include accepted IDs",async t=>{
  const h=setup(t);
  const older=h.fresh(41),other=h.fresh(42);
  await h.tick(2100);await h.send(h.admin(81,"/ban"));
  await h.tick(2100);const edge=h.fresh(43);
  await h.send(h.admin(81,"/unban"));await h.send(h.admin(81,"/trust"));
  await h.tick(2100);h.calls.length=0;
  await h.cold(older);await h.cold(other);await h.send(h.fresh(44));await h.cold(edge);
  await h.tick(62000);
  assert.deepEqual(h.sent(),[44]);assert.equal(h.notes().length,2);
  assert.match(h.notes()[1].text,/未转发.*核对后补发.*42、43/);
  assert.doesNotMatch(h.notes()[1].text,/封禁|冷却|44/);
});

function photo(h,mid,uid=11) {
  const p=h.fresh(mid,"",uid);
  delete p.message.text;
  p.message.photo=[{file_id:"fixture"}];
  return p;
}

async function autoMute(h,base) {
  for(let i=0;i<8;i++)await h.cold(h.fresh(base+i));
  const v=h.db.flood(11);
  assert.equal(v.mutedAt,h.now());assert.ok(v.until>h.now());
  await h.tick(v.until-h.now()+1200);await h.tick(2200);
}

for(const mode of ["mute","personal","global"])test("automatic cutoff uses one original-day budget: "+mode,async t=>{
  const h=setup(t);h.seed(12,82);
  if(mode!=="mute")await h.tick(86400000-h.now()%86400000-60000);
  const make=i=>mode==="mute"?h.fresh(i):photo(h,i);
  const old=Array.from({length:36},(_,i)=>make(100+i));
  const good=make(99);await h.cold(good);await h.tick(6500);
  if(mode==="mute")await autoMute(h,200);
  else {
    h.db.tx(m=>{
      if(mode==="global")m.media=799;
      else {
        const v=h.db.flood(11);
        v.media.count=99;h.db.saveFlood(11,v,h.now());
      }
    });
    await h.cold(photo(h,200,mode==="global"?12:11));
    await h.tick(60000);
  }
  h.restart();h.calls.length=0;
  await h.cold(good);
  await Promise.all([h.cold(old[0]),h.cold(old[0])]);
  for(const p of old.slice(1))assert.equal((await h.cold(p)).status,200);
  await h.tick(62000);await h.tick(2100);
  assert.equal(h.meta().denials.late,32);
  assert.ok(h.meta().historyCost>0 && h.meta().historyCost<=12800);
  assert.equal(h.notes().length,2);
  assert.match(h.notes()[0].text,/未转发.*延迟/);
  assert.equal(h.notes()[0].reply_parameters.message_id,100);
  assert.match(h.notes()[1].text,/不再逐条提醒/);
  assert.doesNotMatch(h.notes()[1].text,/99|132/);
  assert.deepEqual(h.sent(),[]);
  if(mode==="mute") {
    await autoMute(h,300);
    await h.tick(86400000-h.now()%86400000+1100);
  }
  await h.send(h.admin(0,"/pause"));await h.tick(1100);
  await h.send(h.admin(0,"/resume"));await h.tick(2200);
  // A new restriction following the pause cannot erase an earlier decision.
  await banCycle(h);h.restart();
  const write=h.meta().write,notes=h.notes().length;
  for(const p of [old[0],...old.slice(32)])assert.equal((await h.cold(p)).status,200);
  assert.equal(h.meta().write,write);assert.equal(h.notes().length,notes);
  h.calls.length=0;
  await h.cold(make(400));await h.cold(h.fresh(401,"",12));
  assert.deepEqual(h.sent(),[400,401]);assert.equal(h.meta().pending,0);
});

for(const mode of ["mute","personal","global"])test("history stop protects real transition seconds: "+mode,async t=>{
  const h=setup(t);
  const now=h.now(),media=mode!=="mute";
  const make=i=>media?photo(h,i):h.fresh(i);
  const old=make(10);
  await h.tick(2200);const start=make(11);
  const stop=media?now+86400000-now%86400000:h.now()+60000;
  h.db.tx(m=>{
    const v={hits:[]};
    if(media)Object.assign(mode==="global"?m:v,{mediaStoppedAt:h.now(),mediaStop:stop});
    else Object.assign(v,{mutedAt:h.now(),until:stop});
    h.db.saveFlood(11,v,h.now());
  });
  await h.tick(2000);const inside=make(12);
  await h.tick(stop-h.now());const end=make(13);
  await h.tick(2000);h.db.tx(m=>{m.historyCost=12800;});
  h.restart();
  await h.cold(old);assert.ok(h.meta().historyThrough);
  const write=h.meta().write;
  await h.cold(inside);await h.cold(old);assert.equal(h.meta().write,write);
  await h.cold(start);await h.tick(62000);await h.cold(end);await h.tick(62000);
  assert.deepEqual(h.notes().map(n=>n.reply_parameters.message_id),media?[11]:[11,13]);
  assert.deepEqual(h.sent(),media?[13]:[]);
});

for(const mode of ["mute","ban","cooldown"])test("partial album across a cutoff requests only missing items: "+mode,async t=>{
  const h=setup(t);
  const [a,b,c]=[10,11,12].map(i=>h.fresh(i,"part"));
  await h.cold(a);await h.tick(4500);await h.tick(3000);
  if(mode==="mute")await autoMute(h,20);
  else if(mode==="ban")await banCycle(h);
  else {
    h.db.tx(()=>{const u=h.db.user(11);u.cooledAt=h.now();u.cooldown=h.now()+60000;h.db.save(u);});
    await h.tick(62000);
  }
  h.restart();await h.cold(c);await h.cold(b);await h.cold(a);await h.cold(c);
  await h.tick(62000);
  const notes=h.notes().filter(n=>n.reply_parameters?.message_id<20);
  assert.deepEqual(h.sent().filter(id=>id<20),[10]);
  assert.equal(notes.length,1);assert.equal(notes[0].reply_parameters.message_id,12);
  assert.match(notes[0].text,/未转发.*核对整组.*只补发缺项/);
});

test("a failed automatic cutoff transaction remains retryable and cannot charge the reminder twice",async t=>{
  const h=setup(t);
  const p=h.fresh(10,"batch");
  await h.tick(2000);await autoMute(h,20);h.calls.length=0;
  const push=h.db.push;h.db.push=()=>{throw Error("rollback");};
  assert.equal((await h.cold(p)).status,503);h.db.push=push;
  assert.equal(h.db.run("SELECT 1 FROM rates WHERE id LIKE 'history:%' OR id LIKE 'reject:%'"),undefined);
  assert.equal(h.meta().historyCost||0,0);
  h.restart();await h.cold(p);const cost=h.meta().historyCost;
  assert.ok(cost>0);h.restart();await h.cold(p);
  assert.equal(h.meta().historyCost,cost);assert.equal(h.notes().length,1);
});

for(const mode of ["mute","personal","global"])test("missing limit start never justifies a silent cutoff: "+mode,async t=>{
  const h=setup(t);
  await h.tick(86400000-h.now()%86400000-20000);
  const p=mode==="mute"?h.fresh(11):photo(h,11);
  await h.tick(3100);
  h.db.tx(m=>{
    if(mode==="global")m.media=800;
    else if(mode==="personal")h.db.saveFlood(11,{hits:[],media:{day:m.day,count:100}},h.now());
    else h.db.saveFlood(11,{hits:[],until:h.now()+10000},h.now());
  });
  if(mode==="global")await h.cold(photo(h,12));
  await h.tick(21000);h.db.tx(m=>{m.historyCost=12800;});
  h.restart();await h.cold(p);await h.tick(61000);await h.cold(p);
  assert.equal(h.notes().filter(n=>n.reply_parameters?.message_id===11).length,1);
  assert.deepEqual(h.sent(),[]);assert.equal(h.meta().historyThrough,undefined);
});

test("a lost confirmation only resolves through an exact identity after automatic refusal",async t=>{
  const h=setup(t);
  const a=h.fresh(11),b=h.fresh(12);
  await h.tick(2500);await autoMute(h,20);h.calls.length=0;
  const inspect=async p=>(await h.bot.accept({type:"private",uid:11,botId:"555",mid:p.message.message_id,
    sent:p.message.date,update:p.update_id,edge:{inspect:true}})).status;
  await h.cold(a);h.db.tx(m=>{m.historyCost=12800;});
  await h.cold(b);h.restart();
  assert.equal(await inspect(a),200);assert.equal(await inspect(b),503);
  const write=h.meta().write;
  await h.cold(a);await h.cold(b);
  assert.equal(h.meta().write,write);assert.deepEqual(h.sent(),[]);
  assert.deepEqual(h.notes().map(n=>n.reply_parameters.message_id),[11]);
});

for(const mode of ["pause","ban","close"]) test("no buffering or replay across /"+mode,async t=>{
  const h=setup(t);h.seed(12,82);
  const global=mode==="pause",thread=global?0:81;
  await h.send(h.admin(thread,"/"+mode));await h.tick(2100);
  const old=[h.fresh(21),h.fresh(22,"pair"),h.fresh(23,"pair")];
  const late=h.fresh(24),start=h.fresh(25);start.message.text="/start";
  const response=await h.cold(old[0]);
  const text=global?(await response.json()).text:h.notes().at(-1).text;
  assert.match(text,/未转发.*不暂存.*不会自动/);
  assert.match(text,global?/恢复后/:mode==="ban"?/解封后/:/管理员重开后/);
  for(const p of [...old.slice(1),start])assert.equal((await h.cold(p)).status,200);
  await h.tick(2500);
  const u=h.db.user(11,true);
  assert.deepEqual(u.pending,[]);assert.deepEqual(u.albums,{});assert.ok(!u.challenge);
  assert.deepEqual(h.sent(),[]);assert.equal(h.meta().pending,0);
  h.restart();
  await h.send(h.admin(thread,global?"/resume":mode==="ban"?"/unban":"/open"));
  if(mode==="ban") {
    assert.equal(h.db.user(11).verified,0);
    await h.send(h.admin(81,"/trust"));
  }
  await h.tick(2200);
  for(const p of [...old,late,start])await h.cold(p);
  await h.tick(62000);await h.cold(h.fresh(26));await h.tick(5000);
  assert.deepEqual(h.sent(),[26]);assert.equal(h.meta().pending,0);
});

test("open, resume and unban only lift their own restriction",async t=>{
  const h=setup(t);h.seed(12,82);
  for(const [thread,cmd] of [[81,"/close"],[0,"/pause"],[0,"/resume"]])
    await h.send(h.admin(thread,cmd));
  await h.tick(2400);await h.cold(h.fresh(11));await h.cold(h.fresh(12,"",12));
  assert.deepEqual(h.sent(),[12]);
  await h.send(h.admin(0,"/pause"));await h.send(h.admin(81,"/ban"));await h.send(h.admin(81,"/open"));
  assert.equal(h.db.user(11).ban,true);assert.equal(h.db.service.until,-1);
  await h.tick(2400);await h.cold(h.fresh(13,"",12));await h.send(h.admin(0,"/resume"));
  await h.tick(2400);await h.cold(h.fresh(14));await h.cold(h.fresh(15,"",12));
  assert.deepEqual(h.sent(),[12,15]);
});

for(const kind of ["before","same","blocked","full","verified","album","legacy"])
  test("exhausted rejection budget returns only local retry for "+kind,async t=>{
    const h=setup(t);h.seed(12,82);
    const old=h.fresh(10,kind==="album"?"kept":"");
    if(kind==="before")await h.tick(2100);
    h.db.tx(m=>{
      const u=h.db.user(11);
      if(["full","verified","album"].includes(kind)){
        if(kind!=="verified"){u.verified=0;u.challenge={until:h.now()+180000};}
        u.pending=Array.from({length:kind==="verified"?10:5},(_,i)=>({mid:i+1,group:"kept"}));
      } else if(kind==="blocked")u.blockedUntil=h.now()+600000;
      else {u.closed=true;if(kind!=="legacy")u.closedAt=h.now();}
      h.db.save(u);m.historyCost=12800;
    });
    await h.tick(8000);const before=h.meta().write;
    for(let i=0;i<3;i++){
      const r=await h.bot.accept({type:"private",uid:11,botId:"555",update:old.update_id,
        mid:10,group:old.message.media_group_id,sent:old.message.date});
      assert.equal(r.status,503);assert.equal(r.headers.get("X-TP-Limit"),"local");
      assert.equal(r.headers.has("X-TP-Ack"),false);h.restart();
    }
    assert.equal((await h.cold(old)).status,503);
    assert.equal(h.meta().write,before);assert.ok(!h.db.flood(11));
    assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",old.update_id),undefined);
    assert.equal(h.db.run("SELECT 1 FROM rates WHERE id LIKE 'reject:%'"),undefined);
    assert.equal((await h.cold(h.fresh(20,"",12))).status,200);
    assert.deepEqual(h.sent(),[20]);assert.equal(h.meta().pending,0);
  });

test("an active closure shares its 32 delayed receipts through restart, pause, reopen and UTC",async t=>{
  const h=setup(t);
  await h.tick(86400000-h.now()%86400000-120000);
  await h.send(h.admin(81,"/close"));await h.tick(2100);
  const packets=Array.from({length:40},(_,i)=>h.fresh(10+i));
  for(const p of packets){await h.tick(2200);p.message.date=Math.floor(h.now()/1000)-2;}
  await h.tick(7000);
  for(const p of packets)await h.cold(p);
  assert.equal(h.db.user(11).closedCount,32);
  assert.equal(h.meta().denials.closed,32);assert.ok(!h.db.quiet(11));
  const notes=h.notes().length;
  h.restart();await h.send(h.admin(0,"/pause"));await h.cold(packets[37]);
  await h.send(h.admin(0,"/resume"));await h.send(h.admin(81,"/open"));
  await h.tick(65000);h.restart();const write=h.meta().write;
  for(const p of packets)await h.cold(p);
  assert.equal(h.meta().write,write);assert.equal(h.notes().length,notes);
  await h.cold(h.fresh(60));assert.deepEqual(h.sent(),[60]);
});

test("a closed partial album and a concurrent namesake keep separate outcomes",async t=>{
  const h=setup(t);h.seed(12,82);
  const photos=uid=>[10,11,12].map(mid=>h.fresh(mid,"same",uid));
  const [a,b,c]=photos(11),[d,e,f]=photos(12);
  await h.cold(a);await h.tick(8000);await h.send(h.admin(81,"/close"));
  await h.tick(65000);
  await Promise.all([c,e,b,a,d,c,f,f].map(h.cold));await h.tick(6500);await h.tick(3000);
  h.restart();await h.send(h.admin(81,"/open"));await h.tick(2100);
  for(const item of [a,b,c,d,e,f])await h.cold(item);
  await h.tick(62000);
  assert.equal(h.notes().length,1);assert.equal(h.notes()[0].reply_parameters.message_id,12);
  assert.match(h.notes()[0].text,/相册有未转发项.*已关闭.*不会自动补发.*重开后.*核对整组.*只补发缺项/);
  const forwarded=h.calls.filter(c=>c.method.startsWith("forward"));
  assert.deepEqual(forwarded.map(c=>[c.from_chat_id,c.message_thread_id,c.message_ids||[c.message_id]]),
    [[11,81,[10]],[12,82,[10,11,12]]]);
  assert.equal(h.meta().pending,0);
});

test("only a verified /open can release /close, including after a native reopen",async t=>{
  const h=setup(t);h.seed(12,82);
  await h.send(h.admin(81,"/close"));await h.tick(2300);h.restart();
  const event=h.admin(81,"");event.message.forum_topic_reopened={};
  await h.send(event);assert.equal(h.db.user(11).closed,true);
  await h.send(h.admin(81,"/open",99));await h.tick(2000);
  const start=h.fresh(11);start.message.text="/start";await h.cold(start);
  const album=h.fresh(12,"album");await h.cold(album);
  await h.send(h.admin(81,"ordinary reply"));await h.tick(2300);
  await h.cold(h.fresh(13,"",12));
  await h.cold(h.fresh(14,"",13));
  assert.ok(h.db.user(13).challenge);assert.equal(h.db.user(11).thread,81);
  assert.deepEqual(h.sent(),[13]);assert.deepEqual(h.copied(),[]);
  const late=h.fresh(15);await h.tick(2000);
  h.restart();await h.send(h.admin(81,"/open"));
  assert.equal(h.count("reopenForumTopic"),1);assert.equal(h.db.user(11).closed,false);
  await h.tick(2500);await h.cold(late);await h.cold(album);await h.cold(start);
  await h.cold(h.fresh(16));await h.tick(62000);
  assert.deepEqual(h.sent(),[13,16]);assert.equal(h.meta().pending,0);
});

test("failed closed-topic intake rolls back the active count, strike and receipt",async t=>{
  const h=setup(t);await h.send(h.admin(81,"/close"));await h.tick(2100);
  const p=h.fresh(10);await h.tick(6500);
  const before=h.meta(),push=h.db.push;
  h.db.push=()=>{throw Error("uncommitted");};
  assert.equal((await h.cold(p)).status,503);h.db.push=push;
  assert.equal(h.meta().write,before.write);assert.equal(h.meta().historyCost,before.historyCost);
  assert.ok(!h.db.flood(11));assert.ok(!h.db.user(11).closedCount);
  assert.equal(h.db.run("SELECT 1 FROM seen WHERE update_id=?",p.update_id),undefined);
  h.restart();await h.cold(p);const cost=h.meta().historyCost;
  assert.equal(h.db.user(11).closedCount,1);
  assert.ok(cost>=h.meta().writeKinds.intake-before.writeKinds.intake+32);
  await h.cold(p);assert.equal(h.meta().historyCost,cost);assert.equal(h.notes().length,1);
  await h.send(h.admin(81,"/open"));await h.tick(2500);
  for(let i=0;i<33;i++) {
    const old=h.fresh(100+i);old.message.date=p.message.date;
    await h.cold(old);
  }
  assert.equal(h.meta().denials.late,31);assert.deepEqual(h.sent(),[]);
});

test("five-second active gate threshold does not widen and exact identities survive recovery",async t=>{
  const h=setup(t);await h.send(h.admin(81,"/close"));await h.tick(2000);
  const a=h.fresh(10),b=h.fresh(11);await h.tick(5000);
  await h.cold(a);assert.equal(h.db.user(11).closedCount,undefined);
  await h.tick(1);await h.cold(b);assert.equal(h.db.user(11).closedCount,1);
  await h.tick(1100);await h.send(h.admin(81,"/open"));await h.tick(2200);
  h.restart();await h.cold(a);await h.cold(b);await h.cold(h.fresh(12));
  assert.deepEqual(h.sent(),[12]);
});
