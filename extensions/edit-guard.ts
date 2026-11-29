import { hasOwn, isRecord } from "../src/value-guards.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const EDIT_GUARD_CODES = {
  readArguments: "edit.read-arguments",
  invalidArguments: "edit.invalid-arguments",
  duplicateMatch: "edit.duplicate-match",
  overlap: "edit.overlap",
} as const;

export type EditGuardCode = typeof EDIT_GUARD_CODES[keyof typeof EDIT_GUARD_CODES];

export type EditGuardDiagnostic = {
  kind: "reject";
  code: EditGuardCode;
  message: string;
};

export type EditArgumentsClassification =
  | { kind: "allow"; input: unknown }
  | (EditGuardDiagnostic & {
      code: typeof EDIT_GUARD_CODES.readArguments | typeof EDIT_GUARD_CODES.invalidArguments;
    });

export type EditErrorClassification =
  | EditGuardDiagnostic
  | { kind: "pass-through"; error: unknown };

const READ_ARGUMENTS_MESSAGE = "edit 只接受 path 和非空 edits；读取文件请调用 read。";
const INVALID_ARGUMENTS_MESSAGE = "edit 参数无效：edits 必须是非空的 oldText/newText 替换数组。";
const DUPLICATE_MATCH_MESSAGE = "edit 的 oldText 匹配不唯一；请重新读取并补充唯一上下文。";
const OVERLAP_MESSAGE = "edit 的替换区域重叠；请合并相邻或重叠改动。";

export function formatEditGuardDiagnostic(diagnostic: Pick<EditGuardDiagnostic, "code" | "message">) {
  return `[${diagnostic.code}] ${diagnostic.message}`;
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]) {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isReplacement(value: unknown): value is { oldText: string; newText: string } {
  return isRecord(value)
    && typeof value.oldText === "string"
    && typeof value.newText === "string"
    && hasOnlyKeys(value, ["oldText", "newText"]);
}

/**
 * Classify edit arguments without normalizing or mutating them, and without
 * rejecting extension-supplied options (such as fused follow-up commands).
 *
 * Read-shaped `{ path, offset, limit }` calls and empty/malformed `edits` are
 * rejected fail-closed instead of being guessed into an edit.
 */
export function classifyEditArguments(input: unknown): EditArgumentsClassification {
  if (!isRecord(input)) {
    return {
      kind: "reject",
      code: EDIT_GUARD_CODES.invalidArguments,
      message: INVALID_ARGUMENTS_MESSAGE,
    };
  }

  const hasReadArguments = hasOwn(input, "offset")
    || hasOwn(input, "limit");
  if (hasReadArguments) {
    return {
      kind: "reject",
      code: EDIT_GUARD_CODES.readArguments,
      message: READ_ARGUMENTS_MESSAGE,
    };
  }

  if (
    typeof input.path !== "string"
    || !hasOwn(input, "edits")
    || !Array.isArray(input.edits)
    || input.edits.length === 0
    || !input.edits.every(isReplacement)
    || hasOwn(input, "oldText")
    || hasOwn(input, "newText")
  ) {
    return {
      kind: "reject",
      code: EDIT_GUARD_CODES.invalidArguments,
      message: INVALID_ARGUMENTS_MESSAGE,
    };
  }

  return { kind: "allow", input };
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

function isDuplicateMatchError(message: string) {
  return /^Found \d+ occurrences? of .* in .*\. (?:Each oldText|The text) must be unique\./s.test(message);
}

function isOverlapError(message: string) {
  return /^edits\[\d+\] and edits\[\d+\] overlap in .*\. Merge them into one edit/.test(message);
}

/**
 * Classify only the stable errors emitted by Pi's built-in edit implementation.
 * Unknown failures remain untouched so callers can preserve their original error.
 */
export function classifyEditError(error: unknown): EditErrorClassification {
  const message = errorMessage(error);
  if (isDuplicateMatchError(message)) {
    return {
      kind: "reject",
      code: EDIT_GUARD_CODES.duplicateMatch,
      message: DUPLICATE_MATCH_MESSAGE,
    };
  }
  if (isOverlapError(message)) {
    return {
      kind: "reject",
      code: EDIT_GUARD_CODES.overlap,
      message: OVERLAP_MESSAGE,
    };
  }
  return { kind: "pass-through", error };
}

function resultErrorText(content: unknown) {
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type: "text"; text: string } =>
      isRecord(item) && item.type === "text" && typeof item.text === "string")
    .map((item) => item.text)
    .join("\n");
}

/**
 * Guard `edit` via lifecycle hooks instead of registering a competing `edit`
 * tool definition, so third-party tool extensions and nested `codemode` calls
 * compose cleanly regardless of package load order.
 */
export function registerEditGuard(pi: Pick<ExtensionAPI, "on">) {
  pi.on("tool_call", (event) => {
    if (event.toolName !== "edit") return undefined;
    const classification = classifyEditArguments(event.input);
    if (classification.kind === "reject") {
      return {
        block: true,
        reason: formatEditGuardDiagnostic(classification),
      };
    }
    return undefined;
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "edit" || !event.isError) return undefined;
    const classification = classifyEditError(resultErrorText(event.content));
    if (classification.kind !== "reject") return undefined;
    return {
      content: [{ type: "text" as const, text: formatEditGuardDiagnostic(classification) }],
      isError: true,
    };
  });
}
