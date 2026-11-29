import assert from "node:assert/strict";
import test from "node:test";

import {
  callToolCall,
  createExtensionHarness,
  emitExtensionEvent,
  emitToolResult,
} from "./support/extension-harness.js";
import {
  EDIT_GUARD_CODES,
  classifyEditArguments,
  classifyEditError,
} from "../extensions/edit-guard.ts";

test("合法 edit 参数及第三方扩展附加字段原样通过且不被修改", () => {
  const input = {
    path: "src/example.ts",
    edits: [{ oldText: "const before = 1;", newText: "const after = 2;" }],
  };
  const fusedInput = {
    ...input,
    then_run: { command: "pnpm test", timeout: 30 },
  };

  const result = classifyEditArguments(input);
  const fusedResult = classifyEditArguments(fusedInput);

  assert.deepEqual(result, { kind: "allow", input });
  assert.equal(result.input, input);
  assert.deepEqual(fusedResult, { kind: "allow", input: fusedInput });
  assert.equal(fusedResult.input, fusedInput);
});

test("read 形状误传给 edit 时 fail-closed 并返回稳定诊断码", () => {
  const result = classifyEditArguments({ path: "src/example.ts", offset: 10, limit: 20 });

  assert.deepEqual(result, {
    kind: "reject",
    code: EDIT_GUARD_CODES.readArguments,
    message: "edit 只接受 path 和非空 edits；读取文件请调用 read。",
  });
});

test("缺少 edits 或传入空 edits 时拒绝且不猜测修复", () => {
  for (const input of [
    { path: "src/example.ts" },
    { path: "src/example.ts", edits: [] },
  ]) {
    const result = classifyEditArguments(input);
    assert.equal(result.kind, "reject");
    assert.equal(result.code, EDIT_GUARD_CODES.invalidArguments);
    assert.equal("input" in result, false);
  }
});

test("重复匹配错误映射为稳定诊断", () => {
  const error = new Error(
    "Found 2 occurrences of edits[0] in src/example.ts. Each oldText must be unique. Please provide more context to make it unique.",
  );

  assert.deepEqual(classifyEditError(error), {
    kind: "reject",
    code: EDIT_GUARD_CODES.duplicateMatch,
    message: "edit 的 oldText 匹配不唯一；请重新读取并补充唯一上下文。",
  });
});

test("重叠错误映射为稳定诊断", () => {
  const error = new Error(
    "edits[1] and edits[0] overlap in src/example.ts. Merge them into one edit or target disjoint regions.",
  );

  assert.deepEqual(classifyEditError(error), {
    kind: "reject",
    code: EDIT_GUARD_CODES.overlap,
    message: "edit 的替换区域重叠；请合并相邻或重叠改动。",
  });
});

test("未知文件、权限、编码和其他错误保持原错误", () => {
  const errors = [
    new Error("Could not edit file: missing.ts. Error code: ENOENT."),
    new Error("Error code: EACCES"),
    new Error("Invalid UTF-8 input"),
    new Error("No changes made to src/example.ts."),
    "unrecognized failure",
  ];

  for (const error of errors) {
    const result = classifyEditError(error);
    assert.equal(result.kind, "pass-through");
    assert.equal(result.error, error);
  }
});

test("扩展不注册竞争的 edit 工具定义，允许其他工具扩展共存", async () => {
  const harness = createExtensionHarness();

  assert.equal(harness.tools.find((tool) => tool.name === "edit"), undefined);
  await emitExtensionEvent(harness, "session_start");
  assert.equal(harness.tools.find((tool) => tool.name === "edit"), undefined);
});

test("tool_call 钩子放行合法 edit（含嵌套 codemode 与扩展附加字段）并拦截非法参数", async () => {
  const harness = createExtensionHarness();
  await emitExtensionEvent(harness, "session_start");

  assert.equal(
    await callToolCall(harness, "edit", {
      path: "example.txt",
      edits: [{ oldText: "before", newText: "after" }],
      then_run: { command: "node --check example.txt" },
    }),
    undefined,
  );

  const readShaped = await callToolCall(harness, "edit", {
    path: "example.txt",
    offset: 1,
    limit: 1,
  });
  assert.equal(readShaped?.block, true);
  assert.match(readShaped?.reason ?? "", /^\[edit\.read-arguments\]/);

  const nestedInvalid = await callToolCall(
    harness,
    "edit",
    { path: "example.txt", edits: [] },
    { parentToolCallId: "codemode-parent-1" },
  );
  assert.equal(nestedInvalid?.block, true);
  assert.match(nestedInvalid?.reason ?? "", /^\[edit\.invalid-arguments\]/);
});

test("tool_result 钩子将重复匹配和重叠替换映射为稳定诊断码（含扩展附加尾注）", async () => {
  const harness = createExtensionHarness();

  const duplicate = await emitToolResult(harness, {
    toolName: "edit",
    toolCallId: "dup-1",
    isError: true,
    content: [{
      type: "text",
      text: "Found 2 occurrences of edits[0] in example.txt. Each oldText must be unique.\n\n[then_run:skipped] The file mutation did not complete successfully; the command was not run.",
    }],
  });
  assert.equal(duplicate?.isError, true);
  assert.match(duplicate?.content?.[0]?.text ?? "", /^\[edit\.duplicate-match\]/);

  const overlap = await emitToolResult(harness, {
    toolName: "edit",
    toolCallId: "ovl-1",
    isError: true,
    content: [{
      type: "text",
      text: "edits[1] and edits[0] overlap in example.txt. Merge them into one edit.",
    }],
  });
  assert.equal(overlap?.isError, true);
  assert.match(overlap?.content?.[0]?.text ?? "", /^\[edit\.overlap\]/);
});

test("tool_result 钩子对未知 edit 执行错误保持原样透传", async () => {
  const harness = createExtensionHarness();

  const missing = await emitToolResult(harness, {
    toolName: "edit",
    toolCallId: "missing-1",
    isError: true,
    content: [{
      type: "text",
      text: "Could not edit file: file-that-does-not-exist.txt. Error code: ENOENT.",
    }],
  });
  assert.equal(missing, undefined);
});
