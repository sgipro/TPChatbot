import test from "node:test";
import assert from "node:assert/strict";
import {webhook} from "../src/edge.js";
import {DAY} from "../src/store.js";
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

test("admin overflow records each missing ID and gives a single private, role-checked summary",async t=>{
  const h=setup(t);let last;
  for(let g=0;g<6;g++){
    for(let j=0;j<10;j++){
      last=h.admin(81,"",33,"g"+g);last.message.photo=[{file_id:"sample"}];
      assert.equal(await h.send(last),200);
    }
    await h.tick(3000);
  }
  await h.tick(6000);
  assert.deepEqual(h.copied(),Array.from({length:56},(_,i)=>i+1));
  assert.equal(h.raw.prepare("SELECT count(*) AS n FROM seen").get().n,60);
  assert.equal(h.meta().received,56);
  assert.equal(h.meta().staffLimited,4);
  assert.equal(h.notes(33).length,1);
  assert.match(h.notes(33)[0].text,/相册.*未发送.*81.*57、58、59、60.*只补发缺项/);
  assert.equal(h.notes(33)[0].protect_content,true);
  assert.equal(h.notes().length,0);
  await h.tick(61000);h.restart();await h.cold(last);await h.tick(6000);
  assert.equal(h.copied().length,56);
  assert.equal(h.notes(33).length,1);
  assert.equal(h.meta().pending,0);
  assert.equal(await h.ctx.storage.getAlarm(),null);
});

test("admin limit reports are isolated by thread and fail closed on permission loss",async t=>{
  const h=setup(t);h.seed(12,82);
  h.db.tx(()=>{for(let i=0;i<45;i++)assert.ok(h.db.take("admin:33",45,60000));});
  for(const id of [81,82])await h.send(h.admin(id,"reply",33,"same"));
  assert.equal(h.meta().pending,2);
  h.roles.delete(33);await h.tick(600);
  assert.deepEqual(h.copied(),[]);assert.equal(h.notes(33).length,0);
  assert.equal(h.meta().staffUnreported,2);
  assert.equal(h.meta().pending,0);
});

test("an alert being authorized still includes newly merged IDs",async t=>{
  const h=setup(t);
  h.db.tx(()=>{for(let i=0;i<45;i++)h.db.take("admin:33",45,60000);});
  await h.send(h.admin(81,"x",33,"album"));
  const started=Promise.withResolvers(),go=Promise.withResolvers();
  h.override=m=>{
    if(m==="getChatMember"){
      started.resolve();
      return go.promise;
    }
  };
  h.advance(450);
  const wake=h.bot.drain();await started.promise;
  await h.request(h.admin(81,"x",33,"album"));
  go.resolve({ok:true,result:{user:{id:33},status:"administrator"}});
  await wake;await h.pump();
  assert.equal(h.notes(33).length,1);assert.match(h.notes(33)[0].text,/编号 1、2/);
});

for(const mode of ["single","album","command","revoked","unavailable"])test("exhausted role lookup reports once without replay, "+mode,async t=>{
  const h=setup(t);
  h.override=m=>m==="getChatMember"?{retry:2}:null;
  await h.send(h.admin(81,mode==="command"?"/ban":"reply",33,mode==="album"?"a":""));
  if(mode==="album")await h.tick(3000);
  for(let i=0;i<3;i++)await h.tick(2000);
  assert.equal(h.count("getChatMember"),4);assert.equal(h.meta().staffFailed,1);
  assert.equal(h.notes(33).length,0);
  if(mode==="revoked")h.roles.delete(33);
  if(mode!=="unavailable")h.override=undefined;
  h.restart();await h.tick(14999);assert.equal(h.count("getChatMember"),4);
  await h.tick(1);await h.tick(60000);
  assert.equal(h.count("getChatMember"),5);
  assert.deepEqual(h.copied(),[]);assert.equal(h.db.user(11).ban,false);
  if(mode==="revoked" || mode==="unavailable"){
    assert.equal(h.notes(33).length,0);
    assert.equal(h.meta().staffUnreported,1);
    assert.match(h.bot.usage(),/管理任务失败 1.*管理提醒未完成 1/);
  } else {
    assert.equal(h.notes(33).length,1);
    assert.match(h.notes(33)[0].text,/未执行|未发送/);
    assert.match(h.notes(33)[0].text,/任务 1/);
  }
  assert.equal(h.meta().pending,0);
});

test("the admin reporting cap never spends the management API reserve",async t=>{
  const h=setup(t);
  h.db.tx(m=>{m.staffReports=60;for(let i=0;i<45;i++)h.db.take("admin:33",45,60000);});
  const before=h.meta().api;
  const item=h.admin(81,"text");
  await h.send(item);h.restart();await h.cold(item);
  assert.equal(h.meta().staffUnreported,1);assert.equal(h.meta().api,before);
  assert.equal(h.meta().staffLimited,1);assert.equal(h.meta().pending??0,0);
  await h.send(h.admin(81,"/ban"));assert.equal(h.db.user(11).ban,true);
});

test("rolling overflow summaries skip successes and survive a restart",async t=>{
  const h=setup(t);
  h.db.tx(()=>{const u=h.db.user(11);u.verified=h.now()+DAY;h.db.save(u);});
  for(let i=1;i<=31;i++){await h.send(h.fresh(i));await h.tick(2000);}
  h.restart();await h.tick(60000);
  assert.deepEqual(h.sent(),[...Array.from({length:25},(_,i)=>i+1),31]);
  assert.deepEqual(h.notes().map(n=>n.reply_parameters.message_id),[26,27,28]);
  assert.match(h.notes().at(-1).text,/未转发.*合计 3 条（消息编号 28、29、30）/);
  assert.equal(h.meta().denialSkipped,0);assert.match(h.bot.usage(),/窗口 5/);
  assert.equal(h.meta().pending,0);
});

test("verification buffer overflow gives a final summary after the buffer clears",async t=>{
  const h=setup(t,false);
  for(let i=1;i<=5;i++)await h.send(h.fresh(i,"g"));
  for(let i=6;i<=8;i++)await h.send(h.fresh(i));
  await h.tick(1100);await h.send(h.answer(11,h.db.user(11).challenge));
  await h.tick(5000);await h.tick(60000);
  assert.deepEqual(h.sent(),[1,2,3,4,5]);
  assert.match(h.notes().at(-1).text,/当时暂存已满.*7、8/);
  assert.equal(h.meta().denialSkipped,0);
});

for(const kind of ["closed","blocked","full"])test("sustained refused albums share a bounded interval, "+kind,async t=>{
  const h=setup(t);h.seed(12,82);
  h.db.tx(()=>{
    const u=h.db.user(11);
    if(kind==="closed")u.closed=true;
    if(kind==="blocked")u.blockedUntil=h.now()+DAY;
    if(kind==="full"){
      u.verified=0;u.challenge={until:h.now()+180000};
      u.pending=Array.from({length:5},(_,i)=>({mid:i+5000,group:"earlier"}));
    }
    h.db.save(u);
  });
  const groups=kind==="full"?40:900;
  for(let i=0;i<groups;i++){
    for(let j=1;j<=2;j++)assert.equal(await h.send(h.fresh(2*i+j,"g"+i)),200);
    if(i%35===20)h.restart();
    await h.tick(4000);
  }
  assert.equal(h.meta().received,0);assert.equal(h.meta().media,0);
  assert.equal(h.db.quiet(11),false);assert.ok(h.meta().write<400);
  assert.ok(h.stubCalls<=groups+1);
  if(kind==="full"){
    await h.send(h.fresh(4000,"earlier"));assert.equal(h.meta().mediaClipped,1);
  }
  assert.equal(await h.send(h.fresh(4100,"",12)),200);
  assert.deepEqual(h.sent(),[4100]);
});

test("revoking a closed album guard rejects replays, explains the boundary and allows a new album",async t=>{
  const h=setup(t);await h.send(h.admin(81,"/close"));
  for(let i=1;i<=8;i++){await h.send(h.fresh(i,"g"+i));await h.tick(2000);}
  const old=h.fresh(9,"old");await h.send(old);await h.tick(1100);
  await h.send(h.admin(81,"/open"));h.restart();await h.cold(old);
  await h.send(h.fresh(10,"edge"));await h.tick(1100);
  assert.match(h.notes().at(-1).text,/状态已变更/);
  await h.send(h.fresh(11,"new"));await h.send(h.fresh(12,"new"));await h.tick(4000);
  assert.deepEqual(h.sent(),[11,12]);
});

for(const mode of ["pause","ban","cooldown"])test("cross-isolate release inside one second has a visible boundary outcome, "+mode,async t=>{
  const h=setup(t);
  if(mode==="pause")await h.send(h.admin(0,"/pause"));
  if(mode==="ban")await h.send(h.admin(81,"/ban"));
  if(mode==="cooldown")h.db.tx(()=>{const u=h.db.user(11);u.cooldown=h.now()+60000;h.db.save(u);});
  await h.tick(1100);await h.send(h.fresh(1));await h.tick(100);
  if(mode==="pause")await h.cold(h.admin(0,"/resume"));
  else {
    if(mode==="ban")await h.cold(h.admin(81,"/unban"));
    await h.cold(h.admin(81,"/trust"));
  }
  await h.tick(200);await h.send(h.fresh(2));
  if(mode==="pause")assert.match((await h.lastResponse.json()).text,/未转发.*重发/);
  await h.tick(1100);
  if(mode!=="pause")assert.ok(h.notes().some(n=>n.reply_parameters?.message_id===2 && /未转发.*重发/.test(n.text)));
  await h.send(h.fresh(3));assert.deepEqual(h.sent(),[3]);
});

for(const mode of ["send","album","admin","first","sending"])test("deadline distinguishes unstarted tasks from ambiguous writes, "+mode,async t=>{
  const h=setup(t,mode!=="first");
  h.bot.drain=async()=>{};
  await h.send(mode==="admin"?h.admin(81,"reply"):h.fresh(1,mode==="album"?"g":""));
  if(mode==="sending")h.raw.exec("UPDATE tasks SET phase='sending'");
  h.restart();await h.tick(DAY+2000);await h.tick(2000);
  assert.deepEqual(h.sent(),[]);assert.deepEqual(h.copied(),[]);
  assert.equal(h.meta().pending,0);
  const notes=h.notes(mode==="admin"?33:11);
  assert.equal(notes.length,1);
  if(mode==="sending")assert.match(notes[0].text,/未能确认投递/);
  else assert.match(notes[0].text,/未.*过期/);
});
