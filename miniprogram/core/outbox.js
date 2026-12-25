const actions=["addOutputRecord","addTempRecord","addProcessEvent","saveEnergyRecord"];
const running=new Map();
function key(env,user) {
  if (!env || !user) throw new Error("请先联网确认账号");
  return "kiln.pending.v1."+env+":"+user;
}
function list(env,user) {
  const rows=wx.getStorageSync(key(env,user)) || [];
  if (!Array.isArray(rows)) throw new Error("待同步数据异常，请勿清空缓存");
  return rows;
}
function save(env,action,body) {
  const user=body.offlineOwner;
  if (!actions.includes(action) || !body.clientRequestId) throw new Error("不支持离线保存");
  const rows=list(env,user);
  if (rows.some(r=>r.body.clientRequestId===body.clientRequestId)) return;
  if (rows.length>=100) throw new Error("待同步已满，请先联网同步");
  wx.setStorageSync(key(env,user),[...rows,{action,body,conflict:""}]);
}
function remove(env,user,id) {
  wx.setStorageSync(key(env,user),list(env,user).filter(r=>r.body.clientRequestId!==id));
}
async function replay(env,user,adapter) {
  const access=await adapter.getAccess();
  const activeUser=access.userId || access.openId;
  if (!activeUser || user!==activeUser || !access.canWrite) throw new Error("账号变更或写入权限已失效，请联系管理者");
  for (const row of list(env,user)) {
    if (row.conflict) break;
    if (!actions.includes(row.action) || row.body.offlineOwner!==user) throw new Error("账号或操作无效");
    const id=row.body.clientRequestId;
    try { await adapter[row.action](row.body); }
    catch(e) {
      if (!e.code || ["NETWORK","SERVICE_ERROR","FORBIDDEN","ACCESS_PENDING","UNAUTHENTICATED"].includes(e.code)) throw e;
      wx.setStorageSync(key(env,user),list(env,user).map(r=>r.body.clientRequestId===id ? {...r,conflict:e.message} : r));
      break;
    }
    remove(env,user,id);
  }
}
function flush(env,user,adapter) {
  const id=key(env,user);
  if (!running.has(id)) running.set(id,replay(env,user,adapter).finally(()=>running.delete(id)));
  return running.get(id);
}
module.exports={list,save,remove,flush};
