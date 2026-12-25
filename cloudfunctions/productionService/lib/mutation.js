const { auditEntry } = require("../shared/operations");
const { createHash } = require("crypto");
const { COLLECTIONS } = require("../shared/constants");
const { BusinessError } = require("../shared/domainRules");
const { db, readDoc, createServerContext } = require("./db");

function stableId(...parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function sortedJson(value) {
  if (Array.isArray(value)) return value.map(sortedJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedJson(value[key])]));
  }
  return value;
}

// 操作结果与业务数据同事务提交，响应超时后仍能用同一请求 ID 安全重试。
async function runMutation(action, payload, actor, apply) {
  const actorKey = actor.userId || "";
  if (payload.offlineOwner && payload.offlineOwner !== actorKey) {
    throw new BusinessError("待同步记录账号已变化", "FORBIDDEN");
  }
  const token = payload.clientRequestId;
  if (token !== undefined && (typeof token !== "string" || !/^[\w-]{1,80}$/.test(token))) {
    throw new BusinessError("无效的请求编号");
  }
  const id = token && stableId(actorKey, action, token);
  const fingerprint = id && stableId(action, sortedJson(payload));
  return db.runTransaction(async (transaction) => {
    const receipt = id && await readDoc(transaction, COLLECTIONS.REQUESTS, id);
    if (receipt) {
      if (receipt.fingerprint !== fingerprint) throw new BusinessError("请求编号已用于另一项操作");
      return receipt.result;
    }
    const ctx = createServerContext(actorKey, actor.wxOpenId || "");
    const result = await apply(transaction, ctx);
    if (action !== "initCollections") {
      const entry = auditEntry(ctx, action === "operate" ? payload.op : action,
        result._id || payload.id || payload.furnaceCode, ctx.before, result, payload.reason);
      await transaction.collection(COLLECTIONS.AUDIT).add({ data: entry });
    }
    if (id) {
      await transaction.collection(COLLECTIONS.REQUESTS).doc(id).set({
        data: { fingerprint, result, createdAt: new Date(ctx.nowMs) },
      });
    }
    return result;
  }, 8);
}

module.exports = { runMutation, stableId };
