// AUTO-SYNCED SHARED MODULE — 请仅修改仓库根目录 shared/constants.js，并运行 pwsh ./scripts/sync-shared.ps1

const COLLECTIONS = {
  FURNACES: "furnaces",
  PRODUCTS: "products",
  STAFF: "staff",
  RUNS: "production_runs",
  OUTPUTS: "output_records",
  TEMPERATURES: "temperature_records",
  EVENTS: "process_events",
  ENERGIES: "energy_records",
  AUDIT: "audit_logs",
  WORK: "work_orders",
  USERS: "users",
  SESSIONS: "auth_sessions",
  SETTINGS: "service_settings",
  REQUESTS: "mutation_requests",
};

const DELETABLE_COLLECTIONS = [
  COLLECTIONS.OUTPUTS,
  COLLECTIONS.TEMPERATURES,
  COLLECTIONS.EVENTS,
  COLLECTIONS.ENERGIES,
];

const SHIFTS = [
  { code: "day", name: "白班", shortName: "白", timeRange: "08:00-16:00", defaultLeader: "阳长发" },
  { code: "mid", name: "中班", shortName: "中", timeRange: "16:00-24:00", defaultLeader: "樊朝武" },
  { code: "night", name: "夜班", shortName: "夜", timeRange: "00:00-08:00", defaultLeader: "刘福成" },
];

const DEFAULT_FURNACES = [
  { code: "F1", name: "1号炉", category: "production", sortOrder: 1, active: true, status: "running", currentProduct: "奶黄", currentRunId: "" },
  { code: "F2", name: "2号炉", category: "production", sortOrder: 2, active: true, status: "stopped", currentProduct: "", currentRunId: "" },
  { code: "F3", name: "3号炉", category: "production", sortOrder: 3, active: true, status: "running", currentProduct: "H-1002", currentRunId: "" },
  { code: "F4", name: "4号炉", category: "production", sortOrder: 4, active: true, status: "running", currentProduct: "H-310", currentRunId: "" },
  { code: "F5", name: "5号炉", category: "production", sortOrder: 5, active: true, status: "stopped", currentProduct: "", currentRunId: "" },
];

const DEFAULT_PRODUCTS = [
  "奶黄", "H-106", "H-1002", "H-2466", "H-301", "H-310",
  "H-910", "H-N-2", "H-928", "KO-7", "H-302", "H-304",
  "H-402", "H-608", "H-105", "H-824",
];

const DEFAULT_STAFF = [
  { name: "阳长发", role: "班组长", defaultShift: "day", active: true },
  { name: "樊朝武", role: "班组长", defaultShift: "mid", active: true },
  { name: "刘福成", role: "班组长", defaultShift: "night", active: true },
];

const EVENT_TYPES = [
  "加料",
  "加完料",
  "停止加料",
  "开火",
  "出料",
  "转料",
  "扒炉",
  "换设备",
  "堵料",
  "停炉",
  "其他",
];

const TEMP_STATUS_TAGS = ["正常", "升温", "降温", "加料", "转料", "堵", "异常"];

const TEMP_WARN_RANGE = {
  min: 400,
  max: 1600,
};

const WEIGHT_WARN_MAX = 5000;

const ROLES = {
  WORKER: "worker",
  MANAGER: "manager",
  ADMIN: "admin",
};

const ROLE_VALUES = Object.values(ROLES);

const LEGACY_ROLE_MAP = {
  viewer: ROLES.WORKER,
  operator: ROLES.WORKER,
  leader: ROLES.MANAGER,
  admin: ROLES.ADMIN,
};

const WRITE_GRANT_DEFAULT_MS = 24 * 60 * 60 * 1000;
const WRITE_GRANT_MANAGER_MAX_MS = 7 * 24 * 60 * 60 * 1000;

const USERNAME_REGEX = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const PASSWORD_MIN_LEN = 6;
const PASSWORD_MAX_LEN = 128;
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const SESSION_RENEW_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_MAX_FAILED_ATTEMPTS = 5;
const LOGIN_LOCK_DURATION_MS = 10 * 60 * 1000;

function normalizeUsername(raw) {
  return typeof raw === "string" ? raw.trim().toLowerCase() : "";
}

function isValidUsername(username) {
  return typeof username === "string" && USERNAME_REGEX.test(username);
}

function isValidPassword(password) {
  return typeof password === "string" &&
    password.length >= PASSWORD_MIN_LEN &&
    password.length <= PASSWORD_MAX_LEN &&
    password.trim().length > 0;
}

function normalizeRole(role) {
  if (ROLE_VALUES.includes(role)) return role;
  return LEGACY_ROLE_MAP[role] || "";
}

function isBusinessManager(actor) {
  return Boolean(actor && (actor.canManageBusiness === true || actor.canManage === true ||
    actor.role === ROLES.MANAGER || actor.role === ROLES.ADMIN));
}

function isSystemAdmin(actor) {
  return Boolean(actor && (actor.canManage === true || actor.role === ROLES.ADMIN));
}

module.exports = {
  COLLECTIONS,
  DELETABLE_COLLECTIONS,
  SHIFTS,
  DEFAULT_FURNACES,
  DEFAULT_PRODUCTS,
  DEFAULT_STAFF,
  EVENT_TYPES,
  TEMP_STATUS_TAGS,
  TEMP_WARN_RANGE,
  WEIGHT_WARN_MAX,
  ROLES,
  ROLE_VALUES,
  LEGACY_ROLE_MAP,
  WRITE_GRANT_DEFAULT_MS,
  WRITE_GRANT_MANAGER_MAX_MS,
  USERNAME_REGEX,
  PASSWORD_MIN_LEN,
  PASSWORD_MAX_LEN,
  SESSION_TTL_MS,
  SESSION_RENEW_THRESHOLD_MS,
  LOGIN_MAX_FAILED_ATTEMPTS,
  LOGIN_LOCK_DURATION_MS,
  normalizeUsername,
  isValidUsername,
  isValidPassword,
  normalizeRole,
  isBusinessManager,
  isSystemAdmin,
};
