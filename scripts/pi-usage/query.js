import { summarizeCostSource } from './core.js'
import { readUsageState } from './database.js'
import { numberValue, averageTps } from './numbers.js'

export async function readSummary(connection, range) {
  const [rowsReader, speedReader, durationReader, usageState] = await Promise.all([
    connection.runAndReadAll(
      `
        WITH unique_events AS (
          SELECT model, source_file, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, total_tokens, cost, cost_from_provider, entry_key, event_date,
            ROW_NUMBER() OVER (PARTITION BY entry_key ORDER BY source_file) AS occurrence
          FROM usage_events
        ),
        filtered AS (
          SELECT model, source_file, input_tokens, output_tokens, cache_read_tokens,
            cache_write_tokens, total_tokens, cost, cost_from_provider
          FROM unique_events
          WHERE occurrence = 1 AND event_date >= $start_date AND event_date <= $end_date
        )
        SELECT model,
          GROUPING(model) AS is_total,
          COUNT(*) AS calls,
          COUNT(DISTINCT source_file) AS sessions,
          COALESCE(SUM(input_tokens), 0) AS input,
          COALESCE(SUM(output_tokens), 0) AS output,
          COALESCE(SUM(cache_read_tokens), 0) AS cacheRead,
          COALESCE(SUM(cache_write_tokens), 0) AS cacheWrite,
          COALESCE(SUM(total_tokens), 0) AS tokens,
          COALESCE(SUM(cost), 0) AS cost,
          CASE WHEN BOOL_AND(COALESCE(cost_from_provider, FALSE)) THEN 'provider'
            WHEN BOOL_OR(COALESCE(cost_from_provider, FALSE)) THEN 'mixed'
            ELSE 'estimated' END AS cost_source
        FROM filtered
        GROUP BY GROUPING SETS ((model), ())
        ORDER BY is_total ASC, cost DESC
      `,
      { start_date: range.startDate, end_date: range.endDate },
    ),
    connection.runAndReadAll(
      `
        WITH unique_events AS (
          SELECT model, output_tokens, generation_seconds, event_date, entry_key,
            ROW_NUMBER() OVER (PARTITION BY entry_key ORDER BY source_file) AS occurrence
          FROM speed_events
        )
        SELECT model,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(generation_seconds), 0) AS generation_seconds
        FROM unique_events
        WHERE occurrence = 1 AND event_date >= $start_date AND event_date <= $end_date
        GROUP BY model
      `,
      { start_date: range.startDate, end_date: range.endDate },
    ),
    connection.runAndReadAll(
      `
        SELECT
          COALESCE(SUM(active_seconds), 0) AS active_seconds,
          COALESCE(SUM(model_wait_seconds), 0) AS model_wait_seconds,
          COALESCE(SUM(session_span_seconds), 0) AS session_span_seconds
        FROM duration_summaries
        WHERE report_date >= $start_date AND report_date <= $end_date AND scope = 'overall'
      `,
      { start_date: range.startDate, end_date: range.endDate },
    ),
    readUsageState(connection),
  ])
  const speedByModel = new Map(
    speedReader.getRowObjects().map(row => [
      row.model,
      {
        outputTokens: numberValue(row.output_tokens),
        generationSeconds: numberValue(row.generation_seconds),
      },
    ]),
  )
  const allUsageRows = rowsReader.getRowObjects()
  const totalRow = allUsageRows.find(row => numberValue(row.is_total) === 1)
  const totalSessions = numberValue(totalRow?.sessions)
  const rows = allUsageRows
    .filter(row => numberValue(row.is_total) === 0)
    .map(row => ({
      model: row.model,
      calls: numberValue(row.calls),
      input: numberValue(row.input),
      output: numberValue(row.output),
      cacheRead: numberValue(row.cacheRead),
      cacheWrite: numberValue(row.cacheWrite),
      tokens: numberValue(row.tokens),
      cost: numberValue(row.cost),
      costSource: row.cost_source,
      avgTps: averageTps(speedByModel.get(row.model)),
    }))
  const speed = [...speedByModel.values()].reduce(
    (total, value) => ({
      outputTokens: total.outputTokens + value.outputTokens,
      generationSeconds: total.generationSeconds + value.generationSeconds,
    }),
    { outputTokens: 0, generationSeconds: 0 },
  )
  const durationRow = durationReader.getRowObjects()[0]
  const duration = {
    sessions: totalSessions,
    activeSeconds: numberValue(durationRow?.active_seconds),
    modelWaitSeconds: numberValue(durationRow?.model_wait_seconds),
    sessionSpanSeconds: numberValue(durationRow?.session_span_seconds),
  }
  return {
    date: range.date,
    sessions: totalSessions,
    rows,
    costSource: summarizeCostSource(rows),
    speed: { ...speed, avgTps: averageTps(speed) },
    duration,
    updatedAt: Number.isFinite(usageState?.checkedMs)
      ? new Date(usageState.checkedMs).toISOString()
      : undefined,
  }
}
