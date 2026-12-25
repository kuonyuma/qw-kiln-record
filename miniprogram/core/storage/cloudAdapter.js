const session = require("../loginSession");

/**
 * 微信云开发存储驱动：所有操作统一转发至 productionService 云函数
 */
let openingLogin = false;

function openPendingLogin() {
  if (openingLogin || typeof getCurrentPages !== "function" || !wx.reLaunch) return;
  const pages = getCurrentPages();
  if (pages[pages.length - 1]?.route === "pages/login/index") return;
  openingLogin = true;
  wx.reLaunch({
    url: "/pages/login/index?retry=1",
    complete: () => { openingLogin = false; },
  });
}

async function callCloud(action, payload = {}, logoutToken) {
  const active = session.get();
  const accountAction = action === "accountLogin" || action === "accountLogout";
  const accessToken = logoutToken || (!accountAction && active?.accessToken);
  let res;
  try {
    res = await wx.cloud.callFunction({
      name: "productionService",
      data: { action, payload, ...(accessToken ? { accessToken } : {}) },
    });
  } catch (error) {
    console.error("云函数调用失败", action, error);
    throw Object.assign(new Error("云服务连接失败，请稍后重试"), { code: "NETWORK" });
  }
  const result = res && res.result;
  if (!result || !result.success) {
    const message = action === "accountLogin" && result?.code === "UNKNOWN_ACTION"
      ? "当前云环境尚未更新账号登录云函数，请先重新上传部署 productionService"
      : result?.errMsg || "云函数调用失败";
    const error = new Error(message);
    error.code = result && result.code;
    const current = session.get();
    if (!accountAction && current?.accessToken === active?.accessToken &&
        ["UNAUTHENTICATED", "ACCESS_PENDING"].includes(error.code)) {
      session.clear();
      openPendingLogin();
    }
    throw error;
  }
  return result.data;
}

module.exports = {
  name: "cloud",
  login: (input) => callCloud("accountLogin", input),
  logout: (accessToken) => callCloud("accountLogout", {}, accessToken),
  changePassword: (payload) => callCloud("changePassword", payload),
  queryBook: (p) => callCloud("queryBook", p),
  operate: (p) => callCloud("operate", p),
  initCloudCollections: (payload) => callCloud("initCollections", payload),
  getAccess: () => callCloud("getAccess"),
  getMasterData: () => callCloud("getMasterData"),
  getDashboard: (bizDate) => callCloud("getDashboard", { bizDate }),
  getDailyReport: (bizDate) => callCloud("getDailyReport", { bizDate }),
  getRecordContext: (bizDate) => callCloud("getRecordContext", { bizDate }),
  getRecordHints: (bizDate) => callCloud("getRecordHints", { bizDate }),
  addOutputRecord: (payload) => callCloud("addOutputRecord", payload),
  addTempRecord: (payload) => callCloud("addTempRecord", payload),
  addProcessEvent: (payload) => callCloud("addProcessEvent", payload),
  switchFurnaceState: (payload) => callCloud("switchFurnaceState", payload),
  saveEnergyRecord: (payload) => callCloud("saveEnergyRecord", payload),
  deleteRecord: (collection, id, clientRequestId) => callCloud("deleteRecord", { collection, id, clientRequestId }),
  manageMasterData: (payload) => callCloud("manageMasterData", payload),
  setPluginEnabled: (payload) => callCloud("setPluginEnabled", payload),
};
