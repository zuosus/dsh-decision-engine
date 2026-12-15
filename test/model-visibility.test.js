/**
 * 模型可见性读取测试（DEC-125）。
 *
 * 覆盖：flatmap config.yaml 的 hidden 解析（块列表 / 行内列表 / 引号 / 注释 /
 * 整 provider 隐藏 / 模型 id 含 `/`），缺失与损坏时按「无隐藏」fail-open，
 * 文件修改后按 mtime/size 重新解析。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  parseFlatmapHidden,
  createVisibilityReader,
  flatmapConfigPath,
} from "../lib/model-visibility.js";

test("parseFlatmapHidden：块列表、引号、注释与行内列表", () => {
  const hidden = parseFlatmapHidden([
    "# 注释",
    "hidden:",
    "  - sensenova-pool/deepseek-flash   # 行尾注释",
    '  - "provider/x/y"',
    "  - 'has space/model'",
    "aliases: {}",
    "  - not-hidden-because-other-section",
    "teamDefault: true",
  ].join("\n"));
  assert.deepEqual([...hidden].sort(), ["has space/model", "provider/x/y", "sensenova-pool/deepseek-flash"].sort());
  assert.deepEqual([...parseFlatmapHidden("hidden: []\n")], []);
  assert.deepEqual([...parseFlatmapHidden("hidden: [a/m, b]")].sort(), ["a/m", "b"]);
  assert.deepEqual([...parseFlatmapHidden("")], []);
});

test("createVisibilityReader：模型级与 provider 级隐藏，aligns with flatmap 规则", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-visibility-"));
  try {
    const path = join(dir, "config.yaml");
    writeFileSync(path, "hidden:\n  - acme/hidden-model\n  - whole\n");
    const reader = createVisibilityReader({ path });
    assert.equal(reader.isHidden("acme", "hidden-model"), true);
    assert.equal(reader.isHidden("acme", "visible-model"), false);
    assert.equal(reader.isHidden("whole", "anything"), true);
    assert.equal(reader.isHidden("other", "whole"), false, "不能把 provider 名当成模型路由匹配");
    assert.equal(reader.isHidden("acme", "a/b"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createVisibilityReader：文件缺失或坏内容时按无隐藏处理（fail-open），修改后重新读取", () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-visibility-"));
  try {
    const path = join(dir, "config.yaml");
    const errors = [];
    const reader = createVisibilityReader({ path, onError: (m) => errors.push(m) });
    assert.equal(reader.isHidden("acme", "m1"), false, "缺失文件不应抛错");
    assert.deepEqual(errors, [], "不存在不算错误");

    writeFileSync(path, "hidden:\n  - acme/m1\n");
    assert.equal(reader.isHidden("acme", "m1"), true);

    // 原地改写同长度内容：mtime 可能同毫秒，size 相同也会因 mtime 变化重读；
    // 这里换成不同长度确保重读。
    writeFileSync(path, "hidden: []\n");
    assert.equal(reader.isHidden("acme", "m1"), false);

    writeFileSync(path, "::: not yaml :::\n");
    assert.equal(reader.isHidden("acme", "m1"), false, "无法识别的内容不应误报隐藏");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("flatmapConfigPath：跟随 DSH_HOME 环境变量，默认 ~/.dsh/dsh-model-flatmap/config.yaml", () => {
  const path = flatmapConfigPath({ env: { DSH_HOME: "/tmp/dsh-home-x" } });
  assert.equal(path, "/tmp/dsh-home-x/dsh-model-flatmap/config.yaml");
  const fallback = flatmapConfigPath({ env: { DSH_HOME: "   " } });
  assert.ok(fallback.endsWith("/dsh-model-flatmap/config.yaml"));
});
