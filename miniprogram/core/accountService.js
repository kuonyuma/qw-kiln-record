const cloudAdapter = require("./storage/cloudAdapter");
const session = require("./loginSession");
const { registry } = require("../plugins/index");
const { getPanel } = require("./workbenches");
const { normalizeUsername } = require("../shared/constants");

// 测试凭据仅用于微信开发者工具里的本地数据模式。
const demoPassword = "kiln-demo-123";
const demoAccounts = new Map([
  ["demo-operator", { role: "worker", name: "演示操作员" }],
  ["demo-worker", { role: "worker", name: "演示操作员" }],
  ["demo-leader", { role: "manager", name: "演示班组长" }],
  ["demo-manager", { role: "manager", name: "演示班组长" }],
  ["demo-admin", { role: "admin", name: "演示管理员" }],
]);

const demoRoleUsers = {
  worker: "demo-operator",
  manager: "demo-leader",
  admin: "demo-admin",
};

function canPreview() {
  const wxAccount = wx.getAccountInfoSync?.();
  return wxAccount?.miniProgram?.envVersion === "develop" &&
    wx.getSystemInfoSync?.().platform === "devtools";
}

function demoExample(role = "admin") {
  const username = demoRoleUsers[role] || demoRoleUsers.admin;
  return { username, password: demoPassword };
}

function hasSavedSession() {
  const saved = session.get();
  return Boolean(saved && !saved.preview && saved.accessToken);
}

async function login(input = {}, preview = false, isActive = () => true) {
  const username = normalizeUsername(input.username);
  const password = typeof input.password === "string" ? input.password : "";
  if (!username || !password) {
    throw new Error("请输入员工账号和密码");
  }

  if (preview) {
    if (!canPreview()) throw new Error("本地角色演示仅在开发者工具中可用");
    const demo = demoAccounts.get(username);
    if (!demo || password !== demoPassword) throw new Error("演示账号或密码不正确");
    const appData = getApp().globalData;
    const active = session.get();
    const previousMode = active?.preview ? active.previousMode : appData.mode;
    const record = {
      userId: username,
      name: demo.name,
      role: demo.role,
      preview: true,
      previousMode,
      expiresAt: Infinity,
    };
    session.save(record);
    appData.mode = "local";
    registry.configureForCloud(false);
    return record;
  }

  const result = await cloudAdapter.login({ username, password });
  if (!isActive()) {
    if (result?.accessToken) await cloudAdapter.logout(result.accessToken).catch(() => {});
    return null;
  }
  if (!getPanel(result?.role) || !result.accessToken ||
      !Number.isFinite(result.expiresAt) || result.expiresAt <= Date.now()) {
    if (result?.accessToken) await cloudAdapter.logout(result.accessToken).catch(() => {});
    throw new Error("登录响应无效，请重新登录");
  }
  session.save(result, getApp()?.globalData?.env);
  return result;
}

async function restoreSession(isActive = () => true) {
  const appData = getApp()?.globalData || {};
  if (appData.mode !== "cloud") return null;
  const saved = session.get(appData.env);
  if (!saved || saved.preview || !saved.accessToken) return null;

  const access = await cloudAdapter.getAccess();
  if (!isActive()) return null;
  if (!access?.role || !getPanel(access.role)) {
    session.clear(appData.env);
    throw new Error("账号权限已变更，请重新登录");
  }
  session.save({
    ...saved,
    userId: access.userId || saved.userId,
    name: access.name || saved.name,
    role: access.role,
    mustChangePassword: Boolean(access.mustChangePassword),
  }, appData.env);
  return access;
}

async function changePassword({ currentPassword, newPassword }) {
  const active = session.get();
  if (active?.preview || getApp()?.globalData?.mode === "local") {
    throw new Error("本地演示账号使用固定演示密码，无需修改");
  }
  const updated = await cloudAdapter.changePassword({ currentPassword, newPassword });
  if (updated?.accessToken) {
    session.save(updated, getApp()?.globalData?.env);
  }
  return updated;
}

async function logout() {
  const env = getApp()?.globalData?.env;
  const active = session.get(env);
  session.clear(env);
  if (active?.preview) {
    getApp().globalData.mode = active.previousMode;
    registry.configureForCloud(active.previousMode !== "local");
  }
  if (active?.accessToken) await cloudAdapter.logout(active.accessToken);
}

module.exports = {
  login,
  restoreSession,
  hasSavedSession,
  changePassword,
  logout,
  canPreview,
  demoExample,
};
