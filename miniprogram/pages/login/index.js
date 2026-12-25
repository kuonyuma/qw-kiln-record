const accountService = require("../../core/accountService");
const dataService = require("../../core/dataService");
const { getPanel, identities } = require("../../core/workbenches");

Page({
  data: {
    identities,
    mode: "blocked",
    canPreview: false,
    preview: false,
    demoRole: "",
    restoring: false,
    restoreNetworkError: false,
    focusField: "",
    username: "",
    password: "",
    passwordVisible: false,
    error: "",
    submitting: false,
  },

  onLoad(options = {}) {
    const { mode, label } = dataService.getModeInfo();
    const canPreview = accountService.canPreview();
    const preview = canPreview && (mode === "local" || options.preview === "1");
    this.setData({
      mode,
      canPreview,
      preview,
      demoRole: "",
      error: mode === "blocked" ? label : options.retry === "1" ? "登录状态已失效，请重新登录" : "",
    });
    if (!preview && mode === "cloud" && options.retry !== "1" && accountService.hasSavedSession()) {
      void this.restoreSavedSession();
    }
  },

  onHide() {
    this._attempt = null;
    this.setData({ password: "", passwordVisible: false, submitting: false, restoring: false, focusField: "" });
  },

  onUnload() {
    this._attempt = null;
  },

  enterWorkbench(url) {
    return new Promise((resolve, reject) => wx.reLaunch({
      url,
      success: resolve,
      fail: () => reject(new Error("暂时无法打开工作台，请重试")),
    }));
  },

  async restoreSavedSession() {
    if (this.data.submitting || this.data.restoring) return;
    const attempt = {};
    this._attempt = attempt;
    this.setData({ restoring: true, restoreNetworkError: false, error: "" });
    try {
      const access = await accountService.restoreSession(() => this._attempt === attempt);
      if (this._attempt !== attempt || !access?.role) return;
      const panel = getPanel(access.role);
      await this.enterWorkbench(panel ? panel.url : "/pages/dashboard/index");
    } catch (error) {
      if (this._attempt === attempt) {
        this.setData({
          restoreNetworkError: error?.code === "NETWORK",
          error: error?.message || "登录已失效，请重新登录",
        });
      }
    } finally {
      if (this._attempt === attempt) {
        this._attempt = null;
        this.setData({ restoring: false });
      }
    }
  },

  dismissRestore() {
    if (this.data.restoring || this.data.submitting) return;
    this.setData({ restoreNetworkError: false, error: "" });
  },

  togglePreview() {
    if (!this.data.canPreview || this.data.submitting || this.data.restoring) return;
    const preview = !this.data.preview;
    const { mode, label } = dataService.getModeInfo();
    this.setData({
      preview,
      demoRole: "",
      restoreNetworkError: false,
      focusField: "",
      username: "",
      password: "",
      passwordVisible: false,
      error: !preview && mode === "blocked" ? label : "",
    });
  },

  selectDemoRole(event) {
    const role = event?.currentTarget?.dataset?.role || "";
    if (!this.data.preview || this.data.submitting || !getPanel(role)) return;
    const demo = accountService.demoExample(role);
    this.setData({
      demoRole: role,
      username: demo.username,
      password: demo.password,
      error: "",
    });
  },

  inputUsername(event) {
    this.setData({ username: event.detail.value, demoRole: "" });
  },

  inputPassword(event) {
    this.setData({ password: event.detail.value });
  },

  onFieldFocus(event) {
    this.setData({ focusField: event?.currentTarget?.dataset?.field || "" });
  },

  onFieldBlur(event) {
    const field = event?.currentTarget?.dataset?.field || "";
    if (field && this.data.focusField === field) {
      this.setData({ focusField: "" });
    }
  },

  togglePassword() {
    this.setData({ passwordVisible: !this.data.passwordVisible });
  },

  async onLogin() {
    if (this.data.submitting || this.data.restoring || (!this.data.preview && this.data.mode !== "cloud")) return;
    const username = this.data.username.trim();
    const { password, preview } = this.data;
    if (!username || !password) {
      this.setData({ error: "请输入员工账号和密码" });
      return;
    }
    const attempt = {};
    this._attempt = attempt;
    this.setData({ submitting: true, error: "", focusField: "" });
    try {
      const result = await accountService.login({ username, password }, preview, () => this._attempt === attempt);
      if (this._attempt !== attempt || !result?.role) return;
      const panel = getPanel(result.role);
      await this.enterWorkbench(panel ? panel.url : "/pages/dashboard/index");
    } catch (error) {
      if (this._attempt === attempt) {
        this.setData({ error: error.message || "登录失败，请重试" });
      }
    } finally {
      if (this._attempt === attempt) {
        this._attempt = null;
        this.setData({ password: "", passwordVisible: false, submitting: false });
      }
    }
  },
});
