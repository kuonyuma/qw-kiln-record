const { ROLES, normalizeRole } = require("../shared/constants");
const { BusinessError } = require("../shared/domainRules");

function activeGrantFor(role, rawRole, user, nowMs) {
  if (role !== ROLES.WORKER || !user) return null;
  const grant = user.writeGrant;
  if (grant && typeof grant === "object") {
    const untilMs = grant.untilMs;
    if (untilMs === null || (typeof untilMs === "number" && Number.isFinite(untilMs) && untilMs > nowMs)) {
      return grant;
    }
    return null;
  }
  // 兼容迁移前的旧 operator；完成 migrateAccounts 后由显式长期授权接管。
  if (rawRole === "operator") {
    return { untilMs: null, grantedBy: "legacy", grantedAt: "", reason: "旧角色兼容" };
  }
  return null;
}

function grantSummary(grant) {
  if (!grant) return null;
  return {
    untilMs: grant.untilMs === null ? null : grant.untilMs,
    grantedAt: grant.grantedAt || "",
    reason: grant.reason || "",
  };
}

function buildActor(user, nowMs = Date.now(), wxOpenId = "") {
  const userId = user?._id || "";
  const rawRole = user && user.active !== false && normalizeRole(user.role) ? user.role : "";
  const role = normalizeRole(rawRole);
  const activeGrant = activeGrantFor(role, rawRole, user, nowMs);
  const canManage = role === ROLES.ADMIN;
  const canManageBusiness = role === ROLES.MANAGER || canManage;
  return {
    userId,
    name: user?.name || userId,
    role,
    mustChangePassword: Boolean(user?.mustChangePassword),
    canManage,
    canManageBusiness,
    canWrite: canManageBusiness || Boolean(activeGrant),
    writeGrant: grantSummary(activeGrant),
    wxOpenId: wxOpenId || "",
  };
}

function publicActor(actor) {
  return {
    userId: actor.userId,
    name: actor.name || actor.userId,
    role: actor.role,
    mustChangePassword: Boolean(actor.mustChangePassword),
    canManage: Boolean(actor.canManage),
    canManageBusiness: Boolean(actor.canManageBusiness),
    canWrite: Boolean(actor.canWrite),
    writeGrant: actor.writeGrant || null,
  };
}

function requireAccess(actor, permission) {
  if (!actor || !actor.role) {
    throw new BusinessError("账号未授权或已停用，请联系系统管理员", "ACCESS_PENDING");
  }
  if (permission === "admin" && !actor.canManage) {
    throw new BusinessError("此操作仅限管理员", "FORBIDDEN");
  }
  if (permission === "write" && !actor.canWrite) {
    throw new BusinessError("当前账号只有查看权限", "FORBIDDEN");
  }
}

module.exports = {
  activeGrantFor,
  grantSummary,
  buildActor,
  publicActor,
  requireAccess,
};
