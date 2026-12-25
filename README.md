# 窑炉生产记录小程序（微信云开发 · 模块化 / 组件化 / 插件化）

面向窑炉产线场景的极简生产记录小程序（天青明水明亮设计系统），覆盖**产量称重（支持班中转料、历史补录与跨天批次自动汇总）**、**炉温巡检（含异常温度防呆）**、**工艺事件流**、**班次天然气消耗**、**多角色权限与幂等审计**以及 **本机 CSV 报表导出（含公式注入防护）**。

## 新功能入口

- 看板提供今日待办，可从窑炉卡片快捷录入称重和测温。
- 配置页分为「生产管理」「基础资料」「系统设置」。日常台账在生产管理，炉号、产品和班组长在基础资料，账号改密、员工权限、写入授权、日志、模块和数据环境在系统设置。
- 报表页提供温度与工艺时间线、Excel、月报与区间分析。导出电脑看板数据后，在浏览器打开 [只读看板](desktop/index.html) 并选择 JSON 文件。
- 使用范围、计算方法和测试环境配置见 [生产管理使用与验收说明](docs/production-guide.md)。

## 架构设计

```text
shared/                          # 单一真相源（前后端共享纯函数与领域规则）
├── constants.js                 # 集合名、班次、默认字典、防呆阈值
├── date.js                      # 生产日推算（含东八区无状态推算）与时间组装
├── domainRules.js               # 统一校验、自动开炉/转料状态机、软删除与文档构建
├── operations.js                # 生产台账读写规则与审核权限
├── analysis.js                  # 跨生产日统计
├── recordData.js                # 历史批次匹配、燃气版本与旧数据去重
└── reportCalc.js                # 班次时间轴、跨天批次聚合与 CSV 生成（含公式注入中和）

cloudfunctions/productionService/
├── index.js                     # Action 路由注册与统一会话鉴权入口
├── shared/                      # 由 scripts/sync-shared.ps1 自动同步的共享副本
├── lib/                         # 基础能力层（accountAuth 独立账号会话 / access 权限 / db 分页 / mutation 幂等事务 / productionRuns 批次聚合）
└── handlers/                    # 按业务域拆分的薄处理器（master / furnace / records / report / operations）

miniprogram/
├── app.wxss                     # 天青明水（Sky Cyan）CSS Design Tokens 与全局简约样式
├── shared/                      # 由 scripts/sync-shared.ps1 自动同步的共享副本
├── core/
│   ├── pluginRegistry.js        # 插件注册中心（动态启停、报表 Tab、快捷入口、动态分类）
│   ├── navigationIntent.js      # 跨 Tab 页快捷录入意图管理
│   ├── dataService.js           # 统一数据门面
│   └── storage/                 # 可插拔存储驱动（cloudAdapter / localAdapter / seedData）
├── plugins/                     # 4 个高内聚业务插件（output / temp / event / energy）与注册入口
├── components/                  # 16 个职责单一的基础 UI、动态抽屉、表单与报表视图组件
├── utils/                       # 动态流聚合、状态色板、CSV 导出与统一 UI 反馈
└── pages/                       # 页面编排层（dashboard / record / report / settings / book / analysis）

tests/                           # 零依赖自动化测试套件（node:test，详见 tests/README.md）
├── smoke/                       # 核心主流程冒烟测试
├── regression/                  # 跨日班次、幂等事务、报表规则、AI 审查与 PR/流程防呆回归
├── acceptance/                  # 报表恒等式与 CSV 导出验收
├── performance/                 # 真实规模下纯计算性能基准
├── security/                    # 角色越权、入参校验与 CSV 公式注入防护
└── helpers/                     # 内存云函数夹具与测试数据工厂

scripts/                         # 同步、验证、防呆开发链路与 AI PR 审查脚本
├── sync-shared.ps1              # 同步根目录 shared/*.js 至小程序端与云函数端
├── check-shared.mjs             # 校验三端 shared/ 字节级一致
├── run-tests.js                 # 单进程运行 tests/ 下全部 *.test.js
├── verify.js                    # 架构边界、WXML 组件双向绑定、云函数与页面运行时回归（含 verify-cloud / verify-ui）
├── check-pr-body.js             # PR 描述正文规范校验（接入 CI 门禁）
├── check-base-sync.js           # PR 基线新鲜度校验（防止基于旧 main 提 PR）
├── dev-flow.js                  # 一键防呆开发链路（同步远端 main -> 建分支 -> 同步 -> 校验并提 PR）
└── ai-review/                   # 独立自托管 AI PR 审查脚本（DeepSeek / Gemini）

.github/
├── PULL_REQUEST_TEMPLATE.md     # GitHub PR 描述规范模板
└── workflows/
    ├── ci.yml                   # 合并门禁（verify）
    └── ai-review.yml            # 自动 AI PR 审查评论工作流
```

## 防呆开发与 PR 协作流程

`main` 分支受保护，所有改动必须通过 Pull Request 并通过 CI `verify` 门禁合入。为避免**未同步远端代码就基于旧 `main` 修改**以及**PR 描述缺失导致 Review 低效**，日常开发统一使用内置自动链路（需提前安装并登录 [GitHub CLI `gh`](https://cli.github.com/)）：

```powershell
# 1. 开工：自动检查工作区干净 -> 拉取最新 origin/main -> 安全对齐本地 main -> 创建干净新分支
npm run flow:start -- feat/your-task

# 2. 开发中途如 main 有更新：一键合并最新 origin/main（可选 -- --rebase）
npm run flow:sync

# 3. 提 PR：自动拦截落后旧分支 -> 运行本地 verify -> 校验 PR 描述模板 -> 推送并创建/更新 PR
npm run flow:pr -- --title "feat(scope): 简明说明"
# 若未传 --body-file，脚本会在 .git/ 下自动预勾选「影响范围」生成草稿，填完保存后重跑即可
```

### PR 描述规范（CI 硬门禁）

提 PR 时必须按 [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) 如实填写以下 5 个二级章节，方便 Reviewer 快速掌握上下文与检查重点：

| 章节 | 要求 |
| --- | --- |
| `## 变更目的` | 1~3 句话说明为什么要改（解决什么问题 / 实现什么需求），禁止留空或写「无 / TODO」 |
| `## 改动摘要` | 按模块或文件列出主要改动，并标出 Reviewer 应重点关注的逻辑 |
| `## 影响范围` | 至少勾选一项涉及的区域（`- [x]`） |
| `## 验证方式` | 写明本地或真机已执行的验证命令与结果 |
| `## 风险与注意事项` | 无特殊风险请明确写「无」；若涉及云函数部署、索引、权限或旧数据兼容请说明 |

> 如果 PR 因描述不规范被 CI 拦截，直接在 GitHub PR 页面右上角点击 **Edit** 补全描述即可，`verify` 会自动重新运行，无需提交空 commit。

> 如分支落后 `main` 被 `PR 基线同步检查` 拦截，运行 `npm run flow:sync` 同步并重跑 `npm run verify` 后再推送。建议在仓库 `Settings → Rules → Rulesets` 的主分支保护规则中同时勾选 **Require branches to be up to date before merging**，与 CI 检查形成双重保障。

## 常用维护与测试命令（PowerShell 7）

仓库本地校验与测试**零第三方依赖**，无需执行 `npm install`（要求 Node.js 20）：

```powershell
# 修改根目录 shared/*.js 后，一键同步至小程序端与云函数端
pwsh -NoProfile -File ./scripts/sync-shared.ps1

# 运行 CI 同款门禁（shared 三端副本一致性 + tests/ 全量测试）
npm run verify

# 单独运行全部或分类测试（更多约定见 tests/README.md）
npm test
npm run test:smoke
npm run test:regression
npm run test:acceptance
npm run test:performance
npm run test:security

# 单独执行单项检查
npm run check:shared
npm run check:base-sync
npm run check:pr-body -- --file ./pr.md

# 运行完整架构边界、WXML 组件双向绑定、云函数并发与页面运行时回归
node ./scripts/verify.js
```

## CI 门禁与自动 AI PR 审查

### 1. CI 合并门禁（`.github/workflows/ci.yml`）

- 作业名固定为 `verify`（与主分支保护规则的 required status check 名称一致，请勿随意改名）。
- **只做合并门禁，不自动上传体验版或部署云函数**；小程序提审与云函数部署保持人工确认。
- 触发条件：`push` 到 `main`，以及 `pull_request`（`opened / synchronize / reopened / edited / ready_for_review`）。
- 检查项：
  1. `shared/` 三份副本字节级一致性（`scripts/check-shared.mjs`）
  2. 全量单元测试与集成测试（`scripts/run-tests.js`）
  3. 仅 PR：基线新鲜度检查，防止基于旧 `main` 提 PR（`scripts/check-base-sync.js`）
  4. 仅 PR：PR 描述正文规范校验（`scripts/check-pr-body.js`）

### 2. 自动 AI PR 审查（`.github/workflows/ai-review.yml`）

- 独立于 `verify` 门禁，仅对非 Draft PR 自动发表并原地更新 `github-actions[bot]` 审查评论，**不阻塞合并**。
- **Pi 只读 Agent 审查引擎（默认）**：使用 `@earendil-works/pi-coding-agent@1.10.0` 在 PR 代码快照目录内以只读工具（`read / grep / find / ls`）主动查阅完整函数与跨文件调用链，避免单看 diff 产生误报；编排脚本仍从受信任 `base.sha` 检出，且 Pi 子进程不持有 `GITHUB_TOKEN`。
- 在仓库 `Settings → Secrets and variables → Actions` 配置任意一个模型密钥即可生效，未配置时自动跳过：

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| Secret | `DEEPSEEK_API_KEY` | 启用 DeepSeek 审查（默认模型 `deepseek-flash`，Pi 原生 1M 上下文 / 384K 输出，默认 `thinking=max`） |
| Secret | `GEMINI_API_KEY` | 启用 Gemini 审查（默认模型 `gemini-3.8-flash`，默认 `thinking=high`） |
| Variable | `AI_REVIEW_ENGINE` | 审查引擎：`pi`（默认，只读 Agent 查码）或 `api`（直连单轮 HTTP 兜底） |
| Variable | `AI_REVIEW_MODE` | 多模型模式：`parallel`（默认，双模型互审）或 `fallback`（主备降级） |
| Variable | `AI_REVIEW_PRIMARY` | 优先模型：`deepseek`（默认）或 `gemini` |
| Variable | `DEEPSEEK_THINKING_LEVEL` | 可选调整 DeepSeek 思考档位：`low` / `high` / `max`（默认 `max`，兼容 `DEEPSEEK_REASONING_EFFORT`） |
| Variable | `DEEPSEEK_MODEL` / `GEMINI_MODEL` | 可选覆盖默认模型 ID（另支持 `*_BASE_URL`、`AI_REVIEW_TIMEOUT_MS`、`AI_REVIEW_MAX_*` 等变量） |

## 如何扩展一个新记录插件

1. 在 `miniprogram/plugins/` 新增 `xxx.plugin.js`，声明元数据与钩子（`id / title / collection / needsFurnace / productRequired / quickAction / activityCategory / reportTabs / buildActivities / submit`）；
2. 在 `miniprogram/components/` 新增对应表单（接入统一 `reset-token` 协议）与报表视图组件，并在 `pages/record` / `pages/report` 挂载；
3. 在 `miniprogram/plugins/index.js` 注册 `registry.register(xxxPlugin)`，配置页开关、看板快捷按钮、动态流筛选、录入页 Tab 与报表视图自动联动。

## 快速运行

- **本地演示**：用微信开发者工具运行开发版，保留 `miniprogram/app.js` 中的空 `env`。示例数据保存在本机存储；体验版和正式版禁止本地回退，必须配置有效云环境。
- **云端运行**：在 `miniprogram/app.js` 中填入云环境 ID，再上传并部署 `cloudfunctions/productionService`，选择云端安装依赖。

## 云端权限与首次初始化

小程序采用**独立员工账号密码 + 云数据库持久会话**认证，完全不绑定微信 `OpenID`，也不依赖外部网关：员工账号保存在 `users`（主键 `_id` 为小写归一化工号，密码使用 Node.js 内置 `crypto.scryptSync` 加盐哈希），登录会话保存在 `auth_sessions`（仅存令牌 SHA-256 摘要，14 天滑动续期，本机按云环境持久化缓存）。微信身份仅在 `audit_logs` 中被动记录为 `wxOpenId`（仅系统管理员可见），换手机、换微信号或班组公用设备均可直接用工号登录。微信开发者工具本地无云环境时可使用登录页的三角色快捷演示。

1. 在云数据库中将所有应用集合设为「仅管理端可读写」。除业务集合外，系统集合包括 `users`、`auth_sessions`、`service_settings`、`mutation_requests`、`work_orders` 和 `audit_logs`。可先在控制台创建并锁定集合，再进行首次初始化。检查旧版 `exports/` 云存储对象的访问规则；新版 CSV 与 Excel 均由报表页在本机生成。
2. 为云函数 `productionService` 配置首次引导环境变量 `KILN_BOOTSTRAP_ADMIN_USER`（初始管理员账号，如 `admin`）与 `KILN_BOOTSTRAP_ADMIN_PASS`（至少 6 位强密码）。**仅当 `users` 集合为空时**，用该账号密码在小程序首次登录会自动创建首位 `admin` 账号；一旦库内已有任意账号，引导变量即自动失效，初始化完成后可在控制台移除该密码变量。后续员工账号由管理员在「配置 → 系统设置 → 员工及权限」中直接设置工号与初始密码创建；员工遗忘密码可由管理员一键重置（自动标记首次改密并踢掉旧会话），任何已登录员工均可在「配置 → 系统设置」自助修改密码。存量旧角色数据可调用管理员命令 `migrateAccounts` 迁移。
3. 用管理员账号登录小程序，进入「配置 → 系统设置」，点击「初始化云端集合」（空字典写入默认配置，已有字典保留）。随后在函数控制台将 `productionService` 的超时设为 20 秒，并在微信公众平台核对剪贴板及拍照相关隐私声明。云函数依赖固定为包含 `throwOnNotFound` 修复的 `wx-server-sdk 3.0.4`。[函数超时配置](https://docs.cloudbase.net/en/cloud-function/function-configuration/config) · [SDK 更新日志](https://github.com/wechat-miniprogram/wx-server-sdk/blob/master/CHANGELOG.md)

| 角色 | 权限 |
| --- | --- |
| `worker` | 查看和导出；获得有效写入授权后可录入、调整炉况、纠错和撤销本人普通记录、日常台账 |
| `manager` | 业务管理：生产录入、计划、费用、业务日志、写入授权，可纠错和撤销他人普通记录，不能维护员工账号和系统配置 |
| `admin` | 系统管理：初始化、基础资料、模块开关、员工账号开通/重置密码与长期写入授权；同时具备业务管理权限，炉况变更不可单独撤销 |

## 索引和旧数据

在云控制台按实际查询建立下列索引。括号内字段按给出的顺序设置，查询分页统一按 `_id` 升序。[CloudBase 索引管理](https://docs.cloudbase.net/database/data-index)

| 集合 | 索引字段 |
| --- | --- |
| `output_records` | `(bizDate, _id)`、`(runId, bizDate)` |
| `temperature_records` | `(bizDate, _id)`、`(furnaceCode, bizDate, _id)` |
| `process_events` | `(bizDate, _id)` |
| `energy_records` | `(bizDate, _id)`、`(bizDate, shift)` 唯一 |
| `production_runs` | `(status, startDate)`、`(endDate, startDate)`、`(furnaceCode, status, startDate)`、`(furnaceCode, endDate, startDate)` |
| `furnaces`、`products`、`staff` | 分别设置 `code`、`code`、`name` 唯一索引 |

升级存量环境时，备份后核对重复窑炉、产品、班组长、班次燃气，以及没有被窑炉引用的旧在产批次。先确定应保留的配置和批次，再归档重复项并建立唯一索引。旧版燃气随机主键可以继续使用。已知旧夜班时间错误会在读取时校正。没有匹配批次的历史补录计入日报，批次归属留空供人工核对。

## 真机验证

先在测试环境确认未登录或停用账号无法访问业务接口、同一工号可在不同微信设备登录且改密/停用后旧会话立即失效，一般工人获授权后只能撤销本人记录，管理员可以初始化和修改配置。再用同一台停炉窑炉做并发首笔录入，核对 10 笔产量归到同一在产批次。按实际云环境套餐和班次数据量验证交接班高峰的延迟和限流，并在真机试一次夜班跨日、CSV 转发及剪贴板授权。
