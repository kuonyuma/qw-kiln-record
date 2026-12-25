const assert = require("node:assert/strict");
const rules = require("../shared/domainRules");
const calc = require("../shared/reportCalc");
const local = require("../miniprogram/core/storage/localAdapter");

module.exports = async function verifyFeatures() {
  const bizDate = "2026-12-07";
  const ctx = { bizDate, nowStr: bizDate + " 10:30:00", shift: "day", nowMs: Date.now(), operatorOpenId: "alice" };
  const furnace = { code: "F1", status: "running", currentProduct: "A", currentRunId: "batch", stateVersion: 2 };
  const sample = { furnaceCode: "F1", productCode: "A", weightKg: 20 };
  {
    const payload = { ...sample, timeStr: "18:30", bizDate: "2026-12-06" };
    assert.throws(() => rules.prepareOutputCreation(furnace, { ...payload, shift: "day" }, ctx), /班次/);
    assert.equal(rules.prepareOutputCreation(furnace, payload, ctx).buildDoc("r").shift, "mid");
    assert.equal(rules.prepareEventCreation(furnace,{ ...payload, eventType: "加料", timeStr: "07:59" }, ctx).shift, "night");
  }
  {
    for (const eventType of ["停炉","转料","开炉"]) {
      assert.throws(() => rules.prepareEventCreation(furnace, { ...sample, eventType }, ctx), /看板/);
    }
    assert.equal(rules.prepareEventCreation(furnace, { ...sample, eventType:"停炉",bizDate:"2026-12-06" },ctx).historyOnly,true);
    assert.equal(rules.buildSwitchPlan(furnace, {furnaceCode:"F1", actionType:"stop"}, ctx).buildEventDoc().stateChange,true);
  }
  {
    assert.throws(() => rules.prepareTempCreation(furnace, { ...sample,actualTemp:900,expectedStateVersion:1 },ctx), /状态/);
    assert.throws(() => rules.prepareEventCreation(furnace, { ...sample,productCode:"X",eventType:"加料" },ctx), /在产/);
  }
  {
    const report = calc.buildDailyReport({ bizDate, energies:[{shift:"day",gasM3:0}] });
    assert.deepEqual(report.shiftSummaries.map(s=>s.hasEnergy),[true,false,false]);
    assert.ok(calc.generateDailyCsv(report).includes("未录入"));
  }
  {
    await local.addOutputRecord({...sample,productCode:"奶黄"});
    const rows = await local.queryBook({kind:"audit",bizDate});
    assert(rows.some(row => row.after.weightKg === 20));
    await assert.rejects(() => require("../shared/operations").query({}, {kind:"audit"}, {role:"worker"},ctx), /管理者/);
  }
  {
    const employee = { op:"employee",userId:"userA",name:"李明",role:"worker",team:"一班",active:"启用",initialPassword:"InitPass123",revision:0 };
    await local.operate(employee);
    assert.equal((await local.queryBook({kind:"employees"}))[0].team,"一班");
    await assert.rejects(()=>local.operate(employee), /变更/);
    const reset = await local.operate({ op:"resetPassword", userId:"userA", newPassword:"ResetPass456", reason:"测试重置", revision:1 });
    assert.equal(reset.mustChangePassword, true);
    assert.equal("passwordHash" in reset, false);
  }
  {
    const rows = await local.queryBook({kind:"history",bizDate});
    const item = rows.find(r=>r.weightKg === 20);
    const edit = {op:"correct",table:item.table,id:item._id,revision:0,weightKg:25,note:"",reason:"补差"};
    await local.operate(edit);
    assert((await local.queryBook({kind:"history",bizDate})).some(r=>r.weightKg===25));
    await assert.rejects(()=>local.operate(edit),/变更/);
    await assert.rejects(()=>local.operate({...edit,table:"users"}),/台账/);
  }
  {
    const p={op:"handover",bizDate,shift:"day",note:"检查设备",revision:0};
    const first=await local.operate(p);
    assert.equal(first.status,"待接班");
    await assert.rejects(()=>local.operate(p),/变更/);
    const command={op:"accept",id:first._id,revision:1,note:"已核对"};
    await assert.rejects(()=>require("../shared/operations").execute({get:()=>({...first,owner:"demo"})},command,{role:"manager",canWrite:true},{...ctx,operatorOpenId:"demo"}),/不同/);
    await local.operate(command);
    assert((await local.queryBook({kind:"handover",bizDate})).some(r=>r.status==="已接班" && r.weight>0));
  }
  {
    const p={op:"plan",furnaceCode:"F1",productCode:"奶黄",start:bizDate,end:"2026-12-09",target:20000};
    await assert.rejects(()=>local.operate({...p,end:"2026-12-01"}),/日期/);
    await local.operate(p);
    await assert.rejects(()=>local.operate(p),/重叠/);
    assert.equal((await local.queryBook({kind:"plans"}))[0].target,20000);
  }
  {
    const [row]=await local.queryBook({kind:"plans"});
    assert(row.actual>0 && row.remaining===row.target-row.actual && row.eta);
    assert(row.percent>0);
  }
  {
    const p={op:"raw",sku:"A001",item:"石粉",direction:"入库",kg:"12.30",price:"3.20"};
    await local.operate(p);
    const take={...p,direction:"领用",kg:"12.31"};
    await assert.rejects(()=>local.operate(take),/库存不足/);
    assert.equal((await local.operate({...take,kg:"10.1"})).balance,2.2);
    assert((await local.queryBook({kind:"raw"})).some(r=>r.current===2.2));
  }
  {
    const p={op:"finished",sku:"A001",item:"奶黄",direction:"入库",kg:"12.30",price:"3.20"};
    await local.operate(p);
    const take={...p,direction:"出库",kg:"12.31"};
    await assert.rejects(()=>local.operate(take),/库存不足/);
    assert.equal((await local.operate({...take,kg:"10.1"})).balance,2.2);
    assert((await local.queryBook({kind:"finished"})).some(r=>r.current===2.2));
  }
  {
    const p={op:"sample",runId:"run_f1_nh",sample:"S1",result:"不合格",note:"色差"};
    await assert.rejects(()=>local.operate({...p,runId:"X"}),/批次/);
    const row=await local.operate(p);
    await local.operate({op:"retest",id:row._id,revision:1,result:"合格",note:"已复查"});
    const [latest]=await local.queryBook({kind:"quality"});
    assert.equal(latest.passRate,100);
    assert.equal(latest.original,"不合格");
  }
  {
    const p={op:"issue",furnaceCode:"F1",note:"异常",level:"紧急"};
    await assert.rejects(()=>local.operate({...p,photo:"https://test"}),/图片/);
    const row=await local.operate(p);
    const next={op:"resolve",id:row._id,revision:1,note:"完成"};
    await assert.rejects(()=>local.operate(next),/处理/);
    await local.operate({...next,op:"claim"});
    assert.equal((await local.operate({...next,revision:2})).status,"已关闭");
  }
  {
    const p={op:"service",device:"电机",furnaceCode:"F1",action:"维修",note:"更换",due:bizDate};
    await assert.rejects(()=>local.operate({...p,due:"2026-01-01"}),/日期/);
    await local.operate(p);
    assert.equal((await local.queryBook({kind:"service"}))[0].due,bizDate);
  }
  {
    const rows=await local.queryBook({kind:"trace",bizDate});
    const batch=rows.find(r=>r._id==="run_f1_nh");
    assert(batch.weight>0 && batch.checks.includes("S1") && batch.people && batch.events);
  }
  {
    const rows=await require("../shared/operations").query({list:(col)=>col==="output_records"?[{shift:"day",furnaceCode:"F1"}]:[]},{kind:"gaps",bizDate}, {},ctx);
    assert(rows.some(r=>r.title.includes("温度")) && rows.some(r=>r.title.includes("批次")));
    assert.equal(rows.filter(r=>r.title.includes("燃气")).length,1);
  }
  {
    const tasks=await local.queryBook({kind:"tasks"});
    assert(tasks.some(r=>r.to==="service") && !tasks.some(r=>r.to==="issues"));
  }
  {
    const [report]=await local.queryBook({kind:"analysis",start:"2026-12-01",end:bizDate});
    assert.equal(report.days.length,7);
    assert.equal(report.total,(await local.getDailyReport(bizDate)).grandTotalWeightKg);
    await assert.rejects(()=>local.queryBook({kind:"analysis",start:"2025-01-01",end:bizDate}),/范围/);
  }
  {
    const [r]=await local.queryBook({kind:"analysis",start:bizDate,end:bizDate,furnaceCode:"F1",productCode:"奶黄",shift:"mid"});
    assert.equal(r.total,724+707+746+719+734+726);
    assert(r.options[0].values.includes("F4"));
  }
  {
    const [r]=await local.queryBook({kind:"analysis",start:"2026-12-01",end:bizDate,period:"周"});
    assert.equal(r.trend.length,2);
    assert.equal(r.trend[1].delta,r.total);
  }
  {
    const p={kind:"analysis",start:bizDate,end:bizDate,price:"3.5"};
    const [r]=await local.queryBook(p);
    assert.equal(r.energy.gas,(await local.getDailyReport(bizDate)).grandTotalGasM3);
    assert.equal(r.energy.cost,calc.roundNumber(r.energy.gas*3.5));
    assert.equal((await local.queryBook({...p,furnaceCode:"F1"}))[0].energy,null);
  }
  {
    const [r]=await local.queryBook({kind:"analysis",start:bizDate,end:bizDate});
    const row=r.utilization.find(f=>f.code==="F1");
    assert.equal(row.hours,2.5);
    assert.equal(row.percent,100);
    assert.equal(row.stopped,0);
  }
  {
    await local.operate({op:"cost",category:"电费",amount:"21.50",note:"电表"});
    const [r]=await local.queryBook({kind:"analysis",start:bizDate,end:bizDate,price:"1"});
    assert.equal(r.costs.material,32.32);
    assert.equal(r.costs.sum,calc.roundNumber(21.5+32.32+r.energy.gas));
  }
  {
    const {curve}=require("../miniprogram/utils/curve");
    const chart=curve({temperatures:[{measuredAt:bizDate+" 08:00:00",actualTemp:100},{measuredAt:bizDate+" 20:00:00",actualTemp:200}].map(r=>({...r,furnaceCode:"F1"})),events:[{eventTime:bizDate+" 01:00:00",eventType:"加料",furnaceCode:"F1"}]},"F1","actualTemp");
    assert.equal(chart.lines.length,1);
    assert.equal(chart.points[1].x,300);
    assert.equal(chart.events[0].x,425);
  }
  {
    const x=require("../miniprogram/utils/xlsx");
    const file=Buffer.from(x.daily(await local.getDailyReport(bizDate)));
    assert.equal(file.readUInt32LE(),0x04034b50);
    assert(file.includes(Buffer.from("测温")));
    assert(Buffer.from(x.workbook({测试:[["=1+1<&"]]})).includes(Buffer.from("=1+1&lt;&amp;")));
  }
  {
    const q=require("../miniprogram/core/outbox");
    const body={clientRequestId:"same",offlineOwner:"a",weightKg:1};
    q.save("e","addOutputRecord",body);
    q.save("e","addOutputRecord",body);
    assert.equal(q.list("e","a").length,1);
    assert.equal(q.list("e","b").length+q.list("z","a").length,0);
    const adapter={getAccess:async()=>({openId:"b",canWrite:true})};
    await assert.rejects(()=>q.flush("e","a",adapter),/账号/);
    adapter.getAccess=async()=>({openId:"a",canWrite:true});
    adapter.addOutputRecord=async()=>{throw Object.assign(new Error("版本变化"),{code:"STALE_FURNACE"});};
    await q.flush("e","a",adapter);
    assert.equal(q.list("e","a")[0].conflict,"版本变化");
    q.remove("e","a","same");
    q.save("e","addOutputRecord",body);
    adapter.addOutputRecord=async p=>assert.deepEqual(p,body);
    await q.flush("e","a",adapter);
    assert.deepEqual(q.list("e","a"),[]);
  }
  {
    const { normalizeUsername, isValidUsername, isValidPassword } = require("../shared/constants");
    const { publicUser } = require("../shared/operations");
    assert.equal(normalizeUsername("  Worker_01 "), "worker_01");
    assert.equal(isValidUsername("worker_01"), true);
    assert.equal(isValidUsername("_bad"), false);
    assert.equal(isValidPassword("12345"), false);
    assert.equal(isValidPassword("      "), false);
    assert.equal(isValidPassword("ValidPass1"), true);
    const stripped = publicUser({
      _id: "worker_01", name: "测试", role: "worker",
      passwordHash: "scrypt$secret", sessionVersion: 3, failedLoginCount: 2, lockUntilMs: 99, authUid: "old",
    });
    assert.deepEqual(Object.keys(stripped).sort(), ["_id", "name", "role"]);
  }
  {
    const {snapshot}=require("../miniprogram/utils/snapshot");
    const [r]=await local.queryBook({kind:"analysis",start:bizDate,end:bizDate});
    const json=snapshot({...r,operatorOpenId:"private"});
    assert(!json.includes("private") && !json.includes("leaderName"));
    assert.equal(calc.roundNumber(JSON.parse(json).rows.reduce((s,row)=>s+row.kg,0)),r.total);
  }
  {
    let page;
    const oldPage=global.Page;
    try {
      global.Page=definition=>{page=definition;};
      require("../miniprogram/pages/book/index");
      page.data.editing=true;
      let reloads=0;
      await page.onShow.call({data:page.data,load(){reloads++;}});
      assert.equal(reloads,0);
      page.data.editing=false;
      await page.onShow.call({data:page.data,load(){reloads++;}});
      assert.equal(reloads,1);
    } finally { global.Page=oldPage; }
  }
  {
    const rows=await local.queryBook({kind:"issues"});
    assert(!("owner" in rows[0]) && !("handler" in rows[0]));
    const edits=await local.queryBook({kind:"audit",bizDate});
    const correction=edits.find(r=>r.action==="correct");
    assert.equal(correction.before.weightKg,20);
    assert.equal(correction.after.weightKg,25);
    assert.equal(calc.displayRecord({eventType:"停炉"},"eventTime",{role:"admin"}).canDelete,false);
  }
  {
    const stop=rules.buildSwitchPlan(furnace,{furnaceCode:"F1",actionType:"stop"},ctx);
    assert.equal(stop.buildEventDoc().runId,furnace.currentRunId);
    assert.equal(stop.buildResult().runId,"");
    const row=await local.switchFurnaceState({furnaceCode:"F1",actionType:"stop"});
    assert.equal(row.status,"stopped");
    const trail=(await local.queryBook({kind:"audit",bizDate})).find(r=>r.action==="switchFurnaceState");
    assert.equal(trail.before.currentRunId,"run_f1_nh");
    assert.equal(trail.after.status,"stopped");
    const batch=(await local.queryBook({kind:"trace",bizDate})).find(r=>r._id==="run_f1_nh");
    assert(batch.events.includes("停炉"));
  }
  {
    const db=require("../miniprogram/core/storage/seedData").createSeedDatabase(bizDate);
    const {normalizeBizDateTime}=require("../shared/date");
    for (const row of [...db.outputs,...db.temperatures,...db.events].filter(r=>r.runId)) {
      const run=db.runs.find(r=>r._id===row.runId);
      const time=normalizeBizDateTime(bizDate,row.recordedAt||row.measuredAt||row.eventTime);
      assert(time>=run.startTime && (!run.endTime || time<=run.endTime),row._id+" 位于批次范围外");
      assert.equal(row.productCode,run.productCode);
      if (row.shift) assert.equal(rules.shiftAt(time),row.shift);
    }
  }
  console.log("[PASS] 扩展业务规则及操作回归");
};
