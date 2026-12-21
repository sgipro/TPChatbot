import test from "node:test";
import assert from "node:assert/strict";
import {rig} from "./fixture.js";
import {DAY} from "../src/store.js";
import {ratePlan,chargeRate} from "../src/rate.js";

function sender(t,trusted=false) {
  const h=rig();
  t.mock.method(Date,"now",h.now);
  h.seed(11,81);
  if(!trusted) h.db.tx(()=>{
    const u=h.db.user(11);u.verified=h.now()+2*DAY;h.db.save(u);
  });
  return h;
}
const rate=h=>JSON.parse(h.raw.prepare("SELECT value FROM rates WHERE id='flood:11'").get().value);
const usage=h=>JSON.parse(h.raw.prepare("SELECT usage FROM config").get().usage);
const sent=h=>h.calls.filter(c=>c.method==="forwardMessage").map(c=>c.message_id);
const receipts=h=>h.calls.filter(c=>c.method==="sendMessage" && c.chat_id===11 && c.reply_parameters);
const image=(h,i,group="")=>{
  const p=h.pm(11,i,group,"");p.message.photo=[{file_id:"fixture"}];return p;
};
async function send(h,n,step=0,offset=0) {
  for(let i=1;i<=n;i++) {
    assert.equal(await h.send(h.pm(11,i+offset)),200);
    h.advance(step);
  }
}
test("burst, fractional refill, exact expiry, duplicates, idle cap and restart",async t=>{
  const h=sender(t);
  await send(h,3);
  await h.send(h.pm(11,4));await h.send(h.pm(11,4));
  assert.deepEqual(sent(h),[1,2,3]);
  assert.equal(receipts(h)[0].text,"【限流】未转发。发送过快，请 2 秒后重发。");
  assert.equal(receipts(h)[0].reply_parameters.message_id,4);
  h.restart();h.advance(1999);await h.send(h.pm(11,5));
  assert.match(receipts(h).at(-1).text,/请 1 秒后重发/);
  assert.equal(rate(h).hits.length,2);
  h.advance(1);await h.send(h.pm(11,6));
  h.advance(1999);await h.send(h.pm(11,7));
  h.advance(1);await h.send(h.pm(11,8));
  h.advance(30000);await send(h,4,0,8);
  assert.deepEqual(sent(h),[1,2,3,6,8,9,10,11]);
  assert.equal(usage(h).received,8);assert.equal(rate(h).times.length,8);
});
test("start, text and photo share three tokens even for a trusted account",async t=>{
  const h=sender(t,true);
  await h.send(h.pm(11,1,"","/start"));await h.send(image(h,2));await h.send(h.pm(11,3));
  await h.send(image(h,4));h.advance(1000);await h.pump();
  assert.deepEqual(sent(h),[2,3]);assert.equal(usage(h).media,1);
  assert.equal(receipts(h).at(-1).reply_parameters.message_id,4);
  assert.equal(rate(h).hits.length,1);assert.equal(rate(h).media.hits.length,0);
});
test("an admitted album can finish through burst and minute limits, including a cold restart",async t=>{
  const h=sender(t);await send(h,24,2000);
  await h.send(image(h,29,"a"));await h.send(image(h,30,"b"));
  h.restart();await h.send(image(h,27,"a"));await h.send(image(h,28,"a"));
  await h.send(image(h,31,"b"));
  h.advance(4000);await h.pump();
  assert.deepEqual(h.calls.find(c=>c.method==="forwardMessages").message_ids,[27,28,29]);
  assert.equal(usage(h).media,3);assert.equal(usage(h).mediaGroups,1);assert.equal(rate(h).times.length,25);
  assert.equal(receipts(h).length,1);assert.match(receipts(h)[0].text,/相册限流.*未转发.*1 分钟.*12 秒.*缺项/);
  assert.equal(rate(h).hits.length,0);assert.equal(rate(h).media.hits.length,0);
});
for(const [trusted,cap,step,window,label] of [
  [false,25,2000,60000,"1 分钟"],[true,30,2000,60000,"1 分钟"],
  [false,60,3000,300000,"5 分钟"],[true,90,3000,300000,"5 分钟"],
  [false,150,10000,3600000,"1 小时"],[true,240,10000,3600000,"1 小时"]
])test("exact rolling boundary "+label+" at "+cap+" private messages",async t=>{
  const h=sender(t,trusted);
  // Rolling limits cross UTC midnight even when daily usage resets.
  h.advance(DAY-h.now()%DAY-step*3);
  const start=h.now();
  await send(h,cap,step);
  assert.equal(sent(h).length,cap);assert.equal(receipts(h).length,0);
  h.restart();h.advance(start+window-1-h.now());
  await h.send(h.pm(11,cap+1));
  assert.equal(receipts(h).length,1);
  assert.ok(receipts(h)[0].text.includes(label+"内发送过多，请 1 秒后重发。"));
  h.advance(1);await h.send(h.pm(11,cap+2));
  assert.equal(sent(h).at(-1),cap+2);assert.equal(sent(h).length,cap+1);
  assert.equal(rate(h).hits.length,0);assert.equal(h.db.quiet(11),false);
  assert.ok(rate(h).times.length<=(trusted?240:150));
});
test("normal two-second retries do not extend the window or punish the sender",async t=>{
  const h=sender(t);await send(h,25,2000);
  for(let i=0;i<5;i++) {await h.send(image(h,30+i));h.advance(2000);}
  assert.equal(rate(h).hits.length,0);assert.equal(rate(h).media.hits.length,0);
  assert.equal(usage(h).media,0);assert.equal(usage(h).received,25);
  assert.equal(h.db.quiet(11),false);
  await h.send(h.pm(11,36));assert.equal(sent(h).at(-1),36);
});
test("continuous arrivals once a second cannot turn a live burst into a replay queue",async t=>{
  const h=sender(t);
  for(let i=1;i<=12;i++){
    const p=h.pm(11,i);p.message.date=h.now()/1000;
    await h.send(p);h.advance(1000);
  }
  assert.deepEqual(sent(h),[1,2,3,4,5,7,9,11]);assert.equal(h.db.quiet(11),false);
  assert.equal(rate(h).hits.length,4);
});
test("hammering a full window is bounded without counting ordinary retries as strikes",async t=>{
  const h=sender(t);await send(h,25,2000);
  await send(h,7,0,25);assert.equal(h.db.quiet(11),false);
  await h.send(h.pm(11,33));assert.ok(h.db.quiet(11));
  h.advance(1100);await h.pump();
  assert.ok(receipts(h).some(c=>/暂停接收 1 分钟/.test(c.text)));
  const before=h.stubCalls;
  for(let i=40;i<250;i++) await h.request(h.pm(11,i));
  assert.equal(h.stubCalls,before);
});
test("progressive silences survive restarts, short and daily histories expire independently",async t=>{
  const h=sender(t);let mid=0;
  for(const minutes of [1,10,30,1,120,1]) {
    await send(h,8,0,mid);mid+=8;
    const until=rate(h).until;
    assert.equal(until-h.now(),minutes*60000);
    h.restart();assert.ok(h.db.quiet(11));
    assert.equal(h.db.user(11).ban,false);
    assert.ok(rate(h).penalties.length<=5);
    h.advance(minutes*60000-1);
    const before=h.stubCalls;
    await h.send(h.pm(11,++mid));assert.equal(h.stubCalls,before);
    h.advance(1);await h.pump();
    if(minutes===120) h.advance(DAY);
    assert.equal(h.db.quiet(11),false);
  }
});
test("an uncommitted admission cannot spend a token, a long-window entry or a media item",async t=>{
  const h=sender(t);await send(h,2);
  const before=rate(h),p=image(h,3);
  h.db.tx(m=>m.buckets={global:{value:0,stamp:h.now()}});
  assert.equal(await h.send(p),503);assert.deepEqual(rate(h),before);
  assert.equal(usage(h).media,0);assert.deepEqual(sent(h),[1,2]);
  h.advance(1200);await h.send(p);
  assert.deepEqual(sent(h),[1,2,3]);assert.equal(rate(h).times.length,3);
  assert.equal(usage(h).media,1);
});
test("a delayed refusal recalculates the remaining time without resending the source message",async t=>{
  const h=sender(t);await send(h,3);
  h.override=m=>m==="sendMessage" && receipts(h).length===1?{retry:5}:null;
  await h.send(h.pm(11,4));h.restart();h.advance(5000);await h.pump();
  assert.equal(receipts(h).length,2);
  assert.equal(receipts(h)[1].text,"【限流】未转发。发送过快，请重发。");
  assert.deepEqual(sent(h),[1,2,3]);
});
test("the longest active wait wins after a trust downgrade, without a second rate row",()=>{
  const now=1800000000000;
  const times=Array.from({length:240},(_,i)=>now-(240-i)*1000);
  const v={times,fullAt:now+6000};
  assert.deepEqual(ratePlan(v,{},now,true,false),{reason:"window",window:3600000,wait:3450000});
});

test("a rolling limit permits two-second retries but detects sustained one-second flooding",async t=>{
  const h=sender(t);await send(h,60,3000);
  await send(h,7,1000,60);assert.equal(h.db.quiet(11),false);
  await h.send(h.pm(11,68));assert.ok(h.db.quiet(11));
  assert.equal(rate(h).hits.length,0);assert.equal(sent(h).length,60);
  assert.equal(usage(h).received,60);
  h.advance(1100);await h.pump();
  assert.match(receipts(h).at(-1).text,/暂停接收 1 分钟.*请 1 分钟 .*后重发/);
});
test("a 429 on an old refusal never invites resending while the account is muted",async t=>{
  const h=sender(t);
  h.override=m=>m==="sendMessage" && receipts(h).length===1?{retry:5}:null;
  await send(h,8);assert.ok(h.db.quiet(11));
  h.restart();h.advance(5000);await h.pump();
  h.advance(1000);await h.pump();
  assert.ok(receipts(h).slice(1).every(c=>!c.text.includes("重发")));
  assert.ok(receipts(h).some(c=>c.text.includes("暂停接收")));
  assert.deepEqual(sent(h),[1,2,3]);
});
test("late warnings do not request a resend after an administrator bans the sender",async t=>{
  const h=sender(t);
  h.override=m=>m==="sendMessage" && receipts(h).length===1?{retry:5}:null;
  await send(h,4);await h.send(h.admin(81,"/ban"));assert.ok(h.db.user(11).ban);
  h.advance(6000);await h.pump();
  assert.match(receipts(h).at(-1).text,/封禁.*未转发/);
  assert.doesNotMatch(receipts(h).at(-1).text,/重发/);
});
test("same-second mute expiry refuses ambiguous replays explicitly, never forwards them later",async t=>{
  const h=sender(t);h.advance(123);await send(h,8);
  h.advance(60100);await h.pump();assert.equal(h.db.quiet(11),false);
  const p=h.pm(11,9);p.message.date=Math.floor(h.now()/1000);
  await h.send(p);h.advance(1100);await h.pump();
  assert.match(receipts(h).at(-1).text,/未转发.*暂停刚结束/);
  assert.equal(receipts(h).at(-1).reply_parameters.message_id,9);
  const next=h.pm(11,10);next.message.date=Math.floor(h.now()/1000);
  await h.send(next);h.restart();await h.send(p);assert.deepEqual(sent(h),[1,2,3,10]);
});
test("a trailing album before verification states the real gap restriction",async t=>{
  const h=rig();t.mock.method(Date,"now",h.now);
  for(let i=1;i<=3;i++) await h.send(image(h,i,"g"+i));
  h.advance(1100);await h.pump();h.advance(1100);await h.pump();
  assert.ok(receipts(h).length);
  for(const c of receipts(h)) assert.match(c.text,/验证前.*10 秒/);
  assert.equal(rate(h).media.hits.length,1);
});
test("deferred work is bounded and old traffic cannot mint tokens or use a live fourth slot",async t=>{
  const h=sender(t);const start=h.now();
  for(let i=1;i<=15;i++) {
    const p=h.pm(11,i);p.message.date=start/1000-120+i*2;await h.send(p);
  }
  const v=rate(h);
  assert.equal(v.times.length,10);assert.ok(v.at<=start+15000);assert.equal(v.hits.length,0);
  h.restart();
  for(let i=0;i<15;i++) {h.advance(1000);await h.pump();}
  assert.ok(receipts(h).some(c=>c.text.includes("积压") && c.text.includes("消息编号 11、12、13、14、15")));
  assert.deepEqual(sent(h),Array.from({length:10},(_,i)=>i+1));
  assert.equal(usage(h).pending,0);assert.equal(await h.ctx.storage.getAlarm(),null);
});
test("existing media, old penalties and ordinary limits migrate in place",async t=>{
  const h=sender(t);const now=h.now();
  h.raw.prepare("INSERT INTO rates VALUES (?,?,?)").run("flood:11",JSON.stringify({
    hits:[],left:25,until:now+5000,at:now,mid:31,sent:now/1000,
    media:{items:[now],groups:[["old",now,1]],hits:[],count:1,day:Math.floor(now/DAY)}
  }),now);
  await h.send(h.pm(11,1));assert.ok(h.db.quiet(11));
  h.advance(5000);await h.send(image(h,2,"old"));await send(h,3,0,2);
  assert.equal(rate(h).media.count,2);assert.equal(rate(h).media.groups[0][2],2);
  assert.equal(rate(h).times.length,3);assert.equal(rate(h).left,undefined);
  assert.equal(h.raw.prepare("SELECT COUNT(*) n FROM rates WHERE id LIKE 'flood:%'").get().n,1);
});

test("a millisecond credit model agrees across varied cadences, restarts and trust changes",()=>{
  const periods=[60000,300000,3600000];
  const gaps=[0,0,1,100,999,1000,1500,1999,2000,2001,2500,3000,6000,60001,3600001];
  let now=1800000000000,credit=6000,history=[],v={},seed=123;
  for(let i=0;i<12000;i++) {
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    const gap=gaps[seed%(i%700===0?15:i%200===0?14:13)];
    now+=gap;credit=Math.min(6000,credit+gap);
    const trusted=i%500>=210, caps=trusted?[30,90,240]:[25,60,150];
    history=history.filter(t=>now-t<3600000);
    let wait=Math.max(0,2000-credit);
    for(let j=0;j<3;j++) {
      const active=history.filter(t=>now-t<periods[j]);
      if(active.length>=caps[j]) wait=Math.max(wait,active[active.length-caps[j]]+periods[j]-now);
    }
    const x={mid:i+1},plan=ratePlan(v,x,now,true,trusted);
    assert.equal(plan.wait??0,wait);
    if(!wait) {chargeRate(v,x,now,plan);credit-=2000;history.push(now);}
    if(i%137===0) v=JSON.parse(JSON.stringify(v));
    assert.ok(v.times.length<=240 && v.line.length<=14);
  }
});
test("concurrent duplicate submissions spend exactly three tokens across a restart",async t=>{
  const h=sender(t);
  const updates=[1,2,3,4].map(i=>h.pm(11,i));
  const results=await Promise.all([...updates,...updates].map(p=>h.request(p)));
  assert.ok(results.every(code=>code===200));
  await h.pump();h.restart();h.advance(3000);
  for(const p of updates) await h.send(p);
  assert.deepEqual(sent(h),[1,2,3]);
  assert.equal(receipts(h).length,1);assert.equal(receipts(h)[0].reply_parameters.message_id,4);
  assert.equal(rate(h).times.length,3);assert.equal(rate(h).hits.length,1);
  assert.equal(usage(h).received,3);assert.equal(usage(h).pending,0);
});

for(const state of ["full","closed","blocked"])test("rapid refusals before token accounting are bounded: "+state,async t=>{
  const h=sender(t);
  h.db.tx(()=>{
    const u=h.db.user(11);
    if(state==="full") {u.verified=0;u.challenge={until:h.now()+180000};u.pending=Array.from({length:5},(_,i)=>({mid:1000+i}));}
    if(state==="closed") u.closed=true;
    if(state==="blocked") u.blockedUntil=h.now()+120000;
    h.db.save(u);
  });
  for(let i=1;i<=100;i++) await h.send(i%2?image(h,i):h.pm(11,i));
  assert.equal(h.stubCalls,8);assert.ok(h.db.quiet(11));
  assert.equal(usage(h).received,0);assert.equal(usage(h).media,0);
  assert.equal(rate(h).times,undefined);
  h.advance(1100);await h.pump();
  assert.ok(receipts(h).some(c=>/暂停接收 1 分钟/.test(c.text)));
  h.restart();assert.ok(h.db.quiet(11));
});
test("spaced requests arriving at once after an outage are refused but never mistaken for a fast flood",async t=>{
  const h=sender(t);
  await send(h,60,3000);
  for(let i=1;i<=20;i++) {
    const p=h.pm(11,100+i);p.message.date=h.now()/1000-120+i*2;
    await h.send(p);
  }
  assert.equal(sent(h).length,60);assert.equal(h.db.quiet(11),false);
  assert.equal(rate(h).hits.length,0);assert.ok(rate(h).retries.length<=8);
  await send(h,8,0,200);assert.ok(h.db.quiet(11));
});
