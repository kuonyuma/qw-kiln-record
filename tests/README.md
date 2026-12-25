# 测试说明

按"测试目的"分目录，这是团队对齐用的主结构；每条测试所属的层次（单元 / 集成）写在用例名里。

| 目录 | 目的 | 回答的问题 |
| --- | --- | --- |
| `smoke/` | 冒烟 | 主流程还能不能跑通？挂了就是全线故障。 |
| `regression/` | 回归 | 以前踩过的坑、算过的边界，今天还对不对？ |
| `acceptance/` | 验收 | 业务方会核对的东西（报表数字、导出文件）对不对？ |
| `performance/` | 性能 | 真实数据量级下纯计算会不会退化到 O(n²)？ |
| `security/` | 安全 | 谁能对谁做什么？公开入口的入参能不能被绕过？ |

## 运行

```powershell
npm test                 # 全部
npm run test:security    # 只跑某一类
npm run check:shared     # 只校验 shared/ 副本一致性
npm run verify           # 副本校验 + 全部测试（CI 跑的就是这个）

node tests/security/csv-injection.test.js   # 单个文件直接跑
```

零第三方依赖，不需要 `npm install`。

## 写测试的约定

1. **测试和实现同一个 PR**，不要"下次补"。
2. **不依赖当前时间**。业务时间和系统时间都要通过参数注入，不要直接 `Date.now()` 做断言。
3. **不依赖执行顺序**，任何用例单独跑都要绿。
4. **修 bug 先写一条会红的用例**，把复现条件固定下来，再改代码。
5. 断言要能定位问题：写 `expect(grandTotalWeightKg).toBe(1000)`，不要写 `toBeTruthy()`。
6. 不追覆盖率数字，追"每个边界一条 + 每个历史 bug 一条"。

## 夹具说明

- `helpers/cloud-harness.js`
  用内存实现替换 `wx-server-sdk`，从而直接测试云函数 handlers，不需要真实云环境。
  `bootService()` 返回的实例支持 `setUser()` / `setOpenId()` 切换测试账号、`setWxOpenId()` 模拟切换微信设备、`setClock()` 固定时间。
- `helpers/fixtures.js`
  记录、窑炉、批次的工厂函数，字段形状与生产数据一致。

## shared 同步约定

`shared/` 是唯一真源，`miniprogram/shared/` 与 `cloudfunctions/productionService/shared/` 是副本。

- 只改仓库根目录的 `shared/`；
- 改完运行 `pwsh ./scripts/sync-shared.ps1`；
- 忘了同步会被 `npm run check:shared` 和 CI 拦下。
