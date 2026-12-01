import { isRecord, isStringMember } from "./value-guards.ts";
import type { AutoModelConfig, RoleConfigResult, ThinkingLevel } from "./role-types.ts";

export const AUTO_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function parseAutoModel(value: unknown): RoleConfigResult<AutoModelConfig> {
  if (!isRecord(value))
    return { ok: false, code: "AUTO_MODEL_TYPE_INVALID", message: "Auto 固定模型配置必须是对象" };
  const { provider, model, initialThinkingLevel, minThinkingLevel, maxThinkingLevel } = value;
  if (typeof provider !== "string" || !provider.trim()) {
    return { ok: false, code: "AUTO_PROVIDER_MISSING", message: "Auto provider 必须是非空字符串" };
  }
  if (typeof model !== "string" || !model.trim()) {
    return { ok: false, code: "AUTO_MODEL_MISSING", message: "Auto model 必须是非空字符串" };
  }
  const invalidLevel = (field: string) => ({
    ok: false as const,
    code: "AUTO_THINKING_LEVEL_INVALID",
    message: `Auto ${field} 不是合法的推理强度`,
  });
  if (!isStringMember(AUTO_THINKING_LEVELS, initialThinkingLevel))
    return invalidLevel("initialThinkingLevel");
  if (!isStringMember(AUTO_THINKING_LEVELS, minThinkingLevel))
    return invalidLevel("minThinkingLevel");
  if (!isStringMember(AUTO_THINKING_LEVELS, maxThinkingLevel))
    return invalidLevel("maxThinkingLevel");
  const initial = AUTO_THINKING_LEVELS.indexOf(initialThinkingLevel);
  if (
    AUTO_THINKING_LEVELS.indexOf(minThinkingLevel) > initial ||
    initial > AUTO_THINKING_LEVELS.indexOf(maxThinkingLevel)
  ) {
    return {
      ok: false,
      code: "AUTO_THINKING_RANGE_INVALID",
      message: "Auto 起始强度必须在最小和最大强度之间",
    };
  }
  return {
    ok: true,
    value: {
      provider: provider.trim(),
      model: model.trim(),
      initialThinkingLevel,
      minThinkingLevel,
      maxThinkingLevel,
    },
  };
}

export function validateAutoModelCapabilities(config: AutoModelConfig, supported: readonly string[]): RoleConfigResult<AutoModelConfig> {
  for (const level of [config.initialThinkingLevel, config.minThinkingLevel, config.maxThinkingLevel]) {
    if (!supported.includes(level)) return { ok: false, code: "AUTO_THINKING_UNSUPPORTED", message: `Auto 固定模型不支持推理强度 ${level}` };
  }
  return { ok: true, value: config };
}

export function validateAutoSuggestion(config: AutoModelConfig, supported: readonly string[], level: unknown): RoleConfigResult<ThinkingLevel> {
  if (!isStringMember(AUTO_THINKING_LEVELS, level)) {
    return { ok: false, code: "AUTO_THINKING_LEVEL_INVALID", message: "建议的推理强度不合法" };
  }
  const index = AUTO_THINKING_LEVELS.indexOf(level);
  if (index < AUTO_THINKING_LEVELS.indexOf(config.minThinkingLevel) || index > AUTO_THINKING_LEVELS.indexOf(config.maxThinkingLevel)) {
    return { ok: false, code: "AUTO_THINKING_OUT_OF_RANGE", message: "建议的推理强度超出 Auto 允许范围" };
  }
  if (!supported.includes(level)) return { ok: false, code: "AUTO_THINKING_UNSUPPORTED", message: "固定模型不支持建议的推理强度" };
  return { ok: true, value: level };
}

/** Map role entry to its Auto baseline within the configured [min, max] range. */
export function autoBaselineForRole(role: string, config: AutoModelConfig): ThinkingLevel {
  if (role === "architect") return config.maxThinkingLevel;
  if (role === "docs-commit") return config.minThinkingLevel;
  return config.initialThinkingLevel;
}

export function hasAutoBoundaryBaseline(role: string): boolean {
  return role === "architect" || role === "docs-commit";
}
