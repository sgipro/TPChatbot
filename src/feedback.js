// All feedback is private. Only Telegram message IDs, never quoted content,
// enter our jobs. Telegram supplies the visible quote in the source chat.
export const quote=mid=>mid ? {reply_parameters:{message_id:mid,allow_sending_without_reply:true}} : {};
export const feedbackLimit=db=>Math.min(200,Math.floor(db.limits.api/10));
export const firstLimit=db=>Math.min(50,Math.floor(db.limits.api/100));

// Leave space for one final outcome and for emergency commands even under
// custom ceilings. All actual sends, including retries, are charged at dispatch.
export function apiCeiling(limits,tier="ordinary") {
  const max=limits.api;
  const admin=Math.min(240,Math.floor(max/10));
  const outcomes=Math.min(200,Math.floor(max/10));
  return tier==="admin"?max:tier==="outcome"?max-admin:max-admin-outcomes;
}

export const closedText=album=>album ?
  "【相册有未转发项】对话已关闭，不会自动补发。管理员重开后请核对整组，只补发缺项。" :
  "【未转发】对话已关闭，不暂存消息。不会自动补发，请等管理员重开后再发。";
export const pastClosed="【未转发】发送时会话已关闭或刚恢复。不会自动补发，请核对后重发。";

const reasons={
  items:"每分钟最多 30 项媒体。",
  groups:"每分钟最多 3 组相册。",
  oversize:"每组最多 10 项。",
  unverified:"验证前相册需间隔 10 秒。"
};

function duration(ms,muted=false) {
  const seconds=Math.ceil(ms/1000);
  if(muted && seconds>55) {
    const minutes=Math.ceil(seconds/60);
    return minutes%60===0 ? minutes/60+" 小时" : minutes+" 分钟";
  }
  if(seconds<60) return seconds+" 秒";
  return Math.floor(seconds/60)+" 分钟"+(seconds%60?" "+seconds%60+" 秒":"");
}

export function rejection(db,x,kind,wait,scope,reason,detail,limit,historyLast) {
  if(x.type!=="private") return;
  let text, period=60000, capacity=1, retryAt, category;
  if(kind==="quizWait") {
    text=(x.start?"":"【未转发】")+"暂时无法出题，";
    retryAt=db.now()+wait;
  } else if(detail) text=detail;
  else if(kind==="banned") {
    period=3600000;
    text="【封禁（BAN）】未转发。封禁期间不接收、不暂存消息。解封后不会自动发送。";
  } else if(kind==="muted") {
    text="【限流】未转发。连续超速，";
    retryAt=db.now()+wait;
    category=x.group?"album":"pace";
  } else if(kind==="cooldown") {
    text="【验证冷却】未转发。请约 "+Math.ceil(wait/60000)+" 分钟后重新验证。";
  } else if(scope==="all" || scope==="user") {
    kind="daily";
    text="【媒体限流】未转发。"+(reason==="global"?"机器人":"你的")+"今日媒体额度已满，北京时间 08:00 重置。仍可发文字。";
  } else {
    capacity=x.group?2:4;
    if(x.group) kind="album";
    text=x.group?"【相册限流】此项未转发。":"【限流】未转发。";
    if(limit) {
      retryAt=db.now()+limit.wait;
      if(limit.window) {
        kind="window";
        capacity=2;
        text+=(limit.window===3600000?"1 小时":limit.window/60000+" 分钟")+"内发送过多，";
      } else text+="发送过快，";
    } else text+=reasons[reason]||"媒体超限。";
  }
  const album=!!x.group && kind!=="banned";
  if(limit?.window) category=album?"window:album":"window";
  const m=db.meter;
  const counts=m.denials??={};
  counts[kind]=(counts[kind]||0)+1;
  // Each user gets an independent first warning. Reserve separate space for
  // moderation, final outcomes and first contacts after the normal pool fills.
  const skip=()=>{m.denialSkipped=(m.denialSkipped||0)+1;return false;};
  category??=kind==="limited"?"pace":kind;
  const key="alert:"+category+":"+x.uid;
  const pending=db.run("SELECT t.id,t.data FROM rates r JOIN tasks t ON t.id=r.value WHERE r.id=? AND t.phase='ready' AND t.tries=0 AND t.due IS NOT NULL",key);
  if(pending) {
    const job=JSON.parse(pending.data);
    if(job.type==="receipt" && job.key===key && job.uid===x.uid) {
      if(historyLast) job.historyLast=true;
      job.count++;
      if(job.refs.length<32) job.refs.push(x.mid);
      job.lastMid=x.mid;
      if(kind==="muted" || job.kind!=="muted") {
        // Never describe mixed denials as a single media-specific failure.
        if((kind==="late" || kind==="boundary") && job.text!==text) {
          job.text="【未转发】消息延迟到达，请核对后补发。";
        } else if(kind==="full" && (album || job.album)) {
          job.text="【未转发】暂存已满，请先完成验证或等待处理。";
        } else if(job.text!==text && kind!=="muted" && (kind==="album" || kind==="limited")) {
          job.text="【限流】未转发。发送过多，请稍后重发。";
          delete job.retryAt;
        } else {
          job.text=text;job.retryAt=retryAt;job.kind=kind;
        }
        job.album=album || job.album;
      }
      if(kind==="muted") {
        db.run("UPDATE tasks SET data=?,due=? WHERE id=?",JSON.stringify(job),db.now(),pending.id);
        return true;
      }
      db.run("UPDATE tasks SET data=? WHERE id=?",JSON.stringify(job),pending.id);
      return "merged";
    }
  }
  if((m.pending||0)>=240 || m.api>=apiCeiling(db.limits)) return skip();
  const first=(m.rejectionsSent||0)>=feedbackLimit(db),firstKey="first:"+x.uid;
  // Check before spending either bucket. All operations share the admission transaction.
  if(first && ((m.firstAlerts||0)>=firstLimit(db) || !db.take(firstKey,1,86400000,null,true))) return skip();
  let delay=kind==="backlog"?400:0;
  const reserve=["limited","backlog","album","window","full","boundary","late"].includes(kind)
    ? ms=>{delay=Math.max(delay,ms);} : undefined;
  if(!db.take("ack:"+kind+":"+x.uid,capacity,period,null,false,reserve)) return skip();
  if(first) {
    db.take(firstKey,1,86400000);
    m.firstAlerts=(m.firstAlerts||0)+1;
  } else m.rejectionsSent=(m.rejectionsSent||0)+1;
  const id=db.push({type:"receipt",uid:x.uid,mid:x.mid,text,retryAt,album,count:1,refs:[x.mid],key,kind,historyLast:historyLast||undefined},delay);
  db.run("INSERT INTO rates VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
    key,id,db.now());
  return true;
}

export function banNotice(db,u) {
  if((db.meter.pending||0)>=318 || !db.take("ack:control:"+u.uid,1,60000)) return;
  db.push({type:"receipt",uid:u.uid,kind:"ban",
    text:"【封禁（BAN）】管理员已封禁你。封禁期间不接收、不暂存消息。解封后不会自动发送。"});
}

// Only a trusted internal task may request a terminal notification.
// Never include the content of the source message, or forward it again.
export function outcome(db,uid,text,mid) {
  const m=db.meter;
  if((m.pending||0)>=319) {m.unreported=(m.unreported||0)+1;return;}
  db.push({type:"receipt",uid,kind:"outcome",text,mid});
}

export function receiptBody(x,now,current) {
  let text=x.text, supplement=false;
  if(current?.ban) text="【封禁（BAN）】未转发。当前已封禁，解封后不会自动发送。";
  else if(current?.paused) text="【未转发】服务已暂停，不会自动补发。请恢复后重新发送。";
  else if(current?.until>now && x.kind!=="muted")
    text="【限流】未转发。暂停接收 "+duration(current.until-now,true)+"。";
  else if(current?.closed && x.kind!=="muted") text=closedText(x.album);
  else if(current?.cooldown>now) text="【验证冷却】未转发。请 "+duration(current.cooldown-now,true)+"后重新验证。";
  else if(current?.blockedUntil>now && x.kind!=="muted") text="【未转发】正在核对话题，请稍后再试。";
  else if(x.retryAt) {
    if(x.kind==="muted") {
      const until=Math.max(x.retryAt,current?.until||0);
      text+=until>now?"暂停接收 "+duration(until-now,true)+"。":"本次暂停已结束。";
      if(current?.retryAt>Math.max(now,until)) text+="请 "+duration(current.retryAt-now)+"后重发。";
    } else {
      const ms=(current?.retryAt??x.retryAt)-now;
      if(x.kind==="window" && ms<=0) text=x.album?"【相册限流】当时超限，未转发。":"【限流】当时超限，未转发。";
      const verb=x.album?"核对并只补发缺项":x.kind==="quizWait"?"重试":"重发";
      text+="请"+(ms>0?" "+duration(ms)+"后":"")+verb+"。";
      if(x.kind==="window" && ms>10000) text+="等待期间不接收新消息。";
    }
  } else if(x.kind==="cooldown") text="【未转发】当时处于验证冷却期。";
  else if(x.kind==="closed") text=x.album ?
    "【相册有未转发项】当时对话已关闭，不会自动补发。请核对整组，只补发缺项。" : "【未转发】当时对话已关闭，不会自动补发。请核对后重发。";
  else if(x.kind==="full" && !current?.full) text="【未转发】当时暂存已满，请核对后补发。";
  else if(x.kind==="blocked") text="【未转发】当时话题待核对，请核对后补发。";
  else if(x.kind==="daily" && current?.dayChanged) text="【未转发】当时媒体额度已满，请核对后补发。";
  else if(x.album && (x.kind==="late" || x.kind==="boundary")) {
    // A single quoted ID can represent missing siblings. Previously
    // forwarded items must never be described as failed or sent again.
    text=text.replace(/，请(?:核对后)?(?:补发|重发(?:本条)?)。$/,"。")+"请核对整组相册，只补发缺项。";
  } else supplement=x.album && !text.includes("补发");
  if(supplement) text+="请核对相册，只补发缺项。";
  if(x.historyLast) text+="后续同类迟到消息不再逐条提醒。";
  const refs=x.count>x.refs?.length?"首末编号 "+x.mid+"、"+x.lastMid:"消息编号 "+x.refs?.join("、");
  const suffix=x.count>1?"合计 "+x.count+" 条（"+refs+"）。":"";
  return {chat_id:x.uid,...quote(x.mid),disable_notification:true,text:text+suffix};
}
