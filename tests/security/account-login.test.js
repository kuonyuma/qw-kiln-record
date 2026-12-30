"use strict";

/**
 * 独立账号密码认证与持久会话安全测试：
 * 覆盖空库首次管理员引导、一步式登录与账号归一化、防暴力破解锁定、
 * 跨微信设备漫游与 wxOpenId 审计脱敏、自助改密、管理员重置密码与 sessionVersion 即时吊销。
 */
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");

const { bootService } = require("../helpers/cloud-harness");
const {
  COLLECTIONS,
  LOGIN_MAX_FAILED_ATTEMPTS,
  LOGIN_LOCK_DURATION_MS,
  SESSION_TTL_MS,
} = require("../../shared/constants");

const BIZ_DATE = "2026-12-14";
const BASE_NOW = "2026-12-14T01:30:00Z";

async function invokeRaw(svc, event) {
  const realNow = Date.now;
  Date.now = () => svc.now();
  try {
    return await svc.service.main(event);
  } finally {
    Date.now = realNow;
  }
}

function withBootstrapEnv(user, pass, fn) {
  const oldUser = process.env.KILN_BOOTSTRAP_ADMIN_USER;
  const oldPass = process.env.KILN_BOOTSTRAP_ADMIN_PASS;
  if (user === undefined) delete process.env.KILN_BOOTSTRAP_ADMIN_USER;
  else process.env.KILN_BOOTSTRAP_ADMIN_USER = user;
  if (pass === undefined) delete process.env.KILN_BOOTSTRAP_ADMIN_PASS;
  else process.env.KILN_BOOTSTRAP_ADMIN_PASS = pass;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (oldUser === undefined) delete process.env.KILN_BOOTSTRAP_ADMIN_USER;
      else process.env.KILN_BOOTSTRAP_ADMIN_USER = oldUser;
      if (oldPass === undefined) delete process.env.KILN_BOOTSTRAP_ADMIN_PASS;
      else process.env.KILN_BOOTSTRAP_ADMIN_PASS = oldPass;
    });
}

describe("空库首次管理员引导与一步式登录", () => {
  test("仅当 users 为空时可通过引导环境变量自动创建首位 admin，非空库自动失效", async () => {
    await withBootstrapEnv("Admin_Root", "BootSecret#2026", async () => {
      const svc = bootService({ userId: "", wxOpenId: "wx-device-1", now: BASE_NOW });

      // 未携带令牌时直接拒绝访问
      const unauth = await invokeRaw(svc, { action: "getAccess", payload: {} });
      assert.equal(unauth.success, false);
      assert.equal(unauth.code, "UNAUTHENTICATED");

      // 错误引导密码不能建号
      const badBoot = await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "admin_root", password: "WrongPassword" },
      });
      assert.equal(badBoot.success, false);
      assert.equal(badBoot.code, "UNAUTHENTICATED");
      assert.equal(svc.db.all(COLLECTIONS.USERS).length, 0);

      // 正确引导密码（含大小写与首尾空格归一化）创建首位管理员并返回会话令牌
      const bootLogin = await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "  ADMIN_ROOT ", password: "BootSecret#2026" },
      });
      assert.equal(bootLogin.success, true, bootLogin.errMsg);
      assert.equal(bootLogin.data.userId, "admin_root");
      assert.equal(bootLogin.data.role, "admin");
      assert.equal(bootLogin.data.mustChangePassword, false);
      assert.match(bootLogin.data.accessToken, /^[A-Za-z0-9_-]{24,256}$/);

      // 数据库仅存 scrypt 哈希与会话摘要，绝不出现明文密码或明文令牌
      const adminDoc = (await svc.db.collection(COLLECTIONS.USERS).doc("admin_root").get()).data;
      assert.match(adminDoc.passwordHash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
      assert.equal(JSON.stringify(adminDoc).includes("BootSecret#2026"), false);
      assert.equal(JSON.stringify(svc.db.all(COLLECTIONS.SESSIONS)).includes(bootLogin.data.accessToken), false);
      assert.equal(JSON.stringify(svc.db.all(COLLECTIONS.AUDIT)).includes("BootSecret#2026"), false);
      assert.equal(JSON.stringify(svc.db.all(COLLECTIONS.AUDIT)).includes("scrypt$"), false);

      // 库非空后，即便更换引导环境变量也不会再自动创建第二个引导管理员
      process.env.KILN_BOOTSTRAP_ADMIN_USER = "second_root";
      process.env.KILN_BOOTSTRAP_ADMIN_PASS = "SecondSecret#2026";
      const blockedSecond = await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "second_root", password: "SecondSecret#2026" },
      });
      assert.equal(blockedSecond.success, false);
      assert.equal(blockedSecond.code, "UNAUTHENTICATED");
      assert.equal(svc.db.all(COLLECTIONS.USERS).length, 1);
    });
  });

  test("连续输错密码达阈值后锁定账号，锁定期过后恢复登录并清零计数", async () => {
    await withBootstrapEnv("admin", "AdminPass#123", async () => {
      const svc = bootService({ userId: "", wxOpenId: "wx-lock-test", now: BASE_NOW });
      const adminLogin = await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "admin", password: "AdminPass#123" },
      });
      assert.equal(adminLogin.success, true, adminLogin.errMsg);

      const created = await invokeRaw(svc, {
        action: "operate",
        accessToken: adminLogin.data.accessToken,
        payload: {
          op: "employee",
          userId: "Worker_Lock",
          name: "锁定测试员",
          role: "worker",
          active: "启用",
          initialPassword: "WorkerInit#1",
          revision: 0,
        },
      });
      assert.equal(created.success, true, created.errMsg);
      assert.equal(created.data._id, "worker_lock");
      assert.equal(created.data.mustChangePassword, true);
      assert.equal("passwordHash" in created.data, false);

      for (let i = 1; i < LOGIN_MAX_FAILED_ATTEMPTS; i++) {
        const res = await invokeRaw(svc, {
          action: "accountLogin",
          payload: { username: "worker_lock", password: `wrong-${i}` },
        });
        assert.equal(res.code, "UNAUTHENTICATED");
      }

      const fifth = await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "worker_lock", password: "wrong-final" },
      });
      assert.equal(fifth.code, "AUTH_LOCKED");

      // 锁定期内输入正确密码同样拒绝
      const whileLocked = await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "worker_lock", password: "WorkerInit#1" },
      });
      assert.equal(whileLocked.code, "AUTH_LOCKED");

      // 超过 10 分钟锁定期后可正常登录，且失败计数归零
      svc.setClock(svc.now() + LOGIN_LOCK_DURATION_MS + 1000);
      const recovered = await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "WORKER_LOCK", password: "WorkerInit#1" },
      });
      assert.equal(recovered.success, true, recovered.errMsg);
      assert.equal(recovered.data.userId, "worker_lock");
      assert.equal(recovered.data.mustChangePassword, true);

      const userAfter = (await svc.db.collection(COLLECTIONS.USERS).doc("worker_lock").get()).data;
      assert.equal(userAfter.failedLoginCount, 0);
      assert.equal(userAfter.lockUntilMs, 0);
    });
  });
});

describe("跨微信设备漫游、审计脱敏与会话即时吊销", () => {
  test("同一会话与账号不绑定微信 OpenID，审计被动记录 wxOpenId 且对 manager 隐藏", async () => {
    await withBootstrapEnv("admin", "AdminPass#123", async () => {
      const svc = bootService({ userId: "", wxOpenId: "wx-phone-alpha", now: BASE_NOW });
      const adminSession = (await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "admin", password: "AdminPass#123" },
      })).data;

      await invokeRaw(svc, {
        action: "initCollections",
        accessToken: adminSession.accessToken,
        payload: {},
      });

      await invokeRaw(svc, {
        action: "operate",
        accessToken: adminSession.accessToken,
        payload: {
          op: "employee",
          userId: "mgr01",
          name: "王班长",
          role: "manager",
          active: "启用",
          initialPassword: "MgrPass#123",
          revision: 0,
        },
      });

      const mgrSession = (await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "mgr01", password: "MgrPass#123" },
      })).data;

      // 切换到另一台微信设备（不同 OPENID），原会话依然有效且记录归属为 userId
      svc.setWxOpenId("wx-phone-beta");
      svc.setClock("2026-12-14T02:00:00Z");
      const tempWrite = await invokeRaw(svc, {
        action: "addTempRecord",
        accessToken: mgrSession.accessToken,
        payload: { furnaceCode: "F1", actualTemp: 1055 },
      });
      assert.equal(tempWrite.success, true, tempWrite.errMsg);
      const savedTemp = (await svc.db.collection(COLLECTIONS.TEMPERATURES).doc(tempWrite.data._id).get()).data;
      assert.equal(savedTemp.operatorId, "mgr01");
      assert.equal("operatorOpenId" in savedTemp, false);

      // manager 查看日志：看不到账号类操作，且业务日志自动剥离 wxOpenId
      const mgrAudit = await invokeRaw(svc, {
        action: "queryBook",
        accessToken: mgrSession.accessToken,
        payload: { kind: "audit", bizDate: BIZ_DATE },
      });
      assert.equal(mgrAudit.success, true, mgrAudit.errMsg);
      assert.ok(mgrAudit.data.some((row) => row.action === "addTempRecord" && row.operator === "mgr01"));
      assert.equal(mgrAudit.data.some((row) => ["bootstrapAdmin", "employee"].includes(row.action)), false);
      assert.equal(mgrAudit.data.some((row) => "wxOpenId" in row), false);

      // admin 查看日志：可见账号审计与设备 wxOpenId，但绝不含 passwordHash
      const adminAudit = await invokeRaw(svc, {
        action: "queryBook",
        accessToken: adminSession.accessToken,
        payload: { kind: "audit", bizDate: BIZ_DATE },
      });
      assert.equal(adminAudit.success, true, adminAudit.errMsg);
      const tempAudit = adminAudit.data.find((row) => row.action === "addTempRecord");
      assert.equal(tempAudit.wxOpenId, "wx-phone-beta");
      assert.equal(JSON.stringify(adminAudit.data).includes("passwordHash"), false);
    });
  });

  test("只读工人可自助改密，改密、重置密码、角色变更、停用与退出均立即废止旧令牌，临期会话自动续期", async () => {
    await withBootstrapEnv("admin", "AdminPass#123", async () => {
      const svc = bootService({ userId: "", wxOpenId: "wx-session-test", now: BASE_NOW });
      const adminToken = (await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "admin", password: "AdminPass#123" },
      })).data.accessToken;

      await invokeRaw(svc, {
        action: "operate",
        accessToken: adminToken,
        payload: {
          op: "employee",
          userId: "w01",
          name: "李工",
          role: "worker",
          active: "启用",
          initialPassword: "InitPass#1",
          revision: 0,
        },
      });

      const firstLogin = (await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "w01", password: "InitPass#1" },
      })).data;
      assert.equal(firstLogin.mustChangePassword, true);

      // 只读工人（canWrite=false）仍允许自助改密，改密后签发新令牌，旧令牌立即失效
      const changed = await invokeRaw(svc, {
        action: "changePassword",
        accessToken: firstLogin.accessToken,
        payload: { currentPassword: "InitPass#1", newPassword: "NewPass#222" },
      });
      assert.equal(changed.success, true, changed.errMsg);
      assert.equal(changed.data.mustChangePassword, false);
      assert.notEqual(changed.data.accessToken, firstLogin.accessToken);

      const staleAfterChange = await invokeRaw(svc, {
        action: "getAccess",
        accessToken: firstLogin.accessToken,
        payload: {},
      });
      assert.equal(staleAfterChange.code, "UNAUTHENTICATED");

      // 滑动续期：推进 9 天（剩余不足 7 天阈值），请求后会话有效期顺延 14 天
      svc.setClock(svc.now() + 9 * 24 * 60 * 60 * 1000);
      const renewedAccess = await invokeRaw(svc, {
        action: "getAccess",
        accessToken: changed.data.accessToken,
        payload: {},
      });
      assert.equal(renewedAccess.success, true, renewedAccess.errMsg);
      assert.equal(renewedAccess.data.mustChangePassword, false);

      // 再推进 8 天（距初次登录已 17 天 > 14 天）：w01 因第 9 天访问已自动续期故仍有效，而 17 天未活跃的 adminToken 已自然过期
      svc.setClock(svc.now() + 8 * 24 * 60 * 60 * 1000);
      assert.equal((await invokeRaw(svc, {
        action: "getAccess",
        accessToken: changed.data.accessToken,
        payload: {},
      })).success, true);
      assert.equal((await invokeRaw(svc, {
        action: "getAccess",
        accessToken: adminToken,
        payload: {},
      })).code, "UNAUTHENTICATED");

      const freshAdminToken = (await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "admin", password: "AdminPass#123" },
      })).data.accessToken;

      // 管理员不能重置本人密码，重置员工密码后旧令牌立即失效且重新标记 mustChangePassword
      const selfReset = await invokeRaw(svc, {
        action: "operate",
        accessToken: freshAdminToken,
        payload: { op: "resetPassword", userId: "admin", newPassword: "AnotherPass#1", revision: 1 },
      });
      assert.equal(selfReset.success, false);
      assert.match(selfReset.errMsg, /本人/);

      const w01BeforeReset = (await svc.db.collection(COLLECTIONS.USERS).doc("w01").get()).data;
      const guardBeforeReset = (await svc.db.collection(COLLECTIONS.SETTINGS).doc("account_guard").get()).data;
      assert.equal(guardBeforeReset.bootstrapped, true);
      assert.equal(guardBeforeReset.revision, 2);

      const resetRes = await invokeRaw(svc, {
        action: "operate",
        accessToken: freshAdminToken,
        payload: {
          op: "resetPassword",
          userId: "w01",
          newPassword: "ResetPass#333",
          reason: "员工遗忘密码",
          revision: w01BeforeReset.revision,
        },
      });
      assert.equal(resetRes.success, true, resetRes.errMsg);
      assert.equal(resetRes.data.mustChangePassword, true);
      assert.equal("passwordHash" in resetRes.data, false);
      const guardAfterReset = (await svc.db.collection(COLLECTIONS.SETTINGS).doc("account_guard").get()).data;
      assert.equal(guardAfterReset.bootstrapped, true);
      assert.equal(guardAfterReset.revision, 3);

      assert.equal((await invokeRaw(svc, {
        action: "getAccess",
        accessToken: changed.data.accessToken,
        payload: {},
      })).code, "UNAUTHENTICATED");

      // 用重置后的新密码重新登录，随后测试角色变更、退出登录与账号停用
      const afterResetLogin = (await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "w01", password: "ResetPass#333" },
      })).data;

      const promoted = await invokeRaw(svc, {
        action: "operate",
        accessToken: freshAdminToken,
        payload: {
          op: "employee",
          userId: "w01",
          name: "李工",
          role: "manager",
          active: "启用",
          revision: resetRes.data.revision,
        },
      });
      assert.equal(promoted.success, true, promoted.errMsg);
      assert.equal((await invokeRaw(svc, {
        action: "getAccess",
        accessToken: afterResetLogin.accessToken,
        payload: {},
      })).code, "UNAUTHENTICATED");

      const mgrLogin = (await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "w01", password: "ResetPass#333" },
      })).data;
      assert.equal(mgrLogin.role, "manager");

      // 主动退出登录后当前令牌立即作废
      await invokeRaw(svc, { action: "accountLogout", accessToken: mgrLogin.accessToken, payload: {} });
      assert.equal((await invokeRaw(svc, {
        action: "getAccess",
        accessToken: mgrLogin.accessToken,
        payload: {},
      })).code, "UNAUTHENTICATED");

      // 再次登录后由管理员停用账号，令牌立即返回 ACCESS_PENDING
      const beforeDisableLogin = (await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "w01", password: "ResetPass#333" },
      })).data;
      const disabled = await invokeRaw(svc, {
        action: "operate",
        accessToken: freshAdminToken,
        payload: {
          op: "employee",
          userId: "w01",
          name: "李工",
          role: "manager",
          active: "停用",
          revision: promoted.data.revision,
        },
      });
      assert.equal(disabled.success, true, disabled.errMsg);
      assert.equal((await invokeRaw(svc, {
        action: "getAccess",
        accessToken: beforeDisableLogin.accessToken,
        payload: {},
      })).code, "ACCESS_PENDING");
      assert.equal((await invokeRaw(svc, {
        action: "accountLogin",
        payload: { username: "w01", password: "ResetPass#333" },
      })).code, "ACCESS_PENDING");
    });
  });
});
