// Pre-handoff gate: runs the checks a change's paths need, in parallel, printing failures in full.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  collectChangedFiles,
  computePassHash,
  readPassHash,
  writePassHash
} from './check-changed-pass-cache.mjs'
import {
  importerPattern,
  isUnitTestFile,
  routeTestFiles,
  selectImportingTests,
  testScriptEntries,
  wrapperPattern
} from './check-changed-direct-tests.mjs'
import { planChangedChecks } from './check-changed-selection.mjs'
import { resolveOxcCliInvocation } from '../../tool-invocation/oxc-cli-invocation.mjs'
import { resolvePnpmCliInvocation } from '../../tool-invocation/pnpm-cli-invocation.mjs'
import {
  excerptOutput,
  formatTaskFailure,
  runScheduled,
  runTask,
  seconds
} from './check-changed-task-runner.mjs'

const HEARTBEAT_MS = 60_000
const DEFAULT_STEP_TIMEOUT_MINUTES = 30
// Windows caps a command line near 32K characters; past this, lint the whole tree instead.
const MAX_PATH_ARGUMENT_CHARS = 24_000
// Sub-project files pass through cmd.exe on Windows (pnpm's shim and its script shell), which caps a
// line at 8,191 characters; the rest leaves room for the script text, pnpm flags and report path.
const MAX_SHELL_PATH_ARGUMENT_CHARS = 6_000
// Concurrent agents each run this gate; automatic Vitest sizing per run overloaded shared hosts.
const DEFAULT_VITEST_MAX_WORKERS = '2'
const LINTABLE = /\.[cm]?[jt]sx?$/
const ANTI_SLOP_ROOTS = ['src/', 'config/', 'tests/', 'mobile/']

function parseArgs(argv) {
  const options = {
    force: false,
    related: false,
    base: null,
    maxWorkers: null,
    stepTimeoutMs: DEFAULT_STEP_TIMEOUT_MINUTES * 60_000
  }
  for (const argument of argv) {
    if (argument === '--') {
      continue
    } else if (argument === '--force') {
      options.force = true
    } else if (argument === '--related') {
      options.related = true
    } else if (argument.startsWith('--base=')) {
      options.base = argument.slice('--base='.length)
    } else if (/^--max-?workers=\d+$/i.test(argument)) {
      options.maxWorkers = argument.split('=')[1]
    } else if (/^--timeout=\d+$/.test(argument)) {
      options.stepTimeoutMs = Number(argument.split('=')[1]) * 60_000
    } else {
      throw new Error(
        `Unknown option ${argument}. Use --force, --related, --base=<ref>, --maxWorkers=<n>, --timeout=<minutes>.`
      )
    }
  }
  return options
}

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}

function gitShow(root, spec) {
  const result = spawnSync('git', ['show', spec], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  return result.status === 0 ? result.stdout : null
}

function resolveMergeBase(root, requested) {
  for (const candidate of [requested, process.env.ORCA_CODE_QUALITY_BASE, 'origin/main', 'main']) {
    if (!candidate) {
      continue
    }
    const verified = spawnSync(
      'git',
      ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`],
      {
        cwd: root,
        stdio: 'ignore'
      }
    )
    if (verified.status === 0) {
      return { ref: candidate, mergeBase: git(root, ['merge-base', candidate, 'HEAD']) }
    }
  }
  throw new Error('No base: fetch origin/main or pass --base=<ref>.')
}

// Quoted and space-separated, as Windows command lines carry them.
export function commandLineLength(files) {
  return files.reduce((total, file) => total + file.length + 3, 0)
}

function fitsCommandLine(files) {
  return commandLineLength(files) <= MAX_PATH_ARGUMENT_CHARS
}

function chunkForCommandLine(files, limit = MAX_PATH_ARGUMENT_CHARS) {
  const chunks = [[]]
  let length = 0
  for (const file of files) {
    const added = commandLineLength([file])
    if (length + added > limit && chunks.at(-1).length > 0) {
      chunks.push([])
      length = 0
    }
    chunks.at(-1).push(file)
    length += added
  }
  return chunks
}

// Changed tests plus tests that import a changed module; transitive fan-out stays with CI.
// `wrapped`: sub-projects whose `test` script runs a changed file (a test wrapper, like relay's
// run-relay-tests.mjs), which no test imports; one grep walks the index for both.
// `tests` is null when git grep fails; `excludeGlobs` narrows the scan (--related skips root tests).
function selectDirectTests(root, related, excludeGlobs = []) {
  const direct = new Set(related.filter(isUnitTestFile))
  const sources = related.filter((file) => !isUnitTestFile(file))
  if (sources.length === 0) {
    return { tests: [...direct], wrapped: [], error: null }
  }
  const grep = spawnSync(
    'git',
    [
      'grep',
      '-l',
      '-z',
      '-E',
      '-e',
      importerPattern(sources),
      '-e',
      wrapperPattern(sources),
      '--',
      '*.test.ts',
      '*.test.tsx',
      '*.test.mts',
      '*.test.cts',
      '*.test.js',
      '*.test.mjs',
      '*.test.cjs',
      '*.test.jsx',
      '*/package.json',
      ...excludeGlobs.map((glob) => `:(glob,exclude)${glob}`)
    ],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }
  )
  // Why: status 1 means no match; anything else is a grep failure, so fall back to the import graph.
  if (grep.status !== 0 && grep.status !== 1) {
    return {
      tests: null,
      wrapped: [],
      error: (grep.stderr || grep.error?.message || `git grep exited ${grep.status}`).trim()
    }
  }
  const matches = (grep.stdout ?? '').split('\0').filter(Boolean)
  const isManifest = (file) => path.posix.basename(file) === 'package.json'
  const candidates = matches
    .filter((file) => !isManifest(file))
    .map((file) => [file, readFileSync(path.join(root, file), 'utf8')])
  for (const file of selectImportingTests(sources, candidates)) {
    direct.add(file)
  }
  const wrapped = matches
    .filter(isManifest)
    .map((manifest) => path.posix.dirname(manifest))
    .filter((dir) => {
      const { scripts = {} } = JSON.parse(
        readFileSync(path.join(root, dir, 'package.json'), 'utf8')
      )
      return testScriptEntries(dir, scripts.test ?? '').some((entry) => sources.includes(entry))
    })
  return { tests: [...direct], wrapped, error: null }
}

// Why: a test lifecycle that builds (a pre/post hook, or `pnpm build && vitest run` inline) rewrites
// outputs in place; cloud packages clean their dist first, and other sub-projects' tests read those
// outputs. Such a sub-project runs alone after the parallel checks; an unreadable manifest counts.
function buildsDuringTests(root, packageDir) {
  try {
    const { scripts = {} } = JSON.parse(
      readFileSync(path.join(root, packageDir, 'package.json'), 'utf8')
    )
    return Boolean(scripts.pretest || scripts.posttest || /\bbuild\b/.test(scripts.test ?? ''))
  } catch {
    return true
  }
}

// Lazy imports: vitest/config, and the TypeScript-backed runner inventory only for tests outside
// the root config, load only when tests are planned.
export async function planUnitTestRuns(root, plan, transitive) {
  const related = plan.unitTests.related.filter((file) => existsSync(path.join(root, file)))
  const colocated = plan.unitTests.colocated.filter((file) => existsSync(path.join(root, file)))
  if (related.length + colocated.length === 0) {
    return null
  }
  const { UNIT_INCLUDE } =
    await import('../../ci/unit-selection/dependency-graph/ci-unit-files.mjs')
  // --related leaves root tests to Vitest's graph, which never reaches sub-project tests.
  const selection = selectDirectTests(root, related, transitive ? UNIT_INCLUDE : [])
  const useRelated = (transitive || selection.tests === null) && related.length > 0
  const candidates = [
    ...new Set([...(selection.tests ?? related.filter(isUnitTestFile)), ...colocated])
  ].sort()
  let routed = routeTestFiles(candidates, { rootInclude: UNIT_INCLUDE })
  let runnerDirs = []
  if (routed.unowned.length > 0 || selection.wrapped.length > 0) {
    const { TEST_RUNNERS, collects } =
      await import('../../ci/unit-selection/check-test-file-runners.mjs')
    const runners = TEST_RUNNERS.filter((runner) => runner.packageDir).map((runner) => ({
      packageDir: runner.packageDir,
      collects: (file) => collects(runner, file)
    }))
    routed = routeTestFiles(candidates, { rootInclude: UNIT_INCLUDE, runners })
    runnerDirs = runners.map((runner) => runner.packageDir)
  }
  const failures = []
  if (selection.error !== null) {
    failures.push(
      `git grep failed, so no test outside the root config that imports or wraps a changed file was selected:\n${selection.error}`
    )
  }
  const unrunnable = selection.wrapped.filter((dir) => !runnerDirs.includes(dir))
  if (unrunnable.length > 0) {
    failures.push(
      [
        'check:changed cannot run these packages whose test script runs a changed file: no TEST_RUNNERS row has their packageDir, so their tests did not run:',
        ...unrunnable
      ].join('\n')
    )
  }
  // An empty file list runs the sub-project's whole suite.
  const projects = [
    ...routed.projects.filter((project) => !selection.wrapped.includes(project.dir)),
    ...selection.wrapped
      .filter((dir) => runnerDirs.includes(dir))
      .map((dir) => ({ dir, files: [] }))
  ]
  if (routed.unowned.length > 0) {
    failures.push(
      [
        'check:changed cannot run these selected tests: no TEST_RUNNERS row with a packageDir (config/scripts/ci/unit-selection/check-test-file-runners.mjs) collects them, so they did not run:',
        ...routed.unowned
      ].join('\n')
    )
  }
  return {
    related,
    useRelated,
    rootFiles: useRelated
      ? routed.rootFiles.filter((file) => colocated.includes(file))
      : routed.rootFiles,
    projects: projects.map((project) => ({
      ...project,
      exclusive: buildsDuringTests(root, project.dir)
    })),
    failures
  }
}

// Why before importing @orca/process-host: its dist is what this builds, and a cache hit skips both.
function buildWorkspacePackages(root, env) {
  const pnpm = resolvePnpmCliInvocation()
  const result = spawnSync(pnpm.command, [...pnpm.prefixArgs, 'run', 'build:packages'], {
    cwd: root,
    env,
    encoding: 'utf8',
    shell: pnpm.shell,
    windowsHide: true
  })
  if (result.status !== 0) {
    console.error(
      excerptOutput(`${result.stdout ?? ''}${result.stderr ?? result.error?.message ?? ''}`)
    )
    throw new Error('pnpm run build:packages failed.')
  }
}

export function buildTasks(root, plan, { files, mergeBase, maxWorkers, bun, unitRuns }) {
  const node = process.execPath
  const oxlint = resolveOxcCliInvocation('oxlint', 'oxlint', root)
  const oxfmt = resolveOxcCliInvocation('oxfmt', 'oxfmt', root)
  const existing = files.filter((file) => existsSync(path.join(root, file)))
  const step = (program, args, label) => ({ program, args, label })
  const tasks = []

  if (plan.typecheckProjects.length > 0) {
    tasks.push({
      name: `typecheck (${plan.typecheckProjects.map((config) => path.basename(config, '.json')).join(', ')})`,
      steps: [
        step(node, [
          'config/scripts/typecheck/project-execution/run-typecheck-projects-in-parallel.mjs',
          ...plan.typecheckProjects.map((config) => `--project=${config}`),
          // A worker cap means a shared host; 4 checkers cut typecheck CPU by about a third.
          ...(maxWorkers ? [`--checkers=${Math.max(2, Number(maxWorkers) * 2)}`] : [])
        ])
      ]
    })
  }
  if (unitRuns) {
    const workers = `--maxWorkers=${maxWorkers ?? DEFAULT_VITEST_MAX_WORKERS}`
    const { related, useRelated, rootFiles, projects, failures } = unitRuns
    // Independent: one root Vitest run failing says nothing about the next one.
    const vitest = (selection, label) => ({
      ...step(
        node,
        [
          'config/scripts/test-runtime/execution-policy/run-vitest.mjs',
          ...selection,
          '--config',
          'config/vitest.config.ts',
          '--passWithNoTests',
          workers
        ],
        label
      ),
      independent: true
    })
    // Native runtime gates every root Vitest run in its group; separate groups always run, so a
    // root failure cannot hide sub-project results.
    const rootGroup =
      useRelated || rootFiles.length > 0
        ? [
            step(
              node,
              [
                'config/scripts/native-build/node-addons/ensure-native-runtime.mjs',
                '--runtime=node'
              ],
              'native runtime'
            ),
            ...(useRelated
              ? [
                  vitest(
                    fitsCommandLine(related)
                      ? ['related', '--run', ...related]
                      : ['run', `--changed=${mergeBase}`],
                    'root vitest (related)'
                  )
                ]
              : []),
            ...chunkForCommandLine(rootFiles)
              .filter((chunk) => chunk.length > 0)
              .map((chunk) => vitest(['run', ...chunk], 'root vitest'))
          ]
        : []
    const projectGroups = (selected) =>
      selected.flatMap((project) =>
        chunkForCommandLine(project.files, MAX_SHELL_PATH_ARGUMENT_CHARS).map((chunk) => [
          step(
            node,
            [
              'config/scripts/preflight/changed-checks/run-sub-project-tests.mjs',
              project.dir,
              workers,
              ...chunk
            ],
            `${project.dir} tests`
          )
        ])
      )
    const shared = projects.filter((project) => !project.exclusive)
    const exclusive = projects.filter((project) => project.exclusive)
    const groups = [
      ...(rootGroup.length > 0 ? [rootGroup] : []),
      ...projectGroups(shared),
      ...failures.map((failure) => [{ failure, label: 'test selection' }])
    ]
    // Vitest runs never overlap: these are steps of one task, and exclusive tasks start only after
    // every other task has finished, so the worker cap bounds them all.
    if (groups.length > 0) {
      tasks.push({
        name: [
          useRelated ? 'unit tests (related)' : 'unit tests',
          ...shared.map((project) => project.dir)
        ].join(' + '),
        groups
      })
    }
    if (exclusive.length > 0) {
      tasks.push({
        name: `${exclusive.map((project) => project.dir).join(' + ')} tests`,
        groups: projectGroups(exclusive),
        exclusive: true
      })
    }
  }
  if (plan.staticAnalysis) {
    tasks.push({
      name: 'changed-code quality',
      steps: [
        step(node, [
          'config/scripts/preflight/changed-checks/check-changed-code-quality.mjs',
          mergeBase
        ])
      ]
    })
    if (existing.length > 0) {
      tasks.push({
        name: 'format',
        steps: [
          step(oxfmt.command, [
            ...oxfmt.prefixArgs,
            '--check',
            '--no-error-on-unmatched-pattern',
            ...(fitsCommandLine(existing) ? existing : ['.'])
          ])
        ]
      })
    }
    const lintable = existing.filter((file) => LINTABLE.test(file))
    if (lintable.length > 0) {
      const wholeTree = !fitsCommandLine(lintable)
      const antiSlop = lintable.filter((file) =>
        ANTI_SLOP_ROOTS.some((root) => file.startsWith(root))
      )
      tasks.push({
        name: 'oxlint',
        steps: [
          step(oxlint.command, [
            ...oxlint.prefixArgs,
            '--quiet',
            '--no-error-on-unmatched-pattern',
            ...(wholeTree ? [] : lintable)
          ]),
          ...(antiSlop.length > 0
            ? [
                step(node, [
                  'config/scripts/static-analysis/oxlint-contracts/sync-anti-slop-plugin.mjs'
                ]),
                step(bun(), [
                  '--smol',
                  ...oxlint.prefixArgs,
                  '--config',
                  'config/oxlint-anti-slop.json',
                  '--deny-warnings',
                  ...(wholeTree ? ANTI_SLOP_ROOTS : antiSlop)
                ])
              ]
            : [])
        ]
      })
    }
  }
  for (const check of plan.checks) {
    tasks.push({
      name: check.name,
      steps: [
        check.oxlint
          ? step(oxlint.command, [...oxlint.prefixArgs, ...check.oxlint])
          : step(check.runtime === 'bun' ? bun() : node, check.args)
      ]
    })
  }
  return tasks
}

export async function main(root, argv) {
  const startedAt = performance.now()
  const options = parseArgs(argv)
  const { ref, mergeBase } = resolveMergeBase(root, options.base)
  const files = collectChangedFiles(root, mergeBase)
  if (files.length === 0) {
    console.log(`check:changed: no changes against ${ref}.`)
    return 0
  }
  const hash = computePassHash(root, mergeBase)
  if (!options.force && !options.related && readPassHash(root) === hash) {
    console.log('Nothing changed since last passing run.')
    return 0
  }

  const plan = planChangedChecks(files, {
    scriptsDir: path.join(root, 'config', 'scripts'),
    listDirectory: (directory) => {
      try {
        return readdirSync(path.join(root, directory))
      } catch {
        return []
      }
    },
    // Working-tree and merge-base text; null where the file is absent on that side.
    readVersions: (file) => [
      existsSync(path.join(root, file)) && statSync(path.join(root, file)).isFile()
        ? readFileSync(path.join(root, file), 'utf8')
        : null,
      gitShow(root, `${mergeBase}:${file}`)
    ]
  })
  const env = {
    ...process.env,
    ORCA_BACKGROUND_LAUNCH: '1',
    // Why: spawned gates that read the base themselves (flaky-test ratchet) must use --base too.
    ORCA_CODE_QUALITY_BASE: mergeBase,
    ...(process.stdout.isTTY ? { FORCE_COLOR: '1' } : {})
  }
  if (process.stdout.isTTY) {
    delete env.NO_COLOR
  }
  if (
    plan.typecheckProjects.length > 0 ||
    plan.unitTests.related.length + plan.unitTests.colocated.length > 0
  ) {
    buildWorkspacePackages(root, env)
  }
  const { runProcess, runProcessSync } = await import('@orca/process-host')
  const { resolvePinnedBunExecutable } =
    await import('../../tool-invocation/pinned-bun-executable.mjs')
  const bun = () => resolvePinnedBunExecutable(root, runProcessSync) ?? 'bun'
  const tasks = buildTasks(root, plan, {
    files,
    mergeBase,
    maxWorkers: options.maxWorkers,
    bun,
    unitRuns: await planUnitTestRuns(root, plan, options.related)
  })
  console.log(
    `check:changed: ${files.length} changed file(s) since ${ref} (${mergeBase.slice(0, 10)}); running ${tasks.length} check(s).`
  )

  // Typecheck and tests lead the queue: they take longest, so the short checks fill in around them.
  const concurrency = Math.max(3, Math.floor(availableParallelism() / 3))
  const running = new Map()
  // Why: output is buffered until a task ends, so long test runs would otherwise look hung.
  const heartbeat = setInterval(() => {
    const active = [...running].map(([name, taskStartedAt]) => `${name} ${seconds(taskStartedAt)}`)
    console.log(`… ${seconds(startedAt)} elapsed; running: ${active.join(', ')}`)
  }, HEARTBEAT_MS)
  heartbeat.unref()
  const results = await runScheduled(tasks, concurrency, async (task) => {
    running.set(task.name, performance.now())
    const result = await runTask(task, {
      root,
      env,
      runProcess,
      stepTimeoutMs: options.stepTimeoutMs
    })
    running.delete(task.name)
    if (result.ok) {
      console.log(`✓ ${task.name} (${result.elapsed})`)
    } else {
      console.error(`\n✗ ${task.name} (${result.elapsed})\n${formatTaskFailure(result)}`)
    }
    return result
  }).finally(() => clearInterval(heartbeat))
  const failed = results.filter((result) => !result.ok)
  if (failed.length > 0) {
    console.error(
      `\n✗ ${failed.length} of ${results.length} check(s) failed in ${seconds(startedAt)}: ${failed.map((result) => result.task.name).join(', ')}`
    )
    return 1
  }
  writePassHash(root, hash)
  console.log(`✓ ${results.length} check(s) passed in ${seconds(startedAt)}.`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
    process.exitCode = await main(root, process.argv.slice(2))
  } catch (error) {
    console.error(`check:changed: ${error.message ?? error}`)
    process.exitCode = 1
  }
}
