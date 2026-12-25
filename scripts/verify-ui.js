const assert = require("node:assert/strict");
const dataService = require("../miniprogram/core/dataService");
const { registry } = require("../miniprogram/plugins");

function createPage(modulePath) {
  let definition;
  global.Page = (page) => { definition = page; };
  delete require.cache[require.resolve(modulePath)];
  require(modulePath);
  return {
    ...definition,
    data: structuredClone(definition.data),
    setData(patch) { Object.assign(this.data, patch); },
  };
}

function pendingResponse(requests, bizDate) {
  return new Promise((resolve) => { requests.set(bizDate, resolve); });
}

const selectDate = (value) => ({ detail: { value } });

async function verifyPageConcurrency(app) {
  const dashboard = createPage("../miniprogram/pages/dashboard/index");
  const report = createPage("../miniprogram/pages/report/index");
  const record = createPage("../miniprogram/pages/record/index");
  const first = "2026-12-05";
  const last = "2026-12-06";
  const oldService = { ...dataService };
  const dashboardRequests = new Map();
  const reportRequests = new Map();
  const hintRequests = new Map();
  const toasts = [];
  const realNow = Date.now;
  Object.assign(wx, {
    showLoading() {},
    hideLoading() {},
    showToast: (event) => toasts.push(event.title),
  });
  app.globalData.mode = "local";
  try {
    dataService.getDashboard = (day) => pendingResponse(dashboardRequests, day);
    dataService.getDailyReport = (day) => pendingResponse(reportRequests, day);
    const dashboards = [dashboard.onDateChange(selectDate(first)), dashboard.onDateChange(selectDate(last))];
    dashboardRequests.get(last)({ report: { bizDate: last, grandTotalWeightKg: 55 }, canWrite: true });
    dashboardRequests.get(first)({ report: { bizDate: first, grandTotalWeightKg: 1 }, canWrite: true });
    await Promise.all(dashboards);
    assert.equal(dashboard.data.bizDate, last);
    assert.equal(dashboard.data.report.grandTotalWeightKg, 55);
    assert.equal(typeof dashboard.scan, "undefined", "看板应移除扫码录入");
    const { consumeRecordIntent } = require("../miniprogram/core/navigationIntent");
    dashboard.onQuickRecord({ detail: { furnaceCode: "F3", pluginId: "temp" } });
    assert.deepEqual(consumeRecordIntent(), { furnaceCode: "F3", pluginId: "temp", bizDate: last });

    dashboard.setData({
      canSwitch: true,
      report: {
        ...dashboard.data.report,
        furnaceReports: [{ furnaceCode: "F2", furnaceName: "2号炉", active: false, status: "stopped" }],
      },
    });
    dashboard.onQuickRecord({ detail: { furnaceCode: "F2", pluginId: "output" } });
    assert.equal(consumeRecordIntent(), null, "已移除的历史窑炉禁止快捷录入");
    dashboard.onOpenSwitch({ detail: { furnace: { furnaceCode: "F2", active: false, status: "stopped" } } });
    assert.equal(dashboard.data.switchVisible, false, "已移除的历史窑炉禁止打开炉况切换弹窗");
    assert(toasts.includes("该窑炉已移除，不可录入新记录"));
    assert(toasts.includes("该窑炉已移除，不可调整炉况"));
    const reports = [report.onDateChange(selectDate(first)), report.onDateChange(selectDate(last))];
    reportRequests.get(last)({ bizDate: last, grandTotalWeightKg: 22 });
    reportRequests.get(first)({ bizDate: first, grandTotalWeightKg: 3 });
    await Promise.all(reports);
    assert.equal(report.data.report.bizDate, last);
    assert.equal(report.data.report.grandTotalWeightKg, 22);

    const hints = (day, mid) => ({
      shiftSummaries: [
        { code: "day", hasEnergy: true, gasM3: day, energyRevision: "day:1" },
        { code: "mid", hasEnergy: true, gasM3: mid, energyRevision: "mid:2" },
      ],
    });
    let contextRequests = 0;
    dataService.getRecordContext = async () => {
      contextRequests++;
      return {
        canWrite: true,
        furnaces: [
          { code: "F1", name: "一号炉", status: "running", currentProduct: "A" },
          { code: "F2", name: "二号炉", status: "stopped", currentProduct: "" },
        ],
        hints: hints(11, 22),
      };
    };
    dataService.getRecordHints = (day) => pendingResponse(hintRequests, day);
    record.onLoad();
    await record.onShow();
    assert.equal(record.data.productCode, "A");
    app.globalData.pendingRecordIntent = { furnaceCode: "F2", bizDate: "2026-12-07", pluginId: "output" };
    await record.onShow();
    assert.equal(record.data.furnaceCode, "F2");
    assert.equal(record.data.productCode, "");
    record.onShiftChange({ currentTarget: { dataset: { code: "mid" } } });
    record.onFurnaceChange(selectDate("F1"));
    assert.equal(contextRequests, 2);
    assert.equal(hintRequests.size, 0);
    assert.equal(record.data.currentShiftGas, "22");
    const hintLoads = [record.onBizDateChange(selectDate(first)), record.onBizDateChange(selectDate(last))];
    assert.equal(record.data.currentShiftGas, "");
    hintRequests.get(last)(hints(30, 60));
    hintRequests.get(first)(hints(1, 2));
    await Promise.all(hintLoads);
    assert.equal(record.data.currentShiftGas, "60");
    assert.equal(record.data.energyRevision, "mid:2");

    let completeWrite;
    let writes = 0;
    dataService.addOutputRecord = () => {
      writes++;
      return new Promise((resolve) => { completeWrite = resolve; });
    };
    record.onProductChange(selectDate("A"));
    const event = { detail: { pluginId: "output", payload: { weightKg: 10, timeStr: "17:00" } } };
    const save = record.onPluginSubmit(event);
    await record.onPluginSubmit(event);
    assert.equal(writes, 1);
    completeWrite();
    await save;
    assert.equal(record.data.submitting, false);

    Date.now = () => Date.parse("2026-12-08T02:30:00+08:00");
    record._historyPinned = false;
    await record.onShow();
    assert.equal(record.data.bizDate, "2026-12-07");
    assert.equal(record.data.shift, "night");
    assert.equal(record.data.defaultTime, "02:30");
    Date.now = () => Date.parse("2026-12-08T08:05:00+08:00");
    await record.onPluginSubmit(event);
    assert.equal(writes, 1);
    assert.equal(record.data.bizDate, "2026-12-08");
    assert.equal(record.data.shift, "day");
    assert(toasts.includes("已切换到当前班次，请核对后保存"));
    console.log("[PASS] 页面丢弃乱序响应，切炉切班不发请求，停炉型号清空，跨班刷新，双击只发一次写入");
  } finally {
    Object.assign(dataService, oldService);
    Date.now = realNow;
  }
}

function verifyEnergyDraft() {
  let definition;
  global.Component = (component) => { definition = component; };
  require("../miniprogram/components/record-energy-form/index");
  const messages = [];
  const form = {
    ...definition.methods,
    data: structuredClone(definition.data),
    properties: { disabled: false },
    setData(patch) { Object.assign(this.data, patch); },
    triggerEvent: (_, details) => messages.push(details.payload),
  };
  const observe = definition.observers["initialGas, initialRevision, scope"].bind(form);
  observe("100", "day:1", "2026-12-07:day");
  form.onGasInput(selectDate("150"));
  observe("200", "day:2", "2026-12-07:day");
  form.onSubmit();
  assert.equal(messages[0].expectedEnergyRevision, "day:1");
  assert.equal(messages[0].gasM3, 150);
  observe("200", "mid:1", "2026-12-07:mid");
  form.onSubmit();
  assert.equal(messages[1].expectedEnergyRevision, "mid:1");
  assert.equal(messages[1].gasM3, 200);
  form.onModeChange(selectDate("meter"));
  form.onMeterInput({ detail: { value: "3" }, currentTarget: { dataset: { field: "meterStart" } } });
  form.onSubmit();
  assert.equal(messages.length, 2, "计量表未填结束值时不能保存");
  console.log("[PASS] 燃气草稿沿用开始编辑时的版本，相同数值的不同班次也能正确切换");
}

async function verifyRuntimeAndExport(app) {
  const originalConsole = console.error;
  const originalWx = { ...wx };
  try {
    let appDefinition;
    global.App = (definition) => { appDefinition = definition; };
    require("../miniprogram/app");
    wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: "release" } });
    appDefinition.onLaunch.call(app);
    assert.equal(dataService.getModeInfo().mode, "blocked");
    assert.throws(() => dataService.getMasterData(), /缺少云开发环境/);
    assert.throws(() => dataService.resetLocalDemoData(), /缺少云开发环境/);
    wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: "develop" } });
    appDefinition.onLaunch.call(app);
    assert.equal(dataService.getModeInfo().mode, "local");

    app.globalData.mode = "cloud";
    const requestIds = [];
    console.error = () => {};
    wx.cloud = {
      async callFunction({ data }) {
        requestIds.push(data.payload.clientRequestId);
        if (requestIds.length === 1) throw new Error("simulated lost response");
        return { result: { success: true, data: {} } };
      },
    };
    const form = { furnaceCode: "F1", productCode: "A", weightKg: 5 };
    await assert.rejects(() => dataService.addOutputRecord(form), /连接失败/);
    await dataService.addOutputRecord(form);
    await dataService.addOutputRecord(form);
    assert.equal(requestIds[0], requestIds[1]);
    assert.notEqual(requestIds[1], requestIds[2]);

    app.globalData.env="test-local-only";
    const invoke=wx.cloud.callFunction;
    let saved;
    wx.cloud.callFunction=async ({data})=>{
      saved=structuredClone(data.payload);
      throw Error("response lost");
    };
    const offline=await dataService.addOutputRecord({...form,offlineOwner:"test-owner",bizDate:"2026-12-07"});
    assert(offline.queued);
    assert.equal(dataService.queued("test-owner").length,1);
    let replay;
    wx.cloud.callFunction=async({data})=>{
      if (data.action==="getAccess") return {result:{success:true,data:{userId:"test-owner",canWrite:true}}};
      replay=structuredClone(data.payload);
      return {result:{success:true,data:{}}};
    };
    await dataService.retry("test-owner");
    assert.deepEqual(saved,replay);
    assert.equal(dataService.queued("test-owner").length,0);
    wx.cloud.callFunction=invoke;
    app.globalData.env="";
    const local = require("../miniprogram/core/storage/localAdapter");
    const { exportAndShareCsv } = require("../miniprogram/utils/csvExport");
    const report = await local.getDailyReport("2026-12-07");
    const files = [];
    const shares = [];
    wx.env = { USER_DATA_PATH: "/demo" };
    wx.getFileSystemManager = () => ({
      writeFileSync: (filePath, content) => files.push({ filePath, content }),
    });
    wx.showActionSheet = ({ success }) => success({ tapIndex: 0 });
    wx.shareFileMessage = ({ filePath, fileName, success }) => {
      shares.push({ filePath, fileName });
      success();
    };
    await exportAndShareCsv(report);
    assert.equal(shares[0].fileName, "产量统计表_2026-12-07.csv");
    assert.equal(files[0].filePath, shares[0].filePath);
    assert(files[0].content.includes("日合计(kg)"));
    assert.equal(requestIds.length, 3, "导出时不应调用云函数");
    wx.showActionSheet = ({ success }) => success({ tapIndex: 1 });
    wx.setClipboardData = ({ fail }) => fail({});
    await assert.rejects(() => exportAndShareCsv(report), /无法复制 CSV/);
    console.log("[PASS] 发布版禁止本地回退，弱网重试沿用请求编号，CSV 本地生成并反馈剪贴板失败");
  } finally {
    global.wx = originalWx;
    console.error = originalConsole;
    registry.configureForCloud(false);
  }
}

async function verifySettingsNavigation() {
  const settings = createPage("../miniprogram/pages/settings/index");
  const getAccess = dataService.getAccess;
  const oldShowModal = wx.showModal;
  const { books } = require("../miniprogram/pages/book/books");
  try {
    const entries = () => settings.data.groups.flatMap(group => group.links.map(link => link.kind));
    dataService.getAccess = async () => ({ role: "admin", canManage: true });
    await settings.loadData();
    assert.equal(settings.data.tab, "production");
    assert.deepEqual(entries().sort(), Object.keys(books).sort());
    settings.onTabChange({ detail: { id: "system" } });
    assert.equal(settings.data.tab, "system");
    let modalContent = "";
    wx.showModal = ({ content, success }) => {
      modalContent = content;
      success({ confirm: false });
    };
    await settings.onRemoveMasterItem({ detail: { entity: "furnace", id: "f_2", label: "2号炉" } });
    assert(modalContent.includes("历史报表将保留") && modalContent.includes("重新添加同名窑炉可恢复"));
    for (const role of ["manager", "worker", ""]) {
      dataService.getAccess = async () => ({ role, canManage: false });
      await settings.loadData();
      assert(!entries().includes("employees"));
      assert.equal(entries().includes("costs"), role === "manager");
      assert.equal(entries().includes("audit"), role === "manager");
      assert.equal(entries().includes("workers"), role === "manager");
      assert.equal(entries().includes("handover"), !!role);
      if (!role) assert.deepEqual(entries(), []);
    }
  } finally {
    dataService.getAccess = getAccess;
    wx.showModal = oldShowModal;
  }
}

function verifyFurnaceCardGuard() {
  let definition;
  global.Component = (component) => { definition = component; };
  require("../miniprogram/components/furnace-card/index");
  const emitted = [];
  const card = {
    ...definition.methods,
    properties: { furnace: { furnaceCode: "F2", active: false, status: "stopped" } },
    triggerEvent: (name, detail) => emitted.push({ name, detail }),
  };
  card.onQuickRecord({ currentTarget: { dataset: { pluginId: "output" } } });
  card.onSwitchState();
  assert.equal(emitted.length, 0, "已移除历史窑炉的卡片组件不应派发录入或切态事件");
}

async function verifyAccountAuthAndSettingsPassword(app) {
  const session = require("../miniprogram/core/loginSession");
  const loginPage = createPage("../miniprogram/pages/login/index");
  const settings = createPage("../miniprogram/pages/settings/index");
  const originalWx = { ...wx };
  const originalConsole = console.error;
  const oldEnv = app.globalData.env;
  const oldMode = app.globalData.mode;
  try {
    let relaunchedUrl = "";
    wx.reLaunch = ({ url, success, complete }) => {
      relaunchedUrl = url;
      if (success) success();
      if (complete) complete();
    };
    wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: "develop" } });
    wx.getSystemInfoSync = () => ({ platform: "devtools" });
    wx.showToast = () => {};
    console.error = () => {};

    // 1. 本地演示三角色快捷填入与一步登录
    app.globalData.env = "";
    app.globalData.mode = "local";
    session.clear();
    loginPage.onLoad({});
    assert.equal(loginPage.data.preview, true);
    loginPage.selectDemoRole({ currentTarget: { dataset: { role: "manager" } } });
    assert.equal(Boolean(loginPage.data.username && loginPage.data.password), true);
    await loginPage.onLogin();
    assert.equal(relaunchedUrl, "/pages/dashboard/index");
    assert.equal(session.get()?.preview, true);
    session.clear();

    // 2. 云端一步登录持久化会话、断网恢复不丢令牌、鉴权失效自动清理
    app.globalData.env = "cloud-auth-test";
    app.globalData.mode = "cloud";
    session.clear("cloud-auth-test");
    const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    let accessOutcome = "ok";
    const seenTokens = [];
    wx.cloud = {
      async callFunction({ data }) {
        if (data.accessToken) seenTokens.push(`${data.action}:${data.accessToken}`);
        if (data.action === "accountLogin") {
          return {
            result: {
              success: true,
              data: {
                userId: "zhangsan",
                name: "张三",
                role: "worker",
                mustChangePassword: true,
                accessToken: "tok_initial_12345678901234567890",
                expiresAt,
              },
            },
          };
        }
        if (data.action === "getAccess") {
          if (accessOutcome === "network") throw new Error("network down");
          if (accessOutcome === "expired") {
            return { result: { success: false, code: "UNAUTHENTICATED", errMsg: "登录已失效" } };
          }
          return {
            result: {
              success: true,
              data: {
                userId: "zhangsan",
                name: "张三",
                role: "worker",
                mustChangePassword: true,
                canWrite: false,
                canManage: false,
                canManageBusiness: false,
              },
            },
          };
        }
        if (data.action === "changePassword") {
          return {
            result: {
              success: true,
              data: {
                userId: "zhangsan",
                name: "张三",
                role: "worker",
                mustChangePassword: false,
                accessToken: "tok_rotated_12345678901234567890",
                expiresAt,
              },
            },
          };
        }
        return { result: { success: true, data: {} } };
      },
    };

    const cloudLogin = createPage("../miniprogram/pages/login/index");
    cloudLogin.onLoad({});
    assert.equal(cloudLogin.data.preview, false);
    cloudLogin.inputUsername({ detail: { value: " ZhangSan " } });
    cloudLogin.inputPassword({ detail: { value: "InitPass123" } });
    await cloudLogin.onLogin();
    assert.equal(session.get("cloud-auth-test")?.accessToken, "tok_initial_12345678901234567890");
    assert.equal(Boolean(wx.getStorageSync(session.storageKey("cloud-auth-test"))), true);

    // 断网恢复：保留本机令牌并进入重试提示态
    accessOutcome = "network";
    const restoreNet = createPage("../miniprogram/pages/login/index");
    restoreNet.onLoad({});
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(restoreNet.data.restoreNetworkError, true);
    assert.equal(session.get("cloud-auth-test")?.accessToken, "tok_initial_12345678901234567890");

    // 3. 系统设置页自助改密表单校验与令牌无缝轮换
    accessOutcome = "ok";
    settings.setData({
      access: { userId: "zhangsan", name: "张三", role: "worker", mustChangePassword: true },
      hasAccountSession: true,
    });
    settings.togglePasswordForm();
    assert.equal(settings.data.changingPassword, true);
    settings.onPasswordInput({ currentTarget: { dataset: { field: "currentPassword" } }, detail: { value: "InitPass123" } });
    settings.onPasswordInput({ currentTarget: { dataset: { field: "newPassword" } }, detail: { value: "NewPass456" } });
    settings.onPasswordInput({ currentTarget: { dataset: { field: "confirmPassword" } }, detail: { value: "Mismatch" } });
    await settings.onSubmitPassword();
    assert.match(settings.data.passwordError, /不一致/);

    settings.onPasswordInput({ currentTarget: { dataset: { field: "confirmPassword" } }, detail: { value: "NewPass456" } });
    await settings.onSubmitPassword();
    assert.equal(settings.data.changingPassword, false);
    assert.equal(settings.data.access.mustChangePassword, false);
    assert.equal(session.get("cloud-auth-test")?.accessToken, "tok_rotated_12345678901234567890");
    assert(seenTokens.includes("changePassword:tok_initial_12345678901234567890"));

    // 服务端判定令牌失效时自动清理本机持久化会话
    accessOutcome = "expired";
    const restoreExpired = createPage("../miniprogram/pages/login/index");
    restoreExpired.onLoad({});
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(session.get("cloud-auth-test"), null);
    console.log("[PASS] 一步式账号登录、持久会话断网保留/失效清理与设置页自助改密轮换令牌");
  } finally {
    session.clear("cloud-auth-test");
    session.clear();
    app.globalData.env = oldEnv;
    app.globalData.mode = oldMode;
    global.wx = originalWx;
    console.error = originalConsole;
  }
}

async function verifyMiniProgramRuntime() {
  const app = getApp();
  await verifyPageConcurrency(app);
  await verifySettingsNavigation();
  await verifyAccountAuthAndSettingsPassword(app);
  verifyFurnaceCardGuard();
  verifyEnergyDraft();
  await verifyRuntimeAndExport(app);
}

module.exports = { verifyMiniProgramRuntime };
