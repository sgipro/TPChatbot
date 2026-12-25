// Optional smoke test. Uses the local Workers runtime with all outbound traffic mocked.
const {Miniflare} = require("miniflare");
const {createHmac} = require("node:crypto");
const assert = require("node:assert/strict");
const path = require("node:path");
const {setTimeout:wait}=require("node:timers/promises");
const calls=[];
const origin="https://tpchatbot.example.workers.dev";
async function main() {
  const secret="e".repeat(32), setup="b".repeat(32);
  const convert = require("miniflare").convertV4MiniflareOptions || (x=>x);
  let currentURL="";
  const options={
    modules:["worker.js",...require("node:fs").readdirSync("src").map(f=>"src/"+f)]
      .map(f=>({type:"ESModule",path:path.resolve(f)})),compatibilityDate:"2025-10-01",
    durableObjects:{BOT:{className:"BotState",useSQLite:true}},
    bindings:{FREE_PLAN_CONFIRMED:"yes",ADMIN_IDS:"33",SUPERGROUP_ID:"-100123",WEBHOOK_SECRET:secret,SETUP_SECRET:setup,
      BOT_TOKEN:"555:"+"A".repeat(30),LEGACY_MODE:"fresh"},
    outboundService:async req=>{
      const url=new URL(req.url);
      assert.equal(url.origin,"https://api.telegram.org");
      const method=url.pathname.split("/").pop();
      const body=await req.json();
      calls.push([method,body]);
      if(method==="setWebhook") currentURL=body.url;
      if(method==="deleteWebhook") currentURL="";
      const result=["setMyCommands","setWebhook","deleteWebhook","answerCallbackQuery","closeForumTopic","reopenForumTopic"].includes(method)?true:
        method==="getMe"?{id:url.pathname.startsWith("/bot777:")?777:555,is_bot:true,username:url.pathname.startsWith("/bot777:")?"NextTestBot":"DemoTestBot"}:
        method==="getChatAdministrators"?[{user:{id:33,is_bot:false},status:"creator"}]:
        method==="getChat"?{id:-100123,type:"supergroup",is_forum:true}:
        method==="getChatMember"?{user:{id:body.user_id},status:"administrator",can_manage_topics:true}:
        method==="getWebhookInfo"?{url:currentURL}:
        method==="sendMessage"&&body.chat_id===33?{message_id:92,chat:{id:33,type:"private"}}:
        method==="sendMessage"&&body.chat_id>0?{message_id:77,chat:{id:body.chat_id,type:"private"}}:
        method==="forwardMessages"?[{message_id:81},{message_id:82}]:
        method==="createForumTopic"?{message_thread_id:32}:
        {message_id:77,message_thread_id:32,chat:{id:-100123}};
      return Response.json({ok:true,result});
    }
  };
  const mf=new Miniflare(convert(options));
  try {
    const setupPage=await mf.dispatchFetch(origin+"/");
    assert.equal(setupPage.status,200);
    const time=(await setupPage.text()).match(/const issued = "(\d+)"/)[1];
    const proof=createHmac("sha256",setup).update("tpchatbot:register:v2|"+origin+"/webhook|"+time).digest("hex");
    const registered=await mf.dispatchFetch(origin+"/setup",{method:"POST",
      headers:{Origin:origin,"X-Setup-Time":time,"X-Setup-Proof":proof}});
    assert.equal(registered.status,200,await registered.text());
    assert.deepEqual(calls.map(c=>c[0]),["getMe","getChat","getChatMember","getChatAdministrators","setWebhook","getWebhookInfo"]);
    assert.equal(calls[4][1].url,origin+"/webhook");
    assert.equal(calls[4][1].secret_token,secret);
    assert.equal((await mf.dispatchFetch(origin+"/")).status,404);
    assert.equal((await mf.dispatchFetch(origin+"/setup")).status,404);
    calls.length=0;
    console.log("PASS workerd: setup page, signed registration and Telegram URL confirmation");
    const send=(data,auth=secret)=>mf.dispatchFetch(origin+"/webhook",{
      method:"POST",headers:{"content-type":"application/json","x-telegram-bot-api-secret-token":auth},
      body:JSON.stringify(data)
    });
    const a={id:9},chat={id:9,type:"private"};
    const msg={update_id:1,message:{message_id:3,from:a,chat,text:"sample"}};
    assert.equal((await send(msg,"")).status,403);
    const malformed=await mf.dispatchFetch(origin+"/webhook",{method:"POST",
      headers:{"content-type":"application/json","x-telegram-bot-api-secret-token":secret},
      body:Uint8Array.of(34,255,34)});
    assert.equal(malformed.status,400);
    assert.equal((await send(msg)).status,200);
    assert.equal((await send(msg)).status,200);
    for(let i=0;i<100&&!calls.length;i++) await wait(50);
    assert.equal(calls.length,1);
    const buttons=calls[0][1].reply_markup.inline_keyboard.flat();
    const q=(await import("../src/questions.js")).questions.find(q=>calls[0][1].text.includes(q.question));
    let correct=q?.correct_answer;
    if(!q) {
      const [,a,op,b]=calls[0][1].text.match(/(\d{2}) (加|减) (\d{1,2}) 等于几？$/);
      correct=String(op==="加" ? Number(a)+Number(b) : Number(a)-Number(b));
    }
    const data=buttons.find(b=>b.text===correct).callback_data;
    assert.equal((await send({update_id:2,callback_query:{id:"9",data,from:a,
      message:{message_id:77,from:{id:555},chat}}})).status,200);
    for(let i=0;i<120&&!calls.some(c=>c[0]==="forwardMessage");i++) await wait(50);
    assert.equal(calls.filter(c=>c[0]==="forwardMessage").length,1);
    await wait(2050); // Refill the token used by the quiz's original private message.
    for(const mid of [4,5,6]) {
      const accepted=await send({update_id:mid,message:{message_id:mid,from:a,chat,text:"accepted"}});
      assert.equal(await accepted.text(),"OK");
    }
    const limited=await send({update_id:7,message:{message_id:7,from:a,chat,text:"denied"}});
    assert.equal(await limited.text(),"OK");
    const denial=()=>calls.find(([method,b])=>method==="sendMessage" && b.chat_id===9 && b.reply_parameters?.message_id===7);
    for(let i=0;i<100&&!denial();i++) await wait(50);
    const notice=denial()[1];
    assert.equal(notice.chat_id,9);assert.equal(notice.reply_parameters.message_id,7);
    assert.match(notice.text,/限流.*未转发/);
    assert.equal(limited.headers.get("X-Bucket-Wait"),null);
    assert.deepEqual(calls.filter(([m])=>m==="forwardMessage").map(([,b])=>b.message_id),[3,4,5,6]);
    assert.equal(calls.filter(([,b])=>b.reply_parameters).length,1);
    console.log("PASS workerd: three-message burst, quoted rate-limit response, silent success");
    await wait(2050);
    for (const mid of [8,9]) {
      assert.equal((await send({update_id:mid,message:{message_id:mid,from:a,chat,photo:[{}],media_group_id:"9"}})).status,200);
    }
    for(let i=0;i<120&&!calls.some(c=>c[0]==="forwardMessages");i++) await wait(50);
    assert.deepEqual(calls.find(c=>c[0]==="forwardMessages")?.[1].message_ids,[8,9]);
    const usage=mid=>send({update_id:mid,message:{message_id:mid,chat:{id:-100123,type:"supergroup"},
      from:{id:33},text:"/usage@DemoTestBot"}});
    assert.equal((await usage(10)).status,200);
    assert.equal((await usage(11)).status,200);
    const reports=()=>calls.filter(([method,b])=>method==="sendMessage" && b.text?.includes("TPChatbot"));
    for(let i=0;i<100&&!reports().length;i++) await wait(50);
    assert.equal(reports().length,1);
    assert.equal(reports()[0][1].chat_id,-100123);
    assert.match(reports()[0][1].text,/私聊媒体 2 \/ 800 项，含相册 1 组/);
    assert.equal(calls.filter(([method])=>method==="getChatMember").length,1);
    console.log("PASS workerd: addressed usage after installation, live role check and rate limit");
    const control=async(mid,text,expected)=>{
      const before=calls.length;
      assert.equal((await send({update_id:mid,message:{message_id:mid,chat:{id:-100123,type:"supergroup"},
        from:{id:33},text}})).status,200);
      for(let i=0;i<100&&calls.length<before+2;i++) await wait(50);
      assert.equal(calls[before][0],"getChatMember");
      assert.equal(calls[before+1][0],"sendMessage");
      assert.match(calls[before+1][1].text,expected);
    };
    await control(12,"/pause 30",/30 分钟/);
    const stopped=await send({update_id:13,message:{message_id:13,from:a,chat,text:"paused"}});
    assert.equal((await stopped.json()).method,"sendMessage");
    await control(14,"/status",/已暂停/);
    await control(15,"/resume",/已开启/);
    for(const [mid,text,api] of [[16,"/close","closeForumTopic"],[17,"/open","reopenForumTopic"]]) {
      const before=calls.length;
      assert.equal((await send({update_id:mid,message:{message_id:mid,chat:{id:-100123,type:"supergroup"},
        from:{id:33},text,message_thread_id:32}})).status,200);
      for(let i=0;i<100&&calls.length<before+4;i++) await wait(50);
      assert.deepEqual(calls.slice(before).map(([m])=>m),["getChatMember","getChatMember",api,"sendMessage"]);
      assert.match(calls.at(-1)[1].text,/已确认/);
      assert.equal(calls.at(-1)[1].message_thread_id,undefined);
    }
    const waitFor=async check=>{
      for(let i=0;i<120&&!check();i++) await wait(50);
      assert.ok(check());
    };
    assert.equal((await send({update_id:18,message:{message_id:18,chat:{type:"supergroup",id:-100123},
      from:{id:33},text:"/shutdown"}})).status,200);
    await waitFor(()=>calls.some(([,b])=>b.text?.includes("请发起人查看")));
    const privatePrompt=calls.find(([m,b])=>m==="sendMessage"&&b.chat_id===33)[1];
    const [[copy],[yes]]=privatePrompt.reply_markup.inline_keyboard;
    assert.equal((await send({update_id:19,callback_query:{id:"19",from:{id:33},data:yes.callback_data,
      message:{message_id:92,from:{id:555,is_bot:true},chat:{id:33,type:"private"},has_protected_content:true}}})).status,200);
    await waitFor(()=>calls.some(([,b])=>b.text?.includes("已完全停服")));
    assert.equal(currentURL,"");
    assert.equal(calls.find(([m])=>m==="deleteWebhook")[1].drop_pending_updates,true);
    const path=privatePrompt.text.match(/\/restore\/[0-9a-f]{32}/)[0];
    const page=await mf.dispatchFetch(origin+path);
    const stamp=(await page.text()).match(/const issued = "(\d+)"/)[1];
    const signature=createHmac("sha256",copy.copy_text.text)
      .update("tpchatbot:restore:v1|"+path.split("/").at(-1)+"|"+origin+"/webhook|"+stamp).digest("hex");
    const recover=()=>mf.dispatchFetch(origin+path,{method:"POST",
      headers:{Origin:origin,"X-Setup-Time":stamp,"X-Setup-Proof":signature}});
    const recovered=await recover();
    assert.equal(recovered.status,200,await recovered.text());
    assert.equal(currentURL,origin+"/webhook");
    assert.equal((await recover()).status,404);
    assert.equal(calls.filter(([m])=>m==="setWebhook").at(-1)[1].drop_pending_updates,true);
    await wait(2050);
    assert.equal((await send({update_id:20,message:{message_id:20,from:a,chat,text:"again"}})).status,200);
    await waitFor(()=>calls.filter(([m])=>m==="forwardMessage").length===5);
    assert.equal(calls.filter(([m])=>m==="createForumTopic").length,1);
    console.log("PASS workerd: private shutdown, confirmed deletion, signed recovery, original topic reused");
    console.log("PASS workerd: authenticated topic close and reopen with Telegram confirmation");
    console.log("PASS workerd: timed pause, webhook notice, status, resume");
    console.log("PASS workerd + SQLite DO: webhook, duplicate, quiz, callback, topic, pending forward, album alarm");
    await wait(1100);
    assert.equal((await send({update_id:21,message:{message_id:21,chat:{type:"supergroup",id:-100123},
      from:{id:33},text:"/migrate 777"}})).status,200);
    const prompt=()=>calls.find(([m,b])=>m==="sendMessage"&&b.chat_id===33&&b.text.includes("更换机器人确认"))?.[1];
    await waitFor(prompt);
    const button=prompt().reply_markup.inline_keyboard[1][0];
    const move=prompt().text.match(/\/migrate\/[0-9a-f]{32}/)[0];
    assert.equal((await send({update_id:22,callback_query:{id:"22",from:{id:33},data:button.callback_data,
      message:{message_id:92,from:{id:555,is_bot:true},chat:{id:33,type:"private"},has_protected_content:true}}})).status,200);
    await waitFor(()=>calls.some(([,b])=>b.text?.includes("换机页")&&b.chat_id===-100123));
    assert.equal(currentURL,"");
    const newSecret="c".repeat(32),newSetup="d".repeat(32);
    await mf.setOptions(convert({...options,bindings:{...options.bindings,BOT_TOKEN:"777:"+"K".repeat(32),
      WEBHOOK_SECRET:newSecret,SETUP_SECRET:newSetup}}));
    const migratePage=await mf.dispatchFetch(origin+move);
    const issued=(await migratePage.text()).match(/const issued = "(\d+)"/)[1];
    const auth=createHmac("sha256",newSetup).update(
      "tpchatbot:migrate:v1|"+move.split("/").at(-1)+"|777|"+origin+"/webhook|"+issued).digest("hex");
    const submit=()=>mf.dispatchFetch(origin+move,{method:"POST",
      headers:{Origin:origin,"X-Setup-Time":issued,"X-Setup-Proof":auth}});
    const migrated=await submit();
    assert.equal(migrated.status,200,await migrated.text());
    assert.equal((await submit()).status,404);
    assert.equal(currentURL,origin+"/webhook");
    assert.deepEqual(calls.slice(-7).map(c=>c[0]),["getMe","getChat","getChatMember","getChatMember",
      "getWebhookInfo","setWebhook","getWebhookInfo"]);
    await wait(2050);
    const n=calls.length;
    assert.equal((await send(msg)).status,403);
    assert.equal((await send(msg,newSecret)).status,200);
    await waitFor(()=>calls.length>n);
    assert.equal(calls[n][0],"sendMessage");
    assert.ok(calls[n][1].reply_markup.inline_keyboard);
    console.log("PASS workerd: same SQLite DO across bot change, one-time registration, new quiz and old key rejected");
    const adminPrivate=(mid,text)=>send({update_id:mid,message:{message_id:mid,date:Math.floor(Date.now()/1000),
      chat:{id:33,type:"private"},from:{id:33},text}},newSecret);
    assert.equal((await adminPrivate(39,"/help@DemoTestBot")).status,200);
    assert.equal((await adminPrivate(40,"/help@NextTestBot")).status,200);
    await waitFor(()=>calls.some(([,b])=>b.chat_id===33 && b.text?.includes("管理员指令")));
    assert.deepEqual(calls.filter(([m])=>m==="setMyCommands").map(([,b])=>b.scope.type),["chat","chat_member"]);
    assert.equal((await adminPrivate(41,"/diagnose")).status,200);
    await waitFor(()=>calls.some(([,b])=>b.chat_id===33 && b.text?.includes("Webhook 地址均已核对")));
    const beforeBurst=calls.length;
    const burst=mid=>send({update_id:mid,message:{message_id:mid,from:{id:41},chat:{id:41,type:"private"},text:"burst"}},newSecret);
    await burst(50);
    await waitFor(()=>calls.length>beforeBurst);
    for(let mid=51;mid<=60;mid++) assert.equal((await burst(mid)).status,200);
    await waitFor(()=>calls.slice(beforeBurst).some(([,b])=>b.text?.includes("暂停接收")));
    const alerts=calls.slice(beforeBurst).filter(([,b])=>b.reply_parameters);
    assert.ok(alerts.length>=1 && alerts.length<=5);
    assert.ok(alerts.every(([m,b])=>m==="sendMessage" && b.chat_id===41 && b.text.includes("限流")));
    const beforeCron=calls.length;
    assert.equal((await mf.dispatchFetch(origin+"/maintenance",{method:"POST"})).status,404);
    const worker=await mf.getWorker();
    await worker.scheduled({cron:"17 19 * * *",scheduledTime:Date.now()});
    assert.equal(calls.length,beforeCron);
    console.log("PASS workerd: scoped help, live diagnostics, bounded burst alerts, isolated Cron cleanup");
  } finally { await mf.dispose(); }

  const capped=new Miniflare(convert({...options,bindings:{...options.bindings,DAILY_UPDATE_LIMIT:"1"}}));
  try {
    calls.length=0;
    const post=id=>capped.dispatchFetch(origin+"/webhook",{method:"POST",
      headers:{"content-type":"application/json","x-telegram-bot-api-secret-token":secret},
      body:JSON.stringify({update_id:id,message:{message_id:id,date:Math.floor(Date.now()/1000),
        from:{id},chat:{id,type:"private"},text:"sample"}})});
    assert.equal((await post(77)).status,200);
    for(let i=0;i<10;i++) {
      const response=await post(78);
      assert.equal(response.status,503);assert.equal(await response.text(),"");
      assert.equal(response.headers.get("X-TP-Limit"),null);
    }
    const alerts=()=>calls.filter(([m,b])=>m==="sendMessage" && b.text?.includes("已暂停接收"));
    for(let i=0;i<100 && alerts().length<2;i++) await wait(50);
    assert.deepEqual(alerts().map(([,b])=>b.chat_id).sort((a,b)=>a-b),[-100123,78]);
    assert.equal(alerts().find(([,b])=>b.chat_id===78)[1].reply_parameters.message_id,78);
    console.log("PASS workerd: daily stop, private and General alerts, retryable 503 without duplicate alerts");
  } finally { await capped.dispose(); }
}
main().catch(e=>{console.error(e);process.exitCode=1});
