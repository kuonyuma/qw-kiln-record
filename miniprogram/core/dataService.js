const cloudAdapter = require("./storage/cloudAdapter");
const localAdapter = require("./storage/localAdapter");

function getAdapter() {
  const { mode, startupError } = getApp().globalData;
  if (mode === "cloud") return cloudAdapter;
  if (mode === "local") return localAdapter;
  throw new Error(startupError || "云服务不可用");
}

function getModeInfo() {
  const { mode, env, startupError } = getApp().globalData;
  return {
    mode,
    env,
    label: mode === "cloud" ? "云开发" : mode === "local" ? "本地演示模式" : startupError,
  };
}

const outbox=require("./outbox");
const pendingWrites = new Map();

async function write(action, payload, invoke) {
  const signature = JSON.stringify([action, payload]);
  let clientRequestId = pendingWrites.get(signature);
  if (!clientRequestId) {
    clientRequestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    pendingWrites.set(signature, clientRequestId);
  }
  try {
    const result = await invoke({ ...payload, clientRequestId });
    pendingWrites.delete(signature);
    return result;
  } catch (error) {
    // 无法确定云端是否已提交时保留请求编号，用户重按保存会查询原结果。
    if (payload.offlineOwner && error.code==="NETWORK") {
      outbox.save(getModeInfo().env,action,{...payload,clientRequestId});
      pendingWrites.delete(signature);
      return {queued:true};
    }
    if (error.code && !["NETWORK","SERVICE_ERROR"].includes(error.code)) pendingWrites.delete(signature);
    throw error;
  }
}

function writeRecord(action, payload) {
  return write(action, payload, (data) => getAdapter()[action](data));
}

/**
 * 统一数据服务门面：页面与组件只依赖此模块，不感知云端/本地存储细节
 */
module.exports = {
  getModeInfo,
  queued:user=>outbox.list(getModeInfo().env,user),
  retry:user=>outbox.flush(getModeInfo().env,user,getAdapter()),
  discard:(user,id)=>outbox.remove(getModeInfo().env,user,id),
  queryBook: (p) => getAdapter().queryBook(p),
  operate: (p) => writeRecord("operate", p),
  resetLocalDemoData: () => getAdapter().resetDemoData(),
  initCloudCollections: () => writeRecord("initCloudCollections", {}),
  getAccess: () => getAdapter().getAccess(),
  changePassword: (payload) => getAdapter().changePassword(payload),
  getMasterData: () => getAdapter().getMasterData(),
  getDashboard: (bizDate) => getAdapter().getDashboard(bizDate),
  getDailyReport: (bizDate) => getAdapter().getDailyReport(bizDate),
  getRecordContext: (bizDate) => getAdapter().getRecordContext(bizDate),
  getRecordHints: (bizDate) => getAdapter().getRecordHints(bizDate),
  addOutputRecord: (payload) => writeRecord("addOutputRecord", payload),
  addTempRecord: (payload) => writeRecord("addTempRecord", payload),
  addProcessEvent: (payload) => writeRecord("addProcessEvent", payload),
  switchFurnaceState: (payload) => writeRecord("switchFurnaceState", payload),
  saveEnergyRecord: (payload) => writeRecord("saveEnergyRecord", payload),
  deleteRecord: (collection, id) => write("deleteRecord", { collection, id },
    ({ clientRequestId }) => getAdapter().deleteRecord(collection, id, clientRequestId)),
  manageMasterData: (payload) => writeRecord("manageMasterData", payload),
  setPluginEnabled: (id, enabled) => writeRecord("setPluginEnabled", { id, enabled }),
};
