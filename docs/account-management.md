# 账号管理方案（独立账号认证、三角色与写入授权）

> 状态：已实施（独立账号密码 + 持久会话 + 三角色写入授权已落地）。
> 适用范围：窑炉生产记录小程序（微信云开发）。
> 关联文档：[生产管理使用与验收说明](production-guide.md)、[项目说明与云端初始化](../README.md)。

## 1. 设计目标与认证架构

### 1.1 核心目标

1. **彻底解耦微信 OpenID**：不再要求员工先复制 OpenID 发给管理员绑定，也不依赖外部 HTTP 身份网关；任何员工凭分配的工号与密码即可在不同手机、不同微信号或车间公用设备上登录。
2. **三角色职责边界清晰**：
   - **一般工人（`worker`）**：默认只读；获得有效写入授权后可录入业务数据及纠错本人普通记录。
   - **管理者（`manager`）**：班长、小组长、经理等业务管理者，负责日常业务管理、纠错他人普通记录及为一般工人授予/收回限时写入授权。
   - **系统管理员（`admin`）**：负责云端集合初始化、基础资料、模块开关、员工账号开通/重置密码/启停与长期写入授权，同时拥有全部业务管理权限。
3. **零外部依赖、高安全闭环**：密码使用 Node.js 内置 `crypto.scryptSync` 加盐哈希与 `timingSafeEqual` 校验；会话令牌仅将 SHA-256 摘要落库，配合 `sessionVersion` 实现改密、重置密码、停用与角色变更时 $O(1)$ 原子废止全部旧会话。
4. **移除订阅消息耦合**：取消依赖微信 `OPENID` 投递的 `subscribeMessage` 提醒，统一由看板「今日待办」呈现缺报、待接班、未关闭异常、质检与保养提醒。

### 1.2 认证与鉴权链路

- **一步式登录（`accountLogin`）**：
  - 前端提交 `{ username, password }`，账号名统一归一化为小写（`2～32` 位字母、数字、`.`、`_`、`-`，以字母或数字开头）。
  - **空库首次引导**：仅当 `users` 集合为空且请求账号匹配环境变量 `KILN_BOOTSTRAP_ADMIN_USER` + `KILN_BOOTSTRAP_ADMIN_PASS` 时，在事务内自动创建首位 `admin` 账号并标记 `service_settings/account_guard.bootstrapped = true`；一旦库中存在任意账号，引导变量自动失效。
  - **防暴力破解**：同一账号连续输错密码达 5 次（`LOGIN_MAX_FAILED_ATTEMPTS`）后锁定 10 分钟（`LOGIN_LOCK_DURATION_MS`），返回 `AUTH_LOCKED`；登录成功或管理员重置密码后自动清零计数。
  - 登录成功后生成 256-bit 随机 `accessToken`，在 `auth_sessions/<sha256(token)>` 记录 `userId`、`userSessionVersion` 与 14 天有效期（`SESSION_TTL_MS`），前端按云环境 ID 持久化保存至本机存储。
- **每次请求强校验（`authenticate`）**：
  - 除 `accountLogin` / `accountLogout` 外，所有云函数 Action 均通过 `event.accessToken` 校验有效会话，绝不信任前端传入的角色或用户 ID。
  - 服务端实时读取 `users/<userId>` 校验 `active !== false`、合法 `role` 以及 `session.userSessionVersion === user.sessionVersion`。
  - 剩余有效期不足 7 天（`SESSION_RENEW_THRESHOLD_MS`）时自动滑动续期 14 天，免去日常频繁重新登录。
- **被动设备审计（`wxOpenId`）**：
  - `cloud.getWXContext().OPENID` 绝不参与登录拦截或权限判定，仅在存在时作为 `wxOpenId` 附加写入 `audit_logs`（且仅 `admin` 查询审计日志时可见，`manager` 自动脱敏剥离），用于事后安全溯源。

## 2. 角色与写入授权模型

### 2.1 角色定义

| 角色键 | 展示名 | 职责 |
| --- | --- | --- |
| `worker` | 一般工人 | 默认只读；获得有效写入授权后，可进行日常生产数据录入和本人普通记录纠错。 |
| `manager` | 管理者 | 班长、小组长、经理等业务管理者；拥有全部日常业务读写、计划、费用、业务日志、纠错他人普通记录和写入授权能力。 |
| `admin` | 系统管理员 | 负责员工账号开通/重置密码/停用/角色任免、基础资料、模块开关和初始化；同时拥有管理者的业务权限。 |

说明：

- **角色与职务分离**：`users` 中的可选 `title` 字段记录“班长 / 小组长 / 经理 / 其他”，仅用于展示，不参与权限判断。权限只由 `role` 和 `writeGrant` 决定。
- **`staff` 集合保持独立**：继续表示生产记录里的“当班班组长名单”（`leaderName` 选项），不对应登录账号。

### 2.2 一般工人的写入授权

- **授权对象**：启用中的 `worker` 账号。
- **授权人**：`manager` 或 `admin`。
- **授权范围**：生产录入（称重、测温、工艺、燃气）、炉况切换、日常台账录入、交接班签收、本人普通记录纠错/撤销。
- **不包含**：生产计划、生产费用、操作日志、写入授权、员工账号管理、基础资料维护、模块开关、初始化。
- **授权记录字段**：

```json
{
  "writeGrant": {
    "untilMs": 1790000000000,
    "grantedBy": "manager01",
    "grantedAt": "2026-12-18 11:40:00",
    "reason": "夜班称重顶岗"
  }
}
```

- `untilMs` 使用服务端时间戳（毫秒）；`null` 表示长期有效，仅 `admin` 可以授予。
- **时限**：界面默认填写 1 天，管理者单次授权最长 7×24 小时（`WRITE_GRANT_MANAGER_MAX_MS`）；长期或超过 7 天由系统管理员授权。
- **原因与收回**：授权与收回均须填写 2～100 字原因并写入审计日志；任意管理者均可收回一般工人的有效写入授权，到期后按服务端时间自动恢复只读。

### 2.3 权限矩阵

| 能力 | 一般工人（无有效授权） | 一般工人（写入授权有效） | 管理者 | 系统管理员 |
| --- | --- | --- | --- | --- |
| 查看台账、看板、报表与导出 | ✓ | ✓ | ✓ | ✓ |
| 自助修改本人登录密码 | ✓ | ✓ | ✓ | ✓ |
| 称重、测温、工艺、燃气录入与炉况切换 | — | ✓ | ✓ | ✓ |
| 日常台账（交接班、异常、质检、维保、库存） | 只读 | 录入 | 录入 | 录入 |
| 纠错/撤销普通记录 | — | 仅本人 | 本人及他人 | 本人及他人 |
| 生产计划（查看 / 安排、取消） | 查看 / — | 查看 / — | 查看 / ✓ | 查看 / ✓ |
| 生产费用（查看、登记） | — | — | ✓ | ✓ |
| 操作日志 | — | — | 查看（脱敏 `wxOpenId`，不含账号/密码审计） | 查看全部 |
| 写入授权（授权、收回一般工人） | — | — | ✓ | ✓ |
| 员工账号管理（开通、重置密码、停用、角色任免） | — | — | — | ✓ |
| 基础资料维护、模块开关、初始化 | — | — | — | ✓ |

补充约束：

- 炉况切换等状态类事件不可单独纠错或撤销；撤销继续采用软删除。
- 交接班的交班人与签收人必须为不同员工账号（`userId`），且双方均需具备 `canWrite`。
- 离线待同步队列（`miniprogram/core/outbox.js`）按 `env + userId` 隔离，同步前重新拉取 `getAccess` 校验账号一致性与 `canWrite`。

### 2.4 访问上下文计算规则

`getAccess` 统一返回以下公开字段（通过 `publicActor` 过滤内部属性）：

| 字段 | 含义 |
| --- | --- |
| `userId` | 当前登录员工账号（`users._id`） |
| `name` | 员工姓名（未设置时回退为 `userId`） |
| `role` | `worker` / `manager` / `admin` |
| `mustChangePassword` | 是否需要修改初始/重置密码（前端在系统设置页提示） |
| `canWrite` | 是否可执行生产录入、炉况切换、日常台账写入、本人记录纠错 |
| `canManageBusiness` | 是否具备业务管理能力（`manager` 或 `admin`） |
| `canManage` | 是否具备系统管理能力（仅 `admin`） |
| `writeGrant` | 当前生效的写入授权摘要（`untilMs`、`grantedAt`、`reason`，隐藏 `grantedBy`） |

## 3. 数据模型与接口契约

### 3.1 `users` 集合字段

| 字段 | 说明 |
| --- | --- |
| `_id` | 员工登录账号（小写归一化，2～32 位），创建后不可修改 |
| `name` | 姓名，最长 30 字 |
| `role` | `worker` / `manager` / `admin` |
| `active` | `true` 启用；`false` 停用 |
| `team` | 班组信息，可为空 |
| `title` | 职务展示，可为空，不参与鉴权 |
| `writeGrant` | 一般工人的写入授权对象，缺省或 `null` 表示无授权 |
| `passwordHash` | `scrypt$<saltHex>$<derivedHex>` 密码哈希（严禁下发前端或写入审计快照） |
| `mustChangePassword` | 新建账号或管理员重置密码后为 `true`，员工自助改密后置为 `false` |
| `sessionVersion` | 会话代数；改密、重置密码、停用或角色变更时自增，使旧会话立即失效 |
| `failedLoginCount` | 连续密码错误次数（内部字段，对外隐藏） |
| `lockUntilMs` | 登录锁定截止毫秒时间戳（内部字段，对外隐藏） |
| `revision` | 乐观锁并发版本号 |
| `lastLoginAt` / `createdAt` / `updatedAt` | 时间戳信息 |

### 3.2 `auth_sessions` 集合字段

| 字段 | 说明 |
| --- | --- |
| `_id` | `sha256("kiln-session:" + accessToken)` 十六进制摘要，数据库不存明文令牌 |
| `userId` | 关联的 `users._id` |
| `userSessionVersion` | 登录或改密签发时的 `user.sessionVersion` |
| `expiresAt` | 过期毫秒时间戳（14 天滑动续期） |
| `revoked` | 主动退出登录（`accountLogout`）后置为 `true` |
| `createdAt` / `createdAtMs` / `lastSeenAtMs` | 会话创建与最近活跃时间 |
| `wxOpenId` | 登录时的微信 `OPENID`（仅用于服务端留痕） |

### 3.3 核心认证与账号管理接口

- **`accountLogin`**：校验账号密码、处理空库首次管理员引导与错误锁定，签发 `{ userId, name, role, mustChangePassword, accessToken, expiresAt }`。
- **`accountLogout`**：按 `accessToken` 将对应 `auth_sessions` 文档标记为 `revoked: true`。
- **`changePassword`（`read` 权限，即任意已登录启用账号可用，含只读 `worker`）**：校验 `currentPassword` 与 `newPassword`（6～128 位且不同于旧密码），在事务内更新 `passwordHash`、`mustChangePassword: false`、递增 `sessionVersion` 并签发新 `accessToken`（当前设备无缝续接，其他设备旧会话自动失效），写入 `changePassword` 审计日志。
- **`operate` → `employee`（`admin` 专属）**：
  - 新建员工（`revision: 0`）必须提供 `initialPassword`（6～128 位），自动哈希并设 `mustChangePassword: true`。
  - 停用账号或变更角色时自动清空 `writeGrant` 并递增 `sessionVersion`。
  - 禁止修改本人账号；通过 `service_settings/account_guard` 串行事务保护最后一名启用的系统管理员（`LAST_ADMIN`）。
  - 返回值与审计快照统一经 `publicUser` 剥离 `passwordHash`、`failedLoginCount`、`lockUntilMs`、`sessionVersion`。
- **`operate` → `resetPassword`（`admin` 专属）**：
  - 入参：`userId`、`newPassword`、`reason`（可选）、`revision`。
  - 禁止重置本人（本人走系统设置改密）；重置后设 `mustChangePassword: true`、清空锁定计数并递增 `sessionVersion`，旧会话立即失效。
- **`operate` → `grantWrite` / `revokeWrite`（`manager` / `admin`）**：
  - 入参支持 `userId`（兼容旧字段名 `openId`），校验目标为启用中的 `worker`、乐观锁 `revision`、期限与原因。

## 4. 运维生命周期与验证

1. **全新环境上线**：在云控制台创建并锁定集合权限为“仅管理端可读写” → 在 `productionService` 设置 `KILN_BOOTSTRAP_ADMIN_USER` 与 `KILN_BOOTSTRAP_ADMIN_PASS` → 管理员首次登录并在「配置 → 系统设置」点击「初始化云端集合」→ 按需清除引导密码环境变量。
2. **日常入职与调岗**：系统管理员在「员工及权限」分配工号与初始密码 → 员工登录后在「系统设置」修改个人密码；临时顶岗录入由班长/经理在「写入授权」按天授权，离岗或到期即恢复只读。
3. **离职与应急处置**：系统管理员将账号设为“停用”或“重置密码”，`sessionVersion` 递增后该员工所有已登录设备的下一次请求立即被拦截（`ACCESS_PENDING` / `UNAUTHENTICATED`），离线队列亦无法补写。
4. **本地门禁命令**：

```powershell
npm run verify
node ./scripts/verify.js
```
