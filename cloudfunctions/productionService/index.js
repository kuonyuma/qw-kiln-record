const { cloud } = require("./lib/db");
const { publicActor, requireAccess } = require("./lib/access");
const accountAuth = require("./lib/accountAuth");
const { BusinessError } = require("./shared/domainRules");
const operations = require("./handlers/operations");
const master = require("./handlers/master");
const furnace = require("./handlers/furnace");
const records = require("./handlers/records");
const report = require("./handlers/report");

/**
 * Action 路由表（插件式扩展：新增能力只需在此注册 handler）
 */
const ACTION_HANDLERS = new Map([
  ["queryBook", ["read", operations.queryBook]],
  ["operate", ["write", operations.operate]],
  ["getAccess", ["identity", (_, actor) => publicActor(actor)]],
  ["changePassword", ["read", accountAuth.changePassword]],
  ["initCollections", ["admin", master.initCollections]],
  ["getMasterData", ["read", master.getMasterData]],
  ["manageMasterData", ["admin", master.manageMasterData]],
  ["setPluginEnabled", ["admin", master.setPluginEnabled]],
  ["migrateAccounts", ["admin", master.migrateAccounts]],
  ["switchFurnaceState", ["write", furnace.switchFurnaceState]],
  ["addOutputRecord", ["write", records.addOutputRecord]],
  ["addTempRecord", ["write", records.addTempRecord]],
  ["addProcessEvent", ["write", records.addProcessEvent]],
  ["saveEnergyRecord", ["write", records.saveEnergyRecord]],
  ["deleteRecord", ["write", records.deleteRecord]],
  ["getDashboard", ["read", report.getDashboard]],
  ["getDailyReport", ["read", report.getDailyReport]],
  ["getRecordContext", ["read", report.getRecordContext]],
  ["getRecordHints", ["read", report.getRecordHints]],
  ["exportDailyCsv", ["read", report.exportDailyCsv]],
]);

exports.main = async (event) => {
  const action = event && (event.action || event.type);

  const route = ACTION_HANDLERS.get(action);
  if (!route && action !== "accountLogin" && action !== "accountLogout") {
    return { success: false, code: "UNKNOWN_ACTION", errMsg: "未知操作" };
  }

  try {
    const payload = event.payload === undefined ? event : event.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new BusinessError("无效的请求参数");
    }
    const wxContext = typeof cloud.getWXContext === "function" ? cloud.getWXContext() || {} : {};
    const wxOpenId = typeof wxContext.OPENID === "string" ? wxContext.OPENID : "";

    if (action === "accountLogin") {
      const session = await accountAuth.signIn({ ...payload, wxOpenId });
      return { success: true, data: session };
    }
    if (action === "accountLogout") {
      await accountAuth.signOut(event.accessToken);
      return { success: true, data: null };
    }

    const actor = await accountAuth.authenticate(event.accessToken, wxOpenId);
    const [permission, handler] = route;
    if (permission !== "identity") requireAccess(actor, permission);
    const data = await handler(payload, actor);
    return { success: true, data };
  } catch (error) {
    if (error instanceof BusinessError) {
      return { success: false, code: error.code, errMsg: error.message };
    }
    console.error("[productionService]", {
      action,
      code: error.code || error.errCode,
      requestId: error.requestId,
      stack: error.stack || String(error),
    });
    return { success: false, code: "SERVICE_ERROR", errMsg: "云服务暂时不可用，请稍后重试" };
  }
};
