// Deterministic zero-dependency property-based testing and state-machine model-checking engine.
// Supports seeded Mulberry32 PRNG, composable arbitraries, automatic shrinking, and async properties.

const DEFAULT_SEED = 0x5EED_CAFE
const DEFAULT_RUNS = 100
const DEFAULT_MAX_SHRINKS = 80

export function createRng(seed = DEFAULT_SEED) {
  let state = (seed >>> 0) || 1
  function nextUint32() {
    state = (state + 0x6D2B79F5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0)
  }
  return {
    next() {
      return nextUint32() / 4294967296
    },
    int(min, max) {
      if (max < min)
        throw new Error(`Invalid int range [${min}, ${max}]`)
      const span = max - min + 1
      return min + Math.floor(this.next() * span)
    },
    bool(probability = 0.5) {
      return this.next() < probability
    },
    pick(items) {
      return items[this.int(0, items.length - 1)]
    },
    shuffle(items) {
      const copy = [...items]
      for (let i = copy.length - 1; i > 0; i--) {
        const j = this.int(0, i)
        ;[copy[i], copy[j]] = [copy[j], copy[i]]
      }
      return copy
    },
  }
}

function* shrinkInt(value, min, max) {
  const target = min <= 0 && max >= 0 ? 0 : min
  if (value === target)
    return
  yield target
  let current = value
  while (Math.abs(current - target) > 1) {
    current = target + Math.trunc((current - target) / 2)
    if (current !== value)
      yield current
  }
  const step = value > target ? value - 1 : value + 1
  if (step !== target && step !== value)
    yield step
}

function* shrinkArray(items, minLength, itemShrink) {
  if (items.length > minLength) {
    if (minLength === 0)
      yield []
    const half = Math.max(minLength, Math.floor(items.length / 2))
    if (half < items.length) {
      yield items.slice(0, half)
      yield items.slice(items.length - half)
    }
    for (let i = 0; i < items.length; i++) {
      if (items.length - 1 >= minLength)
        yield [...items.slice(0, i), ...items.slice(i + 1)]
    }
  }
  if (itemShrink) {
    for (let i = 0; i < items.length; i++) {
      for (const smaller of itemShrink(items[i])) {
        const next = [...items]
        next[i] = smaller
        yield next
      }
    }
  }
}

function arb(generate, shrink = () => []) {
  return {
    generate,
    shrink,
    map(fn) {
      return arb(rng => fn(generate(rng)))
    },
    filter(predicate, maxAttempts = 50) {
      return arb((rng) => {
        for (let i = 0; i < maxAttempts; i++) {
          const candidate = generate(rng)
          if (predicate(candidate))
            return candidate
        }
        throw new Error('Property generator filter exhausted attempts')
      }, value => [...shrink(value)].filter(predicate))
    },
  }
}

const ASCII_ALNUM = 'abcdefghijklmnopqrstuvwxyz0123456789'
const ASCII_PRINTABLE = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_./:@#$%^&*()[]{}'

export const gen = {
  arb,
  constant(value) {
    return arb(() => value)
  },
  bool(probability = 0.5) {
    return arb(
      rng => rng.bool(probability),
      value => (value ? [false] : []),
    )
  },
  int(min = -1000, max = 1000) {
    return arb(
      rng => rng.int(min, max),
      value => shrinkInt(value, min, max),
    )
  },
  nat(max = 100) {
    return gen.int(0, max)
  },
  float(min = -1e6, max = 1e6) {
    return arb(
      rng => min + rng.next() * (max - min),
      value => (value === 0 ? [] : [0, Math.trunc(value)]),
    )
  },
  weirdNumber() {
    const edges = [0, -0, 1, -1, 0.5, -0.5, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1e308, -1e308, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]
    return arb(rng => (rng.bool(0.5) ? rng.pick(edges) : rng.int(-10000, 10000)))
  },
  oneOf(...values) {
    return arb(
      rng => rng.pick(values),
      value => (value === values[0] ? [] : [values[0]]),
    )
  },
  union(...arbitraries) {
    return arb(rng => rng.pick(arbitraries).generate(rng))
  },
  option(inner, noneProbability = 0.25) {
    return arb(
      rng => (rng.bool(noneProbability) ? undefined : inner.generate(rng)),
      value => (value === undefined ? [] : [undefined, ...inner.shrink(value)]),
    )
  },
  string({ minLength = 0, maxLength = 24, alphabet = ASCII_PRINTABLE } = {}) {
    return arb(
      (rng) => {
        const length = rng.int(minLength, maxLength)
        let out = ''
        for (let i = 0; i < length; i++)
          out += alphabet[rng.int(0, alphabet.length - 1)]
        return out
      },
      (value) => {
        const candidates = []
        if (value.length > minLength) {
          if (minLength === 0)
            candidates.push('')
          candidates.push(value.slice(0, Math.max(minLength, Math.floor(value.length / 2))))
          if (value.length - 1 >= minLength)
            candidates.push(value.slice(0, -1))
        }
        return candidates
      },
    )
  },
  id(prefix = 'id', maxSuffix = 99) {
    return arb(rng => `${prefix}-${rng.int(1, maxSuffix)}`)
  },
  slug({ minLength = 1, maxLength = 12 } = {}) {
    return gen.string({ minLength, maxLength, alphabet: ASCII_ALNUM })
  },
  array(itemArb, { minLength = 0, maxLength = 12 } = {}) {
    return arb(
      (rng) => {
        const length = rng.int(minLength, maxLength)
        const items = []
        for (let i = 0; i < length; i++)
          items.push(itemArb.generate(rng))
        return items
      },
      items => shrinkArray(items, minLength, itemArb.shrink),
    )
  },
  uniqueArray(itemArb, { minLength = 0, maxLength = 10, key = x => x } = {}) {
    return arb(
      (rng) => {
        const target = rng.int(minLength, maxLength)
        const seen = new Set()
        const items = []
        for (let attempt = 0; items.length < target && attempt < target * 10 + 20; attempt++) {
          const item = itemArb.generate(rng)
          const k = key(item)
          if (!seen.has(k)) {
            seen.add(k)
            items.push(item)
          }
        }
        return items
      },
      items => shrinkArray(items, minLength),
    )
  },
  tuple(...arbs) {
    return arb(
      rng => arbs.map(a => a.generate(rng)),
      (values) => {
        const results = []
        for (let i = 0; i < arbs.length; i++) {
          for (const smaller of arbs[i].shrink(values[i])) {
            const copy = [...values]
            copy[i] = smaller
            results.push(copy)
          }
        }
        return results
      },
    )
  },
  record(shape) {
    const entries = Object.entries(shape)
    return arb(
      (rng) => {
        const out = {}
        for (const [k, a] of entries)
          out[k] = a.generate(rng)
        return out
      },
      (value) => {
        const results = []
        for (const [k, a] of entries) {
          for (const smaller of a.shrink(value[k]))
            results.push({ ...value, [k]: smaller })
        }
        return results
      },
    )
  },
  subset(items) {
    return arb(rng => items.filter(() => rng.bool(0.5)))
  },
  shuffle(items) {
    return arb(rng => rng.shuffle(items))
  },
  json(depth = 2) {
    const primitives = gen.union(
      gen.constant(null),
      gen.bool(),
      gen.int(-100, 100),
      gen.string({ maxLength: 10 }),
    )
    if (depth <= 0)
      return primitives
    const nested = gen.json(depth - 1)
    return arb((rng) => {
      const choice = rng.int(0, 5)
      if (choice <= 3)
        return primitives.generate(rng)
      if (choice === 4)
        return gen.array(nested, { maxLength: 4 }).generate(rng)
      const count = rng.int(0, 4)
      const obj = {}
      for (let i = 0; i < count; i++)
        obj[gen.slug({ maxLength: 6 }).generate(rng)] = nested.generate(rng)
      return obj
    })
  },
}

function formatCounterexample(value) {
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? `${v}n` : Number.isNaN(v) ? 'NaN' : v === Number.POSITIVE_INFINITY ? 'Infinity' : v === Number.NEGATIVE_INFINITY ? '-Infinity' : v), 2)
  }
  catch {
    return String(value)
  }
}

function resolveSeed(seed) {
  if (seed !== undefined)
    return seed
  const fromEnv = Number.parseInt(process.env.PBT_SEED ?? '', 10)
  return Number.isFinite(fromEnv) ? fromEnv : DEFAULT_SEED
}

export function forAll(arbitrary, predicate, options = {}) {
  const runs = options.runs ?? DEFAULT_RUNS
  const seed = resolveSeed(options.seed)
  const maxShrinks = options.maxShrinks ?? DEFAULT_MAX_SHRINKS
  const rng = createRng(seed)

  for (let run = 0; run < runs; run++) {
    const input = arbitrary.generate(rng)
    let failure
    try {
      const result = predicate(input)
      if (result === false)
        failure = new Error('Property returned false')
    }
    catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
    }
    if (!failure)
      continue

    let bestInput = input
    let bestError = failure
    let shrinks = 0
    let improved = true
    while (improved && shrinks < maxShrinks) {
      improved = false
      for (const candidate of arbitrary.shrink(bestInput)) {
        shrinks += 1
        if (shrinks > maxShrinks)
          break
        try {
          const result = predicate(candidate)
          if (result === false) {
            bestInput = candidate
            bestError = new Error('Property returned false')
            improved = true
            break
          }
        }
        catch (error) {
          bestInput = candidate
          bestError = error instanceof Error ? error : new Error(String(error))
          improved = true
          break
        }
      }
    }

    const report = new Error(
      `Property failed after ${run + 1} run(s) (seed=${seed}, shrinks=${shrinks}):\n`
      + `Counterexample: ${formatCounterexample(bestInput)}\n`
      + `Failure: ${bestError.message}`,
    )
    report.cause = bestError
    report.counterexample = bestInput
    report.seed = seed
    throw report
  }
}

export async function forAllAsync(arbitrary, predicate, options = {}) {
  const runs = options.runs ?? DEFAULT_RUNS
  const seed = resolveSeed(options.seed)
  const maxShrinks = options.maxShrinks ?? DEFAULT_MAX_SHRINKS
  const rng = createRng(seed)

  for (let run = 0; run < runs; run++) {
    const input = arbitrary.generate(rng)
    let failure
    try {
      const result = await predicate(input)
      if (result === false)
        failure = new Error('Async property returned false')
    }
    catch (error) {
      failure = error instanceof Error ? error : new Error(String(error))
    }
    if (!failure)
      continue

    let bestInput = input
    let bestError = failure
    let shrinks = 0
    let improved = true
    while (improved && shrinks < maxShrinks) {
      improved = false
      for (const candidate of arbitrary.shrink(bestInput)) {
        shrinks += 1
        if (shrinks > maxShrinks)
          break
        try {
          const result = await predicate(candidate)
          if (result === false) {
            bestInput = candidate
            bestError = new Error('Async property returned false')
            improved = true
            break
          }
        }
        catch (error) {
          bestInput = candidate
          bestError = error instanceof Error ? error : new Error(String(error))
          improved = true
          break
        }
      }
    }

    const report = new Error(
      `Async property failed after ${run + 1} run(s) (seed=${seed}, shrinks=${shrinks}):\n`
      + `Counterexample: ${formatCounterexample(bestInput)}\n`
      + `Failure: ${bestError.message}`,
    )
    report.cause = bestError
    report.counterexample = bestInput
    report.seed = seed
    throw report
  }
}

/**
 * State-machine model checker: generates sequences of commands from `chooseStep(rng, state, stepIndex)`,
 * executes each step, and verifies `checkInvariants(state, history)` after every transition.
 */
export function checkStateMachine({ initial, chooseStep, applyStep, checkInvariants, runs = 100, maxSteps = 25, seed }) {
  const actualSeed = resolveSeed(seed)
  const rng = createRng(actualSeed)

  for (let run = 0; run < runs; run++) {
    let state = initial(rng)
    const history = []
    checkInvariants(state, history)
    for (let stepIndex = 0; stepIndex < maxSteps; stepIndex++) {
      const step = chooseStep(rng, state, stepIndex)
      if (!step)
        break
      history.push(step)
      try {
        state = applyStep(state, step, history)
        checkInvariants(state, history)
      }
      catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        const report = new Error(
          `State-machine invariant failed on run ${run + 1}, step ${stepIndex + 1} (seed=${actualSeed}):\n`
          + `Steps: ${formatCounterexample(history)}\n`
          + `Failure: ${err.message}`,
        )
        report.cause = err
        report.history = history
        report.seed = actualSeed
        throw report
      }
    }
  }
}
