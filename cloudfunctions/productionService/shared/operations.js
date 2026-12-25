const {
  COLLECTIONS: C, SHIFTS, ROLES, ROLE_VALUES, WRITE_GRANT_MANAGER_MAX_MS,
  normalizeUsername, isValidUsername, isValidPassword,
  normalizeRole, isBusinessManager, isSystemAdmin,
} = require("./constants");
const { BusinessError, readBizDate } = require("./domainRules");

function check(ok, message, code) {
  if (!ok) throw new BusinessError(message, code);
}

function actorKey(actor) {
  return actor?.userId || actor?.openId || "";
}

function ctxOperator(ctx) {
  return ctx?.operatorId || ctx?.operatorOpenId || "";
}

function accountId(raw) {
  const id = normalizeUsername(raw);
  check(isValidUsername(id), "员工账号须为 2～32 位字母、数字、点、下划线或短横线，且以字母或数字开头");
  return id;
}

function publicUser(doc) {
  if (!doc) return null;
  const {
    passwordHash, failedLoginCount, lockUntilMs, sessionVersion, authUid,
    ...safe
  } = doc;
  return safe;
}

function text(value, max = 120, required = true) {
  check(typeof value === "string" && value.trim().length <= max && (!required || value.trim()), "请核对文本及长度");
  return value.trim();
}

function number(value, zero = false) {
  check(["number", "string"].includes(typeof value) && /^\d{1,9}(\.\d{1,2})?$/.test(String(value)) &&
    (zero || Number(value) > 0), "请输入有效数值，最多两位小数");
  return Number(value);
}

function key(id) {
  check(typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id), "无效记录编号");
  return id;
}

function requireManager(actor) {
  check(isBusinessManager(actor), "需要管理者权限", "FORBIDDEN");
}

function version(row, payload) {
  check((row?.revision || 0) === payload.revision, "记录已变更，请刷新", "STALE_RECORD");
}

function auditEntry(ctx, action, target, before, after, reason) {
  const entry = { bizDate: ctx.bizDate, createdAt: ctx.nowStr, createdAtMs: ctx.nowMs,
    operator: ctxOperator(ctx) || "demo", action, target: target || "",
    before: before || null, after: ctx.auditResult || after || null,
    reason: typeof reason==="string" ? reason.slice(0,200) : "" };
  if (ctx?.wxOpenId) entry.wxOpenId = ctx.wxOpenId;
  return entry;
}

const recordFields = {
  [C.OUTPUTS]: ["weightKg","note"], [C.EVENTS]: ["detail"],
  [C.TEMPERATURES]: ["actualTemp","furnaceTemp","avgFurnaceTemp","note"], [C.ENERGIES]: ["gasM3","note"],
};

const { normalizeBizDateTime } = require("./date");
const { stateEvent, selectEnergyRecord, runOverlapsDate, uniqueBy } = require("./recordData");
const { roundNumber: round } = require("./reportCalc");

function work(kind) {
  return store => store.list(C.WORK, { kind });
}

async function create(store, kind, p, ctx, fields, id) {
  const bizDate = readBizDate(p.bizDate, ctx.bizDate);
  check(!ctx.bizDate || bizDate <= ctx.bizDate, "业务日期不能晚于今天");
  const data = { kind, bizDate, revision:1,
    owner:ctxOperator(ctx), createdAt:ctx.nowStr, createdAtMs:ctx.nowMs, ...fields };
  if (!id) return store.add(C.WORK,data);
  version(await store.get(C.WORK,id), {revision:0});
  return store.put(C.WORK,id,data);
}

async function update(store, kind, p, ctx, apply) {
  const old = await store.get(C.WORK,key(p.id));
  check(old?.kind === kind, "记录不存在");
  version(old,p);
  ctx.before = { ...old };
  const { _id, ...rest } = old;
  return store.put(C.WORK,_id,{ ...rest,...apply(old),revision:p.revision+1,updatedAt:ctx.nowStr });
}

function inventoryRows(kind) {
  return async store=>{
    const [balances,logs]=await Promise.all([work(kind+"Balance")(store),work(kind)(store)]);
    return [...balances.map(r=>({...r,current:r.balance,createdAtMs:Number.MAX_SAFE_INTEGER})),...logs];
  };
}

function inventory(kind,out) {
  return async (store,p,actor,ctx)=>{
    const sku=key(p.sku).toUpperCase();
    check(sku.length<=20 && ["入库",out].includes(p.direction),"请核对编号或方向");
    const id=kind+"_"+sku, old=await store.get(C.WORK,id);
    const item=text(p.item,40), kg=number(p.kg), price=number(p.price || 0,true);
    check(!old || old.item===item,"该编号已有其他品名");
    const balance=round((old?.balance || 0)+(p.direction==="入库" ? kg : -kg));
    check(balance>=0,"库存不足");
    ctx.before=old && {...old};
    await store.put(C.WORK,id,{kind:kind+"Balance",sku,item,balance});
    return create(store,kind,p,ctx,{sku,item,kg,price,direction:p.direction,balance,note:text(p.note || "",100,false)});
  };
}

const readers = {
  costs(store,p,actor) {
    requireManager(actor);
    return work("cost")(store);
  },
  analysis:require("./analysis").analyze,
  async tasks(store,p,actor,ctx) {
    const date=ctx.bizDate;
    const [gaps,handovers,issues,services,plans,checks]=await Promise.all([
      readers.gaps(store,{bizDate:date},actor,ctx),work("handover")(store),work("issue")(store),
      work("service")(store),readers.plans(store,p,actor,ctx),work("quality")(store)]);
    const tasks=gaps.map(g=>({...g,to:"gaps"}));
    const add=(to,title,detail,day=date)=>tasks.push({to,title,detail,day});
    for (const r of issues) if (r.status!=="已关闭") add("issues",r.level+" · "+r.status,r.furnaceCode+" "+r.note);
    for (const r of handovers) if (r.status==="待接班")
      add("handover",r.bizDate+" "+SHIFTS.find(s=>s.code===r.shift)?.name+"待接班",r.note,r.bizDate);
    const latest=new Set();
    for (const r of [...services].sort((a,b)=>(b.createdAtMs||0)-(a.createdAtMs||0)||(b.createdAt||"").localeCompare(a.createdAt||""))) {
      const id=r.furnaceCode+"/"+r.device;
      if (!latest.has(id) && r.due<=date) add("service",id+" · 保养到期",r.due);
      latest.add(id);
    }
    for (const r of plans) if (!r.cancelled && (!r.remaining || r.end<=date))
      add("plans",r.furnaceCode+" · "+r.productCode,!r.remaining?"计划达标":"到期剩余 "+r.remaining+" kg");
    for (const r of checks) if (r.result==="不合格") add("quality",r.original?"复检不合格":"等待复检",r.sample,r.bizDate);
    return tasks;
  },
  async gaps(store,p,actor,ctx) {
    const bizDate=readBizDate(p.bizDate,ctx.bizDate);
    const rows=await readers.history(store,p,actor,ctx);
    const gaps=[];
    const {shiftAt}=require("./domainRules");
    for (const s of SHIFTS) {
      if (bizDate>ctx.bizDate || (bizDate===ctx.bizDate &&
        SHIFTS.findIndex(r=>r.code===ctx.shift)<SHIFTS.indexOf(s))) continue;
      const inShift=rows.filter(r=>(r.shift || (r.measuredAt && shiftAt(r.measuredAt)))===s.code);
      if (!inShift.some(r=>r.table===C.ENERGIES)) gaps.push({title:s.name+" · 缺燃气",detail:bizDate});
      const outputs=inShift.filter(r=>r.table===C.OUTPUTS);
      for (const code of new Set(outputs.map(r=>r.furnaceCode))) {
        const prefix=code+" · "+s.name;
        if (!inShift.some(r=>r.furnaceCode===code && r.table===C.TEMPERATURES))
          gaps.push({title:prefix+" · 缺温度",detail:"本班已有称重"});
        const missing=outputs.filter(r=>r.furnaceCode===code && !r.runId);
        if (missing.length) gaps.push({title:prefix+" · 未关联批次",detail:missing.length+" 条称重，请核对历史记录"});
      }
    }
    return gaps;
  },
  async trace(store,p,actor,ctx) {
    const date=readBizDate(p.bizDate,ctx.bizDate);
    const [allRuns,allFurnaces]=await Promise.all([store.list(C.RUNS,{}),store.list(C.FURNACES,{})]);
    const furnaceByCode=new Map(uniqueBy(allFurnaces,"code").map(f=>[f.code,f]));
    const runs=allRuns.filter(r=>runOverlapsDate(r,date) &&
      (r.status!=="active" || furnaceByCode.get(r.furnaceCode)?.currentRunId===r._id));
    const result=[];
    for (const run of runs) {
      const [outputs,temps,events,checks]=await Promise.all([C.OUTPUTS,C.TEMPERATURES,C.EVENTS,C.WORK].map(async col=>
        (await store.list(col,{runId:run._id})).filter(r=>!r.deleted)));
      result.push({_id:run._id,furnaceCode:run.furnaceCode,productCode:run.productCode,start:run.startTime,end:run.endTime,
        weight:round(outputs.reduce((sum,r)=>sum+r.weightKg,Number(run.initialWeightKg||0))),
        people:[...new Set(outputs.map(r=>r.leaderName).filter(Boolean))].join("、"),
        temps:temps.map(t=>normalizeBizDateTime(t.bizDate,t.measuredAt)+" "+(t.actualTemp ?? t.furnaceTemp ?? t.avgFurnaceTemp)+"℃").sort().join("\n"),
        events:events.map(e=>normalizeBizDateTime(e.bizDate,e.eventTime)+" "+e.eventType+" "+(e.detail||"")).sort().join("\n"),
        checks:checks.filter(c=>c.kind==="quality").map(c=>c.sample+" "+c.result+" "+(c.retest||c.note)).join("\n")});
    }
    return result;
  },
  service:work("service"),
  issues:work("issue"),
  async quality(store) {
    const rows=await work("quality")(store);
    const counts=new Map();
    for (const row of rows) {
      const count=counts.get(row.runId) || {pass:0,total:0};
      count.total++;
      if (row.result==="合格") count.pass++;
      counts.set(row.runId,count);
    }
    return rows.map(r=>{
      const count=counts.get(r.runId);
      return {...r,passRate:round(count.pass*100/count.total)};
    });
  },
  finished:inventoryRows("finished"),
  raw:inventoryRows("raw"),
  async plans(store,p,actor,ctx) {
    const { shiftDate,daysBetweenInclusive }=require("./date");
    const plans=await work("plan")(store);
    const active=plans.filter(r=>!r.cancelled && r.start<=ctx.bizDate);
    const start=active.reduce((date,r)=>r.start<date?r.start:date,ctx.bizDate);
    const rows=active.length ? await store.range(C.OUTPUTS,start,ctx.bizDate) : [];
    return plans.map(plan=>{
      const actual=round(rows.filter(r=>!r.deleted && r.bizDate>=plan.start && r.bizDate<=plan.end &&
        r.furnaceCode===plan.furnaceCode && r.productCode===plan.productCode).reduce((s,r)=>s+r.weightKg,0));
      const remaining=round(Math.max(0,plan.target-actual));
      const elapsed=daysBetweenInclusive(plan.start,ctx.bizDate);
      const days=actual ? Math.ceil(remaining*elapsed/actual) : Infinity;
      const eta=!remaining ? "已达标" : plan.end<ctx.bizDate ? "已逾期" :
        days<=3650 ? shiftDate(ctx.bizDate,days) : "暂无估计";
      return {...plan,actual,remaining,percent:round(actual*100/plan.target),eta};
    });
  },
  async handover(store,p,actor,ctx) {
    const bizDate = readBizDate(p.bizDate,ctx.bizDate);
    const [rows,outputs,gas] = await Promise.all([store.list(C.WORK,{kind:"handover",bizDate}),
      store.list(C.OUTPUTS,{bizDate}),store.list(C.ENERGIES,{bizDate})]);
    return SHIFTS.map(({code,name}) => {
      const energy = selectEnergyRecord(gas.filter(r=>r.shift === code));
      const row = rows.find(r=>r.shift === code);
      return { ...row, shift:code, name, mine:!!row && row.owner === actorKey(actor),
        gas:energy && !energy.deleted ? energy.gasM3 : "未录入",
        weight:round(outputs.filter(r=>r.shift===code && !r.deleted).reduce((s,r)=>s+r.weightKg,0)) };
    });
  },
  async history(store, p, actor, ctx) {
    const bizDate = readBizDate(p.bizDate, ctx.bizDate);
    const currentUserId = actorKey(actor);
    const results = await Promise.all(Object.keys(recordFields).map(async table => {
      const rawRows = await store.list(table, { bizDate });
      const rows = table === C.ENERGIES
        ? SHIFTS.map(({ code }) => selectEnergyRecord(rawRows.filter(r => r.shift === code))).filter(Boolean)
        : rawRows;
      return rows.filter(r => !r.deleted).map(({operatorId, operatorOpenId, deletedBy, ...r}) => {
        const owner = operatorId || operatorOpenId || "";
        return {
          ...r, table, ...Object.fromEntries(["recordedAt","measuredAt","eventTime"].filter(k=>r[k])
            .map(k=>[k,normalizeBizDateTime(r.bizDate,r[k])])), mine: !!currentUserId && currentUserId === owner,
          editable: !stateEvent(r) && (isBusinessManager(actor) || (actor.canWrite && !!currentUserId && currentUserId === owner)),
        };
      });
    }));
    return [].concat(...results);
  },
  async employees(store, p, actor) {
    check(isSystemAdmin(actor), "仅系统管理员可查看", "FORBIDDEN");
    const rows = await store.list(C.USERS, {});
    return rows.map(({ _id, name, role, team, title, active, revision, writeGrant, mustChangePassword }) => ({
      _id, name: name || "", role: normalizeRole(role), team: team || "", title: title || "",
      active: active !== false, revision: revision || 0, writeGrant: writeGrant || null,
      mustChangePassword: Boolean(mustChangePassword),
    }));
  },
  async workers(store, p, actor, ctx) {
    check(isBusinessManager(actor), "需要管理者权限", "FORBIDDEN");
    const nowMs = ctx?.nowMs ?? Date.now();
    const rows = await store.list(C.USERS, {});
    return rows
      .filter(row => row.active !== false && normalizeRole(row.role) === ROLES.WORKER)
      .map(row => {
        const grant = row.writeGrant || null;
        const grantActive = Boolean(grant) && (grant.untilMs === null ||
          (typeof grant.untilMs === "number" && grant.untilMs > nowMs));
        return {
          _id: row._id, name: row.name || "", team: row.team || "", title: row.title || "",
          role: ROLES.WORKER, active: true, revision: row.revision || 0,
          writeGrant: grant, grantActive,
        };
      })
      .sort((a, b) => (a.name || a._id).localeCompare(b.name || b._id) || a._id.localeCompare(b._id));
  },
  async audit(store, p, actor, ctx) {
    requireManager(actor);
    const rows = await store.list(C.AUDIT, { bizDate: readBizDate(p.bizDate, ctx.bizDate) });
    const adminOnlyActions = new Set(["employee", "resetPassword", "bootstrapAdmin", "changePassword"]);
    return isSystemAdmin(actor)
      ? rows
      : rows.filter(r => !adminOnlyActions.has(r.action)).map(({ wxOpenId, ...rest }) => rest);
  },
};

const commands = {
  cost(store,p,actor,ctx) {
    requireManager(actor);
    check(["电费","人工","包装","其他"].includes(p.category),"请选择费用类型");
    return create(store,"cost",p,ctx,{category:p.category,amount:number(p.amount),note:text(p.note)});
  },

  async service(store,p,actor,ctx) {
    const furnaceCode=key(p.furnaceCode);
    await store.master(C.FURNACES,furnaceCode);
    const due=readBizDate(p.due);
    check(due>=readBizDate(p.bizDate,ctx.bizDate) && ["维修","保养","巡检"].includes(p.action),"请核对日期及类型");
    return create(store,"service",p,ctx,{furnaceCode,device:text(p.device,40),action:p.action,note:text(p.note,200),due});
  },

  async issue(store,p,actor,ctx) {
    const furnaceCode=key(p.furnaceCode);
    await store.master(C.FURNACES,furnaceCode);
    check(["一般","紧急"].includes(p.level),"请选择级别");
    const photo=text(p.photo || "",400,false);
    check(!photo || (actor.demo ? /^(wxfile:|https?:\/\/(usr|store))/.test(photo) :
      /^cloud:\/\/[\w.-]+\/incidents\/[\w.-]+$/.test(photo)),"图片路径无效");
    return create(store,"issue",p,ctx,{furnaceCode,level:p.level,note:text(p.note,200),photo,status:"待处理"});
  },
  claim(store,p,actor,ctx) {
    return update(store,"issue",p,ctx,old=>{
      check(old.status==="待处理","该异常已有人处理");
      return {status:"处理中",handler:ctxOperator(ctx)};
    });
  },
  resolve(store,p,actor,ctx) {
    return update(store,"issue",p,ctx,old=>{
      check(old.status==="处理中" && (isBusinessManager(actor) || old.handler===ctxOperator(ctx)),"请由处理人关闭");
      return {status:"已关闭",solution:text(p.note,200)};
    });
  },

  async sample(store,p,actor,ctx) {
    const run=await store.get(C.RUNS,key(p.runId));
    check(run,"未找到批次");
    const date=readBizDate(p.bizDate,ctx.bizDate);
    check(date>=run.startDate && (!run.endDate || date<=run.endDate) && date<=ctx.bizDate,"请核对取样日期");
    check(["合格","不合格"].includes(p.result),"请选择质检结果");
    return create(store,"quality",p,ctx,{runId:run._id,furnaceCode:run.furnaceCode,productCode:run.productCode,
      sample:text(p.sample,60),result:p.result,note:text(p.note)});
  },
  retest(store,p,actor,ctx) {
    return update(store,"quality",p,ctx,old=>{
      check(!old.original && old.result==="不合格" && ["合格","不合格"].includes(p.result),"复检状态无效");
      return {original:old.result,result:p.result,retest:text(p.note),inspector:ctxOperator(ctx)};
    });
  },

  finished:inventory("finished","出库"),

  raw:inventory("raw","领用"),

  async plan(store,p,actor,ctx) {
    requireManager(actor);
    const start=readBizDate(p.start), end=readBizDate(p.end);
    check(start<=end,"请核对计划日期");
    const furnaceCode=key(p.furnaceCode), productCode=text(p.productCode,40), target=number(p.target);
    await store.master(C.FURNACES,furnaceCode);
    await store.master(C.PRODUCTS,productCode);
    const id="calendar_"+furnaceCode;
    const slots=(await store.get(C.WORK,id))?.slots || [];
    check(!slots.some(s=>s.start<=end && s.end>=start),"该炉计划日期重叠");
    const row=await create(store,"plan",p,ctx,{furnaceCode,productCode,start,end,target});
    await store.put(C.WORK,id,{kind:"calendar",slots:[...slots,{start,end,id:row._id}]});
    return row;
  },
  async cancelPlan(store,p,actor,ctx) {
    requireManager(actor);
    const row=await update(store,"plan",p,ctx,old=>{
      check(!old.cancelled,"已取消");
      return {cancelled:true,reason:text(p.reason)};
    });
    const id="calendar_"+row.furnaceCode;
    const calendar=await store.get(C.WORK,id);
    if (calendar && Array.isArray(calendar.slots)) {
      await store.put(C.WORK,id,{kind:"calendar",slots:calendar.slots.filter(s=>s.id!==row._id)});
    }
    return row;
  },

  handover(store,p,actor,ctx) {
    const date = readBizDate(p.bizDate);
    check(date <= ctx.bizDate && SHIFTS.some(s=>s.code===p.shift),"请核对交班日期及班次");
    return create(store,"handover",p,ctx,{shift:p.shift,note:text(p.note,200),status:"待接班"},
      "shift_"+date+"_"+p.shift);
  },
  accept(store,p,actor,ctx) {
    const operator = ctxOperator(ctx);
    return update(store,"handover",p,ctx,old=>{
      check(old.status==="待接班","已接班");
      check(actor.demo || old.owner!==operator,"交接双方须为不同账号");
      return {status:"已接班",reply:text(p.note,200),receiver:operator};
    });
  },

  async correct(store, p, actor, ctx) {
    check(typeof p.table === "string" && Object.prototype.hasOwnProperty.call(recordFields,p.table),"无效台账");
    const old = await store.get(p.table, key(p.id));
    const currentUserId = actorKey(actor);
    const owner = old?.operatorId || old?.operatorOpenId || "";
    check(old && !old.deleted && !stateEvent(old) &&
      (isBusinessManager(actor) || Boolean(currentUserId && owner === currentUserId)),
      "仅本人或管理者可纠错，炉况变更除外","FORBIDDEN");
    version(old, p);
    text(p.reason);
    ctx.before = { ...old };
    const { _id, ...data } = old;
    if (p.revoke === true) {
      Object.assign(data,{deleted:true,deletedBy:currentUserId || "demo",deletedAt:ctx.nowStr});
    } else {
      for (const field of recordFields[p.table]) {
        if (field === "note" || field === "detail") data[field] = text(p[field] ?? "",200,false);
        else if (field.endsWith("Temp")) {
          data[field] = p[field] == null || p[field] === "" ? null : number(p[field],true);
        } else data[field] = number(p[field],field === "gasM3");
      }
      if (p.table === C.TEMPERATURES) check([data.actualTemp,data.furnaceTemp,data.avgFurnaceTemp].some(v => v !== null),"请至少保留一项温度");
      if (p.table === C.ENERGIES && data.gasM3 !== old.gasM3) {
        data.meterStart = null;
        data.meterEnd = null;
      }
    }
    return store.put(p.table, _id, { ...data, revision:p.revision+1, updatedAt:ctx.nowStr,updatedAtMs:ctx.nowMs });
  },

  async employee(store, p, actor, ctx) {
    check(isSystemAdmin(actor), "仅系统管理员可管理账号", "FORBIDDEN");
    const id = accountId(p.userId ?? p.openId);
    check(id !== actorKey(actor), "不可在此更改本人账号");
    const requestedRole = p.role;
    const role = normalizeRole(requestedRole);
    check(ROLE_VALUES.includes(role) && ["启用","停用"].includes(p.active), "无效角色或状态");
    const old = await store.get(C.USERS, id);
    if (!old && (p.revision || 0) === 0) {
      check(isValidPassword(p.initialPassword), "新建账号须设置 6～128 位初始密码");
    }
    version(old, p);
    ctx.before = publicUser(old);
    const active = p.active === "启用";
    const previousRole = normalizeRole(old?.role);
    const wasActiveAdmin = Boolean(old && old.active !== false && previousRole === ROLES.ADMIN);
    const willBeActiveAdmin = active && role === ROLES.ADMIN;
    if (wasActiveAdmin && !willBeActiveAdmin) {
      const users = await store.list(C.USERS, {});
      const otherAdmins = users.filter(user => user._id !== id && user.active !== false &&
        normalizeRole(user.role) === ROLES.ADMIN);
      check(otherAdmins.length > 0, "至少保留一名启用的系统管理员", "LAST_ADMIN");
    }
    const { _id, ...previous } = old || {};
    const team = p.team === undefined ? old?.team || "" : text(p.team, 40, false);
    const title = p.title === undefined ? old?.title || "" : text(p.title, 20, false);
    let writeGrant = old?.writeGrant || null;
    if (!active || role !== ROLES.WORKER) writeGrant = null;
    else if (requestedRole === "viewer") writeGrant = null;
    else if (requestedRole === "operator" && !writeGrant) {
      writeGrant = { untilMs: null, grantedBy: "migration", grantedAt: ctx.nowStr, reason: "旧角色入参兼容" };
    }
    const authFields = old
      ? {
          sessionVersion: (!active || previousRole !== role) ? (old.sessionVersion || 0) + 1 : (old.sessionVersion || 0),
        }
      : {
          passwordHash: typeof store.hashPassword === "function"
            ? store.hashPassword(p.initialPassword)
            : "hashed",
          mustChangePassword: true,
          sessionVersion: 0,
          failedLoginCount: 0,
          lockUntilMs: 0,
          createdAt: ctx.nowStr,
        };
    const saved = await store.put(C.USERS, id, { ...previous, ...authFields, role, active,
      name:text(p.name,30), team, title, writeGrant, revision:p.revision+1, updatedAt:ctx.nowStr });
    return publicUser(saved);
  },

  async resetPassword(store, p, actor, ctx) {
    check(isSystemAdmin(actor), "仅系统管理员可重置密码", "FORBIDDEN");
    const id = accountId(p.userId ?? p.openId);
    check(id !== actorKey(actor), "本人密码请在系统设置中修改");
    check(isValidPassword(p.newPassword), "新密码长度须为 6～128 位，且不能全为空格");
    if (p.reason !== undefined) text(p.reason, 100, false);
    const old = await store.get(C.USERS, id);
    check(old, "目标账号不存在");
    version(old, p);
    ctx.before = publicUser(old);
    const { _id, ...previous } = old;
    const passwordHash = typeof store.hashPassword === "function"
      ? store.hashPassword(p.newPassword)
      : "hashed";
    const saved = await store.put(C.USERS, id, {
      ...previous,
      passwordHash,
      mustChangePassword: true,
      failedLoginCount: 0,
      lockUntilMs: 0,
      sessionVersion: (old.sessionVersion || 0) + 1,
      revision: p.revision + 1,
      updatedAt: ctx.nowStr,
    });
    return publicUser(saved);
  },

  async grantWrite(store, p, actor, ctx) {
    requireManager(actor);
    const currentUserId = actorKey(actor);
    const id = accountId(p.userId ?? p.openId);
    check(id !== currentUserId, "不可给本人授权", "FORBIDDEN");
    const reason = typeof p.reason === "string" ? p.reason.trim() : "";
    check(reason.length >= 2 && reason.length <= 100, "请填写授权原因（2～100 字）");
    const untilMs = p.untilMs;
    check(untilMs === null || (typeof untilMs === "number" && Number.isFinite(untilMs) &&
      Number.isInteger(untilMs)), "无效的授权期限");
    const nowMs = ctx.nowMs ?? Date.now();
    check(untilMs !== null || isSystemAdmin(actor), "长期写入授权仅系统管理员可授予", "FORBIDDEN");
    if (untilMs !== null) {
      check(untilMs > nowMs, "授权到期时间必须晚于当前时间");
      if (!isSystemAdmin(actor)) {
        check(untilMs - nowMs <= WRITE_GRANT_MANAGER_MAX_MS, "管理者单次授权最长 7 个生产日", "FORBIDDEN");
      }
    }
    const old = await store.get(C.USERS, id);
    check(old && old.active !== false, "目标账号不存在或已停用");
    check(normalizeRole(old.role) === ROLES.WORKER, "仅可为一般工人授权写入");
    version(old, p);
    ctx.before = publicUser(old);
    const { _id, ...previous } = old;
    const writeGrant = { untilMs, grantedBy: currentUserId, grantedAt: ctx.nowStr, reason };
    const saved = await store.put(C.USERS, id, { ...previous, role: ROLES.WORKER, writeGrant,
      revision: p.revision + 1, updatedAt: ctx.nowStr });
    return publicUser(saved);
  },

  async revokeWrite(store, p, actor, ctx) {
    requireManager(actor);
    const id = accountId(p.userId ?? p.openId);
    const reason = typeof p.reason === "string" ? p.reason.trim() : "";
    check(reason.length >= 2 && reason.length <= 100, "请填写收回原因（2～100 字）");
    const old = await store.get(C.USERS, id);
    check(old, "账号不存在");
    check(normalizeRole(old.role) === ROLES.WORKER, "仅可收回一般工人的写入授权");
    version(old, p);
    ctx.before = publicUser(old);
    const { _id, ...previous } = old;
    const saved = await store.put(C.USERS, id, { ...previous, role: ROLES.WORKER, writeGrant: null,
      revision: p.revision + 1, updatedAt: ctx.nowStr });
    return publicUser(saved);
  },
};

async function query(store, p, actor, ctx) {
  check(typeof p.kind === "string" && Object.prototype.hasOwnProperty.call(readers, p.kind), "无效台账");
  const rows = await readers[p.kind](store, p, actor, ctx);
  rows.sort((a, b) => (b.createdAtMs || 0) - (a.createdAtMs || 0));
  if (p.kind==="audit" || p.kind==="employees" || p.kind==="workers") return rows;
  return rows.map(({owner,handler,receiver,inspector,...row})=>row);
}

async function execute(store, p, actor, ctx) {
  check(actor.canWrite, "只读账号", "FORBIDDEN");
  check(typeof p.op === "string" && Object.prototype.hasOwnProperty.call(commands, p.op), "无效操作");
  const result=await commands[p.op](store, p, actor, ctx);
  ctx.auditResult=result;
  const {owner,handler,receiver,inspector,operatorId,operatorOpenId,deletedBy,...publicResult}=result;
  return publicResult;
}

module.exports = { query, execute, auditEntry, publicUser, check, requireManager };
