const dataService = require("../../core/dataService");
const { consumeRecordIntent } = require("../../core/navigationIntent");
const { registry } = require("../../plugins/index");
const { SHIFTS } = require("../../shared/constants");
const { inferEast8BizDateAndShift, nowEast8Str } = require("../../shared/date");
const ui = require("../../utils/ui");

const EMPTY_HINTS = { recentOutputs: [], recentOutputSum: 0, currentShiftGas: "", energyRevision: null };

function formatGrantUntil(ms) {
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

Page({
  data: {
    pending: [],
    pluginTabs: [],
    activePluginId: "output",
    activePlugin: {},
    formResetToken: 0,
    timeResetToken: 0,
    defaultTime: "",
    defaultTempTime: "",
    hintsReady: false,
    canWrite: false,
    submitting: false,
    accessMessage: "",

    bizDate: "",
    shift: "day",
    leaderName: SHIFTS[0].defaultLeader,
    shifts: SHIFTS,

    furnaces: [],
    products: [],
    staff: [],

    furnaceCode: "",
    selectedFurnaceName: "",
    currentFurnaceProduct: "",
    productCode: "",

    ...EMPTY_HINTS,
  },

  onLoad() {
    this.syncClock();
  },

  showPending() {
    const pending=this.owner ? dataService.queued(this.owner).map(({action,body,conflict})=>({
      id:body.clientRequestId,conflict,title:[body.bizDate,body.timeStr,body.furnaceCode,body.productCode,
        ({addOutputRecord:"称重",addTempRecord:"测温",addProcessEvent:"工艺",saveEnergyRecord:"燃气"})[action]].filter(Boolean).join(" "),
      detail:[body.shift,body.weightKg,body.actualTemp,body.furnaceTemp,body.avgFurnaceTemp,body.gasM3,
        body.meterStart,body.meterEnd,body.eventType,body.detail,body.note].filter(x=>x!=null && x!=="").join(" "),
    })) : [];
    this.setData({pending});
  },
  retry() {
    return ui.withSubmission(this,async()=>{
      try {
        await dataService.retry(this.owner);
        await this.loadContext();
        this.showPending();
        ui.toast(this.data.pending.length ? "仍有待处理记录" : "同步完成");
      } catch(e) { this.showPending(); ui.toast(e.message); }
    });
  },
  async discard(e) {
    if (this._submitting || !await ui.confirm("移除待同步记录","确认已核对云端或另行补录？移除后本机无法恢复。")) return;
    dataService.discard(this.owner,e.currentTarget.dataset.id);
    this.showPending();
  },
  async onShow() {
    this.syncClock();
    this.syncPlugins();
    const intent = consumeRecordIntent();
    if (intent) {
      const patch = {};
      if (intent.bizDate) {
        const returningToToday = this._historyPinned && intent.bizDate === this._clock.bizDate;
        this._historyPinned = intent.bizDate !== this._clock.bizDate;
        patch.bizDate = intent.bizDate;
        if (returningToToday) {
          patch.shift = this._clock.shift;
          patch.leaderName = this.leaderForShift(patch.shift);
        }
      }
      if (intent.furnaceCode) patch.furnaceCode = intent.furnaceCode;
      const targetPluginId = intent.pluginId;
      if (targetPluginId && registry.isEnabled(targetPluginId)) {
        patch.activePluginId = targetPluginId;
        patch.activePlugin = registry.get(targetPluginId);
      }
      this._productEdited = false;
      this._hints = null;
      this.setData({ ...patch, productCode: "", timeResetToken: this.data.timeResetToken + 1 });
      this.updateFormTimes();
      this.applyHints();
    }
    await this.loadContext();
  },

  leaderForShift(code, staff = this.data.staff) {
    return staff.find((person) => person.defaultShift === code)?.name ||
      SHIFTS.find((shift) => shift.code === code)?.defaultLeader || "";
  },

  syncClock() {
    const previous = this._clock;
    this._clock = inferEast8BizDateAndShift();
    const changed = !previous || previous.bizDate !== this._clock.bizDate || previous.shift !== this._clock.shift;
    if (changed && !this._historyPinned) {
      const { bizDate, shift } = this._clock;
      this._productEdited = false;
      this._hints = null;
      this.setData({
        bizDate, shift, leaderName: this.leaderForShift(shift),
        ...EMPTY_HINTS, hintsReady: false,
        timeResetToken: this.data.timeResetToken + 1,
      });
    }
    this.updateFormTimes();
    return changed && !this._historyPinned;
  },

  updateFormTimes() {
    const currentDate = this.data.bizDate === this._clock.bizDate;
    const timeNow = nowEast8Str().slice(11, 16);
    const shift = SHIFTS.find((item) => item.code === this.data.shift);
    this.setData({
      defaultTime: currentDate && this.data.shift === this._clock.shift ? timeNow : shift.timeRange.slice(0, 5),
      defaultTempTime: currentDate ? timeNow : "08:00",
    });
  },

  syncPlugins() {
    const enabled = registry.listEnabled();
    const tabs = enabled.map((p) => ({ id: p.id, title: p.shortTitle || p.title }));
    let activeId = this.data.activePluginId;
    if (!enabled.some((p) => p.id === activeId)) {
      activeId = (enabled[0] && enabled[0].id) || "output";
    }
    this.setData({
      pluginTabs: tabs,
      activePluginId: activeId,
      activePlugin: registry.get(activeId) || {},
    });
  },

  async loadContext() {
    const seq = this._loadSeq = (this._loadSeq || 0) + 1;
    const bizDate = this.data.bizDate;
    try {
      const master = await dataService.getRecordContext(bizDate);
      if (seq !== this._loadSeq || bizDate !== this.data.bizDate) return;
      this.owner = master.userId || "";
      this.showPending();
      registry.applyCloudOverrides(master.pluginOverrides);
      this.syncPlugins();
      const furnaces = master.furnaces || [];
      let code = this.data.furnaceCode;
      if (!code || !furnaces.some((f) => f.code === code)) {
        code = ((furnaces.find((f) => f.status === "running") || furnaces[0]) || {}).code || "";
      }
      const furnace = furnaces.find((f) => f.code === code);
      const currentProduct = this.productFor(furnace);
      const staff = master.staff || [];
      const initializeLeader = !this._hasMaster;
      this._hasMaster = true;
      this._hints = master.hints;

      const grant = master.writeGrant || null;
      const grantUntil = grant && grant.untilMs != null ? formatGrantUntil(grant.untilMs) : "";
      this.setData({
        furnaces,
        products: master.products || [],
        staff,
        leaderName: initializeLeader ? this.leaderForShift(this.data.shift, staff) : this.data.leaderName,
        furnaceCode: code,
        selectedFurnaceName: (furnace && furnace.name) || "",
        currentFurnaceProduct: currentProduct,
        productCode: this._productEdited && code === this.data.furnaceCode ? this.data.productCode : currentProduct,
        canWrite: master.canWrite,
        accessMessage: master.canWrite
          ? (grantUntil ? "临时写入授权有效期至 " + grantUntil : "")
          : "当前账号只有查看权限，如需录入请联系管理者授权写入",
      });
      this.applyHints();
    } catch (err) {
      if (seq !== this._loadSeq || bizDate !== this.data.bizDate) return;
      if (err.code === "ACCESS_PENDING" || dataService.getModeInfo().mode === "blocked") {
        this.owner="";
        this.setData({ accessMessage: err.message, canWrite: false, pending: [] });
      }
      ui.toast(err.message || "加载基础配置失败");
    }
  },

  async loadDailyHints() {
    if (!this._hasMaster) return this.loadContext();
    const seq = this._loadSeq = (this._loadSeq || 0) + 1;
    const bizDate = this.data.bizDate;
    try {
      const hints = await dataService.getRecordHints(bizDate);
      if (seq !== this._loadSeq || bizDate !== this.data.bizDate) return;
      this._hints = hints;
      this.applyHints();
    } catch (error) {
      if (seq === this._loadSeq) ui.toast(error.message || "加载当日记录失败");
    }
  },

  applyHints() {
    const patch = { ...EMPTY_HINTS, hintsReady: !!this._hints };
    if (this._hints) {
      const ctx = { furnaceCode: this.data.furnaceCode, shift: this.data.shift };
      for (const plugin of registry.listEnabled()) {
        if (plugin.extractRecordHints) Object.assign(patch, plugin.extractRecordHints(this._hints, ctx));
      }
    }
    this.setData(patch);
  },

  productFor(furnace) {
    return this.data.bizDate === this._clock.bizDate ? furnace?.currentProduct || "" : "";
  },

  onPluginTabChange(e) {
    if (this._submitting) return;
    const id = e.detail.id;
    this.setData({ activePluginId: id, activePlugin: registry.get(id) || {} });
  },

  onBizDateChange(e) {
    if (this._submitting) return;
    this._clock = inferEast8BizDateAndShift();
    this._historyPinned = e.detail.value !== this._clock.bizDate;
    this._productEdited = false;
    this._hints = null;
    this.setData({ bizDate: e.detail.value, timeResetToken: this.data.timeResetToken + 1 });
    if (!this._historyPinned) {
      this.setData({ shift: this._clock.shift, leaderName: this.leaderForShift(this._clock.shift) });
    }
    const product = this.productFor(this.data.furnaces.find((f) => f.code === this.data.furnaceCode));
    this.setData({ currentFurnaceProduct: product, productCode: product });
    this.updateFormTimes();
    this.applyHints();
    return this.loadDailyHints();
  },

  onShiftChange(e) {
    const code = e.currentTarget.dataset.code;
    if (this._submitting || code === this.data.shift) return;
    this.setData({
      shift: code,
      leaderName: this.leaderForShift(code),
      timeResetToken: this.data.timeResetToken + 1,
    });
    this.updateFormTimes();
    this.applyHints();
  },

  onLeaderChange(e) {
    if (this._submitting) return;
    this.setData({ leaderName: e.detail.value });
  },

  onFurnaceChange(e) {
    const code = e.detail.value;
    if (this._submitting || code === this.data.furnaceCode) return;
    const furnace = this.data.furnaces.find((f) => f.code === code);
    const currentProduct = this.productFor(furnace);
    this._productEdited = false;
    this.setData({
      furnaceCode: code,
      selectedFurnaceName: furnace?.name || "",
      currentFurnaceProduct: currentProduct,
      productCode: currentProduct,
    });
    this.applyHints();
  },

  onProductChange(e) {
    if (this._submitting) return;
    this._productEdited = true;
    this.setData({ productCode: e.detail.value });
  },

  onProductInput(e) {
    if (this._submitting) return;
    this._productEdited = true;
    this.setData({ productCode: e.detail.value });
  },

  async onPluginSubmit(e) {
    const { pluginId, payload } = e.detail;
    const plugin = registry.get(pluginId);
    if (this._submitting || !this.data.canWrite || !this.data.hintsReady ||
        !plugin?.enabled || typeof plugin.submit !== "function") return;
    if (this.syncClock()) {
      await this.loadContext();
      ui.toast("已切换到当前班次，请核对后保存");
      return;
    }

    if (plugin.needsFurnace && !this.data.furnaceCode) {
      ui.toast("请选择窑炉");
      return;
    }
    if (plugin.needsProduct && plugin.productRequired && !this.data.productCode.trim()) {
      ui.toast("请选择或输入产品型号");
      return;
    }

    const furnace = this.data.furnaces.find((row) => row.code === this.data.furnaceCode);
    const fullPayload = {
      ...payload,
      bizDate: this.data.bizDate,
      ...(plugin.needsShift ? { shift: this.data.shift } : {}),
      ...(plugin.needsLeader ? { leaderName: this.data.leaderName } : {}),
      ...(plugin.needsFurnace ? { furnaceCode: this.data.furnaceCode } : {}),
      ...(plugin.needsProduct ? { productCode: this.data.productCode.trim() } : {}),
    };
    const manualTime = this._historyPinned || (plugin.needsShift && this.data.shift !== this._clock.shift);
    if (manualTime && !fullPayload.timeStr && plugin.needsFurnace) {
      fullPayload.timeStr = plugin.needsShift ? this.data.defaultTime : this.data.defaultTempTime;
    }
    if (!manualTime && !fullPayload.timeStr) fullPayload.expectedClockShift = this._clock.shift;
    if (this.owner) {
      fullPayload.offlineOwner=this.owner;
      if (plugin.needsFurnace && !fullPayload.timeStr) fullPayload.timeStr=nowEast8Str().slice(11);
    }
    if (plugin.needsFurnace) fullPayload.expectedStateVersion = furnace?.stateVersion || 0;

    return ui.withSubmission(this, async () => {
      try {
        const result = await ui.withLoading("正在保存...", () => plugin.submit(fullPayload));
        if (result?.queued) {
          this.showPending();
          this.setData({formResetToken:this.data.formResetToken+1});
          ui.toast("已存本机，联网后请同步");
          return;
        }
        if (pluginId === "output" && result?.runId === "") ui.toast("已计入日报，未匹配到批次");
        else ui.success("已保存");
        this._productEdited = false;
        this.setData({ formResetToken: this.data.formResetToken + 1 });
        await this.loadContext();
      } catch (err) {
        if (err.code === "STALE_SHIFT") this.syncClock();
        if (["STALE_FURNACE", "FURNACE_INACTIVE", "STALE_ENERGY", "STALE_SHIFT", "PLUGIN_DISABLED"].includes(err.code)) {
          await this.loadContext();
          if (err.code === "STALE_ENERGY") this.setData({ formResetToken: this.data.formResetToken + 1 });
        }
        ui.toast(err.message || "保存失败");
      }
    });
  },

  async onDeleteRecord(e) {
    const { pluginId, id } = e.detail;
    const plugin = registry.get(pluginId);
    if (!plugin?.collection || !this.data.canWrite || !this.data.hintsReady) return;

    return ui.withSubmission(this, async () => {
      const ok = await ui.confirm("撤销产量", "这笔产量将从统计移除。如它曾触发开炉或转料，请到看板核对炉况。");
      if (!ok) return;
      try {
        await dataService.deleteRecord(plugin.collection, id);
        ui.success("已撤销");
        await this.loadDailyHints();
      } catch (err) {
        ui.toast(err.message || "撤销失败");
      }
    });
  },
});
