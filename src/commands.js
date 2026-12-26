const privateMenu=[
  ["help","查看全部指令并刷新个人菜单，无参数"],
  ["diagnose","检查配置，可加任务号，例如 /diagnose 6"],
  ["start","以用户身份开始私聊验证，无参数"]
];
const general=[
  ["status","General 查看服务开关、实际接收状态和受限原因，无参数"],
  ["usage","General 查看今日用量、媒体额度和队列，无参数"],
  ["pause","General 全局暂停双向收发，可加分钟数 1–525600，省略则不限时"],
  ["resume","General 解除全局暂停，不重开话题、不解封，无参数"],
  ["shutdown","General 申请注销 Webhook，私聊确认后停服，需网页恢复，无参数"],
  ["migrate","General 申请换机，可加新机器人数字 ID，禁止填 Token"],
  ["cleanup","General 或用户话题检查一条映射，存储紧张时分批清理，无参数"],
  ["recover","General 核对后重置建话题任务，必填任务号"]
];
const topics=[
  ["info","查看用户 ID、话题编号、验证及封禁状态，无参数"],
  ["close","只关闭当前话题，停止该会话双向转发，无参数"],
  ["open","申请重开当前话题，在 General 核对结果，无参数"],
  ["ban","封禁当前用户并清除验证和信任，无参数"],
  ["unban","解封当前用户，需重新验证，无参数。General 加 ID 仅解除换机继承封禁"],
  ["reset","清除验证和信任，下次发消息需答题，无参数"],
  ["trust","当前未封禁用户永久免答题，仍受限流约束，无参数"]
];
const entries=items=>items.map(([command,description])=>({command,description}));
const lines=items=>items.map(([name,text])=>"/"+name+"  "+text).join("\n");

// Scoped hints never confer authority. The edge allowlist and live Telegram
// role check are still mandatory when executing a command.
export async function menus(call,uid,group,legacy) {
  const controls=legacy?general.filter(([name])=>name!=="migrate"):general;
  const personal=await call("setMyCommands",{scope:{type:"chat",chat_id:uid},commands:entries(privateMenu)});
  const shared=await call("setMyCommands",{
    scope:{type:"chat_member",chat_id:group,user_id:uid},
    commands:entries([privateMenu[0],...controls,...topics])});
  return ["TPChatbot 管理员指令",personal.ok && personal.result===true && shared?.ok && shared.result===true?
    "个人菜单已更新。输入 / 查看建议。":"菜单未完全更新，请稍后重试。","机器人私聊",lines(privateMenu),
    "管理群 General",lines(controls),"用户话题",lines(topics),
    "示例  /pause 30  ·  /recover 6  ·  /unban 123456789",
    "话题内直接发指令，不附用户名、用户 ID 或话题编号。",
    "暂停、关闭与封禁",
    "/pause 30 暂停全局 30 分钟。管理指令仍可用，可用 /resume 提前恢复。",
    "/close 只停一个会话，仅管理员 /open 确认后恢复。/ban 只封禁该用户，用 /unban 解封。",
    "三种限制独立生效。期间消息不暂存，恢复后不自动补发。请核对后只补发缺项。",
    "完全停服前请保存恢复码。/resume 无法恢复完全停服。"].join("\n");
}
