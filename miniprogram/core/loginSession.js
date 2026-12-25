let current = null;

function currentEnv() {
  if (typeof getApp !== "function") return "";
  return getApp()?.globalData?.env || "";
}

function storageKey(env) {
  return `kiln.auth.session.v1.${env || "default"}`;
}

function isValidRecord(record) {
  if (!record || typeof record !== "object") return false;
  if (record.preview) return Boolean(record.role);
  return typeof record.accessToken === "string" &&
    record.accessToken.length > 0 &&
    typeof record.expiresAt === "number" &&
    Number.isFinite(record.expiresAt) &&
    record.expiresAt > Date.now();
}

function removeStored(env) {
  if (!env || typeof wx === "undefined") return;
  const key = storageKey(env);
  if (typeof wx.removeStorageSync === "function") {
    wx.removeStorageSync(key);
  } else if (typeof wx.setStorageSync === "function") {
    wx.setStorageSync(key, "");
  }
}

function get(env = currentEnv()) {
  if (current) {
    if (current.preview) return current;
    if ((!env || !current.env || current.env === env) && isValidRecord(current)) {
      return current;
    }
    if (!current.preview && (!env || current.env === env)) {
      removeStored(env || current.env);
      current = null;
    }
  }
  if (!env || typeof wx === "undefined" || typeof wx.getStorageSync !== "function") {
    return null;
  }
  const stored = wx.getStorageSync(storageKey(env));
  if (!stored) return null;
  if (!isValidRecord(stored)) {
    removeStored(env);
    return null;
  }
  current = { ...stored, env };
  return current;
}

function save(value, env = currentEnv()) {
  if (!value) {
    clear(env);
    return null;
  }
  if (value.preview) {
    current = { ...value };
    return current;
  }
  const targetEnv = env || value.env || "";
  const record = { ...value, env: targetEnv };
  current = record;
  if (targetEnv && typeof wx !== "undefined" && typeof wx.setStorageSync === "function") {
    wx.setStorageSync(storageKey(targetEnv), record);
  }
  return record;
}

function clear(env = currentEnv()) {
  const targetEnv = env || (!current?.preview && current?.env) || "";
  current = null;
  removeStored(targetEnv);
}

module.exports = { get, save, clear, storageKey };
