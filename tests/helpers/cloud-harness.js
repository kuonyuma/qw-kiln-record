"use strict";

/**
 * 云函数集成测试夹具。
 *
 * 真实的 productionService 在加载 lib/db.js 时会 `require("wx-server-sdk")` 并立即
 * 初始化数据库，因此无法直接对 handlers 做测试。这里做两件事：
 *   1. 用内存实现替换 wx-server-sdk（拦截 CommonJS 解析，不修改业务代码）；
 *   2. 提供可控时钟，避免测试依赖跑测试时的真实时间。
 */

const { createHash } = require("node:crypto");
const Module = require("node:module");
const path = require("node:path");
const { COLLECTIONS, SESSION_TTL_MS } = require("../../shared/constants");

const SERVICE_DIR = path.join(__dirname, "..", "..", "cloudfunctions", "productionService");
const SERVICE_ENTRY = path.join(SERVICE_DIR, "index.js");

/** 默认固定时刻：2026-12-14 09:30:00（东八区），白班。 */
const DEFAULT_NOW = "2026-12-14T01:30:00Z";

const OP = Symbol("queryOperator");

function createCommand() {
  const make = (name) => (value) => ({ [OP]: name, value });
  return {
    eq: make("eq"),
    neq: make("neq"),
    gt: make("gt"),
    gte: make("gte"),
    lt: make("lt"),
    lte: make("lte"),
    in: make("in"),
    and: make("and"),
    or: make("or"),
    inc: make("inc"),
    aggregate: {
      sum: (field) => ({ $sum: field }),
      max: (field) => ({ $max: field }),
      min: (field) => ({ $min: field }),
    },
  };
}

function resolveField(doc, field) {
  return typeof field === "string" && field.startsWith("$") ? doc[field.slice(1)] : field;
}

function matchValue(actual, expected) {
  if (expected && typeof expected === "object" && expected[OP]) {
    const value = expected.value;
    switch (expected[OP]) {
      case "eq": return actual === value;
      case "neq": return actual !== value;
      case "gt": return actual > value;
      case "gte": return actual >= value;
      case "lt": return actual < value;
      case "lte": return actual <= value;
      case "in": return Array.isArray(value) && value.includes(actual);
      default: throw new Error(`测试库不支持的查询操作: ${String(expected[OP])}`);
    }
  }
  return actual === expected;
}

function matches(doc, condition) {
  if (!condition) return true;
  if (condition[OP] === "and") return condition.value.every((item) => matches(doc, item));
  if (condition[OP] === "or") return condition.value.some((item) => matches(doc, item));
  return Object.entries(condition).every(([key, expected]) => matchValue(doc[key], expected));
}

/** 只实现业务实际用到的那部分云数据库语义。 */
function createMemoryDb() {
  const command = createCommand();
  const tables = new Map();
  let autoId = 0;

  const table = (name) => {
    if (!tables.has(name)) tables.set(name, new Map());
    return tables.get(name);
  };
  const all = (name) => Array.from(table(name).values());
  const clone = (doc) => (doc ? { ...doc } : doc);

  function makeQuery(state) {
    return {
      where(condition) {
        const merged = state.condition ? command.and([state.condition, condition]) : condition;
        return makeQuery({ ...state, condition: merged });
      },
      orderBy(field, direction = "asc") {
        return makeQuery({ ...state, order: [...state.order, { field, direction }] });
      },
      limit(count) {
        return makeQuery({ ...state, limit: count });
      },
      field(projection) {
        return makeQuery({ ...state, projection });
      },
      async get() {
        let rows = state.name ? all(state.name) : [];
        rows = rows.filter((doc) => matches(doc, state.condition));
        for (const { field, direction } of state.order) {
          rows = [...rows].sort((a, b) => {
            const av = a[field] === undefined ? "" : a[field];
            const bv = b[field] === undefined ? "" : b[field];
            const cmp = av < bv ? -1 : av > bv ? 1 : 0;
            return direction === "desc" ? -cmp : cmp;
          });
        }
        if (typeof state.limit === "number") rows = rows.slice(0, state.limit);
        if (state.projection) {
          rows = rows.map((doc) => {
            const picked = {};
            for (const [key, wanted] of Object.entries(state.projection)) {
              if (wanted) picked[key] = doc[key];
            }
            return picked;
          });
        }
        return { data: rows.map(clone) };
      },
    };
  }

  function collection(name) {
    const query = makeQuery({ name, order: [] });
    return {
      ...query,
      doc(id) {
        return {
          async get() {
            return { data: clone(table(name).get(id)) || null };
          },
          async set({ data }) {
            if (data && Object.prototype.hasOwnProperty.call(data, "_id")) {
              throw new Error(`测试库拒绝在 set data 中包含 _id: ${name}/${id}`);
            }
            table(name).set(id, { _id: id, ...data });
            return {};
          },
          async update({ data }) {
            if (data && Object.prototype.hasOwnProperty.call(data, "_id")) {
              throw new Error(`测试库拒绝在 update data 中包含 _id: ${name}/${id}`);
            }
            const current = table(name).get(id);
            if (!current) throw new Error(`测试库文档不存在: ${name}/${id}`);
            table(name).set(id, { ...current, ...data });
            return {};
          },
        };
      },
      async add({ data }) {
        const id = `auto_${++autoId}`;
        table(name).set(id, { _id: id, ...data });
        return { _id: id };
      },
      aggregate() {
        let condition = null;
        let groupSpec = null;
        const api = {
          match(cond) {
            condition = cond;
            return api;
          },
          group(spec) {
            groupSpec = spec;
            return api;
          },
          async end() {
            const rows = all(name).filter((doc) => matches(doc, condition));
            if (!groupSpec) return { list: rows };
            const { _id: idField, ...aggregates } = groupSpec;
            const buckets = new Map();
            for (const doc of rows) {
              const key = resolveField(doc, idField);
              if (!buckets.has(key)) buckets.set(key, []);
              buckets.get(key).push(doc);
            }
            const list = [];
            for (const [key, items] of buckets) {
              const row = { _id: key };
              for (const [field, spec] of Object.entries(aggregates)) {
                if (spec.$sum !== undefined) {
                  row[field] = items.reduce((sum, doc) => sum + Number(resolveField(doc, spec.$sum) || 0), 0);
                } else if (spec.$max !== undefined) {
                  row[field] = items.reduce((max, doc) => {
                    const value = resolveField(doc, spec.$max);
                    return max === undefined || value > max ? value : max;
                  }, undefined);
                } else if (spec.$min !== undefined) {
                  row[field] = items.reduce((min, doc) => {
                    const value = resolveField(doc, spec.$min);
                    return min === undefined || value < min ? value : min;
                  }, undefined);
                } else {
                  throw new Error(`测试库不支持的聚合字段: ${field}`);
                }
              }
              list.push(row);
            }
            return { list };
          },
        };
        return api;
      },
    };
  }

  return {
    command,
    collection,
    table,
    all,
    createCollection(name) {
      table(name);
      return Promise.resolve({});
    },
    // 真实云数据库会重试并回滚；测试里只要保证回调按顺序执行即可。
    runTransaction(fn) {
      return fn({ collection });
    },
  };
}

let sdkInstalled = false;
let activeSdk = null;

function createFakeSdk(db) {
  const state = { openid: "" };
  return {
    DYNAMIC_CURRENT_ENV: "test-env",
    init() {},
    database() {
      return db;
    },
    createCollection: (name) => db.createCollection(name),
    getWXContext() {
      return { OPENID: state.openid, APPID: "test-appid" };
    },
    setOpenId(openid) {
      state.openid = openid;
    },
  };
}

function installSdk(sdk) {
  activeSdk = sdk;
  if (sdkInstalled) return;
  sdkInstalled = true;
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "wx-server-sdk") return activeSdk;
    return originalLoad.call(this, request, parent, isMain);
  };
}

function clearServiceModules() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(SERVICE_DIR)) delete require.cache[key];
  }
}

function sessionDocId(rawToken) {
  return createHash("sha256").update(`kiln-session:${rawToken}`).digest("hex");
}

function tokenForUser(userId) {
  if (!userId) return "";
  return `test_session_${Buffer.from(String(userId)).toString("base64url").padEnd(20, "0")}`;
}

/**
 * 启动一个可测试的 productionService 实例。
 * 每个测试文件应只启动一次，通过 setUser / setOpenId / setClock 切换场景。
 */
function bootService(options = {}) {
  const db = createMemoryDb();
  const sdk = createFakeSdk(db);
  let activeUserId = options.userId !== undefined
    ? options.userId
    : (options.openid !== undefined ? options.openid : "u-admin");
  let wxOpenId = options.wxOpenId !== undefined
    ? options.wxOpenId
    : (options.openid !== undefined ? options.openid : "wx-test-device");
  sdk.setOpenId(wxOpenId);
  installSdk(sdk);
  clearServiceModules();

  const service = require(SERVICE_ENTRY);
  let clockMs = Date.parse(options.now || DEFAULT_NOW);

  function issueSession(userId) {
    if (!userId) return "";
    const rawToken = tokenForUser(userId);
    const sid = sessionDocId(rawToken);
    const userDoc = db.table(COLLECTIONS.USERS).get(userId);
    db.table(COLLECTIONS.SESSIONS).set(sid, {
      _id: sid,
      userId,
      userSessionVersion: userDoc?.sessionVersion || 0,
      expiresAt: clockMs + SESSION_TTL_MS,
      revoked: false,
      createdAtMs: clockMs,
      lastSeenAtMs: clockMs,
      wxOpenId,
    });
    return rawToken;
  }

  return {
    db,
    service,
    setUser(userId) {
      activeUserId = userId;
    },
    setOpenId(userId) {
      activeUserId = userId;
      wxOpenId = userId;
      sdk.setOpenId(userId);
    },
    setWxOpenId(nextWxOpenId) {
      wxOpenId = nextWxOpenId;
      sdk.setOpenId(nextWxOpenId);
    },
    tokenFor(userId = activeUserId) {
      return issueSession(userId);
    },
    setClock(isoOrMs) {
      clockMs = typeof isoOrMs === "number" ? isoOrMs : Date.parse(isoOrMs);
    },
    now() {
      return clockMs;
    },
    /** 调用云函数入口，自动为当前测试账号签发有效会话令牌并冻结 Date.now。 */
    async call(action, payload = {}) {
      const realNow = Date.now;
      Date.now = () => clockMs;
      try {
        const accessToken = issueSession(activeUserId);
        return await service.main({
          action,
          payload,
          ...(accessToken ? { accessToken } : {}),
        });
      } finally {
        Date.now = realNow;
      }
    },
    async callAs(userId, action, payload = {}) {
      const realNow = Date.now;
      Date.now = () => clockMs;
      try {
        const accessToken = issueSession(userId);
        return await service.main({
          action,
          payload,
          ...(accessToken ? { accessToken } : {}),
        });
      } finally {
        Date.now = realNow;
      }
    },
  };
}

module.exports = { bootService, DEFAULT_NOW };
