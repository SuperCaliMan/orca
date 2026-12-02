// check:changed task execution: step groups, failure excerpts, and exclusive scheduling.
import path from 'node:path'
import { stripVTControlCharacters } from 'node:util'

// A failing step keeps its first lines, its first error-looking line, and its tail.
const OUTPUT_HEAD_LINES = 40
const OUTPUT_TAIL_LINES = 160
const FIRST_ERROR_CONTEXT_LINES = 12
const ERROR_LINE = /\berror\b|\bfail(?:ed|ure|s)?\b|✗|×/i

export function seconds(startedAt) {
  return `${((performance.now() - startedAt) / 1000).toFixed(1)}s`
}

// Why not just the tail: compilers print the first error first, Vitest prints its summary last.
export function excerptOutput(text) {
  const lines = text.trimEnd().split(/\r?\n/)
  const tailStart = lines.length - OUTPUT_TAIL_LINES
  if (tailStart <= OUTPUT_HEAD_LINES) {
    return lines.join('\n')
  }
  const omitted = (count) => (count > 0 ? [`… ${count} lines omitted`] : [])
  const firstError = lines.findIndex(
    (line, index) => index >= OUTPUT_HEAD_LINES && ERROR_LINE.test(stripVTControlCharacters(line))
  )
  if (firstError === -1 || firstError >= tailStart) {
    return [
      ...lines.slice(0, OUTPUT_HEAD_LINES),
      ...omitted(tailStart - OUTPUT_HEAD_LINES),
      ...lines.slice(tailStart)
    ].join('\n')
  }
  const errorEnd = Math.min(tailStart, firstError + FIRST_ERROR_CONTEXT_LINES)
  return [
    ...lines.slice(0, OUTPUT_HEAD_LINES),
    ...omitted(firstError - OUTPUT_HEAD_LINES),
    ...lines.slice(firstError, errorEnd),
    ...omitted(tailStart - errorEnd),
    ...lines.slice(tailStart)
  ].join('\n')
}

function stepLabel({ label, program, args = [] }) {
  if (label) {
    return label
  }
  return program
    ? [program, ...args]
        .slice(0, 2)
        .map((part) => path.basename(part))
        .join(' ')
    : 'step'
}

// Returns null on success, else the step's own output: a passing step's output is never shown.
async function runStep({ program, args, failure }, { root, env, runProcess, stepTimeoutMs }) {
  if (failure) {
    return failure
  }
  try {
    const result = await runProcess(
      { program, args, cwd: root, env, timeoutMs: stepTimeoutMs || null },
      'tail'
    )
    if (result.code === 0 && !result.timedOut) {
      return null
    }
    const timedOut = result.timedOut
      ? `\nTimed out after ${stepTimeoutMs / 60_000} min; pass --timeout=<minutes> to extend.`
      : ''
    return `${result.stdout}${result.stderr}${timedOut}` || `exited with code ${result.code}`
  } catch (error) {
    return `${error.message ?? error}`
  }
}

// A failed step skips the rest of its group unless it is `independent`: no later step needs it.
export async function runTask(task, context) {
  const startedAt = performance.now()
  const failures = []
  const skipped = []
  for (const group of task.groups ?? [task.steps]) {
    for (const [index, current] of group.entries()) {
      const output = await runStep(current, context)
      if (output === null) {
        continue
      }
      failures.push({ label: stepLabel(current), output })
      if (!current.independent) {
        skipped.push(...group.slice(index + 1).map(stepLabel))
        break
      }
    }
  }
  return { task, ok: failures.length === 0, failures, skipped, elapsed: seconds(startedAt) }
}

// Each failed step's excerpt, labelled when the task has several steps.
export function formatTaskFailure({ task, failures, skipped }) {
  const labelled = (task.groups ?? [task.steps]).flat().length > 1
  return [
    ...failures.map(({ label, output }) =>
      labelled ? `── ${label} failed:\n${excerptOutput(output)}` : excerptOutput(output)
    ),
    ...(skipped.length > 0
      ? [`── not run because a prerequisite failed: ${skipped.join(', ')}`]
      : [])
  ].join('\n')
}

async function runPool(tasks, concurrency, run) {
  const results = []
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
      while (next < tasks.length) {
        results.push(await run(tasks[next++]))
      }
    })
  )
  return results
}

// Exclusive tasks write outputs other tasks read, so they run one at a time after the rest finish.
export async function runScheduled(tasks, concurrency, run) {
  const results = await runPool(
    tasks.filter((task) => !task.exclusive),
    concurrency,
    run
  )
  results.push(
    ...(await runPool(
      tasks.filter((task) => task.exclusive),
      1,
      run
    ))
  )
  return results
}
