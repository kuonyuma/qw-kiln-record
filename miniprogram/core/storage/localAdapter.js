const { COLLECTIONS } = require("../../shared/constants");
const { inferEast8BizDateAndShift, nowEast8Str, todayEast8BizDate } = require("../../shared/date");
const { buildDailyReport, buildRecordHints, displayRecord } = require("../../shared/reportCalc");
const { stateEvent, findRunAt, selectEnergyRecord, uniqueBy } = require("../../shared/recordData");
const {
  BusinessError,
  ensureFurnaceActive,
  buildSwitchPlan,
  prepareOutputCreation,
  prepareTempCreation,
  prepareEventCreation,
  prepareEnergyUpsert,
  validateDeleteTarget,
  prepareMasterMutation,
  verifyEnergyRevision,
} = require("../../shared/domainRules");
const { createSeedDatabase } = require("./seedData");
const registry = require("../pluginRegistry");

const session = require("../loginSession");

const PREVIEW_NAMES = {
  worker: "演示操作员",
  manager: "演示班组长",
  admin: "演示管理员",
};

function previewActor() {
  const active = session.get();
  if (!active?.preview) return DEMO_ACTOR;
  const role = active.role;
  const userId = active.userId || ("demo-" + role);
  return {
    ...DEMO_ACTOR,
    role,
    userId,
    name: active.name || PREVIEW_NAMES[role] || userId,
    canManage: role === "admin",
    canManageBusiness: role !== "worker",
    canWrite: role !== "worker",
  };
}

const STORAGE_KEY = "kiln_tracker_local_db_v1";
const DEMO_ACTOR = {
  demo: true,
  userId: "demo",
  name: "演示管理员",
  role: "admin",
  mustChangePassword: false,
  canManage: true,
  canManageBusiness: true,
  canWrite: true,
  writeGrant: null,
};

const COLLECTION_KEY_MAP = {
  [COLLECTIONS.OUTPUTS]: "outputs",
  [COLLECTIONS.TEMPERATURES]: "temperatures",
  [COLLECTIONS.EVENTS]: "events",
  [COLLECTIONS.ENERGIES]: "energies",
};

function loadDb() {
  let db = wx.getStorageSync(STORAGE_KEY);
  if (!db || !Array.isArray(db.furnaces)) {
    db = createSeedDatabase(todayEast8BizDate());
    wx.setStorageSync(STORAGE_KEY, db);
  }
  return db;
}

function saveDb(db) {
  wx.setStorageSync(STORAGE_KEY, db);
}

function genId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

function createLocalContext() {
  const nowMs = Date.now();
  const { bizDate, shift } = inferEast8BizDateAndShift(nowMs);
  return {
    bizDate,
    shift,
    nowStr: nowEast8Str(nowMs),
    nowMs,
    operatorId: previewActor().userId,
  };
}

const ops = require("../../shared/operations");
const C = COLLECTIONS;
const tables = { ...COLLECTION_KEY_MAP, [C.FURNACES]: "furnaces", [C.RUNS]: "runs" };

// 停用仅暂停新增/覆盖录入；历史记录的 correct/revoke 与 deleteRecord 仍保留审计纠错能力。
function ensureLocalEntryEnabled(pluginId) {
  if (registry.getOverride(pluginId) === false) {
    throw new BusinessError("该录入模块已停用，请刷新页面", "PLUGIN_DISABLED");
  }
}

function localStore(db) {
  const rows = (col) => db[tables[col] || col] || (db[tables[col] || col] = []);
  return {
    hashPassword: () => "demo-hash",
    range:(col,start,end)=>rows(col).filter(r=>r.bizDate>=start && r.bizDate<=end),
    master(col,code) {
      if (!rows(col).some(r=>r.code===code && r.active!==false)) throw new BusinessError("基础资料不可用");
    },
    get: (col, id) => rows(col).find((r) => r._id === id),
    list: (col, filter) => rows(col).filter((row) => Object.entries(filter).every(([k,v]) => row[k] === v)),
    put(col, id, data) {
      const row = this.get(col, id);
      if (row) return Object.assign(row, data);
      const created = { ...data, _id: id };
      rows(col).push(created);
      return created;
    },
    add(col, data) { return this.put(col, genId("entry"), data); },
  };
}

let workQueue = Promise.resolve();
function operate(payload) {
  const run = workQueue.then(async () => {
    const db = loadDb();
    const token = payload.clientRequestId && "operate:" + payload.clientRequestId;
    if (token && db.requestResults?.[token]) return db.requestResults[token];
    const ctx = createLocalContext();
    const store = localStore(db);
    const row = await ops.execute(store, payload, previewActor(), ctx);
    store.add(C.AUDIT, ops.auditEntry(ctx, payload.op, row._id, ctx.before, row, payload.reason));
    if (token) db.requestResults = { ...db.requestResults, [token]: row };
    saveDb(db);
    return row;
  });
  workQueue = run.catch(() => {});
  return run;
}

function mutate(action, payload, apply) {
  if (!previewActor().canWrite) throw new BusinessError("当前账号只有查看权限", "FORBIDDEN");
  const db = loadDb();
  const key = payload.clientRequestId && `${action}:${payload.clientRequestId}`;
  if (key && db.requestResults?.[key]) return db.requestResults[key];
  const ctx = createLocalContext();
  const result = apply(db, ctx);
  localStore(db).add(C.AUDIT, ops.auditEntry(ctx, action, result._id || result.id || payload.furnaceCode, ctx.before, result, payload.reason));
  if (key) {
    db.requestResults = db.requestResults || {};
    db.requestResults[key] = result;
  }
  saveDb(db);
  return result;
}

function findLocalFurnace(db, code) {
  if (typeof code !== "string" || !code) return null;
  const furnace = uniqueBy(db.furnaces, "code").find((f) => f.code === code) || null;
  if (furnace) ensureFurnaceActive(furnace);
  return furnace;
}

function applySwitchInMemory(db, payload = {}, ctx = createLocalContext()) {
  const furnace = findLocalFurnace(db, payload.furnaceCode);
  const plan = buildSwitchPlan(furnace, payload, ctx);
  ctx.before = { ...furnace };

  if (plan.finishRunPatch) {
    const oldRun = db.runs.find((r) => r._id === plan.finishRunPatch.runId);
    if (oldRun) Object.assign(oldRun, plan.finishRunPatch.patch);
  }

  let runId = "";
  if (plan.newRunDoc) {
    runId = genId("run");
    db.runs.push({ _id: runId, ...plan.newRunDoc });
  }

  Object.assign(furnace, plan.buildFurnacePatch(runId));
  db.events.push({ _id: genId("evt"), ...plan.buildEventDoc(runId) });

  return plan.buildResult(runId);
}

function addFurnaceRecord(db, ctx, prepare, payload, list, field, idPrefix) {
  const furnace = findLocalFurnace(db, payload.furnaceCode);
  const doc = { _id: genId(idPrefix), ...prepare(furnace, payload, ctx) };
  if (!doc.runId) {
    const run = findRunAt(db.runs, furnace, doc.bizDate, doc[field], doc.productCode);
    if (run) {
      doc.runId = run._id;
      doc.productCode = run.productCode;
    }
  }
  db[list].push(doc);
  return doc;
}

/**
 * 本地演示存储驱动（与云函数共享全部业务规则与软删除语义）
 */
module.exports = {
  name: "local",
  operate,
  queryBook: (payload) => ops.query(localStore(loadDb()), payload, previewActor(), createLocalContext()),

  resetDemoData() {
    const db = createSeedDatabase(todayEast8BizDate());
    saveDb(db);
    return db;
  },

  async initCloudCollections() {
    throw new Error("请先在 miniprogram/app.js 填入云开发环境 ID（env）");
  },

  async getAccess() {
    return previewActor();
  },

  async changePassword() {
    throw new BusinessError("本地演示账号使用固定演示密码，无需修改");
  },

  async getMasterData() {
    const db = loadDb();
    return {
      furnaces: uniqueBy(db.furnaces, "code")
        .filter((f) => f.active !== false)
        .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0)),
      products: uniqueBy(db.products, "code")
        .filter((p) => p.active !== false)
        .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0)),
      staff: uniqueBy(db.staff, "name").filter((s) => s.active !== false),
    };
  },

  async getDailyReport(bizDate, dashboard = false) {
    const db = loadDb();
    const currentBizDate = todayEast8BizDate();
    const targetDate = bizDate || currentBizDate;
    const report = buildDailyReport({
      bizDate: targetDate,
      currentBizDate,
      actor: previewActor(),
      furnaces: db.furnaces,
      outputs: db.outputs.filter((r) => r.bizDate === targetDate),
      temperatures: db.temperatures.filter((t) => t.bizDate === targetDate),
      events: db.events.filter((e) => e.bizDate === targetDate),
      energies: db.energies.filter((e) => e.bizDate === targetDate),
      runs: db.runs,
      runOutputs: db.outputs,
    });

    if (dashboard) {
      const history = db.temperatures.filter((row) => !row.deleted && row.bizDate < targetDate)
        .map((row) => displayRecord(row, "measuredAt", previewActor()))
        .sort((a, b) => (b.measuredAt || "").localeCompare(a.measuredAt || "") ||
          (b.createdAtMs || 0) - (a.createdAtMs || 0) ||
          (b._id || "").localeCompare(a._id || ""));
      for (const row of report.furnaceReports) {
        if (!row.latestTemp) row.latestTemp = history.find((t) => t.furnaceCode === row.furnaceCode) || null;
      }
    }

    return report;
  },

  async getDashboard(bizDate) {
    const report = await this.getDailyReport(bizDate, true);
    const { products } = await this.getMasterData();
    return { report, products, canWrite: previewActor().canWrite };
  },

  async getRecordHints(bizDate) {
    const db = loadDb();
    const target = bizDate || todayEast8BizDate();
    return buildRecordHints({
      outputs: db.outputs.filter((row) => row.bizDate === target),
      energies: db.energies.filter((row) => row.bizDate === target),
      actor: previewActor(),
    });
  },

  async getRecordContext(bizDate) {
    const [master, hints] = await Promise.all([this.getMasterData(), this.getRecordHints(bizDate)]);
    const actor = previewActor();
    return { ...master, hints, canWrite: actor.canWrite, writeGrant: null, userId: actor.userId };
  },

  async addOutputRecord(payload = {}) {
    return mutate("addOutputRecord", payload, (db, ctx) => {
      const furnace = findLocalFurnace(db, payload.furnaceCode);
      const plan = prepareOutputCreation(furnace, payload, ctx);
      let runId = plan.initialRunId;
      if (plan.backfill) {
        const run = findRunAt(db.runs, furnace, plan.bizDate, plan.recordedAt, plan.productCode);
        runId = run ? run._id : "";
      } else if (plan.needsAutoSwitch) {
        runId = applySwitchInMemory(db, plan.autoSwitchPayload, ctx).runId;
      }
      const doc = { _id: genId("out"), ...plan.buildDoc(runId) };
      db.outputs.push(doc);
      return doc;
    });
  },

  async addTempRecord(payload = {}) {
    return mutate("addTempRecord", payload, (db, ctx) => {
      ensureLocalEntryEnabled("temp");
      return addFurnaceRecord(db, ctx, prepareTempCreation, payload, "temperatures", "measuredAt", "tmp");
    });
  },

  async addProcessEvent(payload = {}) {
    return mutate("addProcessEvent", payload, (db, ctx) => {
      ensureLocalEntryEnabled("event");
      return addFurnaceRecord(db, ctx, prepareEventCreation, payload, "events", "eventTime", "evt");
    });
  },

  async switchFurnaceState(payload = {}) {
    return mutate("switchFurnaceState", payload, (db, ctx) => applySwitchInMemory(db, payload, ctx));
  },

  async saveEnergyRecord(payload = {}) {
    return mutate("saveEnergyRecord", payload, (db, ctx) => {
      ensureLocalEntryEnabled("energy");
      const { bizDate, shift, data } = prepareEnergyUpsert(payload, ctx);
      const existing = selectEnergyRecord(db.energies.filter((row) => row.bizDate === bizDate && row.shift === shift));
      ctx.before = existing && { ...existing };
      verifyEnergyRevision(existing, payload.expectedEnergyRevision);
      const patch = { ...data, deleted: false, revision: (existing?.revision || 0) + 1 };
      if (existing) return Object.assign(existing, patch);
      const doc = { _id: `${bizDate}_${shift}`, ...patch, createdAt: ctx.nowStr };
      db.energies.push(doc);
      return doc;
    });
  },

  async deleteRecord(collection, id, clientRequestId) {
    validateDeleteTarget(collection, id);
    return mutate("deleteRecord", { clientRequestId }, (db, ctx) => {
      const row = db[COLLECTION_KEY_MAP[collection]].find((item) => item._id === id);
      if (!row) throw new BusinessError("未找到该记录");
      ctx.before = { ...row };
      if (stateEvent(row)) throw new BusinessError("炉况变更不可单独撤销");
      if (!row.deleted) {
        const patch = { deleted: true, deletedAt: ctx.nowStr, revision: (row.revision || 0) + 1 };
        if (collection === COLLECTIONS.ENERGIES) {
          patch.updatedAt = ctx.nowStr;
          patch.updatedAtMs = ctx.nowMs;
        }
        Object.assign(row, patch);
      }
      return { deleted: true, id };
    });
  },

  async manageMasterData(payload = {}) {
    if (!previewActor().canManage) throw new BusinessError("此操作仅限管理员", "FORBIDDEN");
    if (!previewActor().canManage) throw new BusinessError("此操作仅限管理员", "FORBIDDEN");
    const tableMap = {
      product: { key: "products", prefix: "prod" },
      staff: { key: "staff", prefix: "staff" },
      furnace: { key: "furnaces", prefix: "f" },
    };
    return mutate("manageMasterData", payload, (db, ctx) => {
      const target = tableMap[payload.entity];
      if (!target) throw new BusinessError("不支持的配置操作");
      const plan = prepareMasterMutation(payload, {
        nowStr: ctx.nowStr,
        existingProducts: uniqueBy(db.products, "code"),
        existingStaff: uniqueBy(db.staff, "name"),
        existingFurnaces: uniqueBy(db.furnaces, "code"),
      });
      const list = db[target.key];
      if (plan.kind === "reactivate" || plan.kind === "softRemove") {
        const hit = list.find((it) => it._id === plan.targetId);
        if (!hit) {
          throw new BusinessError(payload.entity === "furnace" ? "未找到对应窑炉" : "未找到对应配置项");
        }
        ctx.before = { ...hit };
        Object.assign(hit, plan.patch);
        ctx.auditResult = { ...hit };
        return plan.result;
      }
      const _id = genId(target.prefix);
      list.push({ _id, ...plan.doc });
      return plan.buildResult(_id);
    });
  },
};
