import assert from 'node:assert/strict'
import test from 'node:test'
import { compactSearch } from '../extensions/session/compaction-search.ts'

const isSource = path => /\.tsx?$/.test(path)

test('grep keeps hit locations and notices while omitting source and surrounding context', () => {
  const input = [
    'src/a-1.ts-7- before()',
    'src/a-1.ts:8: first()',
    'src/a-1.ts:10: second()',
    'src/a-1.ts-11- after()',
    'C:\\src\\b.tsx:2: <App />',
    'docs/rules.md:8: Run checks',
    '',
    '[3 matches limit reached]',
  ]
  assert.equal(compactSearch('grep', input.join('\n'), isSource), ['src/a-1.ts:8,10', 'C:\\src\\b.tsx:2', ...input.slice(5)].join('\n'))
})

test('ffgrep preserves file annotations, mixed non-source groups and fuzzy and pagination warnings', () => {
  const input = [
    '[0 exact matches. Maybe you meant this?]',
    'app.tsx  [modified in git]',
    ' 9- before()',
    ' 10: render()',
    ' 11- after()',
    ' 15: renderMore()',
    '',
    'README.md',
    ' 4: app.tsx',
    ' 5- Keep this requirement',
    '',
    '[Continue with cursor="next"]',
  ]
  assert.equal(compactSearch('ffgrep', input.join('\n'), isSource), [input[0], 'app.tsx:10,15  [modified in git]', ...input.slice(6)].join('\n'))
})

test('unknown formats and incomplete context cannot turn into apparent search hits', () => {
  assert.equal(compactSearch('bash', 'a.ts:2: result', isSource), undefined)
  assert.equal(compactSearch('grep', 'warning: a.ts:2: unavailable\na.ts-3: unrecognized', isSource), undefined)
  assert.equal(compactSearch('ffgrep', 'a.ts\n 1- before\n 2:', isSource), undefined)
  assert.equal(compactSearch('ffgrep', 'a.ts\n 1: result\nnotice\n 2: keep', isSource), 'a.ts:1\nnotice\n 2: keep')
})
