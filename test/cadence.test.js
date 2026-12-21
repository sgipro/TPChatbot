import test from "node:test";
import assert from "node:assert/strict";
import {rig} from "./fixture.js";
import {DAY} from "../src/store.js";
import {MAX_MUTE,strike,ratePlan} from "../src/rate.js";
import {MEDIA,admitMedia} from "../src/media.js";

function scenario(t) {
  const h=rig();t.mock.method(Date,"now",h.now);h.seed(11,81);
  h.at=(mid,age,group="")=>{
    const x=h.pm(11,mid,group,group?"":"text");
    if(group) x.message.photo=[{file_id:"fixture"}];
    x.message.date=Math.floor(h.now()/1000)-age;
    return x;
  };
  h.tick=async ms=>{h.advance(ms);await h.pump();};
  h.sent=()=>h.calls.filter(c=>c.method.startsWith("forwardMessage")).flatMap(c=>c.message_ids||[c.message_id]);
  h.meter=()=>JSON.parse(h.raw.prepare("SELECT usage FROM config").get().usage);
  return h;
}

test("a recharged bucket drops stale source jitter but retains rolling charges",async t=>{
  const h=scenario(t);
  for(let i=1;i<=3;i++) await h.send(h.at(i,0));
  await h.tick(2000);await h.send(h.at(4,1));
  // The last source second differs from the admission clock. It no longer
  // belongs to this burst after full refill, even within the old 21s line.
  await h.tick(16000);h.restart();
  for(let i=5;i<=12;i++) await h.send(h.at(i,(12-i)*2));
  const v=h.db.flood(11);
  assert.equal(v.times.length,12);assert.equal(v.line.length,8);
  assert.equal(v.at,h.now()+10000);assert.equal(h.db.quiet(11),false);
  assert.deepEqual(h.sent(),[1,2,3,4,5,6,7]);
  for(let i=0;i<5;i++) await h.tick(2000);
  assert.deepEqual(h.sent(),Array.from({length:12},(_,i)=>i+1));
  assert.equal(h.count("sendMessage"),0);assert.equal(h.meter().pending,0);
});

test("refill never discards a future reservation or refunds a rolling window",()=>{
  const now=1800000000000;
  const future={id:31,at:now+500,sent:now/1000-1,t:now-500,mid:1};
  const v={at:future.at,fullAt:now,line:[future]};
  const plan=ratePlan(v,{mid:2,sent:now/1000},now,true,false);
  assert.ok(plan.at>future.at);assert.deepEqual(plan.line,[future]);
  v.times=Array(25).fill(now-5000);
  assert.deepEqual(ratePlan(v,{mid:2},now,true,false),{reason:"window",window:60000,wait:55000});
});

test("spaced albums replayed into an empty bucket are refused once per group without a false mute",async t=>{
  const h=scenario(t);
  for(let i=1;i<=3;i++) await h.send(h.at(i,700-60*i));
  for(const i of [2,0,1,4,3]) {
    if(i===4) h.restart();
    for(let j=0;j<2;j++) await h.send(h.at(4+2*i+j,460-60*i,"g"+i));
  }
  assert.equal(h.db.quiet(11),false);
  assert.equal(h.db.flood(11).times.length,3);
  assert.equal(h.meter().media,0);assert.equal(h.meter().received,3);
  for(let i=0;i<5;i++) await h.tick(1000);
  assert.deepEqual(h.sent(),[1,2,3]);
  assert.ok(h.calls.some(c=>c.chat_id===11 && c.text?.includes("未转发")));
  // A retired batch may not mask a new real burst.
  for(let i=14;i<=21;i++) await h.send(h.at(i,0));
  assert.equal(h.db.flood(11).mutedAt,h.now());
  assert.equal(h.db.flood(11).until,h.now()+60000);
});

test("compressed replay cannot bypass the media rate or immunize the next real media flood",async t=>{
  const h=scenario(t);
  for(let i=0;i<6;i++) {
    if(i===5) h.restart();
    for(let j=0;j<2;j++) await h.send(h.at(2*i+j+1,600-57*i,"a"+i));
    await h.tick(3000);
  }
  assert.equal(h.db.quiet(11),false);
  assert.equal(h.meter().media,6);assert.equal(h.meter().mediaGroups,3);
  assert.deepEqual(h.sent(),[1,2,3,4,5,6]);
  for(let i=0;i<3;i++) {
    await h.send(h.at(13+2*i,0,"b"+i));
    if(i<2) {assert.equal(h.db.quiet(11),false);await h.tick(3000);}
  }
  assert.equal(h.db.flood(11).mutedAt,h.now());
  assert.equal(h.db.flood(11).until,h.now()+MEDIA.mute);
  assert.equal(h.meter().media,6);
});

test("a delayed same-second media flood remains a real offence",async t=>{
  const h=scenario(t);
  for(let i=0;i<6;i++) {
    for(let j=0;j<2;j++) await h.send(h.at(2*i+j+1,120+i*3,"burst"+i));
    await h.tick(3000);
  }
  assert.equal(h.db.quiet(11),true);assert.equal(h.meter().mediaGroups,3);
  assert.equal(h.db.flood(11).until-h.now(),MEDIA.mute-3000);
});

for(const [kind,n] of [["tokens",5],["window",8],["media",3]]) {
  const now=1800000000000;
  function hit(v,mid,sent) {
    const x={mid,sent,update:mid,uid:11,type:"private",media:kind==="media"};
    if(kind!=="media") return strike(v,x,now,kind==="window");
    v.media??={day:Math.floor(now/DAY),items:Array(MEDIA.minute).fill(now),groups:[],hits:[],count:0};
    assert.equal(admitMedia(v,{day:v.media.day},x,now,true,()=>{},true),false);
  }
  test(kind+": delayed ordered source times excuse only the penalty; state stays bounded",()=>{
    const v={hits:[]};
    for(let i=1;i<=40;i++) hit(v,i,now/1000-2000+40*i);
    assert.equal(v.until,undefined);assert.equal(v.penalties,undefined);
    assert.ok((v.media?.hits||v.retries||v.hits).length<=n);
    assert.equal(v.fullAt,undefined);assert.equal(v.times,undefined);
    for(let i=41;i<=40+n;i++) hit(v,i,now/1000);
    assert.equal(v.until,now+(kind==="media"?MEDIA.mute:60000));
  });
  test(kind+": missing, stale, future, inconsistent and same-second times never excuse a burst",()=>{
    for(const sent of [undefined,now/1000-86401,now/1000+1,now/1000-300,now/1000]) {
      const v={hits:[]};
      for(let i=1;i<=n;i++) hit(v,i,i===n?sent:now/1000);
      assert.ok(v.until>now && v.until<=now+MAX_MUTE);
    }
  });
}

test("day cap start and end are persisted on admission before the first denial",async t=>{
  const h=scenario(t);
  h.db.tx(m=>{
    m.media=MEDIA.daily-1;
    h.db.saveFlood(11,{hits:[],media:{day:m.day,count:MEDIA.personal-1,items:[],groups:[],hits:[]}},h.now());
  });
  await h.send(h.at(1,0,"last"));h.restart();
  const end=(Math.floor(h.now()/DAY)+1)*DAY;
  const v=h.db.flood(11),m=h.meter();
  assert.equal(m.media,MEDIA.daily);assert.equal(v.media.count,MEDIA.personal);
  assert.equal(v.mediaStoppedAt,h.now());assert.equal(v.mediaStop,end);
  assert.equal(m.mediaStoppedAt,h.now());assert.equal(m.mediaStop,end);
});
