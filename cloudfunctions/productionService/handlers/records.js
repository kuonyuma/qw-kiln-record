const { COLLECTIONS, isBusinessManager } = require("../shared/constants");
const {
  BusinessError,
  prepareOutputCreation,
  prepareTempCreation,
  prepareEventCreation,
  prepareEnergyUpsert,
  validateDeleteTarget,
  verifyEnergyRevision,
} = require("../shared/domainRules");
const { stateEvent, findRunAt, selectEnergyRecord } = require("../shared/recordData");
const { fetchAll, readDoc } = require("../lib/db");
const { runMutation } = require("../lib/mutation");
const { fetchRunsForDate } = require("../lib/productionRuns");
const { applySwitch, findFurnace, readCurrentRun } = require("./furnace");

async function ensurePluginEnabled(transaction, pluginId) {
  const settings = await readDoc(transaction, COLLECTIONS.SETTINGS, "plugins");
  if (settings?.overrides?.[pluginId] === false) {
    throw new BusinessError("该录入模块已停用，请刷新页面", "PLUGIN_DISABLED");
  }
}

async function insert(transaction, collection, doc) {
  const { _id } = await transaction.collection(collection).add({ data: doc });
  return { _id, ...doc };
}

async function historicalRun(transaction, furnace, bizDate, time, productCode) {
  const runs = await fetchRunsForDate(bizDate, furnace.code);
  const candidate = findRunAt(runs, furnace, bizDate, time, productCode);
  if (!candidate) return null;
  // 事务外条件查询仅定位候选批次，必须在事务快照内按主键复核。
  const txRun = await readDoc(transaction, COLLECTIONS.RUNS, candidate._id);
  return txRun ? findRunAt([txRun], furnace, bizDate, time, productCode) : null;
}

async function addOutputRecord(payload, actor) {
  const initial = await findFurnace(payload.furnaceCode);
  return runMutation("addOutputRecord", payload, actor, async (transaction, ctx) => {
    const furnace = await readDoc(transaction, COLLECTIONS.FURNACES, initial._id);
    const plan = prepareOutputCreation(furnace, payload, ctx);

    let runId = plan.initialRunId;
    if (plan.backfill) {
      const run = await historicalRun(transaction, furnace, plan.bizDate, plan.recordedAt, plan.productCode);
      runId = run ? run._id : "";
    } else if (plan.needsAutoSwitch) {
      const result = await applySwitch(transaction, furnace, plan.autoSwitchPayload, ctx);
      runId = result.runId;
    } else {
      await readCurrentRun(transaction, furnace);
    }
    return insert(transaction, COLLECTIONS.OUTPUTS, plan.buildDoc(runId));
  });
}

async function addFurnaceRecord(action, pluginId, collection, prepare, timeField, payload, actor) {
  const initial = await findFurnace(payload.furnaceCode);
  return runMutation(action, payload, actor, async (transaction, ctx) => {
    await ensurePluginEnabled(transaction, pluginId);
    const furnace = await readDoc(transaction, COLLECTIONS.FURNACES, initial._id);
    const doc = prepare(furnace, payload, ctx);
    if (doc.runId) await readCurrentRun(transaction, furnace);
    if (!doc.runId) {
      const run = await historicalRun(transaction, furnace, doc.bizDate, doc[timeField], doc.productCode);
      if (run) {
        doc.runId = run._id;
        doc.productCode = run.productCode;
      }
    }
    return insert(transaction, collection, doc);
  });
}

function addTempRecord(payload, actor) {
  return addFurnaceRecord("addTempRecord", "temp", COLLECTIONS.TEMPERATURES, prepareTempCreation, "measuredAt", payload, actor);
}

function addProcessEvent(payload, actor) {
  return addFurnaceRecord("addProcessEvent", "event", COLLECTIONS.EVENTS, prepareEventCreation, "eventTime", payload, actor);
}

async function saveEnergyRecord(payload, actor) {
  return runMutation("saveEnergyRecord", payload, actor, async (transaction, ctx) => {
    await ensurePluginEnabled(transaction, "energy");
    const { bizDate, shift, data } = prepareEnergyUpsert(payload, ctx);
    const key = `${bizDate}_${shift}`;
    const canonical = await readDoc(transaction, COLLECTIONS.ENERGIES, key);
    // 已上线的旧记录使用随机主键。沿用事务内仍存在的旧行，否则统一写入规范主键。
    const legacy = canonical ? null : selectEnergyRecord(await fetchAll(COLLECTIONS.ENERGIES, { bizDate, shift }));
    const existing = legacy ? await readDoc(transaction, COLLECTIONS.ENERGIES, legacy._id) : canonical;
    const id = existing ? existing._id : key;
    ctx.before = existing;
    verifyEnergyRevision(existing, payload.expectedEnergyRevision);

    const patch = { ...data, deleted: false, revision: (existing?.revision || 0) + 1 };
    const ref = transaction.collection(COLLECTIONS.ENERGIES).doc(id);
    if (existing) {
      await ref.update({ data: patch });
    } else {
      patch.createdAt = ctx.nowStr;
      await ref.set({ data: patch });
    }
    return { _id: id, ...patch };
  });
}

async function deleteRecord(payload, actor) {
  validateDeleteTarget(payload.collection, payload.id);
  return runMutation("deleteRecord", payload, actor, async (transaction, ctx) => {
    const record = await readDoc(transaction, payload.collection, payload.id);
    const owner = record?.operatorId || record?.operatorOpenId || "";
    if (!record || !(isBusinessManager(actor) || Boolean(actor.userId && owner === actor.userId))) {
      throw new BusinessError("仅记录录入人或管理者可撤销", "FORBIDDEN");
    }
    ctx.before = record;
    if (stateEvent(record)) throw new BusinessError("炉况变更不可单独撤销");
    if (!record.deleted) {
      const data = { deleted: true, deletedBy: actor.userId, deletedAt: ctx.nowStr };
      if (payload.collection === COLLECTIONS.ENERGIES) {
        data.revision = (record.revision || 0) + 1;
        data.updatedAt = ctx.nowStr;
        data.updatedAtMs = ctx.nowMs;
      }
      await transaction.collection(payload.collection).doc(payload.id).update({ data });
    }
    return { deleted: true, id: payload.id };
  });
}

module.exports = {
  addOutputRecord,
  addTempRecord,
  addProcessEvent,
  saveEnergyRecord,
  deleteRecord,
};
