const { COLLECTIONS } = require("../shared/constants");
const { BusinessError, readBizDate } = require("../shared/domainRules");
const { buildDailyReport, buildRecordHints, buildReportCsv, displayRecord } = require("../shared/reportCalc");
const { db, _, fetchAll, todayBizDate } = require("../lib/db");
const { fetchRunsForDate, fetchRunTotals } = require("../lib/productionRuns");
const { getFurnaces, getProducts, getPluginOverrides, getMasterData } = require("./master");

function readDateRecords(collection, bizDate, projection) {
  return fetchAll(collection, { bizDate, deleted: _.neq(true) }, projection);
}

async function loadDailyReport(bizDate, currentBizDate, actor, includeRunTotals) {
  const [furnaces, outputs, temperatures, events, energies, runs] = await Promise.all([
    getFurnaces({ includeInactive: true }),
    readDateRecords(COLLECTIONS.OUTPUTS, bizDate),
    readDateRecords(COLLECTIONS.TEMPERATURES, bizDate),
    readDateRecords(COLLECTIONS.EVENTS, bizDate),
    fetchAll(COLLECTIONS.ENERGIES, { bizDate }),
    fetchRunsForDate(bizDate),
  ]);

  const liveRunIds = new Set(furnaces.map((furnace) => furnace.currentRunId));
  const validRuns = runs.filter((row) => row.status !== "active" || liveRunIds.has(row._id));
  const runTotals = includeRunTotals ? await fetchRunTotals(validRuns.map((row) => row._id), bizDate) : undefined;
  const report = buildDailyReport({
    bizDate, currentBizDate, actor, furnaces, outputs, temperatures, events, energies, runs: validRuns, runTotals,
  });
  if (!includeRunTotals) {
    report.runSummaries = [];
    report.furnaceReports = report.furnaceReports.map(({ events, ...furnace }) => furnace);
  }
  return report;
}

async function fillDashboardTemperatures(report, actor) {
  const furnaceCodes = report.furnaceReports.filter((row) => !row.latestTemp).map((row) => row.furnaceCode);
  const latest = new Map();
  for (let offset = 0; offset < furnaceCodes.length; offset += 50) {
    // 先按炉定位最近生产日，再只读取这些日期的记录，以兼容旧版夜班时间。
    const { list } = await db.collection(COLLECTIONS.TEMPERATURES).aggregate().match({
      furnaceCode: _.in(furnaceCodes.slice(offset, offset + 50)),
      bizDate: _.lt(report.bizDate),
      deleted: _.neq(true),
    }).group({ _id: "$furnaceCode", bizDate: _.aggregate.max("$bizDate") }).end();
    if (!list.length) continue;
    const days = list.map((row) => ({ furnaceCode: row._id, bizDate: row.bizDate, deleted: _.neq(true) }));
    const [firstDay] = days;
    const rows = await fetchAll(COLLECTIONS.TEMPERATURES, days.length === 1 ? firstDay : _.or(days));
    for (const row of rows) {
      const item = displayRecord(row, "measuredAt", actor);
      const current = latest.get(row.furnaceCode);
      const isNewer = !current ||
        (item.measuredAt || "").localeCompare(current.measuredAt || "") > 0 ||
        (item.measuredAt === current.measuredAt &&
          ((item.createdAtMs || 0) - (current.createdAtMs || 0) || (item._id || "").localeCompare(current._id || "")) > 0);
      if (isNewer) latest.set(row.furnaceCode, item);
    }
  }
  for (const row of report.furnaceReports) {
    if (!row.latestTemp) row.latestTemp = latest.get(row.furnaceCode) || null;
  }
}

async function getDashboard(payload, actor) {
  const currentBizDate = todayBizDate();
  const bizDate = readBizDate(payload.bizDate, currentBizDate);
  const [report, products, pluginOverrides] = await Promise.all([
    loadDailyReport(bizDate, currentBizDate, actor, false), getProducts(), getPluginOverrides(),
  ]);
  await fillDashboardTemperatures(report, actor);
  return { report, products, pluginOverrides, canWrite: actor.canWrite };
}

async function getDailyReport(payload, actor) {
  const currentBizDate = todayBizDate();
  const bizDate = readBizDate(payload.bizDate, currentBizDate);
  const [report, pluginOverrides] = await Promise.all([
    loadDailyReport(bizDate, currentBizDate, actor, true), getPluginOverrides(),
  ]);
  return { ...report, pluginOverrides };
}

async function getRecordHints(payload, actor) {
  const bizDate = readBizDate(payload.bizDate, todayBizDate());
  const [outputs, energies] = await Promise.all([
    readDateRecords(COLLECTIONS.OUTPUTS, bizDate, {
      _id: true, bizDate: true, furnaceCode: true, shift: true, productCode: true,
      weightKg: true, recordedAt: true, createdAtMs: true, operatorId: true, operatorOpenId: true,
    }),
    fetchAll(COLLECTIONS.ENERGIES, { bizDate }),
  ]);
  return buildRecordHints({ outputs, energies, actor });
}

async function getRecordContext(payload, actor) {
  const [master, hints] = await Promise.all([getMasterData(), getRecordHints(payload, actor)]);
  return { ...master, hints, canWrite: actor.canWrite, writeGrant: actor.writeGrant || null, userId: actor.userId };
}

async function exportDailyCsv(payload, actor) {
  // 已安装旧客户端仍可导出小报表，兼容接口也不再上传云文件。
  const report = await getDailyReport(payload, actor);
  const csv = buildReportCsv(report, payload.exportType);
  if (Buffer.byteLength(JSON.stringify(csv), "utf8") > 900 * 1024) {
    throw new BusinessError("请更新小程序后在报表页导出");
  }
  return csv;
}

module.exports = {
  getDashboard,
  getDailyReport,
  getRecordHints,
  getRecordContext,
  exportDailyCsv,
};
