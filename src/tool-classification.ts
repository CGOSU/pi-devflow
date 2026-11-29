// Classification only: each caller retains its own authorization/progress policy.
export const CORE_READ_ONLY_TOOLS = ["read", "grep", "find", "ls"] as const;
export const EXTENSION_READ_ONLY_TOOLS = [
  "ffgrep",
  "fffind",
  "graph_locate",
  "graph_inspect",
  "obs_recall",
] as const;
export const ARCHITECT_READ_ONLY_TOOLS = [
  ...CORE_READ_ONLY_TOOLS,
  ...EXTENSION_READ_ONLY_TOOLS,
] as const;

const CORE_READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(CORE_READ_ONLY_TOOLS);
const ARCHITECT_READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(ARCHITECT_READ_ONLY_TOOLS);

export function isCoreReadOnlyTool(toolName: string): boolean {
  return CORE_READ_ONLY_TOOL_SET.has(toolName);
}

export function isArchitectReadOnlyTool(toolName: string): boolean {
  return ARCHITECT_READ_ONLY_TOOL_SET.has(toolName);
}

export function resolveArchitectReadOnlyTools(registeredToolNames?: Iterable<string>): string[] {
  if (!registeredToolNames) return [...CORE_READ_ONLY_TOOLS];
  const registered = new Set(registeredToolNames);
  return [
    ...CORE_READ_ONLY_TOOLS,
    ...EXTENSION_READ_ONLY_TOOLS.filter((name) => registered.has(name)),
  ];
}
