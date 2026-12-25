const { createHash, randomBytes, scryptSync, timingSafeEqual } = require("crypto");
const {
  COLLECTIONS,
  ROLES,
  SESSION_TTL_MS,
  SESSION_RENEW_THRESHOLD_MS,
  LOGIN_MAX_FAILED_ATTEMPTS,
  LOGIN_LOCK_DURATION_MS,
  normalizeUsername,
  isValidUsername,
  isValidPassword,
  normalizeRole,
} = require("../shared/constants");
const { BusinessError } = require("../shared/domainRules");
const { auditEntry, publicUser } = require("../shared/operations");
const { db, readDoc, createServerContext } = require("./db");
const { buildActor } = require("./access");

const SCRYPT_KEYLEN = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 };
const DUMMY_SALT = "00112233445566778899aabbccddeeff";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{24,256}$/;

function isMissingCollectionError(error) {
  const detail = String(error?.errMsg || error?.message || "");
  return (error?.code || error?.errCode) === "DATABASE_COLLECTION_NOT_EXIST" ||
    /DATABASE_COLLECTION_NOT_EXIST|collection\s+(?:does\s+not|not)\s+exist/i.test(detail);
}

async function ensureCollection(name) {
  try {
    await db.createCollection(name);
  } catch (error) {
    try {
      await db.collection(name).limit(1).get();
    } catch {
      throw error;
    }
  }
}

async function ensureAuthCollections() {
  for (const name of [COLLECTIONS.USERS, COLLECTIONS.SESSIONS, COLLECTIONS.SETTINGS, COLLECTIONS.AUDIT]) {
    await ensureCollection(name);
  }
}

function hashPassword(password) {
  if (!isValidPassword(password)) {
    throw new BusinessError("密码长度须为 6～128 位，且不能全为空格");
  }
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (typeof password !== "string" || !password || typeof storedHash !== "string") return false;
  const parts = storedHash.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  if (!/^[0-9a-f]{32}$/i.test(salt) || expectedHex.length !== SCRYPT_KEYLEN * 2 || !/^[0-9a-f]+$/i.test(expectedHex)) {
    return false;
  }
  const actual = scryptSync(password, salt, SCRYPT_KEYLEN, SCRYPT_OPTIONS);
  const expected = Buffer.from(expectedHex, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function dummyVerify(password) {
  const input = typeof password === "string" && password.length <= 128 ? password : "invalid-password";
  scryptSync(input, DUMMY_SALT, SCRYPT_KEYLEN, SCRYPT_OPTIONS);
}

function safeEqualText(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = createHash("sha256").update(a).digest();
  const right = createHash("sha256").update(b).digest();
  return timingSafeEqual(left, right);
}

function sessionDocId(rawToken) {
  return createHash("sha256").update(`kiln-session:${rawToken}`).digest("hex");
}

function createSessionToken() {
  return randomBytes(32).toString("base64url");
}

async function readDocOrMissing(collection, id) {
  try {
    return await readDoc(db, collection, id);
  } catch (error) {
    if (isMissingCollectionError(error)) return null;
    throw error;
  }
}

async function maybeBootstrapAdmin(userId, password, wxOpenId) {
  const bootUser = normalizeUsername(process.env.KILN_BOOTSTRAP_ADMIN_USER);
  const bootPass = process.env.KILN_BOOTSTRAP_ADMIN_PASS;
  if (!bootUser || typeof bootPass !== "string" || !bootPass || userId !== bootUser) return false;
  if (!isValidUsername(bootUser) || !isValidPassword(bootPass)) {
    console.warn("[productionService] KILN_BOOTSTRAP_ADMIN_USER 或 KILN_BOOTSTRAP_ADMIN_PASS 格式不符合规范，已忽略");
    return false;
  }

  await ensureAuthCollections();
  const existing = await db.collection(COLLECTIONS.USERS).limit(1).get();
  if (existing.data && existing.data.length > 0) return false;

  if (!safeEqualText(password, bootPass)) {
    dummyVerify(password);
    throw new BusinessError("账号或密码不正确", "UNAUTHENTICATED");
  }

  const passwordHash = hashPassword(password);
  return db.runTransaction(async (tx) => {
    const guard = await readDoc(tx, COLLECTIONS.SETTINGS, "account_guard");
    const current = await readDoc(tx, COLLECTIONS.USERS, userId);
    if (current || guard?.bootstrapped || (guard?.revision || 0) > 0) return false;

    const ctx = createServerContext(userId, wxOpenId);
    const adminDoc = {
      name: "系统管理员",
      role: ROLES.ADMIN,
      active: true,
      team: "",
      title: "系统管理员",
      writeGrant: null,
      passwordHash,
      mustChangePassword: false,
      sessionVersion: 0,
      failedLoginCount: 0,
      lockUntilMs: 0,
      revision: 1,
      createdAt: ctx.nowStr,
      updatedAt: ctx.nowStr,
    };
    await tx.collection(COLLECTIONS.USERS).doc(userId).set({ data: adminDoc });
    await tx.collection(COLLECTIONS.SETTINGS).doc("account_guard").set({
      data: { revision: 1, bootstrapped: true },
    });
    const safeAfter = publicUser({ _id: userId, ...adminDoc });
    await tx.collection(COLLECTIONS.AUDIT).add({
      data: auditEntry(ctx, "bootstrapAdmin", userId, null, safeAfter, "环境变量首次初始化系统管理员"),
    });
    return true;
  });
}

async function signIn({ username, password, wxOpenId = "" } = {}) {
  const userId = normalizeUsername(username);
  if (!isValidUsername(userId) || typeof password !== "string" || !password || password.length > 128) {
    dummyVerify(typeof password === "string" ? password : "");
    throw new BusinessError("账号或密码不正确", "UNAUTHENTICATED");
  }

  await maybeBootstrapAdmin(userId, password, wxOpenId);

  const preflight = await readDocOrMissing(COLLECTIONS.USERS, userId);
  if (!preflight || !preflight.passwordHash) {
    dummyVerify(password);
    throw new BusinessError("账号或密码不正确", "UNAUTHENTICATED");
  }

  await ensureCollection(COLLECTIONS.SESSIONS);
  const accessToken = createSessionToken();
  const sid = sessionDocId(accessToken);

  const outcome = await db.runTransaction(async (tx) => {
    const user = await readDoc(tx, COLLECTIONS.USERS, userId);
    if (!user || !user.passwordHash) return { status: "invalid" };

    const ctx = createServerContext(userId, wxOpenId);
    if (typeof user.lockUntilMs === "number" && user.lockUntilMs > ctx.nowMs) {
      return { status: "locked" };
    }

    if (!verifyPassword(password, user.passwordHash)) {
      const baseFailures = typeof user.lockUntilMs === "number" && user.lockUntilMs > 0 && user.lockUntilMs <= ctx.nowMs
        ? 0
        : (user.failedLoginCount || 0);
      const nextFailures = baseFailures + 1;
      const locked = nextFailures >= LOGIN_MAX_FAILED_ATTEMPTS;
      await tx.collection(COLLECTIONS.USERS).doc(userId).update({
        data: {
          failedLoginCount: nextFailures,
          lockUntilMs: locked ? ctx.nowMs + LOGIN_LOCK_DURATION_MS : 0,
        },
      });
      return { status: locked ? "locked" : "invalid" };
    }

    const role = normalizeRole(user.role);
    if (user.active === false || !role) {
      return { status: "inactive" };
    }

    const expiresAt = ctx.nowMs + SESSION_TTL_MS;
    if ((user.failedLoginCount || 0) > 0 || user.lockUntilMs) {
      await tx.collection(COLLECTIONS.USERS).doc(userId).update({
        data: { failedLoginCount: 0, lockUntilMs: 0, lastLoginAt: ctx.nowStr },
      });
    } else {
      await tx.collection(COLLECTIONS.USERS).doc(userId).update({
        data: { lastLoginAt: ctx.nowStr },
      });
    }

    await tx.collection(COLLECTIONS.SESSIONS).doc(sid).set({
      data: {
        userId,
        userSessionVersion: user.sessionVersion || 0,
        expiresAt,
        revoked: false,
        createdAt: ctx.nowStr,
        createdAtMs: ctx.nowMs,
        lastSeenAtMs: ctx.nowMs,
        wxOpenId: wxOpenId || "",
      },
    });

    return {
      status: "ok",
      session: {
        userId,
        name: user.name || userId,
        role,
        mustChangePassword: Boolean(user.mustChangePassword),
        accessToken,
        expiresAt,
      },
    };
  });

  if (outcome.status === "locked") {
    throw new BusinessError("密码连续输错次数过多，请 10 分钟后再试或联系管理员重置密码", "AUTH_LOCKED");
  }
  if (outcome.status === "inactive") {
    throw new BusinessError("账号已停用或未分配角色，请联系系统管理员", "ACCESS_PENDING");
  }
  if (outcome.status !== "ok") {
    throw new BusinessError("账号或密码不正确", "UNAUTHENTICATED");
  }
  return outcome.session;
}

async function authenticate(accessToken, wxOpenId = "") {
  if (typeof accessToken !== "string" || !TOKEN_PATTERN.test(accessToken)) {
    throw new BusinessError("请先登录账号", "UNAUTHENTICATED");
  }

  const nowMs = Date.now();
  const sid = sessionDocId(accessToken);
  const session = await readDocOrMissing(COLLECTIONS.SESSIONS, sid);
  if (!session || session.revoked || !session.userId || typeof session.expiresAt !== "number" || session.expiresAt <= nowMs) {
    throw new BusinessError("登录已失效，请重新登录", "UNAUTHENTICATED");
  }

  const user = await readDocOrMissing(COLLECTIONS.USERS, session.userId);
  if (!user || user.active === false || !normalizeRole(user.role)) {
    throw new BusinessError("账号已停用或未授权，请联系系统管理员", "ACCESS_PENDING");
  }
  if ((session.userSessionVersion || 0) !== (user.sessionVersion || 0)) {
    throw new BusinessError("账号信息或密码已变更，请重新登录", "UNAUTHENTICATED");
  }

  if (session.expiresAt - nowMs < SESSION_RENEW_THRESHOLD_MS) {
    await db.collection(COLLECTIONS.SESSIONS).doc(sid).update({
      data: { expiresAt: nowMs + SESSION_TTL_MS, lastSeenAtMs: nowMs },
    }).catch(() => {});
  }

  return buildActor(user, nowMs, wxOpenId);
}

async function signOut(accessToken) {
  if (typeof accessToken !== "string" || !TOKEN_PATTERN.test(accessToken)) return;
  const sid = sessionDocId(accessToken);
  const existing = await readDocOrMissing(COLLECTIONS.SESSIONS, sid);
  if (!existing || existing.revoked) return;
  await db.collection(COLLECTIONS.SESSIONS).doc(sid).update({
    data: { revoked: true, revokedAtMs: Date.now() },
  }).catch(() => {});
}

async function changePassword(payload = {}, actor) {
  const userId = actor?.userId;
  if (!userId) throw new BusinessError("请先登录账号", "UNAUTHENTICATED");
  const currentPassword = payload.currentPassword;
  const newPassword = payload.newPassword;
  if (typeof currentPassword !== "string" || !currentPassword) {
    throw new BusinessError("请输入当前密码");
  }
  if (!isValidPassword(newPassword)) {
    throw new BusinessError("新密码长度须为 6～128 位，且不能全为空格");
  }
  if (newPassword === currentPassword) {
    throw new BusinessError("新密码不能与当前密码相同");
  }

  await ensureAuthCollections();
  const nextHash = hashPassword(newPassword);
  const accessToken = createSessionToken();
  const sid = sessionDocId(accessToken);

  return db.runTransaction(async (tx) => {
    const user = await readDoc(tx, COLLECTIONS.USERS, userId);
    if (!user || user.active === false || !normalizeRole(user.role)) {
      throw new BusinessError("账号已停用或不存在", "ACCESS_PENDING");
    }
    if (!verifyPassword(currentPassword, user.passwordHash)) {
      throw new BusinessError("当前密码不正确");
    }

    const ctx = createServerContext(userId, actor.wxOpenId || "");
    const nextSessionVersion = (user.sessionVersion || 0) + 1;
    const nextRevision = (user.revision || 0) + 1;
    const expiresAt = ctx.nowMs + SESSION_TTL_MS;
    const patch = {
      passwordHash: nextHash,
      mustChangePassword: false,
      failedLoginCount: 0,
      lockUntilMs: 0,
      sessionVersion: nextSessionVersion,
      revision: nextRevision,
      updatedAt: ctx.nowStr,
    };
    await tx.collection(COLLECTIONS.USERS).doc(userId).update({ data: patch });
    await tx.collection(COLLECTIONS.SESSIONS).doc(sid).set({
      data: {
        userId,
        userSessionVersion: nextSessionVersion,
        expiresAt,
        revoked: false,
        createdAt: ctx.nowStr,
        createdAtMs: ctx.nowMs,
        lastSeenAtMs: ctx.nowMs,
        wxOpenId: actor.wxOpenId || "",
      },
    });

    const before = publicUser(user);
    const after = publicUser({ ...user, ...patch });
    await tx.collection(COLLECTIONS.AUDIT).add({
      data: auditEntry(ctx, "changePassword", userId, before, after, "员工自助修改密码"),
    });

    return {
      userId,
      name: user.name || userId,
      role: normalizeRole(user.role),
      mustChangePassword: false,
      accessToken,
      expiresAt,
    };
  });
}

module.exports = {
  hashPassword,
  verifyPassword,
  sessionDocId,
  signIn,
  authenticate,
  signOut,
  changePassword,
};
