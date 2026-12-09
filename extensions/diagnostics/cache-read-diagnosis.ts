// Only locally defined labels and validated counts enter the user-facing notification.
const inputTypes = new Map<string, string>([
  ['user', '用户消息'],
  ['assistant', '助手消息'],
  ['system', '系统消息'],
  ['developer', '开发者指令'],
  ['tool', '工具消息'],
  ['text', '文本'],
  ['message', '消息'],
  ['additional_tools', '工具声明'],
  ['configuration_update', '配置更新'],
  ['reasoning', '推理项'],
  ['function_call', '工具调用'],
  ['function_call_output', '工具结果'],
  ['custom_tool_call', '自定义工具调用'],
  ['custom_tool_call_output', '自定义工具结果'],
  ['tool_search_call', '工具搜索'],
  ['tool_search_output', '工具搜索结果'],
  ['item_reference', '输入项引用'],
  ['other', '其他输入项'],
])

function count(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function inputEvidence(row: Record<string, unknown>): string {
  const matched = count(row.contextMatchedPrefixItems)
  const index = count(row.contextFirstChange)
  const position = index !== undefined && index < Number.MAX_SAFE_INTEGER ? index + 1 : undefined
  const before = typeof row.contextFirstChangeBeforeType === 'string' ? inputTypes.get(row.contextFirstChangeBeforeType) : undefined
  const after = typeof row.contextFirstChangeAfterType === 'string' ? inputTypes.get(row.contextFirstChangeAfterType) : undefined
  const prefix = matched === undefined ? '' : matched === 0 ? '已核实的共同前缀为 0 项，' : `前 ${matched} 项相同，`
  switch (row.contextPrefixChange) {
    case 'changed': {
      if (position === undefined)
        return prefix + '输入有变化，首次差异位置未知。'
      // Older diagnostics and raw string inputs locate segments, not necessarily array items.
      if (matched === undefined && !before && !after)
        return `输入从第 ${position} 个区段起有变化。`
      if (before !== after)
        return `${prefix}第 ${position} 项由${before ?? '未知类型'}变为${after ?? '未知类型'}。`
      const kind = before && before === after ? `（${before}）` : ''
      return `${prefix}第 ${position} 项${kind}发生变化。`
    }
    case 'appended':
      if (matched !== undefined && position !== undefined)
        return `原有 ${matched} 项全部匹配，从第 ${position} 项起均为末尾追加${after ? `，首个新增项是${after}` : ''}。`
      return '原输入完整保留，本次只在末尾追加了输入。'
    case 'shortened':
      if (matched !== undefined && position !== undefined)
        return `保留了前 ${matched} 项，原第 ${position} 项${before ? `（${before}）` : ''}及以后的输入已截去。`
      return '本次输入保留了原有开头，末尾已截短。'
    case 'same':
      return matched === undefined ? '两次观察到的输入相同。' : `全部 ${matched} 项输入与上一请求相同。`
    case 'unknown-partial':
      return prefix ? `${prefix}其余输入未能完整比较。` : '输入只完成了部分比较，尚未确认共同前缀。'
    case 'unknown-shape':
      return '两次输入的格式无法逐项比较。'
    case 'unknown-missing':
    case 'unknown-payload':
      return '缺少可比较的请求输入。'
    default:
      return '现有观测不足以判断输入前缀如何变化。'
  }
}

const comparedFields = [
  ['modelChange', '模型'],
  ['cacheKeyChange', '缓存键'],
  ['systemChange', '系统指令'],
  ['toolsChange', '工具声明'],
] as const

export function describeCacheReadDrop(row: Record<string, unknown>): string {
  const limit = '服务端此次缓存读取归零的原因仍未确定。'
  if (row.comparisonState === 'unknown-overlap')
    return '请求发生重叠，无法可靠比较前后两次输入。' + limit
  if (row.comparisonState !== 'comparable' || (row.comparisonScope !== undefined && row.comparisonScope !== 'same-runtime-only'))
    return '缺少可比较的上一请求，无法定位输入变化。' + limit
  const changed: string[] = comparedFields.filter(([field]) => row[field] === 'changed').map(([, label]) => label)
  if (row.thinkingChangedAtDrop === true)
    changed.push('Pi 推理强度')
  const fields = changed.length ? changed.join('、') + '发生变化。' : ''
  return (row.handoffChangedAtDrop === true ? '本轮跨过了任务交接边界。' : '') + inputEvidence(row) + fields + limit
}

export function cacheReadDropNotice(row: Record<string, unknown>): string | undefined {
  const prior = count(row.previousRawReadTokens)
  if (prior && row.cacheConclusion === 'raw-read-zero')
    return `缓存读取从 ${prior.toLocaleString('en-US')} 降至 0 tokens。${describeCacheReadDrop(row)}`
}
