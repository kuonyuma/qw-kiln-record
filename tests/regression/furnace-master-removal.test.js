"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const {
  buildSwitchPlan,
  prepareOutputCreation,
  prepareTempCreation,
  prepareEventCreation,
  prepareMasterMutation,
} = require("../../shared/domainRules");
const { buildDailyReport } = require("../../shared/reportCalc");
const { resolveFurnaceVisual } = require("../../miniprogram/utils/statusTheme");
const { bootService } = require("../helpers/cloud-harness");
const { BIZ_DATE, furnace, output, run: makeRun } = require("../helpers/fixtures");

const NOW_STR = `${BIZ_DATE} 10:00:00`;
const RULE_CTX = { bizDate: BIZ_DATE, shift: "day", nowStr: NOW_STR, nowMs: 1797213600000, operatorOpenId: "u-admin" };

function temp(overrides = {}) {
  return {
    _id: "tmp1",
    bizDate: BIZ_DATE,
    furnaceCode: "F2",
    furnaceName: "2号炉",
    measuredAt: `${BIZ_DATE} 09:00:00`,
    actualTemp: 1200,
    furnaceTemp: 1210,
    avgFurnaceTemp: 1205,
    statusTag: "正常",
    deleted: false,
    ...overrides,
  };
}

function makeEvent(overrides = {}) {
  return {
    _id: "evt1",
    bizDate: BIZ_DATE,
    shift: "day",
    furnaceCode: "F2",
    furnaceName: "2号炉",
    eventType: "加料",
    eventTime: `${BIZ_DATE} 09:30:00`,
    detail: "正常加料",
    deleted: false,
    ...overrides,
  };
}

function withMockWxStorage(fn) {
  const prevWx = global.wx;
  const store = new Map();
  global.wx = {
    getStorageSync: (k) => (store.has(k) ? structuredClone(store.get(k)) : ""),
    setStorageSync: (k, v) => { store.set(k, structuredClone(v)); },
  };
  return Promise.resolve()
    .then(() => fn(store))
    .finally(() => { global.wx = prevWx; });
}

describe("窑炉基础资料移除与恢复规则", () => {
  test("停炉窑炉按 _id 或 code 移除均解析到真实 _id 并采用软删除", () => {
    const existingFurnaces = [
      { _id: "f_2", code: "F2", name: "2号炉", active: true, status: "stopped", currentRunId: "" },
    ];
    const byId = prepareMasterMutation(
      { entity: "furnace", op: "remove", id: "f_2" },
      { nowStr: NOW_STR, existingFurnaces }
    );
    assert.equal(byId.kind, "softRemove");
    assert.equal(byId.targetId, "f_2");
    assert.deepEqual(byId.patch, { active: false, updatedAt: NOW_STR });
    assert.deepEqual(byId.result, { removed: true, id: "f_2" });

    const byCode = prepareMasterMutation(
      { entity: "furnace", op: "remove", id: "F2" },
      { nowStr: NOW_STR, existingFurnaces }
    );
    assert.equal(byCode.kind, "softRemove");
    assert.equal(byCode.targetId, "f_2");
    assert.deepEqual(byCode.result, { removed: true, id: "f_2" });
  });

  test("移除不存在的窑炉抛出 BusinessError", () => {
    assert.throws(
      () => prepareMasterMutation(
        { entity: "furnace", op: "remove", id: "F999" },
        { nowStr: NOW_STR, existingFurnaces: [{ _id: "f_1", code: "F1", name: "1号炉", active: true, status: "stopped", currentRunId: "" }] }
      ),
      /未找到对应窑炉/
    );
  });

  test("运行中的窑炉不能移除", () => {
    assert.throws(
      () => prepareMasterMutation(
        { entity: "furnace", op: "remove", id: "F1" },
        { existingFurnaces: [{ _id: "F1", code: "F1", name: "1号炉", active: true, status: "running", currentRunId: "run1" }] }
      ),
      /运行中的窑炉不能移除/
    );
  });

  test("重新添加同名隐藏窑炉应原位激活并刷新 updatedAt", () => {
    const plan = prepareMasterMutation(
      { entity: "furnace", op: "add", item: { name: "2号炉" } },
      { nowStr: NOW_STR, existingFurnaces: [{ _id: "f_2", code: "F2", name: "2号炉", active: false, status: "stopped", currentRunId: "" }] }
    );
    assert.equal(plan.kind, "reactivate");
    assert.equal(plan.targetId, "f_2");
    assert.deepEqual(plan.patch, { active: true, updatedAt: NOW_STR });
  });

  test("残留运行状态或活跃批次的隐藏窑炉拒绝原位激活", () => {
    assert.throws(
      () => prepareMasterMutation(
        { entity: "furnace", op: "add", item: { name: "2号炉" } },
        { nowStr: NOW_STR, existingFurnaces: [{ _id: "f_2", code: "F2", name: "2号炉", active: false, status: "running", currentRunId: "run_stale" }] }
      ),
      /未结束的运行状态/
    );
  });
});

describe("已移除窑炉的规则层写入拦截", () => {
  const inactiveFurnace = furnace({
    _id: "F2",
    code: "F2",
    name: "2号炉",
    active: false,
    status: "stopped",
    currentProduct: "",
    currentRunId: "",
  });

  test("buildSwitchPlan / prepareOutputCreation / prepareTempCreation / prepareEventCreation 均拒绝已移除窑炉", () => {
    assert.throws(
      () => buildSwitchPlan(inactiveFurnace, { furnaceCode: "F2", actionType: "start", newProduct: "H-106" }, RULE_CTX),
      (err) => err.code === "FURNACE_INACTIVE" && /已移除/.test(err.message)
    );
    assert.throws(
      () => prepareOutputCreation(inactiveFurnace, { furnaceCode: "F2", productCode: "H-106", weightKg: 100 }, RULE_CTX),
      (err) => err.code === "FURNACE_INACTIVE" && /已移除/.test(err.message)
    );
    assert.throws(
      () => prepareTempCreation(inactiveFurnace, { furnaceCode: "F2", actualTemp: 1200 }, RULE_CTX),
      (err) => err.code === "FURNACE_INACTIVE" && /已移除/.test(err.message)
    );
    assert.throws(
      () => prepareEventCreation(inactiveFurnace, { furnaceCode: "F2", eventType: "加料", detail: "测试" }, RULE_CTX),
      (err) => err.code === "FURNACE_INACTIVE" && /已移除/.test(err.message)
    );
  });
});

describe("隐藏窑炉的日报可见性与 active 字段", () => {
  const activeF1 = furnace({ _id: "F1", code: "F1", active: true, currentRunId: "" });
  const hiddenF2 = furnace({
    _id: "F2",
    code: "F2",
    name: "2号炉",
    sortOrder: 2,
    active: false,
    status: "stopped",
    currentProduct: "",
    currentRunId: "",
  });

  test("隐藏且当天没有数据的窑炉不再出现在日报，有效窑炉带有 active: true", () => {
    const report = buildDailyReport({
      bizDate: BIZ_DATE,
      currentBizDate: BIZ_DATE,
      furnaces: [activeF1, hiddenF2],
      outputs: [],
      temperatures: [],
      events: [],
      energies: [],
      runs: [],
    });
    assert.deepEqual(report.furnaceReports.map((row) => row.furnaceCode), ["F1"]);
    assert.equal(report.furnaceReports[0].active, true);
  });

  test("隐藏但当天仍有产量的历史窑炉保留产量并标记 active: false", () => {
    const report = buildDailyReport({
      bizDate: BIZ_DATE,
      currentBizDate: BIZ_DATE,
      furnaces: [activeF1, hiddenF2],
      outputs: [
        output({
          _id: "out_f2",
          furnaceCode: "F2",
          furnaceName: "2号炉",
          runId: "",
          productCode: "H-106",
          weightKg: 80,
          recordedAt: `${BIZ_DATE} 09:00:00`,
        }),
      ],
      temperatures: [],
      events: [],
      energies: [],
      runs: [],
    });
    assert.deepEqual(report.furnaceReports.map((row) => row.furnaceCode), ["F1", "F2"]);
    assert.equal(report.furnaceReports.find((row) => row.furnaceCode === "F2").active, false);
    assert.equal(report.grandTotalWeightKg, 80);
  });

  test("仅温度、仅事件或跨日批次的历史数据也会保留隐藏窑炉", () => {
    const tempOnly = buildDailyReport({
      bizDate: BIZ_DATE,
      currentBizDate: BIZ_DATE,
      furnaces: [activeF1, hiddenF2],
      outputs: [],
      temperatures: [temp({ _id: "tmp_f2", furnaceCode: "F2", furnaceName: "2号炉" })],
      events: [],
      energies: [],
      runs: [],
    });
    assert.deepEqual(tempOnly.furnaceReports.map((r) => [r.furnaceCode, r.active]), [["F1", true], ["F2", false]]);

    const eventOnly = buildDailyReport({
      bizDate: BIZ_DATE,
      currentBizDate: BIZ_DATE,
      furnaces: [activeF1, hiddenF2],
      outputs: [],
      temperatures: [],
      events: [makeEvent({ _id: "evt_f2", furnaceCode: "F2", furnaceName: "2号炉" })],
      energies: [],
      runs: [],
    });
    assert.deepEqual(eventOnly.furnaceReports.map((r) => [r.furnaceCode, r.active]), [["F1", true], ["F2", false]]);

    const runOnly = buildDailyReport({
      bizDate: BIZ_DATE,
      currentBizDate: BIZ_DATE,
      furnaces: [activeF1, hiddenF2],
      outputs: [],
      temperatures: [],
      events: [],
      energies: [],
      runs: [
        makeRun({
          _id: "run_f2_hist",
          furnaceCode: "F2",
          productCode: "H-106",
          startDate: "2026-12-12",
          startTime: "2026-12-12 08:00:00",
          endDate: BIZ_DATE,
          endTime: `${BIZ_DATE} 11:00:00`,
          status: "finished",
        }),
      ],
    });
    assert.deepEqual(runOnly.furnaceReports.map((r) => [r.furnaceCode, r.active]), [["F1", true], ["F2", false]]);
    assert.deepEqual(runOnly.runSummaries.map((r) => r.runId), ["run_f2_hist"]);
  });

  test("已删除记录不会把隐藏窑炉重新带回日报", () => {
    const report = buildDailyReport({
      bizDate: BIZ_DATE,
      currentBizDate: BIZ_DATE,
      furnaces: [activeF1, hiddenF2],
      outputs: [output({ _id: "out_del", furnaceCode: "F2", deleted: true })],
      temperatures: [temp({ _id: "tmp_del", furnaceCode: "F2", deleted: true })],
      events: [makeEvent({ _id: "evt_del", furnaceCode: "F2", deleted: true })],
      energies: [],
      runs: [],
    });
    assert.deepEqual(report.furnaceReports.map((row) => row.furnaceCode), ["F1"]);
  });

  test("视觉主题对已移除历史窑炉给出明确状态标记", () => {
    const visual = resolveFurnaceVisual({ active: false, status: "stopped" });
    assert.equal(visual.cardTone, "stopped");
    assert(visual.badges.some((b) => b.text === "已移除"));
  });
});

async function bootSeededService() {
  const svc = bootService({ openid: "u-admin" });
  await svc.db.collection("users").doc("u-admin").set({ data: { role: "admin", active: true } });
  svc.setClock("2026-12-14T01:30:00Z");
  const init = await svc.call("initCollections", {});
  assert.equal(init.success, true, init.errMsg);
  return svc;
}

describe("云端基础资料中的窑炉移除与写入拦截", () => {
  test("移除后拒绝写接口与离线回放，但保留历史报表且允许历史纠错", async () => {
    const svc = await bootSeededService();
    await svc.db.collection("output_records").doc("out_f2_history").set({
      data: {
        bizDate: BIZ_DATE,
        shift: "day",
        leaderName: "阳长发",
        furnaceCode: "F2",
        furnaceName: "2号炉",
        runId: "",
        productCode: "H-106",
        weightKg: 80,
        recordedAt: `${BIZ_DATE} 09:00:00`,
        createdAtMs: 1,
        operatorOpenId: "u-admin",
        deleted: false,
        note: "",
      },
    });

    const removed = await svc.call("manageMasterData", { entity: "furnace", op: "remove", id: "F2" });
    assert.equal(removed.success, true, removed.errMsg);

    const master = await svc.call("getMasterData", {});
    assert(!master.data.furnaces.some((row) => row.code === "F2"), "移除后的窑炉不应出现在基础资料里");

    const report = await svc.call("getDailyReport", { bizDate: BIZ_DATE });
    const f2Report = report.data.furnaceReports.find((row) => row.furnaceCode === "F2");
    assert(f2Report, "有当天数据的窑炉仍需保留在日报");
    assert.equal(f2Report.active, false);
    assert.equal(report.data.grandTotalWeightKg, 80);

    // 移除后，所有写入口必须拒绝，且不能把窑炉改回 running
    const sw = await svc.call("switchFurnaceState", { furnaceCode: "F2", actionType: "start", newProduct: "H-106" });
    assert.equal(sw.success, false);
    assert.equal(sw.code, "FURNACE_INACTIVE");

    const addOut = await svc.call("addOutputRecord", { furnaceCode: "F2", productCode: "H-106", weightKg: 50 });
    assert.equal(addOut.success, false);
    assert.equal(addOut.code, "FURNACE_INACTIVE");

    const addTmp = await svc.call("addTempRecord", { furnaceCode: "F2", actualTemp: 1200 });
    assert.equal(addTmp.success, false);
    assert.equal(addTmp.code, "FURNACE_INACTIVE");

    const addEvt = await svc.call("addProcessEvent", { furnaceCode: "F2", eventType: "加料", detail: "测试" });
    assert.equal(addEvt.success, false);
    assert.equal(addEvt.code, "FURNACE_INACTIVE");

    // 离线 outbox 回放已排队的 addOutputRecord 同样被拒绝并标记冲突，不自动开炉
    await withMockWxStorage(async () => {
      const outbox = require("../../miniprogram/core/outbox");
      outbox.save("env-test", "addOutputRecord", {
        offlineOwner: "u-admin",
        clientRequestId: "offline-f2-1",
        furnaceCode: "F2",
        productCode: "H-106",
        weightKg: 60,
        bizDate: BIZ_DATE,
        shift: "day",
        timeStr: "09:10",
      });
      const adapter = {
        async getAccess() {
          const res = await svc.call("getAccess", {});
          return res.data;
        },
        async addOutputRecord(body) {
          const res = await svc.call("addOutputRecord", body);
          if (!res.success) {
            const err = new Error(res.errMsg);
            err.code = res.code;
            throw err;
          }
          return res.data;
        },
      };
      await outbox.flush("env-test", "u-admin", adapter);
      const pending = outbox.list("env-test", "u-admin");
      assert.equal(pending.length, 1);
      assert.match(pending[0].conflict, /已移除/);
    });

    const f2DocAfterWrites = (await svc.db.collection("furnaces").doc("F2").get()).data;
    assert.equal(f2DocAfterWrites.active, false);
    assert.equal(f2DocAfterWrites.status, "stopped");
    assert.equal(f2DocAfterWrites.currentRunId, "");

    // 历史纠错走 operate correct，不受窑炉移除影响
    const corrected = await svc.call("operate", {
      op: "correct",
      table: "output_records",
      id: "out_f2_history",
      weightKg: 85,
      note: "复核修正",
      revision: 0,
      reason: "称重复核",
    });
    assert.equal(corrected.success, true, corrected.errMsg);
    assert.equal(corrected.data.weightKg, 85);

    // 重新添加同名窑炉恢复并刷新 updatedAt
    svc.setClock("2026-12-14T03:00:00Z");
    const readded = await svc.call("manageMasterData", { entity: "furnace", op: "add", item: { name: "2号炉" } });
    assert.equal(readded.success, true, readded.errMsg);
    assert.equal(readded.data._id, "F2");
    const restoredDoc = (await svc.db.collection("furnaces").doc("F2").get()).data;
    assert.equal(restoredDoc.active, true);
    assert.equal(restoredDoc.updatedAt, "2026-12-14 11:00:00");
  });

  test("并发时序下：事务外读到停炉、入事务前被开炉，事务内必须拒绝移除", async () => {
    const svc = await bootSeededService();
    const originalRunTransaction = svc.db.runTransaction.bind(svc.db);
    let injected = false;
    svc.db.runTransaction = async (work) => {
      if (!injected) {
        injected = true;
        // 模拟 catalogMutation 已在事务外读到 F2=stopped 和 catalog.revision，
        // 紧接着并发开炉提交（不递增 catalog.revision），随后移除进入事务。
        const started = await svc.call("switchFurnaceState", {
          furnaceCode: "F2",
          actionType: "start",
          newProduct: "KO-7",
        });
        assert.equal(started.success, true, started.errMsg);
      }
      return originalRunTransaction(work);
    };

    const res = await svc.call("manageMasterData", { entity: "furnace", op: "remove", id: "F2" });
    assert.equal(res.success, false);
    assert.match(res.errMsg, /运行中的窑炉不能移除/);

    const f2Doc = (await svc.db.collection("furnaces").doc("F2").get()).data;
    assert.equal(f2Doc.active, true);
    assert.equal(f2Doc.status, "running");
    assert(f2Doc.currentRunId, "并发开炉后的活跃批次应保留且炉子未被隐藏");
  });

  test("移除不存在的窑炉或配置项返回失败而非静默成功", async () => {
    const svc = await bootSeededService();
    const missingFurnace = await svc.call("manageMasterData", { entity: "furnace", op: "remove", id: "F999" });
    assert.equal(missingFurnace.success, false);
    assert.match(missingFurnace.errMsg, /未找到对应窑炉/);

    const missingProduct = await svc.call("manageMasterData", { entity: "product", op: "remove", id: "nonexistent_prod" });
    assert.equal(missingProduct.success, false);
    assert.match(missingProduct.errMsg, /未找到对应配置项/);
  });

  test("存在历史重复窑炉文档时，manageMasterData 按 uniqueBy(code) 一致选中规范文档", async () => {
    const svc = await bootSeededService();
    const { _id: _ignoreId, ...f2 } = (await svc.db.collection("furnaces").doc("F2").get()).data;
    // 插入一条排序靠后的历史重复文档（隐藏态、旧名称），getFurnaces 会按 uniqueBy(code) 忽略它
    await svc.db.collection("furnaces").doc("z_dup_F2").set({
      data: { ...f2, name: "旧2号炉", active: false, status: "stopped", currentRunId: "" },
    });

    // 若未 uniqueBy 去重，移除 z_dup_F2 会误操作影子文档；去重后应视为不存在
    const removeShadow = await svc.call("manageMasterData", { entity: "furnace", op: "remove", id: "z_dup_F2" });
    assert.equal(removeShadow.success, false);
    assert.match(removeShadow.errMsg, /未找到对应窑炉/);

    // 正常移除和恢复都操作规范文档 F2
    const removed = await svc.call("manageMasterData", { entity: "furnace", op: "remove", id: "F2" });
    assert.equal(removed.success, true, removed.errMsg);
    assert.equal((await svc.db.collection("furnaces").doc("F2").get()).data.active, false);

    const restored = await svc.call("manageMasterData", { entity: "furnace", op: "add", item: { name: "2号炉" } });
    assert.equal(restored.success, true, restored.errMsg);
    assert.equal(restored.data._id, "F2");
    assert.equal((await svc.db.collection("furnaces").doc("F2").get()).data.active, true);
  });

  test("运行中的窑炉不能通过管理接口移除", async () => {
    const svc = await bootSeededService();
    const res = await svc.call("manageMasterData", { entity: "furnace", op: "remove", id: "F1" });
    assert.equal(res.success, false);
    assert.match(res.errMsg, /运行中的窑炉不能移除/);
    const master = await svc.call("getMasterData", {});
    assert(master.data.furnaces.some((row) => row.code === "F1"));
  });
});

describe("本地存储驱动的窑炉移除边界", () => {
  test("按 code 移除真实生效、不存在目标报错、移除后写入口被拦截", async () => {
    await withMockWxStorage(async () => {
      const localAdapter = require("../../miniprogram/core/storage/localAdapter");
      localAdapter.resetDemoData();

      // 本地种子中 2号炉 _id 为 f_2，按 code="F2" 移除应真正修改 f_2
      const removed = await localAdapter.manageMasterData({ entity: "furnace", op: "remove", id: "F2" });
      assert.equal(removed.id, "f_2");
      const master = await localAdapter.getMasterData();
      assert(!master.furnaces.some((f) => f.code === "F2"), "按 code 移除后 F2 应从基础资料消失");

      // 移除不存在的窑炉与产品应报错而非静默成功
      await assert.rejects(
        () => localAdapter.manageMasterData({ entity: "furnace", op: "remove", id: "F999" }),
        /未找到对应窑炉/
      );
      await assert.rejects(
        () => localAdapter.manageMasterData({ entity: "product", op: "remove", id: "prod_missing" }),
        /未找到对应配置项/
      );

      // 移除后本地写入口全部拦截
      await assert.rejects(
        () => localAdapter.switchFurnaceState({ furnaceCode: "F2", actionType: "start", newProduct: "H-106" }),
        (err) => err.code === "FURNACE_INACTIVE"
      );
      await assert.rejects(
        () => localAdapter.addOutputRecord({ furnaceCode: "F2", productCode: "H-106", weightKg: 100 }),
        (err) => err.code === "FURNACE_INACTIVE"
      );
      await assert.rejects(
        () => localAdapter.addTempRecord({ furnaceCode: "F2", actualTemp: 1200 }),
        (err) => err.code === "FURNACE_INACTIVE"
      );
      await assert.rejects(
        () => localAdapter.addProcessEvent({ furnaceCode: "F2", eventType: "加料", detail: "测试" }),
        (err) => err.code === "FURNACE_INACTIVE"
      );
    });
  });
});
