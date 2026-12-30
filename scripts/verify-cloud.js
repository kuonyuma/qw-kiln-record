const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");
const { COLLECTIONS: C, SESSION_TTL_MS } = require("../shared/constants");

// CloudBase 事务桩。读操作使用事务快照，写入只在提交时可见，写冲突重跑回调。
function createDatabaseStub() {
  const tables = new Map();
  const reads = [];
  let nextId = 0;
  let conflicts = 0;
  let failWriteIn = null;

  const command = {
    gt: (value) => (field) => field > value,
    gte: (value) => (field) => field >= value,
    lt: (value) => (field) => field < value,
    lte: (value) => (field) => field <= value,
    neq: (value) => (field) => field !== value,
    in: (values) => (field) => values.includes(field),
    and: (items) => (row) => items.every((item) => matches(row, item)),
    or: (items) => (row) => items.some((item) => matches(row, item)),
    aggregate: {
      sum: (field) => ({ field, sum: true }),
      max: (field) => ({ field }),
    },
  };

  function matches(row, condition) {
    if (typeof condition === "function") return condition(row);
    return Object.entries(condition).every(([key, value]) =>
      typeof value === "function" ? value(row[key]) : row[key] === value);
  }

  function table(name) {
    if (!tables.has(name)) {
      throw Object.assign(new Error("collection does not exist"), { code: "DATABASE_COLLECTION_NOT_EXIST" });
    }
    return tables.get(name);
  }

  function query(name, options = {}) {
    return {
      where: (condition) => query(name, { ...options, condition }),
      orderBy: (field, direction) => query(name, { ...options, field, direction }),
      field: (projection) => query(name, { ...options, projection }),
      limit: (limit) => query(name, { ...options, limit }),
      async get() {
        reads.push({ name, ...options });
        const rows = Array.from(table(name).values()).filter((row) => matches(row, options.condition || {}));
        if (options.field) {
          const dir = options.direction === "asc" ? 1 : -1;
          rows.sort((a, b) => {
            const key = options.field;
            return (a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0) * dir;
          });
        }
        const data = rows.slice(0, options.limit || 100).map((row) => {
          if (!options.projection) return row;
          return Object.fromEntries(Object.entries(row).filter(([key]) => options.projection[key]));
        });
        return { data: structuredClone(data) };
      },
      doc: (id) => ({
        async get() {
          return { data: structuredClone(table(name).get(id) || null) };
        },
        async set({ data }) {
          if (data && Object.prototype.hasOwnProperty.call(data, "_id")) {
            throw new Error(`CloudBase 不允许在 set data 中包含 _id: ${name}/${id}`);
          }
          table(name).set(id, { ...structuredClone(data), _id: id });
        },
        async update({ data }) {
          if (data && Object.prototype.hasOwnProperty.call(data, "_id")) {
            throw new Error(`CloudBase 不允许在 update data 中包含 _id: ${name}/${id}`);
          }
          const current = table(name).get(id);
          assert.ok(current, "更新目标文档应存在");
          table(name).set(id, { ...structuredClone(current), ...structuredClone(data), _id: id });
        },
      }),
      aggregate: () => ({
        match: (condition) => ({
          group: (spec) => ({
            async end() {
              const list = new Map();
              for (const row of table(name).values()) {
                if (!matches(row, condition)) continue;
                const id = row[spec._id.slice(1)];
                if (!list.has(id)) list.set(id, { _id: id });
                const group = list.get(id);
                for (const [key, op] of Object.entries(spec)) {
                  if (key === "_id") continue;
                  const value = row[op.field.slice(1)];
                  group[key] = op.sum
                    ? (group[key] || 0) + value
                    : !group[key] || value > group[key] ? value : group[key];
                }
              }
              return { list: Array.from(list.values()) };
            },
          }),
        }),
      }),
    };
  }

  async function runTransaction(work, retries = 3) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      const snapshot = structuredClone(tables);
      const changes = [];
      const transaction = {
        collection(name) {
          function read(id) {
            const prior = changes.findLast((change) => change.name === name && change.id === id);
            return prior?.doc || snapshot.get(name).get(id);
          }
          function write(id, data) {
            if (failWriteIn === name) throw new Error("injected database failure");
            changes.push({ name, id, doc: { ...structuredClone(data), _id: id } });
          }
          return {
            doc: (id) => ({
              get: async () => ({ data: structuredClone(read(id) || null) }),
              set: async ({ data }) => {
                if (data && Object.prototype.hasOwnProperty.call(data, "_id")) {
                  throw new Error(`CloudBase 不允许在事务 set data 中包含 _id: ${name}/${id}`);
                }
                write(id, data);
              },
              update: async ({ data }) => {
                if (data && Object.prototype.hasOwnProperty.call(data, "_id")) {
                  throw new Error(`CloudBase 不允许在事务 update data 中包含 _id: ${name}/${id}`);
                }
                assert.ok(read(id), "事务更新目标应存在");
                write(id, { ...read(id), ...data });
              },
            }),
            add: async ({ data }) => {
              const id = `row-${String(++nextId).padStart(7, "0")}`;
              write(id, data);
              return { _id: id };
            },
          };
        },
      };
      const result = await work(transaction);
      const conflict = changes.some(({ name, id }) =>
        JSON.stringify(table(name).get(id)) !== JSON.stringify(snapshot.get(name).get(id)));
      if (conflict) {
        conflicts++;
        continue;
      }
      for (const { name, id, doc } of changes) table(name).set(id, doc);
      return result;
    }
    throw new Error("retry limit exceeded");
  }

  const db = {
    command,
    collection: query,
    runTransaction,
    async createCollection(name) {
      if (tables.has(name)) throw new Error("collection already exists");
      tables.set(name, new Map());
    },
  };
  return {
    db,
    table,
    reads,
    conflicts: () => conflicts,
    injectFailure: (name) => { failWriteIn = name; },
    async seed(name, rows) {
      if (!tables.has(name)) await db.createCollection(name);
      for (const row of rows) table(name).set(row._id, structuredClone(row));
    },
  };
}

function loadService(stub) {
  let openId = "wx-verify-device";
  const load = Module._load;
  const serviceDir = path.resolve(__dirname, "..", "cloudfunctions", "productionService");
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(serviceDir)) delete require.cache[key];
  }
  let main;
  let accountAuth;
  try {
    Module._load = function (name, ...args) {
      if (name === "wx-server-sdk") {
        return {
          init() {},
          database: () => stub.db,
          createCollection: (col) => stub.db.createCollection(col),
          getWXContext: () => ({ OPENID: openId }),
        };
      }
      return load.call(this, name, ...args);
    };
    ({ main } = require("../cloudfunctions/productionService/index"));
    accountAuth = require("../cloudfunctions/productionService/lib/accountAuth");
  } finally {
    Module._load = load;
  }

  const tokens = new Map();

  async function ensureToken(actor) {
    if (!actor) return "";
    if (tokens.has(actor)) return tokens.get(actor);
    const rawToken = `verify_session_${Buffer.from(String(actor)).toString("base64url").padEnd(20, "0")}`;
    const sid = accountAuth.sessionDocId(rawToken);
    let userSessionVersion = 0;
    try {
      userSessionVersion = stub.table(C.USERS).get(actor)?.sessionVersion || 0;
    } catch {
      userSessionVersion = 0;
    }
    await stub.seed(C.SESSIONS, [{
      _id: sid,
      userId: actor,
      userSessionVersion,
      expiresAt: Date.now() + SESSION_TTL_MS,
      revoked: false,
      createdAtMs: Date.now(),
      lastSeenAtMs: Date.now(),
    }]);
    return rawToken;
  }

  const call = async (action, payload, actor = "operator-1") => {
    openId = actor ? `wx-${actor}` : "";
    const accessToken = await ensureToken(actor);
    return main({ action, payload, ...(accessToken ? { accessToken } : {}) });
  };

  call.login = async (username, password, deviceOpenId = "wx-login-device") => {
    openId = deviceOpenId;
    const res = await main({ action: "accountLogin", payload: { username, password } });
    if (res.success && res.data?.accessToken) {
      tokens.set(res.data.userId, res.data.accessToken);
    }
    return res;
  };
  call.logout = async (actor) => {
    const accessToken = tokens.get(actor);
    tokens.delete(actor);
    return main({ action: "accountLogout", payload: {}, accessToken });
  };
  call.clearToken = (actor) => tokens.delete(actor);
  call.hashPassword = accountAuth.hashPassword;
  return call;
}

async function verifyProductionService() {
  const stub = createDatabaseStub();
  const call = loadService(stub);
  const today = "2026-12-07";
  const yesterday = "2026-12-06";
  const oldBootUser = process.env.KILN_BOOTSTRAP_ADMIN_USER;
  const oldBootPass = process.env.KILN_BOOTSTRAP_ADMIN_PASS;
  process.env.KILN_BOOTSTRAP_ADMIN_USER = "test-bootstrap";
  process.env.KILN_BOOTSTRAP_ADMIN_PASS = "BootPass123!";
  try {
    assert.equal((await call("getAccess", {}, "")).code, "UNAUTHENTICATED");
    assert.equal((await call.login("test-bootstrap", "wrong-pass")).code, "UNAUTHENTICATED");
    const bootLogin = await call.login("test-bootstrap", "BootPass123!");
    assert.equal(bootLogin.success, true, bootLogin.errMsg);
    assert.equal(bootLogin.data.role, "admin");
    assert.equal((await call("getDailyReport", {}, "outsider")).code, "ACCESS_PENDING");

    const initialized = await Promise.all(["seed-1", "seed-2"].map((clientRequestId) =>
      call("initCollections", { clientRequestId }, "test-bootstrap")));
    assert(initialized.every((result) => result.success), JSON.stringify(initialized));
    assert.equal(stub.table(C.FURNACES).size, 5);
    assert.equal(stub.table(C.RUNS).size, 3);
    assert.equal(stub.table(C.PRODUCTS).size, 16);
    assert.equal(stub.table(C.STAFF).size, 3);
    await stub.seed(C.USERS, [
      { _id: "admin", role: "admin", active: true },
      { _id: "operator-1", role: "operator", active: true },
      { _id: "operator-2", role: "operator", active: true },
      { _id: "viewer", role: "viewer", active: true },
      { _id: "inactive", role: "operator", active: false },
    ]);
    assert.equal((await call("getDailyReport", {}, "inactive")).code, "ACCESS_PENDING");
    assert.equal((await call("saveEnergyRecord", { gasM3: 0 }, "viewer")).code, "FORBIDDEN");
    assert.equal((await call("initCollections", {})).code, "FORBIDDEN");
    assert.equal((await call("manageMasterData", { entity: "product" })).code, "FORBIDDEN");
    assert.equal((await call("setPluginEnabled", { id: "temp", enabled: false })).code, "FORBIDDEN");
    assert((await call("setPluginEnabled", { id: "temp", enabled: false }, "admin")).success);
    assert.equal((await call("getDashboard", {}, "viewer")).data.pluginOverrides.temp, false);
    console.log("[PASS] 云函数入口白名单、只读权限、管理员初始化及共享模块开关");

    const output = { furnaceCode: "F2", productCode: "KO-7", weightKg: 100, expectedStateVersion: 0 };
    const requests = Array.from({ length: 10 }, (_, i) => ({ ...output, clientRequestId: `output-${i}` }));
    const results = await Promise.all(requests.map((payload) => call("addOutputRecord", payload)));
    assert(results.every((result) => result.success), JSON.stringify(results));
    const furnace2 = stub.table(C.FURNACES).get("F2");
    const activeF2 = () => [...stub.table(C.RUNS).values()].filter((r) => r.furnaceCode === "F2" && r.status === "active");
    assert.equal(activeF2().length, 1);
    assert.equal(stub.table(C.OUTPUTS).size, 10);
    assert(results.every((result) => result.data.runId === furnace2.currentRunId));
    assert(stub.conflicts() > 0, "并发用例应触发事务冲突");
    assert.deepEqual(await call("addOutputRecord", requests[0]), results[0]);
    assert.equal((await call("addOutputRecord", { ...requests[0], weightKg: 999 })).code, "INVALID_INPUT");
    assert.equal((await call("addOutputRecord", { ...output, bizDate: yesterday, expectedClockShift: "night" })).code, "STALE_SHIFT");

    const originalConsole = console.error;
    const errors = [];
    console.error = (...args) => errors.push(args);
    stub.injectFailure(C.EVENTS);
    let failure;
    try {
      failure = await call("switchFurnaceState", {
        furnaceCode: "F2", actionType: "switch", newProduct: "H-106", expectedStateVersion: 1,
        clientRequestId: "f2-switch-failing",
      });
    } finally {
      console.error = originalConsole;
      stub.injectFailure(null);
    }
    assert.equal(failure.code, "SERVICE_ERROR");
    assert(!failure.errMsg.includes("injected"));
    assert(errors[0][1].stack.includes("injected database failure"));
    assert.equal(stub.table(C.FURNACES).get("F2").currentRunId, furnace2.currentRunId);
    assert.deepEqual(activeF2().map((run) => run._id), [furnace2.currentRunId]);
    const switches = await Promise.all(["H-106", "H-310"].map((newProduct) =>
      call("switchFurnaceState", { furnaceCode: "F2", actionType: "switch", newProduct, expectedStateVersion: 1 })));
    assert.equal(switches.filter((result) => result.success).length, 1);
    assert.equal(switches.find((result) => !result.success).code, "STALE_FURNACE");
    assert.equal(activeF2().length, 1);
    console.log("[PASS] 10 路并发首笔录入同一批次，超时重试只记一次，写入中途异常回滚，过期炉况拒绝覆盖");

    await stub.seed(C.RUNS, [{
      _id: "historical-f3", furnaceCode: "F3", productCode: "H-106", status: "finished",
      startDate: "2026-12-05", startTime: "2026-12-05 08:00:00", endDate: yesterday, endTime: "2026-12-06 22:00:00",
    }]);
    const f3Before = structuredClone(stub.table(C.FURNACES).get("F3"));
    const backfill = await call("addOutputRecord", {
      furnaceCode: "F3", productCode: "H-106", weightKg: 30, bizDate: yesterday, timeStr: "16:30",
    });
    assert.equal(backfill.data.runId, "historical-f3");
    assert.deepEqual(stub.table(C.FURNACES).get("F3"), f3Before);
    const unmatched = await call("addOutputRecord", {
      furnaceCode: "F3", productCode: "H-106", weightKg: 20, bizDate: yesterday, timeStr: "02:00",
    });
    assert.equal(unmatched.data.runId, "");
    assert.equal(unmatched.data.recordedAt, "2026-12-07 02:00:00");

    await stub.seed(C.TEMPERATURES, [
      { _id: "mid-reading", furnaceCode: "F3", bizDate: yesterday, measuredAt: `${yesterday} 22:00:00`, statusTag: "正常" },
      { _id: "legacy-night-reading", furnaceCode: "F3", bizDate: yesterday, measuredAt: `${yesterday} 02:00:00`, statusTag: "堵" },
      { _id: "today-reading", furnaceCode: "F4", bizDate: today, measuredAt: `${today} 09:00:00`, statusTag: "异常" },
    ]);
    const historical = (await call("getDailyReport", { bizDate: yesterday })).data;
    assert.deepEqual(historical.runSummaries.map((run) => run.runId), ["historical-f3"]);
    assert.equal(historical.runSummaries[0].totalWeightKg, 30);
    assert.deepEqual(historical.furnaceReports.find((f) => f.furnaceCode === "F3").productsToday, ["H-106"]);
    assert.equal(historical.temperatures[0].statusTag, "堵");
    assert.equal(historical.temperatures[0].measuredAt, "2026-12-07 02:00:00");
    const dashboard = (await call("getDashboard", { bizDate: today })).data.report;
    assert.equal(dashboard.furnaceReports.find((f) => f.furnaceCode === "F3").latestTemp.statusTag, "堵");
    const pastDashboard = (await call("getDashboard", { bizDate: yesterday })).data.report;
    assert.equal(pastDashboard.furnaceReports.find((f) => f.furnaceCode === "F4").latestTemp, null);
    console.log("[PASS] 历史补录保留实时炉况，新老夜班时间正确排序，报表与看板排除未来批次和炉温");

    const gas = await Promise.all([70, 80].map((gasM3) => call("saveEnergyRecord", {
      gasM3, expectedEnergyRevision: null, clientRequestId: `gas-${gasM3}`,
    })));
    const firstGas = gas.find((result) => result.success).data;
    assert.equal(gas.find((result) => !result.success).code, "STALE_ENERGY");
    assert.equal(stub.table(C.ENERGIES).size, 1);
    const revision = `${firstGas._id}:${firstGas.revision}`;
    for (const gasM3 of ["", "   ", "非法值", false, -1]) {
      assert.equal((await call("saveEnergyRecord", { gasM3, expectedEnergyRevision: revision })).code, "INVALID_INPUT");
    }
    assert((await call("saveEnergyRecord", { gasM3: 0, expectedEnergyRevision: revision })).success);
    const hints = (await call("getRecordHints", {})).data;
    assert.equal(hints.shiftSummaries[0].gasM3, 0);
    assert.equal(hints.shiftSummaries[0].hasEnergy, true);
    await stub.seed(C.ENERGIES, [
      { _id: "legacy1", bizDate: yesterday, shift: "day", gasM3: 17, updatedAt: "2026-12-06 13:00:00" },
      { _id: "legacy2", bizDate: yesterday, shift: "day", gasM3: 18, updatedAt: "2026-12-06 14:00:00" },
    ]);
    const legacy = await call("saveEnergyRecord", { bizDate: yesterday, shift: "day", gasM3: 21, expectedEnergyRevision: "legacy2:0" });
    assert.equal(legacy.data._id, "legacy2");
    assert.equal((await call("getDailyReport", { bizDate: yesterday })).data.grandTotalGasM3, 21);
    assert.equal(stub.table(C.ENERGIES).size, 3);

    const first = (await call("queryBook",{kind:"history",bizDate:today})).data.find(r => r.weightKg && r.mine);
    const correct = {op:"correct",table:C.OUTPUTS,id:first._id,weightKg:first.weightKg,revision:0,reason:"补充备注",note:"复核"};
    assert.equal((await call("operate",correct,"operator-2")).code,"FORBIDDEN");
    assert((await call("operate",correct)).success);
    assert.equal((await call("operate",correct)).code,"STALE_RECORD");
    const employee = {op:"employee",userId:"worker3",name:"张三",role:"operator",team:"白",active:"启用",initialPassword:"Worker3Pass!",revision:0};
    assert.equal((await call("operate", employee)).code,"FORBIDDEN");
    assert((await call("operate",employee,"admin")).success);
    assert.equal((await call.login("worker3", "Worker3Pass!")).success, true);
    assert((await call("getAccess",{},"worker3")).data.canWrite);
    assert((await call("operate",{...employee,active:"停用",revision:1},"admin")).success);
    assert.equal((await call("getAccess",{},"worker3")).code,"ACCESS_PENDING");
    assert.equal((await call("operate",{...employee,userId:"admin"},"admin")).success,false);
    const audit = await call("queryBook", {kind:"audit",bizDate:today}, "admin");
    assert(audit.data.some(r => r.action === "addOutputRecord"));
    assert.equal((await call("queryBook", {kind:"audit"})).code,"FORBIDDEN");
    const stock={op:"raw",sku:"S-11",item:"石粉",direction:"入库",kg:10,clientRequestId:"raw-1"};
    assert.equal((await call("operate",stock,"viewer")).code,"FORBIDDEN");
    const incoming=await call("operate",stock);
    assert.equal(incoming.data.balance,10);
    assert.deepEqual(await call("operate",stock),incoming);
    const deductions=await Promise.all(["d1","d2"].map(clientRequestId=>
      call("operate",{...stock,kg:7,direction:"领用",clientRequestId})));
    assert.equal(deductions.filter(r=>r.success).length,1);
    assert.equal(stub.table(C.WORK).get("raw_S-11").balance,3);
    const start=await call("operate",{op:"handover",bizDate:today,shift:"day",note:"已清点",clientRequestId:"shift-1"});
    const accept={op:"accept",id:start.data._id,revision:1,note:"已接收"};
    assert.equal((await call("operate",accept)).success,false);
    assert.equal((await call("operate",accept,"operator-2")).data.status,"已接班");
    const plan={op:"plan",start:today,end:today,target:4000,productCode:"奶黄",furnaceCode:"F1"};
    assert.equal((await call("operate",plan)).code,"FORBIDDEN");
    const created=await call("operate",plan,"admin");
    assert(created.success,JSON.stringify(created));
    assert.equal((await call("operate",plan,"admin")).success,false);
    const report=(await call("queryBook",{kind:"analysis",start:today,end:today},"viewer")).data[0];
    assert.equal(report.costs,null);
    assert.equal(report.total,(await call("getDailyReport",{bizDate:today})).data.grandTotalWeightKg);
    assert.equal((await call("addOutputRecord",{...output,offlineOwner:"operator-2"})).code,"FORBIDDEN");
    for (const kind of ["plans","history","tasks","issues","quality","service","trace","raw","finished","handover","gaps"]) {
      const res=await call("queryBook",{kind,bizDate:today},"viewer");
      assert(res.success,kind+" "+JSON.stringify(res));
      assert(!JSON.stringify(res).includes("operator-1"),kind);
    }
    console.log("[PASS] 云端事务模拟覆盖库存竞争、交接签收、计划冲突、查询脱敏及离线归属");
    const firstId = results[0].data._id;
    assert.equal((await call("deleteRecord", { collection: C.OUTPUTS, id: firstId }, "operator-2")).code, "FORBIDDEN");
    assert((await call("deleteRecord", { collection: C.OUTPUTS, id: firstId })).success);
    assert.equal(stub.table(C.OUTPUTS).get(firstId).deletedBy, "operator-1");
    assert.equal(stub.table(C.OUTPUTS).get(firstId).deleted, true);

    const added = await Promise.all(["第六窑炉", "第七窑炉"].map((name) =>
      call("manageMasterData", { entity: "furnace", op: "add", item: { name } }, "admin")));
    assert(added.every((result) => result.success));
    assert.deepEqual(added.map((result) => result.data.code).sort(), ["F6", "F7"]);
    const people = await Promise.all(["a", "b"].map((clientRequestId) =>
      call("manageMasterData", { entity: "staff", op: "add", item: { name: "新班长" }, clientRequestId }, "admin")));
    assert.equal(people[0].data._id, people[1].data._id);

    // 停炉窑炉并发开炉与移除：事务冲突后必须互斥，绝不能出现 active:false 且 status:running
    const race = await Promise.all([
      call("switchFurnaceState", { furnaceCode: "F6", actionType: "start", newProduct: "KO-7", expectedStateVersion: 0 }),
      call("manageMasterData", { entity: "furnace", op: "remove", id: "F6" }, "admin"),
    ]);
    assert.equal(race.filter((r) => r.success).length, 1, "并发开炉与移除必须严格互斥");
    const f6AfterRace = stub.table(C.FURNACES).get("F6");
    assert(
      (f6AfterRace.active !== false && f6AfterRace.status === "running") ||
      (f6AfterRace.active === false && f6AfterRace.status === "stopped" && !f6AfterRace.currentRunId),
      `并发开炉与移除后炉况应保持不变式: ${JSON.stringify(f6AfterRace)}`
    );
    console.log("[PASS] 燃气并发防重和版本检测，旧主键兼容，记录软删除归属校验，配置并发防重与开炉/移除互斥");

    const runId = activeF2()[0]._id;
    await stub.seed(C.FURNACES, [{ ...furnace2, _id: "old-duplicate-f2" }]);
    await stub.seed(C.OUTPUTS, Array.from({ length: 239 }, (_, i) => ({
      _id: `bulk-${String(i).padStart(4, "0")}`, bizDate: today, shift: "day", furnaceCode: "F2",
      productCode: activeF2()[0].productCode, runId, recordedAt: `${today} 09:00:00`, weightKg: 1,
    })));
    const readStart = stub.reads.length;
    const pagedReport = (await call("getDailyReport", { bizDate: today })).data;
    assert.equal(pagedReport.grandTotalWeightKg, 1139);
    assert.equal(pagedReport.runSummaries.find((r) => r.runId === runId).totalWeightKg, 239);
    const pages = stub.reads.slice(readStart).filter((read) => read.name === C.OUTPUTS);
    assert.equal(pages.length, 3);
    assert(pages.every((read) => read.field === "_id"));
    console.log("[PASS] 超过 200 条产量按主键分页无重复，批次汇总准确，旧重复窑炉不会重复计入总产量");
  } finally {
    if (oldBootUser === undefined) delete process.env.KILN_BOOTSTRAP_ADMIN_USER;
    else process.env.KILN_BOOTSTRAP_ADMIN_USER = oldBootUser;
    if (oldBootPass === undefined) delete process.env.KILN_BOOTSTRAP_ADMIN_PASS;
    else process.env.KILN_BOOTSTRAP_ADMIN_PASS = oldBootPass;
  }
}

module.exports = { verifyProductionService };
