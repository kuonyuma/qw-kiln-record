"use strict";

/**
 * 回归测试：云函数依赖版本锁定（Nodejs16.13 运行时兼容性）
 *
 * 背景：wx-server-sdk 3.0.4 -> @cloudbase/node-sdk 2.10.0 -> xml2js ^0.5.0
 * 声明了无上限的 sax >=0.6.0。2026-12 发布的 sax 2.x 在顶层继承全局 WritableStream
 * （Node 18+ 才作为全局提供），在微信云开发 Nodejs16.13 冷启动时会触发
 * ReferenceError: WritableStream is not defined -> -504002 / 145 code exit unexpected。
 *
 * 必须同时在 dependencies 与 overrides 中固定 sax 到 1.x，确保无论云端 npm 版本
 * 是否支持 overrides（Node 16.13 默认自带 npm 8.1.2，8.3+ 才支持 overrides），
 * 都能正确提升并锁定兼容的 sax 1.x。
 */

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");

const PKG_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "cloudfunctions",
  "productionService",
  "package.json"
);

describe("云函数 productionService 依赖兼容性锁定", () => {
  test("锁定 wx-server-sdk 为 3.0.4 并同时在 dependencies 与 overrides 中将 sax 固定在 1.x", () => {
    const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8"));

    assert.equal(
      pkg.dependencies && pkg.dependencies["wx-server-sdk"],
      "3.0.4",
      "wx-server-sdk 应锁定为包含 throwOnNotFound 修复的 3.0.4"
    );

    const exactSax1x = /^1\.\d+\.\d+$/;
    assert.match(
      String((pkg.dependencies && pkg.dependencies.sax) || ""),
      exactSax1x,
      "dependencies.sax 必须精确锁定为 1.x（兼容不支持 overrides 的 Node 16.13 npm 8.1.2）"
    );
    assert.match(
      String((pkg.overrides && pkg.overrides.sax) || ""),
      exactSax1x,
      "overrides.sax 必须精确锁定为 1.x（防止嵌套依赖拉入 sax 2.x）"
    );
    assert.equal(
      pkg.dependencies.sax,
      pkg.overrides.sax,
      "dependencies.sax 与 overrides.sax 版本应保持一致"
    );
  });
});
