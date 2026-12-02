import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildTasks, commandLineLength } from './check-changed.mjs'
import {
  excerptOutput,
  formatTaskFailure,
  runScheduled,
  runTask
} from './check-changed-task-runner.mjs'

const repoRoot = path.resolve(import.meta.dirname, '../../../..')
const lines = (prefix, count) => Array.from({ length: count }, (_, index) => `${prefix} ${index}`)

function unitTasks(unitRuns) {
  return buildTasks(
    repoRoot,
    { typecheckProjects: [], staticAnalysis: false, checks: [] },
    { files: [], mergeBase: 'base', maxWorkers: null, bun: () => 'bun', unitRuns }
  )
}

// Steps whose script path names a fake outcome: `fail:<name>` exits 1 and prints `<name> output`.
function fakeRunProcess(calls) {
  return async ({ args }) => {
    const name = args.at(-1)
    calls.push(name)
    if (name.startsWith('fail:')) {
      return { code: 1, stdout: `${name.slice(5)} output\n`, stderr: '', timedOut: false }
    }
    return {
      code: 0,
      stdout: lines(`${name} passing`, 500).join('\n'),
      stderr: '',
      timedOut: false
    }
  }
}

const step = (name, label = name) => ({ program: 'node', args: [name], label })

describe('runTask', () => {
  it('stops a group at a failed prerequisite but still runs independent groups', async () => {
    const calls = []
    const result = await runTask(
      {
        name: 'unit tests + mobile',
        groups: [
          [step('fail:native', 'native runtime'), step('root-vitest', 'root vitest')],
          [step('mobile', 'mobile tests')]
        ]
      },
      { root: repoRoot, env: {}, runProcess: fakeRunProcess(calls), stepTimeoutMs: 0 }
    )
    expect(calls).toEqual(['fail:native', 'mobile'])
    expect(result.ok).toBe(false)
    expect(result.skipped).toEqual(['root vitest'])
    const printed = formatTaskFailure(result)
    // The later step's 500 passing lines are not printed, so they cannot push the failure out.
    expect(printed).toContain('── native runtime failed:\nnative output')
    expect(printed).toContain('not run because a prerequisite failed: root vitest')
    expect(printed).not.toContain('mobile passing')
  })

  it('reports a selection failure without running anything for it', async () => {
    const calls = []
    const result = await runTask(
      { name: 'unit tests', groups: [[{ failure: 'no runner collects x.test.ts' }]] },
      { root: repoRoot, env: {}, runProcess: fakeRunProcess(calls), stepTimeoutMs: 0 }
    )
    expect(calls).toEqual([])
    expect(formatTaskFailure(result)).toBe('no runner collects x.test.ts')
  })
})

describe('excerptOutput', () => {
  it('keeps the head, the first error and the tail of long output', () => {
    const output = [
      ...lines('setup', 100),
      'src/a.ts(3,1): error TS2304: first error',
      ...lines('noise', 500),
      ...lines('summary', 160)
    ].join('\n')
    const excerpt = excerptOutput(output)
    expect(excerpt).toContain('setup 0')
    expect(excerpt).toContain('error TS2304: first error')
    expect(excerpt).toContain('summary 159')
    expect(excerpt).not.toContain('noise 400')
    expect(excerpt.split('\n').length).toBeLessThan(230)
  })

  it('returns short output unchanged', () => {
    expect(excerptOutput('one\ntwo\n')).toBe('one\ntwo')
  })
})

describe('buildTasks unit tests', () => {
  const unitRuns = {
    related: [],
    useRelated: false,
    rootFiles: ['src/shared/a.test.ts'],
    projects: [
      { dir: 'mobile', files: ['src/a.test.ts'], exclusive: false },
      { dir: 'cloud/apps/relay', files: ['src/b.test.ts'], exclusive: true }
    ],
    failures: ['selection failure']
  }

  it('makes native runtime a prerequisite of root Vitest only', () => {
    const [shared] = unitTasks(unitRuns)
    expect(shared.name).toBe('unit tests + mobile')
    expect(shared.groups.map((group) => group.map((entry) => entry.label))).toEqual([
      ['native runtime', 'root vitest'],
      ['mobile tests'],
      ['test selection']
    ])
  })

  it('runs every root Vitest chunk after an earlier chunk fails', async () => {
    const rootFiles = Array.from(
      { length: 1_000 },
      (_, index) => `src/shared/feature-area-${index}/module-under-change.test.ts`
    )
    const [task] = unitTasks({ ...unitRuns, rootFiles, projects: [], failures: [] })
    const chunks = []
    const result = await runTask(task, {
      root: repoRoot,
      env: {},
      stepTimeoutMs: 0,
      runProcess: async ({ args }) => {
        const files = args.filter((arg) => rootFiles.includes(arg))
        if (files.length > 0) {
          chunks.push(files)
        }
        const failed = files.includes(rootFiles[0])
        return { code: failed ? 1 : 0, stdout: failed ? 'x\n' : '', stderr: '', timedOut: false }
      }
    })
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.flat()).toEqual(rootFiles)
    expect(result.failures).toHaveLength(1)
    expect(result.skipped).toEqual([])
  })

  it('keeps each sub-project chunk inside the 8,191-character cmd.exe line', () => {
    const files = Array.from(
      { length: 300 },
      (_, index) => `src/feature-${index}/behaviour.test.ts`
    )
    const [task] = unitTasks({
      ...unitRuns,
      rootFiles: [],
      projects: [{ dir: 'cloud/apps/relay', files, exclusive: true }],
      failures: []
    })
    const chunks = task.groups.flat().map((entry) => entry.args.slice(3))
    expect(chunks.length).toBeGreaterThan(1)
    expect(chunks.flat()).toEqual(files)
    for (const chunk of chunks) {
      // 2,000 left for cmd, pnpm and the script text, Vitest flags and the report path.
      expect(commandLineLength(chunk) + 2_000).toBeLessThanOrEqual(8_191)
    }
  })

  it('moves a sub-project with a pretest hook into an exclusive task', () => {
    const exclusive = unitTasks(unitRuns).find((task) => task.exclusive)
    expect(exclusive.name).toBe('cloud/apps/relay tests')
    expect(exclusive.groups.flat().map((entry) => entry.args.slice(1, 2))).toEqual([
      ['cloud/apps/relay']
    ])
  })
})

describe('runScheduled', () => {
  it('starts exclusive tasks only after every other task has finished, one at a time', async () => {
    const events = []
    const delays = { typecheck: 30, ratchet: 5, relay: 5, push: 5 }
    const tasks = [
      { name: 'relay', exclusive: true },
      { name: 'typecheck' },
      { name: 'push', exclusive: true },
      { name: 'ratchet' }
    ]
    await runScheduled(tasks, 3, async (task) => {
      events.push(`start ${task.name}`)
      await new Promise((resolve) => setTimeout(resolve, delays[task.name]))
      events.push(`end ${task.name}`)
      return { task, ok: true }
    })
    expect(events.slice(-4)).toEqual(['start relay', 'end relay', 'start push', 'end push'])
    expect(events.indexOf('start relay')).toBeGreaterThan(events.indexOf('end typecheck'))
  })
})
