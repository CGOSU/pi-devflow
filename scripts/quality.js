import { spawnSync } from 'node:child_process'

function runScript(script, paths) {
  const npm = process.env.npm_execpath
  if (!npm)
    throw new Error('请通过 mise run 或 npm run 执行工程任务')
  // Use npm's JS entry point on all platforms, without a shell or .cmd shim.
  const child = spawnSync(process.execPath, [npm, 'run', script, '--', ...paths], { stdio: 'inherit' })
  if (child.error)
    throw child.error
  return child.status ?? 1
}

export function runQualityTask(task, paths, run = runScript) {
  if (task !== 'check' && task !== 'fix')
    throw new Error('请选择 check 或 fix')
  if (task === 'check' && paths.length)
    throw new Error('check 不接受参数。请用 mise run test 或 npm test -- 指定相关测试文件。')
  if (paths.some(path => !path.trim() || path.startsWith('-')))
    throw new Error('fix 只接受非空路径。以 - 开头的文件名请加 ./ 前缀。')
  const steps = task === 'check' ? ['lint', 'typecheck', 'test'] : ['lint:fix', 'fmt']
  for (const step of steps) {
    const status = run(step, paths)
    if (status !== 0)
      return status
  }
  return 0
}

if (import.meta.main) {
  try {
    process.exitCode = runQualityTask(process.argv[2], process.argv.slice(3))
  }
  catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
