import assert from 'node:assert/strict'
import test from 'node:test'
import { runQualityTask } from '../scripts/quality.js'

test('fix 将同一组路径交给两步修复，省略路径才允许全仓修复', () => {
  for (const files of [[], ['src/路径 with spaces.ts', 'test/example.test.js']]) {
    const steps = []
    const status = runQualityTask('fix', files, (name, args) => {
      steps.push([name, ...args])
      return 0
    })
    assert.equal(status, 0)
    assert.deepEqual(steps, [['lint:fix', ...files], ['fmt', ...files]])
  }
  for (const arg of ['', '--help'])
    assert.throws(() => runQualityTask('fix', [arg], assert.fail), /非空路径/)
})

test('check 在执行前拒绝筛选参数，无参依次运行全部检查', () => {
  for (const arg of ['test/example.test.js', '--test-name-pattern=example'])
    assert.throws(() => runQualityTask('check', [arg], assert.fail), /check 不接受参数/)
  const steps = []
  assert.equal(runQualityTask('check', [], (name, args) => {
    steps.push([name, ...args])
    return 0
  }), 0)
  assert.deepEqual(steps, [['lint'], ['typecheck'], ['test']])
})

test('组合任务保留失败退出码，不再执行后续步骤', () => {
  for (const [task, first] of [['check', 'lint'], ['fix', 'lint:fix']]) {
    const steps = []
    const status = runQualityTask(task, [], (name) => {
      steps.push(name)
      return 7
    })
    assert.equal(status, 7)
    assert.deepEqual(steps, [first])
  }
})
