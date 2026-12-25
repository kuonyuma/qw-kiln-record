const cloud = require("wx-server-sdk");
const { nowEast8Str, inferEast8BizDateAndShift, todayEast8BizDate } = require("../shared/date");

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database({ throwOnNotFound: false });
const _ = db.command;
const MAX_LIMIT = 100;

async function fetchAll(collectionName, condition, projection) {
  const col = db.collection(collectionName);
  const rows = [];
  let cursor;
  while (true) {
    const after = cursor === undefined ? null : { _id: _.gt(cursor) };
    const filter = condition && after ? _.and([condition, after]) : condition || after;
    let query = filter ? col.where(filter) : col;
    if (projection) query = query.field(projection);
    const { data = [] } = await query.orderBy("_id", "asc").limit(MAX_LIMIT).get();
    rows.push(...data);
    if (data.length < MAX_LIMIT) return rows;
    const lastId = data[data.length - 1]._id;
    if (lastId === undefined || lastId === cursor) throw new Error(`数据库分页游标无效: ${collectionName}`);
    cursor = lastId;
  }
}

async function findOne(collectionName, whereCond) {
  const res = await db.collection(collectionName).where(whereCond).orderBy("_id", "asc").limit(1).get();
  return (res.data && res.data[0]) || null;
}

async function readDoc(database, collection, id) {
  const { data } = await database.collection(collection).doc(id).get();
  return data || null;
}

function createServerContext(operatorId = "", wxOpenId = "") {
  const nowMs = Date.now();
  const { bizDate, shift } = inferEast8BizDateAndShift(nowMs);
  return {
    bizDate,
    shift,
    nowStr: nowEast8Str(nowMs),
    nowMs,
    operatorId,
    wxOpenId,
  };
}

module.exports = {
  cloud,
  db,
  _,
  fetchAll,
  findOne,
  readDoc,
  todayBizDate: () => todayEast8BizDate(),
  createServerContext,
};
