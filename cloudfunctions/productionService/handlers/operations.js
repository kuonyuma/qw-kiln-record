const { COLLECTIONS: C } = require("../shared/constants");
const { query, execute, check } = require("../shared/operations");
const { hashPassword } = require("../lib/accountAuth");
const { db, _, createServerContext, findOne, fetchAll, readDoc } = require("../lib/db");
const { runMutation } = require("../lib/mutation");

function queryBook(payload, actor) {
  return query(
    {
      list: fetchAll,
      range: (col, start, end) => fetchAll(col, _.and([{ bizDate: _.gte(start) }, { bizDate: _.lte(end) }])),
    },
    payload,
    actor,
    createServerContext(actor.userId, actor.wxOpenId)
  );
}

function createStore(tx, usersSnapshot) {
  return {
    hashPassword,
    async master(col, code) {
      const ref = await findOne(col, { code });
      const row = ref && await readDoc(tx, col, ref._id);
      check(row && row.code === code && row.active !== false, "基础资料不可用");
    },
    list: (col, filter) => (col === C.USERS && usersSnapshot ? usersSnapshot : fetchAll(col, filter || {})),
    get: (col, id) => readDoc(tx, col, id),
    async put(col, id, data) {
      await tx.collection(col).doc(id).set({ data });
      return { ...data, _id: id };
    },
    async add(col, data) {
      const { _id } = await tx.collection(col).add({ data });
      return { ...data, _id };
    },
  };
}

async function accountOperate(payload, actor) {
  // 事务只能按文档 ID 读取；用单例版本号串行化账号写入，
  // 使最后管理员校验使用的用户快照与事务提交保持一致。
  for (let attempt = 0; attempt < 5; attempt++) {
    const guard = await readDoc(db, C.SETTINGS, "account_guard");
    const revision = guard?.revision || 0;
    const users = await fetchAll(C.USERS);
    try {
      return await runMutation("operate", payload, actor, async (tx, ctx) => {
        const current = await readDoc(tx, C.SETTINGS, "account_guard");
        check((current?.revision || 0) === revision, "账号数据正在更新，请稍后重试", "ACCOUNT_CHANGED");
        const store = createStore(tx, users);
        const result = await execute(store, payload, actor, ctx);
        await tx.collection(C.SETTINGS).doc("account_guard").set({
          data: { revision: revision + 1, bootstrapped: Boolean(current?.bootstrapped) },
        });
        return result;
      });
    } catch (error) {
      if (error.code !== "ACCOUNT_CHANGED" || attempt === 4) throw error;
    }
  }
}

async function operate(payload, actor) {
  if (payload.op === "employee" || payload.op === "resetPassword") {
    return accountOperate(payload, actor);
  }
  return runMutation("operate", payload, actor, async (tx, ctx) => {
    const store = createStore(tx);
    return execute(store, payload, actor, ctx);
  });
}

module.exports = { queryBook, operate };
