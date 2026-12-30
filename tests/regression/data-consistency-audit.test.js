"use strict";

/**
 * 回归测试：台账一致性、事务快照复核、燃气去重与分析统计边界。
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const { bootService } = require("../helpers/cloud-harness");
const { BIZ_DATE, PREV_BIZ_DATE } = require("../helpers/fixtures");
const operations = require("../../shared/operations");

async function bootSeeded() {
  const svc = bootService({ openid: "u-admin" });
  await svc.db.collection("users").doc("u-admin").set({ data: { role: "admin", active: true } });
  await svc.db.collection("users").doc("u-op1").set({ data: { role: "operator", active: true } });
  svc.setClock("2026-12-14T01:30:00Z");
  const init = await svc.call("initCollections", {});
  assert.equal(init.success, true, init.errMsg);
  svc.setClock("2026-12-14T02:00:00Z");
  return svc;
}

describe("计划取消缺少日历文档时的容错", () => {
  test("calendar 文档缺失时 cancelPlan 仍可正常取消计划", async () => {
    const svc = await bootSeeded();
    const created = await svc.call("operate", {
      op: "plan",
      furnaceCode: "F1",
      productCode: "奶黄",
      start: BIZ_DATE,
      end: "2026-12-16",
      target: 5000,
    });
    assert.equal(created.success, true, created.errMsg);

    // 模拟日历文档丢失或被外部清理
    svc.db.table("work_orders").delete("calendar_F1");

    const cancelled = await svc.call("operate", {
      op: "cancelPlan",
      id: created.data._id,
      revision: 1,
      reason: "产线调整",
    });
    assert.equal(cancelled.success, true, cancelled.errMsg);
    assert.equal(cancelled.data.cancelled, true);
    assert.equal(cancelled.data.reason, "产线调整");
  });
});

describe("燃气规范主键与旧随机主键在 history/gaps 中的口径一致", () => {
  test("规范主键已撤销且存在旧随机主键影子记录时，history 不再展示旧记录且 gaps 检出缺燃气", async () => {
    const svc = await bootSeeded();
    await svc.db.collection("energy_records").doc("legacy_random_1").set({
      data: { bizDate: BIZ_DATE, shift: "day", gasM3: 100, deleted: false, updatedAt: `${BIZ_DATE} 09:00:00` },
    });
    await svc.db.collection("energy_records").doc(`${BIZ_DATE}_day`).set({
      data: { bizDate: BIZ_DATE, shift: "day", gasM3: 200, deleted: true, revision: 2, updatedAt: `${BIZ_DATE} 09:30:00` },
    });

    const history = await svc.call("queryBook", { kind: "history", bizDate: BIZ_DATE });
    assert.equal(history.success, true, history.errMsg);
    assert.equal(history.data.filter((r) => r.table === "energy_records").length, 0);

    const gaps = await svc.call("queryBook", { kind: "gaps", bizDate: BIZ_DATE });
    assert.equal(gaps.success, true, gaps.errMsg);
    assert(gaps.data.some((g) => g.title === "白班 · 缺燃气"), "规范燃气撤销后漏填检查应报白班缺燃气");
  });

  test("同一班次存在多条旧随机主键燃气时，history 只保留 selectEnergyRecord 选中的有效记录", async () => {
    const svc = await bootSeeded();
    await svc.db.collection("energy_records").doc("legacy_1").set({
      data: { bizDate: BIZ_DATE, shift: "day", gasM3: 111, deleted: false, updatedAt: `${BIZ_DATE} 09:00:00` },
    });
    await svc.db.collection("energy_records").doc("legacy_2").set({
      data: { bizDate: BIZ_DATE, shift: "day", gasM3: 222, deleted: false, updatedAt: `${BIZ_DATE} 09:40:00` },
    });

    const history = await svc.call("queryBook", { kind: "history", bizDate: BIZ_DATE });
    const gasRows = history.data.filter((r) => r.table === "energy_records");
    assert.equal(gasRows.length, 1);
    assert.equal(gasRows[0]._id, "legacy_2");
    assert.equal(gasRows[0].gasM3, 222);
  });
});

describe("批次追溯与区间分析一致性", () => {
  test("trace 过滤未被窑炉引用的孤儿活跃批次及缺 endDate 的已结批次", async () => {
    const svc = await bootSeeded();
    await svc.db.collection("production_runs").doc("orphan_active").set({
      data: {
        furnaceCode: "F1",
        productCode: "H-106",
        startDate: PREV_BIZ_DATE,
        startTime: `${PREV_BIZ_DATE} 08:00:00`,
        endDate: "",
        endTime: "",
        status: "active",
      },
    });
    await svc.db.collection("production_runs").doc("broken_finished").set({
      data: {
        furnaceCode: "F2",
        productCode: "H-106",
        startDate: PREV_BIZ_DATE,
        startTime: `${PREV_BIZ_DATE} 08:00:00`,
        endDate: "",
        endTime: "",
        status: "finished",
      },
    });

    const trace = await svc.call("queryBook", { kind: "trace", bizDate: BIZ_DATE });
    assert.equal(trace.success, true, trace.errMsg);
    const ids = trace.data.map((r) => r._id);
    assert(!ids.includes("orphan_active"), "孤儿 active 批次不应出现在批次追溯中");
    assert(!ids.includes("broken_finished"), "无 endDate 的 finished 批次不应出现在批次追溯中");
  });

  test("analysis 对重复窑炉去重、排除无数据的已移除窑炉、容错缺失 eventTime 及 price=null", async () => {
    const svc = await bootSeeded();
    // 1. 注入历史重复 F1 文档
    const { _id: _ignoreId, ...f1 } = (await svc.db.collection("furnaces").doc("F1").get()).data;
    await svc.db.collection("furnaces").doc("z_dup_F1").set({ data: { ...f1, name: "旧1号炉" } });
    // 2. 移除无数据的停炉 F5
    assert.equal((await svc.call("manageMasterData", { entity: "furnace", op: "remove", id: "F5" })).success, true);
    // 3. 注入一条缺少 eventTime 的历史坏事件
    await svc.db.collection("process_events").doc("legacy_no_time").set({
      data: { bizDate: BIZ_DATE, shift: "day", furnaceCode: "F1", eventType: "转料", deleted: false },
    });

    const res = await svc.call("queryBook", {
      kind: "analysis",
      start: BIZ_DATE,
      end: BIZ_DATE,
      price: null,
    });
    assert.equal(res.success, true, res.errMsg);
    const report = res.data[0];
    assert.equal(report.energy.cost, null, "price 为 null 时气费应为 null 而非 0");
    const codes = report.utilization.map((u) => u.code);
    assert.equal(codes.filter((c) => c === "F1").length, 1, "重复窑炉不应重复计入利用率");
    assert(!codes.includes("F5"), "无数据且已移除的窑炉不应出现在利用率列表");
  });

  test("analysis 利用率先剔除损坏时间批次再排序，不让 NaN 打乱合法区间并低估运行时长", async () => {
    const svc = await bootSeeded();
    const finished = (startTime, endTime) => ({
      furnaceCode: "F2",
      productCode: "H-106",
      startDate: BIZ_DATE,
      startTime: `${BIZ_DATE} ${startTime}:00`,
      endDate: BIZ_DATE,
      endTime: `${BIZ_DATE} ${endTime}:00`,
      status: "finished",
    });
    // fetchAll 按 _id 升序返回：合法较晚区间、缺开始时间的坏区间、合法较早区间。
    // 旧实现用 NaN 参与排序会保留 [09:00, 09:30] 在 [08:00, 08:30] 之前，仅统计 0.5 小时。
    await svc.db.collection("production_runs").doc("run_a_valid_late").set({ data: finished("09:00", "09:30") });
    await svc.db.collection("production_runs").doc("run_m_missing_start").set({
      data: {
        furnaceCode: "F2", productCode: "H-106", startDate: "", startTime: "",
        endDate: BIZ_DATE, endTime: `${BIZ_DATE} 09:45:00`, status: "finished",
      },
    });
    await svc.db.collection("production_runs").doc("run_z_valid_early").set({ data: finished("08:00", "08:30") });

    const res = await svc.call("queryBook", {
      kind: "analysis", start: BIZ_DATE, end: BIZ_DATE, furnaceCode: "F2",
    });
    assert.equal(res.success, true, res.errMsg);
    const row = res.data[0].utilization.find((u) => u.code === "F2");
    assert(row, "F2 应出现在利用率列表");
    assert.equal(row.hours, 1, "两段各 0.5 小时的合法批次都应计入");
    assert.equal(row.percent, 50);
  });

  test("analysis 利用率忽略带有结束时间但未被窑炉引用的孤儿活跃批次", async () => {
    const svc = await bootSeeded();
    await svc.db.collection("production_runs").doc("run_a_finished").set({
      data: {
        furnaceCode: "F2", productCode: "H-106", startDate: BIZ_DATE,
        startTime: `${BIZ_DATE} 08:00:00`, endDate: BIZ_DATE, endTime: `${BIZ_DATE} 08:30:00`,
        status: "finished",
      },
    });
    // F2 已停炉且 currentRunId 为空，这条 active 记录即使误带 endTime 也不属于当前炉况。
    await svc.db.collection("production_runs").doc("run_z_orphan_active").set({
      data: {
        furnaceCode: "F2", productCode: "H-106", startDate: BIZ_DATE,
        startTime: `${BIZ_DATE} 08:45:00`, endDate: BIZ_DATE, endTime: `${BIZ_DATE} 09:30:00`,
        status: "active",
      },
    });

    const res = await svc.call("queryBook", {
      kind: "analysis", start: BIZ_DATE, end: BIZ_DATE, furnaceCode: "F2",
    });
    assert.equal(res.success, true, res.errMsg);
    const row = res.data[0].utilization.find((u) => u.code === "F2");
    assert(row);
    assert.equal(row.hours, 0.5, "孤儿 active 批次不应计入运行时长");
  });

  test("已移除窑炉在区间内仍有未关联批次的产量、温度或事件时保留在利用率列表", async () => {
    const cases = [
      {
        label: "产量",
        collection: "output_records",
        id: "out_removed_f5",
        data: {
          bizDate: BIZ_DATE, shift: "day", furnaceCode: "F5", productCode: "H-106",
          weightKg: 100, recordedAt: `${BIZ_DATE} 09:40:00`, deleted: false,
        },
      },
      {
        label: "温度",
        collection: "temperature_records",
        id: "tmp_removed_f5",
        data: {
          bizDate: BIZ_DATE, furnaceCode: "F5", measuredAt: `${BIZ_DATE} 09:40:00`,
          actualTemp: 1000, deleted: false,
        },
      },
      {
        label: "事件",
        collection: "process_events",
        id: "evt_removed_f5",
        data: {
          bizDate: BIZ_DATE, shift: "day", furnaceCode: "F5", eventType: "加料",
          eventTime: `${BIZ_DATE} 09:40:00`, deleted: false,
        },
      },
    ];
    for (const item of cases) {
      const svc = await bootSeeded();
      const removed = await svc.call("manageMasterData", { entity: "furnace", op: "remove", id: "F5" });
      assert.equal(removed.success, true, removed.errMsg);
      await svc.db.collection(item.collection).doc(item.id).set({ data: item.data });

      const res = await svc.call("queryBook", {
        kind: "analysis", start: BIZ_DATE, end: BIZ_DATE, furnaceCode: "F5",
      });
      assert.equal(res.success, true, res.errMsg);
      const row = res.data[0].utilization.find((u) => u.code === "F5");
      assert(row, `已移除窑炉有历史${item.label}时不应被利用率列表隐藏`);
      assert.equal(row.hours, 0);
    }
  });
});

describe("事务内快照复核与归属防呆", () => {
  test("historicalRun 在事务内复核批次快照，并发变更导致批次不再匹配时回退为空", async () => {
    const svc = await bootSeeded();
    await svc.db.collection("production_runs").doc("run_hist").set({
      data: {
        furnaceCode: "F3",
        productCode: "H-106",
        startDate: PREV_BIZ_DATE,
        startTime: `${PREV_BIZ_DATE} 08:00:00`,
        endDate: PREV_BIZ_DATE,
        endTime: `${PREV_BIZ_DATE} 20:00:00`,
        status: "finished",
      },
    });

    // 模拟在 fetchRunsForDate 读到 run_hist 后、事务读取 run_hist 前，run_hist 已被改成 15:00 结束
    const origRunTx = svc.db.runTransaction.bind(svc.db);
    svc.db.runTransaction = (work) => origRunTx(async (tx) => {
      const origCol = tx.collection.bind(tx);
      const wrappedTx = {
        collection(name) {
          const c = origCol(name);
          if (name !== "production_runs") return c;
          return {
            ...c,
            doc(id) {
              const d = c.doc(id);
              return {
                ...d,
                async get() {
                  const res = await d.get();
                  if (id === "run_hist" && res.data) {
                    return { data: { ...res.data, endTime: `${PREV_BIZ_DATE} 15:00:00` } };
                  }
                  return res;
                },
              };
            },
          };
        },
      };
      return work(wrappedTx);
    });

    const out = await svc.call("addOutputRecord", {
      furnaceCode: "F3",
      productCode: "H-106",
      weightKg: 50,
      bizDate: PREV_BIZ_DATE,
      timeStr: "18:00",
    });
    assert.equal(out.success, true, out.errMsg);
    assert.equal(out.data.runId, "", "事务快照中批次已不包含该时间点时，不得绑定过期 runId");
  });

  test("saveEnergyRecord 在旧随机主键于事务内不存在时回落使用规范主键", async () => {
    const svc = await bootSeeded();
    await svc.db.collection("energy_records").doc("legacy_gone").set({
      data: { bizDate: PREV_BIZ_DATE, shift: "day", gasM3: 100, updatedAt: `${PREV_BIZ_DATE} 10:00:00` },
    });

    const origRunTx = svc.db.runTransaction.bind(svc.db);
    svc.db.runTransaction = (work) => origRunTx(async (tx) => {
      const origCol = tx.collection.bind(tx);
      const wrappedTx = {
        collection(name) {
          const c = origCol(name);
          if (name !== "energy_records") return c;
          return {
            ...c,
            doc(id) {
              const d = c.doc(id);
              return {
                ...d,
                async get() {
                  if (id === "legacy_gone") return { data: null };
                  return d.get();
                },
              };
            },
          };
        },
      };
      return work(wrappedTx);
    });

    const saved = await svc.call("saveEnergyRecord", { bizDate: PREV_BIZ_DATE, shift: "day", gasM3: 300 });
    assert.equal(saved.success, true, saved.errMsg);
    assert.equal(saved.data._id, `${PREV_BIZ_DATE}_day`, "旧文档在事务中已消失时应使用规范主键而非旧随机主键");
  });

  test("记录缺少 operatorOpenId 时空 openId 非管理员不能通过 correct 绕过权限", async () => {
    const store = {
      get: async () => ({
        _id: "out_orphan",
        bizDate: BIZ_DATE,
        weightKg: 10,
        operatorOpenId: "",
        revision: 0,
      }),
      put: async () => { throw new Error("should not reach put"); },
    };
    await assert.rejects(
      () => operations.execute(
        store,
        { op: "correct", table: "output_records", id: "out_orphan", weightKg: 20, revision: 0, reason: "测试" },
        { openId: "", role: "operator", canWrite: true, canManage: false },
        { bizDate: BIZ_DATE, nowStr: `${BIZ_DATE} 10:00:00`, nowMs: 1, operatorOpenId: "" }
      ),
      (err) => err.code === "FORBIDDEN"
    );
  });

  test("看板补充昨日最后测温在同时间点按 createdAtMs 稳定取最新一条", async () => {
    const svc = await bootSeeded();
    await svc.db.collection("temperature_records").doc("t_later_id_older_ms").set({
      data: {
        bizDate: PREV_BIZ_DATE,
        furnaceCode: "F2",
        furnaceName: "2号炉",
        measuredAt: `${PREV_BIZ_DATE} 15:00:00`,
        actualTemp: 1000,
        statusTag: "正常",
        createdAtMs: 100,
        deleted: false,
      },
    });
    await svc.db.collection("temperature_records").doc("t_earlier_id_newer_ms").set({
      data: {
        bizDate: PREV_BIZ_DATE,
        furnaceCode: "F2",
        furnaceName: "2号炉",
        measuredAt: `${PREV_BIZ_DATE} 15:00:00`,
        actualTemp: 1100,
        statusTag: "异常",
        createdAtMs: 200,
        deleted: false,
      },
    });

    const dash = await svc.call("getDashboard", { bizDate: BIZ_DATE });
    assert.equal(dash.success, true, dash.errMsg);
    const f2 = dash.data.report.furnaceReports.find((f) => f.furnaceCode === "F2");
    assert.equal(f2.latestTemp._id, "t_earlier_id_newer_ms");
    assert.equal(f2.latestTemp.actualTemp, 1100);
  });
});
