// AUTO-SYNCED SHARED MODULE — 请仅修改仓库根目录 shared/reportCalc.js，并运行 pwsh ./scripts/sync-shared.ps1

const { SHIFTS, isBusinessManager } = require("./constants");
const { daysBetweenInclusive, normalizeBizDateTime } = require("./date");
const { stateEvent, uniqueBy, selectEnergyRecord, energyRevision, runOverlapsDate } = require("./recordData");

function roundNumber(value, digits = 2) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const factor = Math.pow(10, digits);
  return Number.isFinite(num * factor) ? Math.round(num * factor) / factor : num;
}

function escapeCsvCell(value) {
  const isNumber = typeof value === "number" && Number.isFinite(value);
  let raw = value === null || value === undefined ? "" : String(value);
  // Excel 会把以 = + - @ 开头的单元格当公式执行。这些字段来自用户输入，
  // 必须前置单引号强制按文本处理；数字保持数值形态，避免负号被误伤。
  if (!isNumber && /^[=+\-@\t]/.test(raw)) raw = `'${raw}`;
  return /[",\r\n]/.test(raw) ? `"${raw.replace(/"/g, '""')}"` : raw;
}

function buildShiftTimeline(records = []) {
  const timeline = [];
  let prevProduct = "";

  records.forEach((rec) => {
    const currentProd = rec.productCode || "";
    if (prevProduct && currentProd && currentProd !== prevProduct) {
      timeline.push({
        kind: "switch",
        label: `转料 ${currentProd}`,
        productCode: currentProd,
      });
    }
    timeline.push({
      kind: "weight",
      _id: rec._id,
      weightKg: roundNumber(rec.weightKg),
      productCode: currentProd,
      recordedAt: rec.recordedAt,
      createdAtMs: rec.createdAtMs || 0,
      note: rec.note || "",
      canDelete: rec.canDelete,
    });
    if (currentProd) prevProduct = currentProd;
  });

  return timeline;
}

function displayRecord(record, timeField, actor) {
  const { operatorId, operatorOpenId, ...item } = record;
  const owner = operatorId || operatorOpenId || "";
  const userId = actor?.userId || actor?.openId || "";
  return {
    ...item,
    [timeField]: normalizeBizDateTime(item.bizDate, item[timeField]),
    canDelete: !stateEvent(record) && (isBusinessManager(actor) ||
      Boolean(actor?.canWrite && userId && owner === userId)),
  };
}

function byTime(field) {
  return (a, b) => (a[field] || "").localeCompare(b[field] || "") ||
    (a.createdAtMs || 0) - (b.createdAtMs || 0) ||
    (a._id || "").localeCompare(b._id || "");
}

function buildRecordHints({ outputs, energies, actor }) {
  const byFurnace = new Map();
  const sorted = outputs.filter((row) => !row.deleted)
    .map((row) => displayRecord(row, "recordedAt", actor))
    .sort(byTime("recordedAt"));
  for (const row of sorted) {
    if (!byFurnace.has(row.furnaceCode)) byFurnace.set(row.furnaceCode, []);
    byFurnace.get(row.furnaceCode).push(row);
  }
  return {
    furnaceReports: Array.from(byFurnace, ([furnaceCode, rows]) => ({
      furnaceCode,
      shifts: SHIFTS.map((shift) => ({
        shortName: shift.shortName,
        items: rows.filter((row) => row.shift === shift.code).map((row) => ({
          kind: "weight",
          _id: row._id,
          productCode: row.productCode,
          weightKg: row.weightKg,
          canDelete: row.canDelete,
        })),
      })),
    })),
    shiftSummaries: SHIFTS.map(({ code }) => {
      const energy = selectEnergyRecord(energies.filter((row) => row.shift === code));
      const hasEnergy = Boolean(energy && !energy.deleted);
      return { code, hasEnergy, gasM3: hasEnergy ? energy.gasM3 : 0, energyRevision: energyRevision(energy) };
    }),
  };
}

function buildDailyReport({
  bizDate,
  currentBizDate = bizDate,
  actor = {},
  furnaces = [],
  outputs = [],
  temperatures = [],
  events = [],
  energies = [],
  runs = [],
  runOutputs = [],
  runTotals,
}) {
  const allFurnaces = uniqueBy(furnaces, "code");
  const furnaceByCode = new Map(allFurnaces.map((furnace) => [furnace.code, furnace]));
  const activeFurnaceCodes = new Set(
    allFurnaces.filter((furnace) => furnace.active !== false).map((furnace) => furnace.code)
  );
  // 已移除的窑炉仍保留历史数据：只有当天有记录或批次的旧窑炉才出现在报表里。
  const historicalFurnaceCodes = new Set();
  const markHistorical = (rows) => rows.forEach((row) => {
    if (!row.deleted && row.furnaceCode && !activeFurnaceCodes.has(row.furnaceCode)) {
      historicalFurnaceCodes.add(row.furnaceCode);
    }
  });
  markHistorical(outputs);
  markHistorical(temperatures);
  markHistorical(events);
  runs.forEach((run) => {
    if (!runOverlapsDate(run, bizDate) || activeFurnaceCodes.has(run.furnaceCode)) return;
    const furnace = furnaceByCode.get(run.furnaceCode);
    if (run.status === "active" && furnace?.currentRunId !== run._id) return;
    historicalFurnaceCodes.add(run.furnaceCode);
  });

  const sortedFurnaces = allFurnaces
    .filter((furnace) => furnace.active !== false || historicalFurnaceCodes.has(furnace.code))
    .sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
  const furnaceMap = new Map(sortedFurnaces.map((furnace) => [furnace.code, furnace]));
  const relevantRuns = runs.filter((run) => runOverlapsDate(run, bizDate) &&
    (run.status !== "active" || furnaceMap.get(run.furnaceCode)?.currentRunId === run._id));
  const dayOutputs = outputs.filter((row) => !row.deleted)
    .map((row) => displayRecord(row, "recordedAt", actor)).sort(byTime("recordedAt"));
  const dayEvents = events.filter((row) => !row.deleted)
    .map((row) => displayRecord(row, "eventTime", actor)).sort(byTime("eventTime")).reverse();
  const dayTemps = temperatures.filter((row) => !row.deleted)
    .map((row) => displayRecord(row, "measuredAt", actor)).sort(byTime("measuredAt")).reverse();

  const shiftTotalsMap = {};
  const energyByShift = {};
  SHIFTS.forEach((s) => {
    shiftTotalsMap[s.code] = {
      code: s.code,
      name: s.name,
      shortName: s.shortName,
      leaderName: s.defaultLeader,
      totalWeightKg: 0,
      gasM3: 0,
      hasEnergy: false,
    };
  });

  SHIFTS.forEach(({ code }) => {
    const item = selectEnergyRecord(energies.filter((row) => row.shift === code));
    if (!item || item.deleted) return;
    energyByShift[code] = item;
    shiftTotalsMap[code].hasEnergy = true;
    shiftTotalsMap[code].gasM3 = roundNumber(item.gasM3 || 0);
    if (item.leaderName) shiftTotalsMap[code].leaderName = item.leaderName;
  });

  const furnaceReports = sortedFurnaces.map((furnace) => {
    const fOutputs = dayOutputs.filter((r) => r.furnaceCode === furnace.code);
    const fEvents = dayEvents.filter((e) => e.furnaceCode === furnace.code).reverse();
    const fTemps = dayTemps.filter((t) => t.furnaceCode === furnace.code);
    const fRuns = relevantRuns.filter((run) => run.furnaceCode === furnace.code);
    const endOfDayRun = fRuns.find((run) => !run.endDate || run.endDate > bizDate);
    const isCurrent = bizDate === currentBizDate;
    const status = isCurrent ? furnace.status : endOfDayRun ? "running" : "stopped";
    const currentProduct = isCurrent ? furnace.currentProduct : endOfDayRun?.productCode;
    const currentRunId = isCurrent ? furnace.currentRunId : endOfDayRun?._id;

    const shiftDetails = SHIFTS.map((shiftMeta) => {
      const items = fOutputs.filter((r) => r.shift === shiftMeta.code);
      const totalWeightKg = roundNumber(
        items.reduce((sum, r) => sum + Number(r.weightKg || 0), 0)
      );
      const leaderName =
        (items[0] && items[0].leaderName) ||
        (energyByShift[shiftMeta.code] && energyByShift[shiftMeta.code].leaderName) ||
        shiftMeta.defaultLeader;

      if (shiftTotalsMap[shiftMeta.code]) {
        shiftTotalsMap[shiftMeta.code].totalWeightKg = roundNumber(
          shiftTotalsMap[shiftMeta.code].totalWeightKg + totalWeightKg
        );
        if (items[0] && items[0].leaderName) {
          shiftTotalsMap[shiftMeta.code].leaderName = items[0].leaderName;
        }
      }

      return {
        shift: shiftMeta.code,
        shiftName: shiftMeta.name,
        shortName: shiftMeta.shortName,
        leaderName,
        products: Array.from(new Set(items.map((r) => r.productCode).filter(Boolean))),
        items: buildShiftTimeline(items),
        recordCount: items.length,
        totalWeightKg,
      };
    });

    const furnaceTotalKg = roundNumber(
      shiftDetails.reduce((sum, s) => sum + s.totalWeightKg, 0)
    );
    const productsToday = Array.from(
      new Set(
        [
          ...fOutputs.map((r) => r.productCode),
          ...fRuns.map((run) => run.productCode),
          status === "running" ? currentProduct : "",
        ].filter(Boolean)
      )
    );

    return {
      furnaceCode: furnace.code,
      furnaceName: furnace.name,
      category: furnace.category || "production",
      active: furnace.active !== false,
      status: status || "stopped",
      stateVersion: isCurrent ? furnace.stateVersion || 0 : 0,
      currentProduct: currentProduct || "",
      currentRunId: currentRunId || "",
      productsToday,
      totalWeightKg: furnaceTotalKg,
      shifts: shiftDetails,
      events: fEvents,
      latestTemp: fTemps[0] || null,
      tempCount: fTemps.length,
    };
  });

  const shiftSummaries = SHIFTS.map((s) => shiftTotalsMap[s.code]);
  const grandTotalWeightKg = roundNumber(
    shiftSummaries.reduce((sum, s) => sum + s.totalWeightKg, 0)
  );
  const grandTotalGasM3 = roundNumber(
    shiftSummaries.reduce((sum, s) => sum + s.gasM3, 0)
  );

  const weightsByRun = new Map();
  (runOutputs.length ? runOutputs : outputs).forEach((rec) => {
    if (rec.deleted || !rec.runId || rec.bizDate > bizDate) return;
    weightsByRun.set(rec.runId, (weightsByRun.get(rec.runId) || 0) + Number(rec.weightKg || 0));
  });

  const furnaceNameMap = Object.fromEntries(
    sortedFurnaces.map((f) => [f.code, f.name])
  );

  const runSummaries = relevantRuns
    .map((run) => {
      const weight = runTotals ? runTotals.get(run._id) : weightsByRun.get(run._id);
      const totalWeightKg = roundNumber(Number(run.initialWeightKg || 0) + (weight || 0));
      const effectiveEndDate =
        run.endDate && run.endDate <= bizDate ? run.endDate : bizDate;
      const startDate = run.startDate || bizDate;
      const days = daysBetweenInclusive(startDate, effectiveEndDate);

      return {
        runId: run._id,
        furnaceCode: run.furnaceCode,
        furnaceName: furnaceNameMap[run.furnaceCode] || run.furnaceCode,
        productCode: run.productCode,
        startDate,
        endDate: effectiveEndDate,
        status: run.endDate && run.endDate <= bizDate ? "finished" : "active",
        days,
        totalWeightKg,
        summaryText: `${run.productCode} ${startDate.slice(5)}～${effectiveEndDate.slice(5)} 共计${days}天 ${totalWeightKg} kg`,
      };
    })
    .sort((a, b) => a.furnaceCode.localeCompare(b.furnaceCode));

  return {
    bizDate,
    grandTotalWeightKg,
    grandTotalGasM3,
    gasCount: shiftSummaries.filter((s) => s.hasEnergy).length,
    shiftSummaries,
    furnaceReports,
    runSummaries,
    temperatures: dayTemps,
    events: dayEvents,
  };
}

function generateDailyCsv(report) {
  const lines = [];
  const pushRow = (cells) => {
    lines.push(cells.map(escapeCsvCell).join(","));
  };

  pushRow([`产量统计表 ${report.bizDate}`]);
  pushRow([]);
  pushRow([
    "产线/窑炉",
    "状态",
    "涉及产品",
    "白班班长",
    "白班明细(kg)",
    "白班合计(kg)",
    "中班班长",
    "中班明细(kg)",
    "中班合计(kg)",
    "夜班班长",
    "夜班明细(kg)",
    "夜班合计(kg)",
    "日合计(kg)",
    "工艺事件与备注",
  ]);

  report.furnaceReports.forEach((fr) => {
    const byShift = Object.fromEntries((fr.shifts || []).map((s) => [s.shift, s]));
    const formatShiftItems = (s) => {
      if (!s || !s.items || !s.items.length) return "";
      return s.items
        .map((it) => (it.kind === "switch" ? `[${it.label}]` : `${it.weightKg}`))
        .join(" / ");
    };
    const eventText = (fr.events || [])
      .map((e) => `${(e.eventTime || "").slice(11, 16)} ${e.eventType}${e.detail ? `(${e.detail})` : ""}`)
      .join("；");

    const day = byShift.day || {};
    const mid = byShift.mid || {};
    const night = byShift.night || {};

    pushRow([
      fr.furnaceName,
      fr.status === "running" ? "运行中" : "停炉",
      (fr.productsToday || []).join(" / ") || (fr.status === "stopped" ? "停炉" : ""),
      day.leaderName || "",
      formatShiftItems(day),
      day.totalWeightKg || 0,
      mid.leaderName || "",
      formatShiftItems(mid),
      mid.totalWeightKg || 0,
      night.leaderName || "",
      formatShiftItems(night),
      night.totalWeightKg || 0,
      fr.totalWeightKg || 0,
      eventText,
    ]);
  });

  pushRow([]);
  pushRow(["班次汇总", "班次", "班组长", "班次总产量(kg)", "班次天然气(m³)"]);
  (report.shiftSummaries || []).forEach((s) => {
    pushRow(["", s.name, s.leaderName, s.totalWeightKg, s.hasEnergy ? s.gasM3 : "未录入"]);
  });
  if (report.gasCount < SHIFTS.length) pushRow(["气耗未齐", "合计仅含已录入班次的燃气"]);
  pushRow(["全厂总计", "", "", report.grandTotalWeightKg, report.grandTotalGasM3]);

  if (report.runSummaries && report.runSummaries.length) {
    pushRow([]);
    pushRow(["跨天产品批次统计", "窑炉", "产品", "起始日", "截止日", "累计天数", "累计产量(kg)"]);
    report.runSummaries.forEach((r) => {
      pushRow(["", r.furnaceName, r.productCode, r.startDate, r.endDate, r.days, r.totalWeightKg]);
    });
  }

  return "\uFEFF" + lines.join("\r\n");
}

function generateTempCsv(bizDate, temperatures = [], furnaceNameMap = {}) {
  const lines = [];
  const pushRow = (cells) => {
    lines.push(cells.map(escapeCsvCell).join(","));
  };

  pushRow([`窑炉温度巡检记录 ${bizDate || "全部"}`]);
  pushRow([
    "窑炉",
    "产品型号",
    "记录时间",
    "实际温度(℃)",
    "炉温(℃)",
    "平均炉温(℃)",
    "附加参数",
    "状态标签",
    "备注",
  ]);

  temperatures.forEach((t) => {
    pushRow([
      furnaceNameMap[t.furnaceCode] || t.furnaceName || t.furnaceCode,
      t.productCode || "",
      t.measuredAt || "",
      t.actualTemp !== null && t.actualTemp !== undefined ? t.actualTemp : "",
      t.furnaceTemp !== null && t.furnaceTemp !== undefined ? t.furnaceTemp : "",
      t.avgFurnaceTemp !== null && t.avgFurnaceTemp !== undefined ? t.avgFurnaceTemp : "",
      t.extraParam !== null && t.extraParam !== undefined ? t.extraParam : "",
      t.statusTag || "正常",
      t.note || "",
    ]);
  });

  return "\uFEFF" + lines.join("\r\n");
}

function buildReportCsv(report, exportType = "daily") {
  if (exportType === "temperature") {
    const names = Object.fromEntries(report.furnaceReports.map((f) => [f.furnaceCode, f.furnaceName]));
    return {
      fileName: `炉温巡检记录_${report.bizDate}.csv`,
      csvContent: generateTempCsv(report.bizDate, report.temperatures, names),
    };
  }
  return {
    fileName: `产量统计表_${report.bizDate}.csv`,
    csvContent: generateDailyCsv(report),
  };
}

module.exports = {
  roundNumber,
  escapeCsvCell,
  buildShiftTimeline,
  buildDailyReport,
  buildRecordHints,
  buildReportCsv,
  displayRecord,
  generateDailyCsv,
};
