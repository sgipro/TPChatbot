import {apiCeiling} from "./feedback.js";

// Administrative reports contain references only. They never enqueue a
// second copy of the original command or reply, even after a failed role check.
export function staffReport(db,x,kind,task,delay=0) {
  const m=db.meter;
  const actor=x.type==="admin"?x.uid:x.actor;
  if(!actor || !["admin","staffAlbum","send","flush"].includes(x.type)) return;
  const skip=()=>{m.staffUnreported=(m.staffUnreported||0)+1;return false;};
  const ids=x.ids || (x.mid?[x.mid]:[]);
  let key;
  if(kind==="limit") m.staffLimited=(m.staffLimited||0)+1;
  if(kind==="limit" || kind==="paused" || kind==="changed") {
    key="staffAlert:"+JSON.stringify([m.service?.generation||0,m.service?.epoch||0,actor,
      kind,x.thread,x.epoch,x.cb?"button":"message",x.group||x.key||x.k||"",x.cmd||""]);
    const pending=db.run("SELECT t.id,t.data FROM rates r JOIN tasks t ON t.id=r.value WHERE r.id=? AND t.phase='ready' AND t.tries=0 AND t.due IS NOT NULL",key);
    if(pending) {
      const job=JSON.parse(pending.data);
      if(job.type==="staffResult" && job.key===key && job.actor===actor && job.ids.length+ids.length<=32) {
        job.ids.push(...ids);
        if(job.task!==task) delete job.task;
        db.run("UPDATE tasks SET data=? WHERE id=?",JSON.stringify(job),pending.id);
        return "merged";
      }
    }
    delay=400;
  }
  // Keep the existing admin reserve for management. These new reports have
  // a separate, bounded share of the ordinary API ceiling.
  if(m.pending>=240 || m.api+2>apiCeiling(db.limits) ||
     (m.staffReports||0)>=Math.min(60,Math.floor(db.limits.api/100))) return skip();
  const id=db.push({type:"staffResult",actor,thread:x.thread,ids,kind,task,key,
    applied:kind!=="limit" && (x.cmd==="/pause" || x.cmd==="/resume") && m.service?.mid>=x.mid,
    cmd:x.cmd?.split(" ")[0],album:!!x.group || x.type==="staffAlbum" || ids.length>1},delay);
  m.staffReports=(m.staffReports||0)+1;
  if(key) db.run("INSERT INTO rates VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value,stamp=excluded.stamp",
    key,id,db.now());
  return true;
}

export function staffBody(x) {
  if(x.kind==="superseded") return {chat_id:x.actor,protect_content:true,
    text:"【指令 "+x.cmd+" 未执行】已被后续操作取代。话题 "+x.thread+"，请用 /info 核对。"};
  if(x.kind==="pauseLate") return {chat_id:x.actor,protect_content:true,
    text:"【回复未发送】发送时服务已暂停，请核对后补发。"};
  if(x.kind==="pauseFirst") return {chat_id:x.actor,protect_content:true,
    text:"【回复未发送】服务暂停期间不转发回复，请恢复后重发。"};
  const subject=x.applied?"服务状态待核对":x.cmd?"指令 "+x.cmd+" 未执行":x.album?"相册有项目未发送":"回复未发送";
  const cause=x.kind==="limit"?"操作过快":x.kind==="expired"?"任务已过期":
    x.kind==="paused"?"服务暂停，已取消":x.kind==="changed"?"会话状态变更，已取消":"管理员身份核验超时";
  const refs=x.ids.length?"。消息编号 "+x.ids.slice().sort((a,b)=>a-b).join("、"):"";
  return {chat_id:x.actor,protect_content:true,
    text:"【"+subject+"】"+cause+(x.thread?"。话题 "+x.thread:"")+refs+
      (x.task?"。任务 "+x.task:"")+(x.applied?"。请用 /status 核对。":
        x.kind==="limit" && x.cmd?"。请稍后重新发送。":x.album?"。请核对后只补发缺项。":"。请核对后重试。")};
}
