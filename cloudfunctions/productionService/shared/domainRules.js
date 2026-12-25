// AUTO-SYNCED SHARED MODULE — 请仅修改仓库根目录 shared/domainRules.js，并运行 pwsh ./scripts/sync-shared.ps1

const { DELETABLE_COLLECTIONS, EVENT_TYPES, SHIFTS, TEMP_STATUS_TAGS } = require("./constants");
const { composeBizDateTime, isBizDate, isTime, normalizeBizDateTime } = require("./date");
const { roundNumber } = require("./reportCalc");
const { energyRevision } = require("./recordData");

const ALLOWED_EVENT_TYPES = [...EVENT_TYPES, "开炉"];

class BusinessError extends Error {
  constructor(message, code = "INVALID_INPUT") {
    super(message);
    this.code = code;
  }
}

function readText(value, fallback = "", max = 200) {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value !== "string") throw new BusinessError("请输入有效的文本");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new BusinessError(`文本长度不能超过 ${max} 个字符`);
  return trimmed || fallback;
}

function readExtraParam(value) {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new BusinessError("请输入有效的附加参数");
    return readText(String(value), "", 60);
  }
  return readText(value, "", 60);
}

function readBizDate(value, fallback) {
  const date = value === undefined || value === "" ? fallback : value;
  if (!isBizDate(date)) throw new BusinessError("请选择有效的生产日期");
  return date;
}

function readShift(value, fallback) {
  const shift = value === undefined || value === "" ? fallback || "day" : value;
  if (!SHIFTS.some((item) => item.code === shift)) throw new BusinessError("请选择有效的班次");
  return shift;
}

function verifyClockShift(payload, bizDate, ctx) {
  if (payload.expectedClockShift !== undefined &&
      (bizDate !== ctx.bizDate || payload.expectedClockShift !== ctx.shift)) {
    throw new BusinessError("生产班次已变化，请刷新后核对日期和时间", "STALE_SHIFT");
  }
}

function recordTime(bizDate, payload, field, ctx) {
  verifyClockShift(payload, bizDate, ctx);
  if (bizDate > ctx.bizDate) throw new BusinessError("生产日期不能晚于今天");
  let time = ctx.nowStr;
  if (payload.timeStr) {
    if (!isTime(payload.timeStr)) throw new BusinessError("请选择有效的发生时间");
    time = composeBizDateTime(bizDate, payload.timeStr);
  } else if (payload[field]) {
    const value = payload[field];
    if (typeof value !== "string" || value[10] !== " " || !isTime(value.slice(11))) {
      throw new BusinessError("请选择有效的发生时间");
    }
    time = composeBizDateTime(bizDate, value.slice(11));
    if (normalizeBizDateTime(bizDate, value) !== time && `${value}:00` !== time) {
      throw new BusinessError("发生时间不属于该生产日");
    }
  } else if (bizDate !== ctx.bizDate) {
    time = composeBizDateTime(bizDate, ctx.nowStr.slice(11));
  }
  if (time > ctx.nowStr) throw new BusinessError("发生时间不能晚于当前时间");
  return time;
}

function shiftAt(time, chosen) {
  const clock = time.slice(11, 16);
  const actual = clock < "08:00" ? "night" : clock < "16:00" ? "day" : "mid";
  if (readShift(chosen, actual) !== actual) throw new BusinessError("发生时间与班次不符，请重新选择");
  return actual;
}

function isBackfill(furnace, bizDate, time, ctx) {
  const stateTime = furnace.stateChangedAt || furnace.updatedAt || "";
  return bizDate < ctx.bizDate || time < stateTime;
}

function verifyFurnaceRevision(furnace, expected) {
  if (expected !== undefined && expected !== (furnace.stateVersion || 0)) {
    throw new BusinessError("窑炉状态已变化，请刷新后确认", "STALE_FURNACE");
  }
}

function ensureFurnaceActive(furnace) {
  if (furnace && furnace.active === false) {
    throw new BusinessError("该窑炉已移除，不可录入或调整炉况", "FURNACE_INACTIVE");
  }
}

function assertFurnaceIdle(furnace, message = "运行中的窑炉不能移除，请先停炉") {
  if (furnace && (furnace.status === "running" || furnace.currentRunId)) {
    throw new BusinessError(message);
  }
}

function verifyEnergyRevision(record, expected) {
  if (expected !== undefined && expected !== energyRevision(record)) {
    throw new BusinessError("本班燃气已被更新，请核对最新值", "STALE_ENERGY");
  }
}

function parseOptionalNumber(val, digits = 1) {
  const num = parseNumber(val);
  return num === null ? null : roundNumber(num, digits);
}

function parseNumber(val) {
  if (typeof val !== "number" && (typeof val !== "string" || !val.trim())) return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

/**
 * 构建窑炉状态切换（开炉 / 转料 / 停炉）的统一执行计划
 */
function buildSwitchPlan(furnace, payload = {}, ctx = {}) {
  if (!payload.furnaceCode) throw new BusinessError("缺少窑炉编号");
  if (!furnace) throw new BusinessError("未找到对应窑炉");
  ensureFurnaceActive(furnace);
  if (!["start", "switch", "stop"].includes(payload.actionType)) {
    throw new BusinessError("无效的窑炉状态操作");
  }

  const bizDate = readBizDate(payload.bizDate, ctx.bizDate);
  if (bizDate !== ctx.bizDate) throw new BusinessError("请切换到当前生产日后调整炉况");
  verifyFurnaceRevision(furnace, payload.expectedStateVersion);
  const eventTime = recordTime(bizDate, payload, "eventTime", ctx);
  const shift = shiftAt(eventTime, payload.shift);
  if (isBackfill(furnace, bizDate, eventTime, ctx)) {
    throw new BusinessError("发生时间早于当前炉况，请刷新后确认", "STALE_FURNACE");
  }
  const nowStr = ctx.nowStr || eventTime;
  const nowMs = ctx.nowMs || Date.now();
  const operatorId = ctx.operatorId || ctx.operatorOpenId || "";
  const detail = readText(payload.detail, "", 200);
  const isRunning = furnace.status === "running" || Boolean(furnace.currentRunId);
  const hasActiveRun = furnace.status === "running" && Boolean(furnace.currentRunId);
  const oldProduct = isRunning ? furnace.currentProduct || "" : "";
  const statePatch = {
    updatedAt: nowStr,
    stateChangedAt: eventTime,
    stateVersion: (furnace.stateVersion || 0) + 1,
  };

  const finishRunPatch = furnace.currentRunId
    ? {
        runId: furnace.currentRunId,
        patch: { status: "finished", endDate: bizDate, endTime: eventTime },
      }
    : null;

  if (payload.actionType === "stop") {
    if (!isRunning) throw new BusinessError("当前窑炉已处于停炉状态");
    return {
      mode: "stop",
      finishRunPatch,
      newRunDoc: null,
      buildFurnacePatch: () => ({
        status: "stopped",
        currentProduct: "",
        currentRunId: "",
        ...statePatch,
      }),
      buildEventDoc: () => ({
        bizDate,
        shift,
        furnaceCode: furnace.code,
        furnaceName: furnace.name,
        runId: finishRunPatch?.runId || "",
        productCode: oldProduct,
        stateChange: true,
        eventType: "停炉",
        eventTime,
        detail: detail || (oldProduct ? `结束 ${oldProduct} 生产并停炉` : "停炉"),
        operatorId,
        createdAt: nowStr,
        createdAtMs: nowMs,
      }),
      buildResult: () => ({ status: "stopped", runId: "" }),
    };
  }

  const targetProduct = readText(payload.newProduct, "", 40);
  if (!targetProduct) throw new BusinessError("请填写或选择新产品型号");
  if (payload.actionType === "start" && hasActiveRun) {
    throw new BusinessError("当前窑炉已在运行中，如需更换产品请执行转料");
  }
  if (payload.actionType === "switch" && hasActiveRun && oldProduct === targetProduct) {
    throw new BusinessError(`当前窑炉已在生产 ${targetProduct}，无需重复转料`);
  }

  // 停炉窑炉收到旧客户端 actionType="switch" 时仍按真实炉况推导为「开炉」，避免虚增转料次数。
  const isSwitch = Boolean(isRunning && oldProduct && oldProduct !== targetProduct);
  const newRunDoc = {
    furnaceCode: furnace.code,
    productCode: targetProduct,
    startDate: bizDate,
    startTime: eventTime,
    endDate: "",
    endTime: "",
    status: "active",
    initialWeightKg: 0,
    createdAt: eventTime,
  };

  return {
    mode: isSwitch ? "switch" : "start",
    finishRunPatch,
    newRunDoc,
    buildFurnacePatch: (runId) => ({
      status: "running",
      currentProduct: targetProduct,
      currentRunId: runId,
      ...statePatch,
    }),
    buildEventDoc: (runId) => ({
      bizDate,
      shift,
      furnaceCode: furnace.code,
      furnaceName: furnace.name,
      runId,
      productCode: targetProduct,
      stateChange: true,
      eventType: isSwitch ? "转料" : "开炉",
      eventTime,
      detail:
        detail ||
        (isSwitch ? `${oldProduct || "空炉"} -> ${targetProduct}` : `开产 ${targetProduct}`),
      operatorId,
      createdAt: nowStr,
      createdAtMs: nowMs,
    }),
    buildResult: (runId) => ({ status: "running", runId, productCode: targetProduct }),
  };
}

/**
 * 校验并构建产量称重记录（含自动开炉/转料判定）
 */
function prepareOutputCreation(furnace, payload = {}, ctx = {}) {
  const weightKg = roundNumber(parseNumber(payload.weightKg));
  if (!payload.furnaceCode || weightKg <= 0) {
    throw new BusinessError("请选择窑炉并填写大于 0 的重量(kg)");
  }
  if (!furnace) throw new BusinessError("未找到对应窑炉");
  ensureFurnaceActive(furnace);

  const bizDate = readBizDate(payload.bizDate, ctx.bizDate);
  const recordedAt = recordTime(bizDate, payload, "recordedAt", ctx);
  const shift = shiftAt(recordedAt, payload.shift);
  const backfill = isBackfill(furnace, bizDate, recordedAt, ctx);
  const productCode = readText(payload.productCode, "", 40) || (backfill ? "" : furnace.currentProduct);
  if (!productCode) throw new BusinessError("请先指定产品型号");
  const leaderName = readText(payload.leaderName, "", 40);
  const note = readText(payload.note, "", 200);
  const initialRunId = backfill ? "" : furnace.currentRunId || "";
  const needsAutoSwitch = !backfill &&
    (!initialRunId || furnace.currentProduct !== productCode || furnace.status !== "running");
  if (needsAutoSwitch) verifyFurnaceRevision(furnace, payload.expectedStateVersion);
  const hasActiveRun = furnace.status === "running" && Boolean(furnace.currentRunId);

  return {
    backfill, bizDate, productCode, recordedAt,
    initialRunId,
    needsAutoSwitch,
    autoSwitchPayload: needsAutoSwitch
      ? {
          furnaceCode: furnace.code,
          // 已绑定当前批次的运行中窑炉只能走 switch 入口；旧产品缺失时由 buildSwitchPlan 内部按开炉处理。
          actionType: hasActiveRun ? "switch" : "start",
          newProduct: productCode,
          bizDate,
          shift,
          eventTime: recordedAt,
          detail: `录入产量自动切换至 ${productCode}`,
        }
      : null,
    buildDoc: (runId) => ({
      bizDate,
      shift,
      leaderName,
      furnaceCode: furnace.code,
      furnaceName: furnace.name,
      runId,
      productCode,
      weightKg,
      note,
      recordedAt,
      operatorId: ctx.operatorId || ctx.operatorOpenId || "",
      createdAt: ctx.nowStr || recordedAt,
      createdAtMs: ctx.nowMs || Date.now(),
    }),
  };
}

/**
 * 校验并构建炉温巡检记录
 */
function checkBatch(furnace, payload, backfill) {
  if (backfill) return;
  verifyFurnaceRevision(furnace, payload.expectedStateVersion);
  const product = readText(payload.productCode, "", 40);
  if (furnace.currentRunId && product && product !== furnace.currentProduct) {
    throw new BusinessError("型号与在产批次不一致，请核对炉况", "STALE_FURNACE");
  }
}

function prepareTempCreation(furnace, payload = {}, ctx = {}) {
  if (!furnace) throw new BusinessError("请选择有效的窑炉");
  ensureFurnaceActive(furnace);

  const actualTemp = parseOptionalNumber(payload.actualTemp, 1);
  const furnaceTemp = parseOptionalNumber(payload.furnaceTemp, 1);
  const avgFurnaceTemp = parseOptionalNumber(payload.avgFurnaceTemp, 1);

  if (actualTemp === null && furnaceTemp === null && avgFurnaceTemp === null) {
    throw new BusinessError("请至少填写一项温度数值");
  }

  const bizDate = readBizDate(payload.bizDate, ctx.bizDate);
  const measuredAt = recordTime(bizDate, payload, "measuredAt", ctx);
  const backfill = isBackfill(furnace, bizDate, measuredAt, ctx);
  checkBatch(furnace, payload, backfill);
  const statusTag = readText(payload.statusTag, "正常", 20);
  if (!TEMP_STATUS_TAGS.includes(statusTag)) {
    throw new BusinessError("请选择有效的炉况标签");
  }
  return {
    bizDate,
    furnaceCode: furnace.code,
    furnaceName: furnace.name,
    runId: backfill ? "" : furnace.currentRunId || "",
    productCode: readText(payload.productCode, "", 40) || (backfill ? "" : furnace.currentProduct || ""),
    measuredAt,
    actualTemp,
    furnaceTemp,
    avgFurnaceTemp,
    extraParam: readExtraParam(payload.extraParam),
    statusTag,
    note: readText(payload.note, "", 200),
    operatorId: ctx.operatorId || ctx.operatorOpenId || "",
    createdAt: ctx.nowStr || measuredAt,
    createdAtMs: ctx.nowMs || Date.now(),
  };
}

/**
 * 校验并构建工艺事件记录
 */
function prepareEventCreation(furnace, payload = {}, ctx = {}) {
  const eventType = readText(payload.eventType, "", 20);
  if (!furnace || !eventType) {
    throw new BusinessError("请选择窑炉和事件类型");
  }
  if (!ALLOWED_EVENT_TYPES.includes(eventType)) {
    throw new BusinessError("请选择有效的事件类型");
  }
  ensureFurnaceActive(furnace);

  const bizDate = readBizDate(payload.bizDate, ctx.bizDate);
  const eventTime = recordTime(bizDate, payload, "eventTime", ctx);
  const backfill = isBackfill(furnace, bizDate, eventTime, ctx);
  checkBatch(furnace, payload, backfill);
  const historyOnly = ["停炉", "开炉", "转料"].includes(eventType);
  if (historyOnly && !backfill) throw new BusinessError("请从看板调整炉况，以同步批次");
  return {
    historyOnly,
    bizDate,
    shift: shiftAt(eventTime, payload.shift),
    furnaceCode: furnace.code,
    furnaceName: furnace.name,
    runId: backfill ? "" : furnace.currentRunId || "",
    productCode: readText(payload.productCode, "", 40) || (backfill ? "" : furnace.currentProduct || ""),
    eventType,
    eventTime,
    detail: readText(payload.detail, "", 200),
    operatorId: ctx.operatorId || ctx.operatorOpenId || "",
    createdAt: ctx.nowStr || eventTime,
    createdAtMs: ctx.nowMs || Date.now(),
  };
}

/**
 * 校验并构建班次燃气消耗记录
 */
function prepareEnergyUpsert(payload = {}, ctx = {}) {
  const bizDate = readBizDate(payload.bizDate, ctx.bizDate);
  verifyClockShift(payload, bizDate, ctx);
  if (bizDate > ctx.bizDate) throw new BusinessError("生产日期不能晚于今天");
  const shift = readShift(payload.shift, ctx.shift);
  const gas = parseNumber(payload.gasM3);
  if (gas === null || gas < 0) throw new BusinessError("请填写有效的非负天然气消耗量");
  const gasM3 = roundNumber(gas);

  return {
    bizDate,
    shift,
    data: {
      bizDate,
      shift,
      leaderName: readText(payload.leaderName, "", 40),
      gasM3,
      meterStart: parseOptionalNumber(payload.meterStart, 2),
      meterEnd: parseOptionalNumber(payload.meterEnd, 2),
      note: readText(payload.note, "", 200),
      operatorId: ctx.operatorId || ctx.operatorOpenId || "",
      updatedAt: ctx.nowStr || "",
      updatedAtMs: ctx.nowMs,
    },
  };
}

/**
 * 校验允许删除的目标集合与主键
 */
function validateDeleteTarget(collection, id) {
  if (!DELETABLE_COLLECTIONS.includes(collection) || typeof id !== "string" || !id) {
    throw new BusinessError("无效的删除目标");
  }
}

/**
 * 统一校验并生成基础配置（窑炉 / 产品 / 班组长）变更指令（删除均统一为软删除 active: false）
 */
function prepareMasterMutation(payload = {}, context = {}) {
  const { entity, op, id } = payload;
  const item = payload.item || {};
  if (typeof item !== "object" || Array.isArray(item)) throw new BusinessError("无效的配置内容");
  const nowStr = context.nowStr || "";

  if (entity === "product") {
    if (op === "add") {
      const code = readText(item.code, "", 40);
      if (!code) throw new BusinessError("产品型号不能为空");
      const existing = (context.existingProducts || []).find((p) => p.code === code);
      if (existing) {
        return {
          kind: "reactivate",
          targetId: existing._id,
          patch: { active: true },
          result: { _id: existing._id, code },
        };
      }
      const nextOrder = Math.max(0, ...(context.existingProducts || []).map((p) => p.sortOrder || 0)) + 1;
      return {
        kind: "insert",
        doc: { code, active: true, sortOrder: nextOrder, createdAt: nowStr },
        buildResult: (_id) => ({ _id, code }),
      };
    }
    if (op === "remove" && typeof id === "string" && id) {
      return {
        kind: "softRemove",
        targetId: id,
        patch: { active: false },
        result: { removed: true, id },
      };
    }
  }

  if (entity === "staff") {
    if (op === "add") {
      const name = readText(item.name, "", 40);
      if (!name) throw new BusinessError("姓名不能为空");
      const existing = (context.existingStaff || []).find((person) => person.name === name);
      if (existing) {
        return {
          kind: "reactivate",
          targetId: existing._id,
          patch: { active: true },
          result: { _id: existing._id, name },
        };
      }
      return {
        kind: "insert",
        doc: {
          name,
          role: readText(item.role, "班组长", 30),
          defaultShift: readShift(item.defaultShift, "day"),
          active: true,
          createdAt: nowStr,
        },
        buildResult: (_id) => ({ _id, name }),
      };
    }
    if (op === "remove" && typeof id === "string" && id) {
      return {
        kind: "softRemove",
        targetId: id,
        patch: { active: false },
        result: { removed: true, id },
      };
    }
  }

  if (entity === "furnace") {
    if (op === "add") {
      const name = readText(item.name, "", 40);
      if (!name) throw new BusinessError("窑炉名称不能为空");
      const furnaces = context.existingFurnaces || [];
      const requestedCode = readText(item.code, "", 20);
      const byName = furnaces.find((f) => f.name === name);
      const byCode = requestedCode ? furnaces.find((f) => f.code === requestedCode) : null;

      if (byName || byCode) {
        const reactivatable = byName && byName.active === false &&
          (!requestedCode || byName.code === requestedCode) &&
          (!byCode || byCode === byName);
        if (!reactivatable) throw new BusinessError("窑炉编号或名称已存在");
        assertFurnaceIdle(byName, "该窑炉存在未结束的运行状态，请先核对后再恢复");
        const targetId = byName._id || byName.code;
        return {
          kind: "reactivate",
          targetId,
          patch: nowStr ? { active: true, updatedAt: nowStr } : { active: true },
          result: { _id: targetId, code: byName.code, name: byName.name },
        };
      }

      const usedNumbers = furnaces.map((f) => Number(/^F(\d+)$/.exec(f.code)?.[1]) || 0);
      const nextIdx = Math.max(0, ...usedNumbers, ...furnaces.map((f) => f.sortOrder || 0)) + 1;
      const code = requestedCode || `F${nextIdx}`;
      if (!/^F[1-9]\d{0,5}$/.test(code)) throw new BusinessError("窑炉编号应为 F 加正整数");
      return {
        kind: "insert",
        doc: {
          code,
          name,
          category: readText(item.category, "production", 30),
          sortOrder: nextIdx,
          active: true,
          status: "stopped",
          currentProduct: "",
          currentRunId: "",
          updatedAt: nowStr,
        },
        buildResult: (_id) => ({ _id, code, name }),
      };
    }
    if (op === "remove" && typeof id === "string" && id) {
      const target = (context.existingFurnaces || []).find((f) => f._id === id || f.code === id);
      if (!target) throw new BusinessError("未找到对应窑炉");
      assertFurnaceIdle(target, "运行中的窑炉不能移除，请先停炉");
      const targetId = target._id || target.code;
      return {
        kind: "softRemove",
        targetId,
        patch: nowStr ? { active: false, updatedAt: nowStr } : { active: false },
        result: { removed: true, id: targetId },
      };
    }
  }

  throw new BusinessError("不支持的配置操作");
}

module.exports = {
  parseOptionalNumber,
  BusinessError,
  readBizDate,
  isBackfill,
  shiftAt,
  verifyEnergyRevision,
  ensureFurnaceActive,
  assertFurnaceIdle,
  buildSwitchPlan,
  prepareOutputCreation,
  prepareTempCreation,
  prepareEventCreation,
  prepareEnergyUpsert,
  validateDeleteTarget,
  prepareMasterMutation,
};
