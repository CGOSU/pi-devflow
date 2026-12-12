import { isRecord, recordOrEmpty } from './value-guards.ts'

type Receipt = { isError?: unknown, details?: unknown, nestedCalls?: unknown }

function failed(value: unknown) {
  if (!isRecord(value))
    return false
  return value.status === 'error' || value.status === 'unfinished' || value.isError === true || value.ok === false
    || ['exitCode', 'exit_code'].some(key => typeof value[key] === 'number' && value[key] !== 0)
}

// SDK and extension receipts can both describe a batch. An omitted argument can
// prevent safe history pruning without making a successful observation a failure.
export function toolResultFacts(message: Receipt) {
  const details = recordOrEmpty(message.details)
  const nested = message.nestedCalls
  let failure = message.isError === true || failed(details)
  let uncertain = details.outcomeUnknown === true
  for (const calls of [details.calls, isRecord(nested) ? nested.calls : undefined]) {
    if (calls === undefined)
      continue
    if (!Array.isArray(calls)) {
      uncertain = true
      continue
    }
    for (const call of calls) {
      failure ||= failed(call)
      uncertain ||= !isRecord(call) || call.outcomeUnknown === true || (call.status !== 'ok' && call.status !== 'error')
    }
  }
  if (nested !== undefined && (!isRecord(nested) || !Array.isArray(nested.calls)
    || typeof nested.complete !== 'boolean' || (!nested.calls.length && !nested.complete)))
    uncertain = true
  return {
    failed: failure,
    uncertain,
    confirmed: message.isError === false && !failure && !uncertain,
    complete: nested === undefined || (isRecord(nested) && nested.complete === true),
  }
}
