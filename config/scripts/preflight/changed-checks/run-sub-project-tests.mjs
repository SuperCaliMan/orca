// check:changed step: run a sub-project's own `test` script on selected files (none: the whole
// suite), then prove each ran.
// Why the script, not Vitest directly: cloud `pretest` hooks build the dist its tests import, and
// relay's wrapper gives each run its own scratch directories.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { resolvePnpmCliInvocation } from '../../tool-invocation/pnpm-cli-invocation.mjs'

export function installRootOf(root, packageDir) {
  for (let current = packageDir; current !== '.'; current = path.posix.dirname(current)) {
    if (existsSync(path.join(root, current, 'pnpm-lock.yaml'))) {
      return current
    }
  }
  return packageDir
}

// Only the sub-project's own install counts: resolving through the root's would hide a missing one.
export function hasOwnVitest(root, packageDir, installRoot) {
  for (let current = packageDir; ; current = path.posix.dirname(current)) {
    if (existsSync(path.join(root, current, 'node_modules', 'vitest', 'package.json'))) {
      return true
    }
    if (current === installRoot || current === '.') {
      return false
    }
  }
}

function canonical(file) {
  try {
    return realpathSync(file)
  } catch {
    return path.resolve(file)
  }
}

/**
 * Selected files missing from Vitest's JSON report: the config filtered them out unrun.
 * Skip policy: a report entry proves Vitest collected the file, not that any test executed. A file
 * whose suites are all `.skip`/`.todo` passes here, as it does on the root runner and in CI; skips
 * are the author's explicit choice, and this guard catches only files the config never collects.
 */
export function findUnrunFiles(packageDirectory, files, report) {
  const ran = new Set((report.testResults ?? []).map((entry) => canonical(entry.name)))
  return files.filter((file) => !ran.has(canonical(path.join(packageDirectory, file))))
}

// Why not shell:true: Node joins arguments unquoted for cmd.exe, so a path with `&`, `^`, `%` or
// parentheses would be reinterpreted. process-host's quoting is the vetted cmd-shim path; this
// Windows branch is not exercised by any test or CI run.
async function spawnPnpm(pnpm, args, options) {
  if (!pnpm.shell) {
    return spawnSync(pnpm.command, [...pnpm.prefixArgs, ...args], options)
  }
  const { buildWindowsCmdShimCommandLine } = await import('@orca/process-host/windows-command-line')
  return spawnSync(
    process.env.ComSpec || 'cmd.exe',
    [buildWindowsCmdShimCommandLine(pnpm.command, [...pnpm.prefixArgs, ...args])],
    { ...options, windowsVerbatimArguments: true }
  )
}

async function main([packageDir, maxWorkers, ...files]) {
  const root = process.cwd()
  const installRoot = installRootOf(root, packageDir)
  if (!hasOwnVitest(root, packageDir, installRoot)) {
    console.error(
      [
        `${packageDir} dependencies are not installed, so these selected tests did not run:`,
        ...(files.length > 0 ? files : ['(the whole suite)']),
        `Install them with \`pnpm --dir ${installRoot} install --frozen-lockfile\` and rerun.`
      ].join('\n')
    )
    return 1
  }
  const scratch = mkdtempSync(path.join(tmpdir(), 'orca-check-changed-tests-'))
  const report = path.join(scratch, 'results.json')
  try {
    const result = await spawnPnpm(
      resolvePnpmCliInvocation(),
      [
        // Explicit: the pretest hooks are the prerequisites this script exists to keep.
        '--config.enable-pre-post-scripts=true',
        '--dir',
        packageDir,
        'run',
        'test',
        ...files,
        maxWorkers,
        '--reporter=default',
        '--reporter=json',
        `--outputFile=${report}`
      ],
      { cwd: root, stdio: 'inherit', windowsHide: true }
    )
    if (result.error) {
      throw result.error
    }
    if (result.status !== 0) {
      return result.status ?? 1
    }
    if (!existsSync(report)) {
      console.error(
        `${packageDir} tests wrote no Vitest JSON report, so no selected file is proven.`
      )
      return 1
    }
    const results = JSON.parse(readFileSync(report, 'utf8'))
    // No files means the whole suite (its test wrapper changed), so it must have run something.
    if (files.length === 0 && (results.testResults ?? []).length === 0) {
      console.error(`${packageDir} tests ran no test file.`)
      return 1
    }
    const unrun = findUnrunFiles(path.join(root, packageDir), files, results)
    if (unrun.length > 0) {
      console.error(
        [`${packageDir}'s test config does not collect these selected tests:`, ...unrun].join('\n')
      )
      return 1
    }
    return 0
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2))
}
