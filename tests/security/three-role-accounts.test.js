"use strict";

/**
 * 三角色账号体系：一般工人只读、管理者授权写入、系统管理员管理账号。
 */
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const { bootService } = require("../helpers/cloud-harness");
const operations = require("../../shared/operations");
const { ROLES, WRITE_GRANT_MANAGER_MAX_MS } = require("../../shared/constants");

const BIZ_DATE = "2026-12-14";
const NOW = "2026-12-14T01:30:00Z";
const NOW_MS = Date.parse(NOW);
const GRANT_REASON = "协助当班录入";

function longGrant(overrides = {}) {
  return {
    untilMs: null, grantedBy: "test", grantedAt: "2026-12-14 09:00:00", reason: "测试授权", ...overrides,
  };
}

function writer(overrides = {}) {
  return { role: "worker", writeGrant: longGrant(overrides) };
}

async function seedUsers(svc, users) {
  for (const [openid, spec] of Object.entries(users)) {
    const data = typeof spec === "string" ? { role: spec, active: true } : { active: true, ...spec };
    await svc.db.collection("users").doc(openid).set({ data });
  }
}

async function bootSeeded(openid, users = { [openid]: "admin" }) {
  const svc = bootService({ openid: "bootstrap-admin" });
  await seedUsers(svc, { "bootstrap-admin": "admin", ...users });
  svc.setClock(NOW);
  const init = await svc.call("initCollections", {});
  assert.equal(init.success, true, init.errMsg);
  svc.setOpenId(openid);
  return svc;
}

function mockUsersCollectionError(svc, message, code) {
  const originalCollection = svc.db.collection.bind(svc.db);
  svc.db.collection = (name) => {
    if (name !== "users") return originalCollection(name);
    return {
      doc: () => ({
        get: async () => {
          const error = new Error(message);
          error.errMsg = message;
          if (code) error.code = code;
          throw error;
        },
      }),
    };
  };
}

function createFakeStore(docs) {
  const map = new Map(Object.entries(docs).map(([id, doc]) => [id, { _id: id, ...doc }]));
  return {
    async get(collection, id) {
      const doc = map.get(id);
      return doc ? structuredClone(doc) : null;
    },
    async list() {
      return [...map.values()].map((doc) => structuredClone(doc));
    },
    async put(collection, id, doc) {
      const saved = { _id: id, ...doc };
      map.set(id, structuredClone(saved));
      return saved;
    },
    async master() { return null; },
    isBootstrap() { return false; },
    hasBootstrapAdmins() { return false; },
  };
}

describe("三角色访问上下文", () => {
  test("一般工人默认只读，管理者可管理业务，系统管理员拥有系统权限", async () => {
    const svc = await bootSeeded("u-worker", {
      "u-worker": "worker", "u-manager": "manager", "u-admin": "admin",
    });

    let res = await svc.call("getAccess", {});
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.role, ROLES.WORKER);
    assert.equal(res.data.canWrite, false);
    assert.equal(res.data.canManageBusiness, false);
    assert.equal(res.data.canManage, false);
    assert.equal(res.data.writeGrant, null);

    svc.setOpenId("u-manager");
    res = await svc.call("getAccess", {});
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.role, ROLES.MANAGER);
    assert.equal(res.data.canWrite, true);
    assert.equal(res.data.canManageBusiness, true);
    assert.equal(res.data.canManage, false);

    svc.setOpenId("u-admin");
    res = await svc.call("getAccess", {});
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.role, ROLES.ADMIN);
    assert.equal(res.data.canWrite, true);
    assert.equal(res.data.canManageBusiness, true);
    assert.equal(res.data.canManage, true);
  });

  test("停用账号不再获得角色和任何权限", async () => {
    const svc = await bootSeeded("u-disabled", {
      "u-disabled": { role: "manager", active: false },
    });
    const res = await svc.call("getAccess", {});
    assert.equal(res.success, false);
    assert.equal(res.code, "ACCESS_PENDING");
  });

  test("迁移前兼容识别旧角色，旧 operator 临时保留长期写入能力", async () => {
    const svc = await bootSeeded("u-viewer", {
      "u-viewer": "viewer", "u-operator": "operator", "u-leader": "leader",
    });

    let res = await svc.call("getAccess", {});
    assert.equal(res.data.role, ROLES.WORKER);
    assert.equal(res.data.canWrite, false);

    svc.setOpenId("u-operator");
    res = await svc.call("getAccess", {});
    assert.equal(res.data.role, ROLES.WORKER);
    assert.equal(res.data.canWrite, true);
    assert.equal(res.data.writeGrant.untilMs, null);
    assert.equal(Object.prototype.hasOwnProperty.call(res.data.writeGrant, "grantedBy"), false);

    svc.setOpenId("u-leader");
    res = await svc.call("getAccess", {});
    assert.equal(res.data.role, ROLES.MANAGER);
    assert.equal(res.data.canManageBusiness, true);
    assert.equal(res.data.canManage, false);
  });

  test("缺失 users 集合且错误信息不含错误码时按待授权拦截而不崩溃", async () => {
    const svc = bootService({ openid: "u-new" });
    svc.setClock(NOW);
    mockUsersCollectionError(svc, "collection does not exist");
    const res = await svc.call("getAccess", {});
    assert.equal(res.success, false);
    assert.equal(res.code, "ACCESS_PENDING");
  });

  test("非集合缺失错误不会被 getAccess 吞掉", async () => {
    const svc = bootService({ openid: "u-new" });
    svc.setClock(NOW);
    mockUsersCollectionError(svc, "collection does exist");
    const originalError = console.error;
    console.error = () => {};
    try {
      const res = await svc.call("getAccess", {});
      assert.equal(res.success, false);
      assert.equal(res.code, "SERVICE_ERROR");
    } finally {
      console.error = originalError;
    }
  });
});

describe("写入授权生命周期", () => {
  test("管理者可给一般工人授予限时写入权限，授权后即可录入且不获得管理权限", async () => {
    const svc = await bootSeeded("u-manager", {
      "u-manager": "manager", "u-worker": "worker",
    });
    const untilMs = Date.parse("2026-12-16T01:30:00Z");
    const granted = await svc.call("operate", {
      op: "grantWrite", openId: "u-worker", untilMs, reason: GRANT_REASON, revision: 0,
    });
    assert.equal(granted.success, true, granted.errMsg);
    assert.equal(granted.data.role, ROLES.WORKER);
    assert.equal(granted.data.writeGrant.untilMs, untilMs);
    assert.equal(granted.data.revision, 1);

    svc.setOpenId("u-worker");
    let res = await svc.call("getAccess", {});
    assert.equal(res.data.role, ROLES.WORKER);
    assert.equal(res.data.canWrite, true);
    assert.equal(res.data.canManageBusiness, false);
    assert.equal(res.data.canManage, false);
    assert.equal(res.data.writeGrant.untilMs, untilMs);
    assert.equal(Object.prototype.hasOwnProperty.call(res.data.writeGrant, "grantedBy"), false);

    const context = await svc.call("getRecordContext", { bizDate: BIZ_DATE });
    assert.equal(context.success, true, context.errMsg);
    assert.equal(context.data.canWrite, true);
    assert.equal(context.data.writeGrant.untilMs, untilMs);
    assert.equal(Object.prototype.hasOwnProperty.call(context.data.writeGrant, "grantedBy"), false);

    const temp = await svc.call("addTempRecord", { furnaceCode: "F1", actualTemp: 1050 });
    assert.equal(temp.success, true, temp.errMsg);

    const workerManage = await svc.call("operate", {
      op: "grantWrite", openId: "u-worker", untilMs, reason: "越权", revision: 1,
    });
    assert.equal(workerManage.success, false);
    assert.equal(workerManage.code, "FORBIDDEN");
  });

  test("管理者授权最长 7 天且不能长期授权，系统管理员可长期授权", async () => {
    const svc = await bootSeeded("u-manager", {
      "u-manager": "manager", "u-worker": "worker", "u-admin": "admin",
    });
    const tooLong = NOW_MS + WRITE_GRANT_MANAGER_MAX_MS + 1000;
    let res = await svc.call("operate", {
      op: "grantWrite", openId: "u-worker", untilMs: tooLong, reason: GRANT_REASON, revision: 0,
    });
    assert.equal(res.success, false);
    assert.equal(res.code, "FORBIDDEN");

    res = await svc.call("operate", {
      op: "grantWrite", openId: "u-worker", untilMs: null, reason: GRANT_REASON, revision: 0,
    });
    assert.equal(res.success, false);
    assert.equal(res.code, "FORBIDDEN");

    res = await svc.call("operate", {
      op: "grantWrite", openId: "u-worker", untilMs: NOW_MS + 1000, reason: "", revision: 0,
    });
    assert.equal(res.success, false);
    assert.match(res.errMsg, /授权原因/);

    svc.setOpenId("u-admin");
    res = await svc.call("operate", {
      op: "grantWrite", openId: "u-worker", untilMs: null, reason: "长期协助录入", revision: 0,
    });
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.writeGrant.untilMs, null);
    assert.equal(res.data.revision, 1);
  });

  test("管理者只能给启用中的一般工人授权，且不能给本人授权", async () => {
    const svc = await bootSeeded("u-manager", {
      "u-manager": "manager", "u-admin": "admin", "u-worker": "worker",
      "u-stopped": { role: "worker", active: false },
    });
    const untilMs = NOW_MS + 24 * 60 * 60 * 1000;
    for (const [openId, pattern] of [["u-admin", /一般工人/], ["u-stopped", /不存在或已停用/]]) {
      const res = await svc.call("operate", {
        op: "grantWrite", openId, untilMs, reason: GRANT_REASON, revision: 0,
      });
      assert.equal(res.success, false, openId);
      assert.match(res.errMsg, pattern, openId);
    }
    const self = await svc.call("operate", {
      op: "grantWrite", openId: "u-manager", untilMs, reason: GRANT_REASON, revision: 0,
    });
    assert.equal(self.success, false);
    assert.equal(self.code, "FORBIDDEN");
  });

  test("授权到期后自动恢复只读并拒绝写入", async () => {
    const svc = await bootSeeded("u-worker", {
      "u-manager": "manager",
      "u-worker": writer({ untilMs: Date.parse("2026-12-15T01:30:00Z") }),
    });
    svc.setClock("2026-12-14T02:00:00Z");
    assert.equal((await svc.call("addTempRecord", { furnaceCode: "F1", actualTemp: 1050 })).success, true);

    svc.setClock("2026-12-15T02:00:00Z");
    const access = await svc.call("getAccess", {});
    assert.equal(access.data.canWrite, false);
    assert.equal(access.data.writeGrant, null);
    const denied = await svc.call("addTempRecord", { furnaceCode: "F1", actualTemp: 1060 });
    assert.equal(denied.success, false);
    assert.equal(denied.code, "FORBIDDEN");
    assert.match(denied.errMsg, /只读|查看权限/);
  });

  test("管理者收回写入权限后下一次请求立即生效", async () => {
    const svc = await bootSeeded("u-worker", {
      "u-manager": "manager", "u-worker": writer(),
    });
    assert.equal((await svc.call("addTempRecord", { furnaceCode: "F1", actualTemp: 1050 })).success, true);

    svc.setOpenId("u-manager");
    const revoked = await svc.call("operate", {
      op: "revokeWrite", openId: "u-worker", reason: "当班录入结束", revision: 0,
    });
    assert.equal(revoked.success, true, revoked.errMsg);
    assert.equal(revoked.data.writeGrant, null);
    assert.equal(revoked.data.revision, 1);

    svc.setOpenId("u-worker");
    const access = await svc.call("getAccess", {});
    assert.equal(access.data.canWrite, false);
    const denied = await svc.call("addTempRecord", { furnaceCode: "F1", actualTemp: 1060 });
    assert.equal(denied.success, false);
    assert.equal(denied.code, "FORBIDDEN");
  });

  test("停用或转出一般工人时立即清空写入授权，更新按钮受版本号保护", async () => {
    const svc = await bootSeeded("u-admin", {
      "u-admin": "admin", "u-worker": writer(), "u-manager": "manager",
    });
    let res = await svc.call("operate", {
      op: "employee", openId: "u-worker", name: "张三", role: "worker", active: "停用", revision: 0,
    });
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.writeGrant, null);

    svc.setOpenId("u-worker");
    assert.equal((await svc.call("addTempRecord", { furnaceCode: "F1", actualTemp: 1050 })).success, false);

    svc.setOpenId("u-admin");
    res = await svc.call("operate", {
      op: "employee", openId: "u-manager", name: "李四", role: "manager", active: "启用", revision: 99,
    });
    assert.equal(res.success, false);
    assert.equal(res.code, "STALE_RECORD");
  });
});

describe("管理者与系统管理员边界", () => {
  test("管理者可查看工人列表、费用和审计，但不能访问账号管理与系统配置", async () => {
    const svc = await bootSeeded("u-manager", {
      "u-manager": "manager", "u-worker": writer(), "u-inactive": { role: "worker", active: false },
    });

    let res = await svc.call("queryBook", { kind: "workers" });
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.length, 1);
    assert.equal(res.data[0]._id, "u-worker");
    assert.equal(res.data[0].grantActive, true);

    res = await svc.call("operate", {
      op: "cost", bizDate: BIZ_DATE, category: "电费", amount: 100, note: "测试",
    });
    assert.equal(res.success, true, res.errMsg);

    res = await svc.call("queryBook", { kind: "costs" });
    assert.equal(res.success, true, res.errMsg);

    res = await svc.call("queryBook", { kind: "employees" });
    assert.equal(res.success, false);
    assert.equal(res.code, "FORBIDDEN");

    res = await svc.call("operate", {
      op: "employee", openId: "u-new", name: "新人", role: "worker", active: "启用", revision: 0,
    });
    assert.equal(res.success, false);
    assert.equal(res.code, "FORBIDDEN");

    res = await svc.call("setPluginEnabled", { id: "temp", enabled: false });
    assert.equal(res.success, false);
    assert.equal(res.code, "FORBIDDEN");

    svc.setOpenId("u-worker");
    res = await svc.call("queryBook", { kind: "workers" });
    assert.equal(res.success, false);
    assert.equal(res.code, "FORBIDDEN");
  });

  test("管理者可纠错和撤销他人普通记录，一般工人只能处理本人记录", async () => {
    const svc = await bootSeeded("u-worker1", {
      "u-manager": "manager", "u-worker1": writer(), "u-worker2": writer(),
    });
    svc.setClock("2026-12-14T02:00:00Z");
    const ids = {};
    for (const openId of ["u-worker1", "u-worker2"]) {
      svc.setOpenId(openId);
      const temp = await svc.call("addTempRecord", { furnaceCode: "F1", actualTemp: 1050 });
      assert.equal(temp.success, true, temp.errMsg);
      ids[openId] = temp.data._id;
    }

    svc.setOpenId("u-worker2");
    let res = await svc.call("operate", {
      op: "correct", table: "temperature_records", id: ids["u-worker1"],
      actualTemp: 1060, note: "越权", reason: "测试", revision: 0,
    });
    assert.equal(res.success, false);
    assert.equal(res.code, "FORBIDDEN");
    res = await svc.call("deleteRecord", { collection: "temperature_records", id: ids["u-worker1"] });
    assert.equal(res.success, false);
    assert.equal(res.code, "FORBIDDEN");

    svc.setOpenId("u-manager");
    res = await svc.call("operate", {
      op: "correct", table: "temperature_records", id: ids["u-worker1"],
      actualTemp: 1060, note: "复核校正", reason: "笔误核对", revision: 0,
    });
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.actualTemp, 1060);
    res = await svc.call("deleteRecord", { collection: "temperature_records", id: ids["u-worker1"] });
    assert.equal(res.success, true, res.errMsg);
  });

  test("审计日志中管理者看不到账号管理记录，但能看写入授权记录", async () => {
    const svc = await bootSeeded("u-admin", {
      "u-admin": "admin", "u-manager": "manager", "u-worker": "worker",
    });
    let res = await svc.call("operate", {
      op: "employee", openId: "u-worker", name: "工人", role: "worker", active: "启用", revision: 0,
    });
    assert.equal(res.success, true, res.errMsg);

    svc.setOpenId("u-manager");
    res = await svc.call("operate", {
      op: "grantWrite", openId: "u-worker", untilMs: NOW_MS + 60 * 60 * 1000,
      reason: GRANT_REASON, revision: 1,
    });
    assert.equal(res.success, true, res.errMsg);

    res = await svc.call("queryBook", { kind: "audit", bizDate: BIZ_DATE });
    assert.equal(res.success, true, res.errMsg);
    const managerActions = res.data.map((row) => row.action);
    assert.ok(managerActions.includes("grantWrite"));
    assert.equal(managerActions.includes("employee"), false);

    svc.setOpenId("u-admin");
    res = await svc.call("queryBook", { kind: "audit", bizDate: BIZ_DATE });
    assert.equal(res.success, true, res.errMsg);
    assert.ok(res.data.some((row) => row.action === "employee"));
  });

  test("系统管理员不能修改本人账号，且至少保留一名启用的系统管理员", async () => {
    const svc = await bootSeeded("u-admin", { "u-admin": "admin" });
    let res = await svc.call("operate", {
      op: "employee", openId: "u-admin", name: "管理员", role: "worker", active: "启用", revision: 0,
    });
    assert.equal(res.success, false);
    assert.match(res.errMsg, /本人/);

    const actor = {
      openId: "u-bootstrap", role: ROLES.ADMIN, canManage: true,
      canManageBusiness: true, canWrite: true,
    };
    const ctx = { operatorOpenId: actor.openId, nowStr: "2026-12-14 09:30:00", nowMs: NOW_MS };
    const store = createFakeStore({ "u-last": { role: "admin", active: true, name: "唯一管理员", revision: 0 } });
    await assert.rejects(
      () => operations.execute(store, {
        op: "employee", openId: "u-last", name: "唯一管理员", role: "worker", active: "启用", revision: 0,
      }, actor, ctx),
      (error) => error.code === "LAST_ADMIN"
    );
    const storeWithOther = createFakeStore({
      "u-last": { role: "admin", active: true, name: "管理员甲", revision: 0 },
      "u-other": { role: "admin", active: true, name: "管理员乙", revision: 0 },
    });
    const allowed = await operations.execute(storeWithOther, {
      op: "employee", openId: "u-last", name: "管理员甲", role: "manager", active: "启用", revision: 0,
    }, actor, ctx);
    assert.equal(allowed.role, ROLES.MANAGER);
  });

  test("两名管理员并发互相降级时仍保留一名启用管理员", { timeout: 5000 }, async () => {
    const svc = await bootSeeded("u-admin-a", {
      "u-admin-a": "admin", "u-admin-b": "admin",
    });
    await svc.db.collection("users").doc("bootstrap-admin").set({
      data: { role: "worker", active: true },
    });
    const originalRunTransaction = svc.db.runTransaction.bind(svc.db);
    let entered = 0;
    let release;
    const bothEntered = new Promise((resolve) => { release = resolve; });
    let chain = Promise.resolve();
    let gated = true;
    svc.db.runTransaction = (work) => {
      if (!gated) return originalRunTransaction(work);
      entered += 1;
      if (entered === 2) {
        gated = false;
        release();
      }
      return bothEntered.then(() => {
        const run = chain.then(() => originalRunTransaction(work));
        chain = run.catch(() => {});
        return run;
      });
    };
    const realNow = Date.now;
    Date.now = () => svc.now();
    try {
      const tokenA = svc.tokenFor("u-admin-a");
      const tokenB = svc.tokenFor("u-admin-b");
      const first = svc.service.main({
        action: "operate",
        accessToken: tokenA,
        payload: {
          op: "employee", openId: "u-admin-b", name: "管理员乙", role: "worker", active: "启用", revision: 0,
        },
      });
      const second = svc.service.main({
        action: "operate",
        accessToken: tokenB,
        payload: {
          op: "employee", openId: "u-admin-a", name: "管理员甲", role: "worker", active: "启用", revision: 0,
        },
      });
      const results = await Promise.all([first, second]);
      assert.equal(results.filter((item) => item.success).length, 1);
      const failed = results.find((item) => !item.success);
      assert.equal(failed.code, "LAST_ADMIN");
    } finally {
      Date.now = realNow;
      svc.db.runTransaction = originalRunTransaction;
    }
    const admins = (await svc.db.collection("users").where({ active: true }).get()).data
      .filter((user) => user.role === "admin");
    assert.equal(admins.length, 1);
  });
});

describe("旧账号数据迁移", () => {
  test("迁移账号映射旧角色，默认 operator 转为长期写入授权且可重复执行", async () => {
    const svc = await bootSeeded("u-admin", { "u-admin": "admin" });
    await seedUsers(svc, {
      "u-viewer": "viewer", "u-operator": "operator", "u-leader": "leader",
    });

    let res = await svc.call("migrateAccounts", {});
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.migrated, 3);
    assert.equal(res.data.granted, 1);

    const users = svc.db.collection("users");
    const viewer = (await users.doc("u-viewer").get()).data;
    assert.equal(viewer.role, ROLES.WORKER);
    assert.equal(viewer.writeGrant, null);
    assert.equal(viewer.revision, 1);

    const operator = (await users.doc("u-operator").get()).data;
    assert.equal(operator.role, ROLES.WORKER);
    assert.equal(operator.writeGrant.untilMs, null);
    assert.equal(operator.writeGrant.grantedBy, "migration");
    assert.equal(operator.revision, 1);

    const leader = (await users.doc("u-leader").get()).data;
    assert.equal(leader.role, ROLES.MANAGER);
    assert.equal(leader.writeGrant, null);
    assert.equal(leader.revision, 1);

    res = await svc.call("migrateAccounts", {});
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.migrated, 0);
    assert.equal(res.data.granted, 0);
  });

  test("兼容旧前端提交的 operator/viewer/leader 角色入参，新建账号强制校验初始密码", async () => {
    const svc = await bootSeeded("u-admin", { "u-admin": "admin" });
    const missingPass = await svc.call("operate", {
      op: "employee", userId: "u-no-pass", name: "缺密码", role: "worker", active: "启用", revision: 0,
    });
    assert.equal(missingPass.success, false);
    assert.match(missingPass.errMsg, /初始密码/);

    let res = await svc.call("operate", {
      op: "employee", openId: "u-legacy-operator", name: "老表单", role: "operator",
      active: "启用", initialPassword: "InitPass123", revision: 0,
    });
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.role, ROLES.WORKER);
    assert.equal(res.data.writeGrant.untilMs, null);
    assert.equal(res.data.writeGrant.reason, "旧角色入参兼容");

    res = await svc.call("operate", {
      op: "employee", openId: "u-legacy-viewer", name: "老查看", role: "viewer",
      active: "启用", initialPassword: "InitPass123", revision: 0,
    });
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.role, ROLES.WORKER);
    assert.equal(res.data.writeGrant, null);

    res = await svc.call("operate", {
      op: "employee", openId: "u-legacy-leader", name: "老班长", role: "leader",
      active: "启用", initialPassword: "InitPass123", revision: 0,
    });
    assert.equal(res.success, true, res.errMsg);
    assert.equal(res.data.role, ROLES.MANAGER);
  });
});

describe("授权失效后的离线队列", () => {
  test("写入权限失效后拒绝回放待同步记录且不丢失缓存", async () => {
    const prevWx = global.wx;
    const storage = new Map();
    global.wx = {
      getStorageSync: (key) => (storage.has(key) ? structuredClone(storage.get(key)) : ""),
      setStorageSync: (key, value) => { storage.set(key, structuredClone(value)); },
    };
    try {
      const outbox = require("../../miniprogram/core/outbox");
      outbox.save("env-test", "addTempRecord", {
        offlineOwner: "u-worker", clientRequestId: "req-offline-1", furnaceCode: "F1", actualTemp: 1050,
      });
      assert.equal(outbox.list("env-test", "u-worker").length, 1);

      let replayed = 0;
      const adapter = {
        async getAccess() { return { openId: "u-worker", canWrite: false }; },
        async addTempRecord() { replayed++; },
      };
      await assert.rejects(
        () => outbox.flush("env-test", "u-worker", adapter),
        /写入权限已失效/
      );
      assert.equal(replayed, 0);
      assert.equal(outbox.list("env-test", "u-worker").length, 1);
    } finally {
      global.wx = prevWx;
    }
  });

  test("重放中途会话失效（UNAUTHENTICATED）直接中止而不标记业务冲突，重新登录后可正常补传", async () => {
    const prevWx = global.wx;
    const storage = new Map();
    global.wx = {
      getStorageSync: (key) => (storage.has(key) ? structuredClone(storage.get(key)) : ""),
      setStorageSync: (key, value) => { storage.set(key, structuredClone(value)); },
    };
    try {
      const outbox = require("../../miniprogram/core/outbox");
      outbox.save("env-test", "addTempRecord", {
        offlineOwner: "u-worker", clientRequestId: "req-unauth-1", furnaceCode: "F1", actualTemp: 1050,
      });

      let shouldFailAuth = true;
      let succeeded = 0;
      const adapter = {
        async getAccess() { return { userId: "u-worker", canWrite: true }; },
        async addTempRecord() {
          if (shouldFailAuth) {
            const err = new Error("登录已失效，请重新登录");
            err.code = "UNAUTHENTICATED";
            throw err;
          }
          succeeded++;
        },
      };

      await assert.rejects(
        () => outbox.flush("env-test", "u-worker", adapter),
        (err) => err.code === "UNAUTHENTICATED"
      );
      const pending = outbox.list("env-test", "u-worker");
      assert.equal(pending.length, 1);
      assert.equal(pending[0].conflict, "", "认证失效不应把待同步记录锁定为业务冲突");

      shouldFailAuth = false;
      await outbox.flush("env-test", "u-worker", adapter);
      assert.equal(succeeded, 1);
      assert.equal(outbox.list("env-test", "u-worker").length, 0);
    } finally {
      global.wx = prevWx;
    }
  });
});
