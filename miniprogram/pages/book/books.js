function field(key, label, type, options, value) {
  return { key, label, type, options, value };
}

const ROLE_OPTIONS = ["worker", "manager", "admin"];
const ROLE_LABELS = ["一般工人", "管理者", "系统管理员"];

function canManageBusiness(access) {
  return Boolean(access && (access.canManageBusiness || access.canManage ||
    access.role === "manager" || access.role === "admin"));
}

function roleField(current) {
  return { ...field("role", "角色", null, ROLE_OPTIONS, current || "worker"), optionLabels: ROLE_LABELS };
}

function formatGrantTime(ms) {
  if (ms === null) return "长期有效";
  return new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
}

function inventoryBook(name,out) {
  return {
    name:name+"库存", hint:"按物料编号管理，余额按过账顺序计算。数量单位 kg。",
    view:r=>({title:r.sku+" · "+r.item+" · "+(r.current!=null?"结存 "+r.current:r.direction+" "+r.kg)+" kg",
      detail:r.current!=null ? "当前库存" : [r.createdAt,"余额 "+r.balance+" kg",r.price+" 元/kg",r.note].join("  ")}),
    actions:r=>r && r.current==null ? [] : ["入库",out].map(direction=>({
      label:direction,op:name==="原料"?"raw":"finished",extra:{direction},fields:[
        field("sku","编号（英文、数字、短横线或下划线）"),field("item","品名"),field("kg","数量 kg","digit"),
        field("price","单价 元/kg（选填）","digit"),field("note","备注或批号（选填）")],
    })),
  };
}

const books = {
  costs:{
    name:"生产费用",dated:true,manager:true,hint:"所选日期为记账日，下方展示所有记录。原料按领用单价、燃气按分析页输入单价另计。",
    view:r=>({title:r.category+" · "+r.amount+" 元",detail:r.bizDate+" "+r.note}),
    actions:r=>r ? [] : [{label:"新增费用",op:"cost",fields:[field("category","类型",null,["电费","人工","包装","其他"]),
      field("amount","金额 元","digit"),field("note","费用说明")]}],
  },
  tasks:{name:"今日待办",view:r=>r},
  gaps:{
    name:"漏填检查",dated:true,hint:"检查已开始班次的燃气，以及有产量炉次的测温和批次关联。当前班次可在交班前补齐。",
    view:r=>r,
  },
  trace:{
    name:"批次追溯",dated:true,hint:"展示所选生产日涉及的批次全周期记录。累计包含期初产量。",
    view:r=>({title:[r.furnaceCode,r.productCode,r.weight+" kg"].join(" · "),
      detail:[r._id,r.start+" 至 "+(r.end||"在产"),"班组长 "+(r.people||"—"),"温度 "+(r.temps||"—"),
        "工艺 "+(r.events||"—"),"质检 "+(r.checks||"—")].join("\n")}),
  },
  service:{
    name:"维修与保养",hint:"同炉号、同设备以最近一次登记的下次保养日提醒。",
    view:r=>({title:[r.furnaceCode,r.device,r.action].join(" · "),detail:[r.createdAt,r.note,"下次保养 "+r.due].join("\n")}),
    actions:()=>[{label:"登记维保",op:"service",fields:[field("furnaceCode","炉号","furnace"),field("device","设备名称或编号"),
      field("action","类别",null,["维修","保养","巡检"]),field("note","处理内容","text",[],""),field("due","下次保养日","date")]}],
  },
  issues:{
    name:"生产异常",
    view:r=>({title:[r.furnaceCode,r.level,r.status].join(" · "),detail:[r.createdAt,r.note,r.solution].filter(Boolean).join("\n"),photo:r.photo}),
    actions:r=>!r ? [{label:"上报异常",op:"issue",fields:[field("furnaceCode","炉号","furnace"),
      field("level","级别",null,["一般","紧急"]),field("note","现象与影响"),field("photo","现场照片（选填）","photo")]}] :
      r.status==="待处理" ? [{label:"认领处理",op:"claim",fields:[]}] :
      r.status==="处理中" ? [{label:"关闭异常",op:"resolve",fields:[field("note","处理结果","text",[],"")]}] : [],
  },
  quality:{
    name:"批次质检",dated:true,hint:"选择取样生产日后新增。列表展示所有批次，合格率按每个样品的最终结果计算。",
    view:r=>({title:r.productCode+" · "+r.sample+" · "+r.result,
      detail:[r.bizDate,r.furnaceCode,r.runId,"批次合格率 "+r.passRate+"%",r.original,r.note,r.retest].filter(Boolean).join("  ")}),
    actions:r=>r && (r.result==="合格" || r.original) ? [] : [{label:r?"复检":"新增取样",op:r?"retest":"sample",
      fields:[...(r?[]:[field("runId","炉号 · 产品 · 批次","run"),field("sample","样品编号")]),
        field("result","检测结论",null,["合格","不合格"],""),field("note","检测指标及说明","text",[],"")]}],
  },
  finished:inventoryBook("成品","出库"),
  raw:inventoryBook("原料","领用"),
  plans:{
    name:"生产计划",hint:"按计划期内同炉同品种称重计算。预计日期按已过生产日平均产量推算。",
    view:r=>({title:r.furnaceCode+" · "+r.productCode+" · "+r.target+" kg",
      detail:r.start+" 至 "+r.end+(r.cancelled ? " 已取消 "+r.reason : "\n完成 "+r.actual+" kg（"+r.percent+"%）  剩余 "+r.remaining+" kg\n预计 "+r.eta)}),
    actions:(r,a)=>!canManageBusiness(a) ? [] : !r ?
      [{label:"安排生产",op:"plan",fields:[field("furnaceCode","炉号","furnace"),field("productCode","产品","product"),
        field("start","开始生产日","date"),field("end","结束生产日","date"),field("target","目标 kg","digit")]}] :
      r.cancelled ? [] : [{label:"取消计划",op:"cancelPlan",fields:[field("reason","取消原因")]}],
  },
  handover: {
    name:"电子交接班",dated:true,hint:"产量及气耗为实时汇总。交接签字后说明锁定，演示模式可模拟双方。",
    view:r=>({title:r.name+" · "+(r.status || "待交班"),detail:[
      r.weight+" kg  /  "+r.gas+" m³",r.note && "交班 "+r.createdAt+" "+r.note,
      r.reply && "接班 "+r.updatedAt+" "+r.reply].filter(Boolean).join("\n")}),
    actions:(r,a)=>!r ? [] : !r.status ? [{label:"交班",op:"handover",extra:{shift:r.shift},
      fields:[field("note","设备检查、异常及待办说明")]}] :
      r.status==="待接班" && (!r.mine || a.demo) ? [{label:"确认接班",op:"accept",
        fields:[field("note","核对结果及接班说明","text",[],"")]}] : [],
  },
  history: {
    name:"历史记录与纠错", dated:true, hint:"按生产日查询。搜索「本人」查看自己的记录。补录可在录入页选历史日期。",
    view: r => {
      const time = r.recordedAt || r.measuredAt || r.eventTime || r.updatedAt || r.bizDate;
      const content = r.weightKg != null ? r.weightKg + " kg" : r.gasM3 != null ? r.gasM3 + " m³" :
        r.eventType || [r.actualTemp,r.furnaceTemp,r.avgFurnaceTemp].map(v=>v ?? "—").join(" / ") + " ℃";
      return { title:[r.furnaceName || "燃气",r.productCode,content].filter(Boolean).join(" · "),
        detail:[time,r.mine && "本人",r.leaderName,r.shift,r.detail,r.note,r.recordedAt && !r.runId && "未关联批次"].filter(Boolean).join("  ") };
    },
    actions: r => {
      if (!r?.editable) return [];
      const fields = r.eventType ? [field("detail","详情")] : [
        ...(r.weightKg != null ? [field("weightKg","重量 kg","digit")] :
          r.gasM3 != null ? [field("gasM3","气耗 m³（修改将清空原表读数）","digit")] :
          [field("actualTemp","实际温度","digit"),field("furnaceTemp","炉温","digit"),field("avgFurnaceTemp","平均炉温","digit")]),
        field("note","备注")];
      const reason = field("reason","更正原因（必填）");
      return [{label:"纠错",op:"correct",extra:{table:r.table},fields:[...fields,reason]},
        {label:"撤销",op:"correct",extra:{table:r.table,revoke:true},fields:[reason]}];
    },
  },
  employees: {
    name: "员工及权限", admin: true,
    hint: "登录账号创建后不可修改。停用、变更角色或重置密码后，该员工原有登录状态立即失效。演示模式仅模拟名单。",
    view: (r, a) => ({
      title: (r.name || r._id) + " · " + (ROLE_LABELS[ROLE_OPTIONS.indexOf(r.role)] || r.role || "未设置"),
      detail: [
        "账号 " + r._id,
        a?.userId === r._id && "当前登录",
        r.title,
        r.team,
        r.active ? "启用" : "停用",
        r.mustChangePassword && "待改初始密码",
      ].filter(Boolean).join("  "),
    }),
    actions: (r, a) => {
      if (!r) {
        return [{
          label: "添加员工",
          op: "employee",
          extra: {},
          fields: [
            field("userId", "登录账号（2～32 位字母、数字、._-）"),
            field("name", "姓名"),
            field("initialPassword", "初始密码（至少 6 位）", "password"),
            field("team", "班组（选填）", "text", [], ""),
            field("title", "职务（选填，如班长 / 小组长 / 经理）", "text", [], ""),
            roleField("worker"),
            field("active", "账号状态", null, ["启用", "停用"], "启用"),
          ],
        }];
      }
      if (a?.userId && r._id === a.userId) return [];
      return [
        {
          label: "调整账号",
          op: "employee",
          extra: { userId: r._id },
          fields: [
            field("name", "姓名"),
            field("team", "班组（选填）", "text", [], r.team || ""),
            field("title", "职务（选填，如班长 / 小组长 / 经理）", "text", [], r.title || ""),
            roleField(r.role),
            field("active", "账号状态", null, ["启用", "停用"], r.active === false ? "停用" : "启用"),
          ],
        },
        {
          label: "重置密码",
          op: "resetPassword",
          extra: { userId: r._id },
          fields: [
            field("newPassword", "新密码（至少 6 位）", "password"),
            field("reason", "重置说明（选填）", "text", [], ""),
          ],
        },
      ];
    },
  },
  workers: {
    name: "写入授权", manager: true,
    hint: "为启用中的一般工人授予或收回写入权限。管理者单次授权最长 7 天，长期授权仅系统管理员可设置；到期自动恢复只读。",
    view: r => {
      const grant = r.writeGrant;
      const status = !grant ? "只读" : r.grantActive
        ? (grant.untilMs === null ? "长期写入" : "写入至 " + formatGrantTime(grant.untilMs))
        : "授权已过期";
      return {
        title: (r.name || r._id) + " · " + status,
        detail: ["账号 " + r._id, r.title, r.team, grant && grant.reason].filter(Boolean).join("  "),
      };
    },
    actions: r => !r ? [] : [
      { label: "授予写入权限", op: "grantWrite", extra: { userId: r._id },
        fields: [field("days", "有效天数（1~7；系统管理员填 0 表示长期）", "digit", [], "1"),
          field("reason", "授权原因（必填）")] },
      ...(r.writeGrant ? [{ label: "收回写入权限", op: "revokeWrite", extra: { userId: r._id },
        fields: [field("reason", "收回原因（必填）")] }] : []),
    ],
  },
  audit: {
    name: "操作日志", manager: true, dated: true,
    view: (row) => ({
      title: row.createdAt + " · " + row.action,
      detail: [row.operator, row.target, row.reason, row.before && "原值 " + JSON.stringify(row.before),
        "结果 " + JSON.stringify(row.after)].filter(Boolean).join("\n"),
    }),
  },
};

function permitted(access, spec) {
  if (spec.admin) return Boolean(access && access.canManage);
  if (spec.manager) return canManageBusiness(access);
  return Boolean(access && access.role);
}

module.exports = { books, permitted };
