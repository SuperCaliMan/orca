// check:changed step: run a sub-project's own `test` script on selected files, then prove each ran.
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

/** Selected files missing from Vitest's JSON report: the config filtered them out unrun. */
export function findUnrunFiles(packageDirectory, files, report) {
  const ran = new Set((report.testResults ?? []).map((entry) => canonical(entry.name)))
  return files.filter((file) => !ran.has(canonical(path.join(packageDirectory, file))))
}

function main([packageDir, maxWorkers, ...files]) {
  const root = process.cwd()
  const installRoot = installRootOf(root, packageDir)
  if (!hasOwnVitest(root, packageDir, installRoot)) {
    console.error(
      [
        `${packageDir} dependencies are not installed, so these selected tests did not run:`,
        ...files,
        `Install them with \`pnpm --dir ${installRoot} install --frozen-lockfile\` and rerun.`
      ].join('\n')
    )
    return 1
  }
  const scratch = mkdtempSync(path.join(tmpdir(), 'orca-check-changed-tests-'))
  const report = path.join(scratch, 'results.json')
  const pnpm = resolvePnpmCliInvocation()
  const quote = (argument) => (pnpm.shell && /\s/.test(argument) ? `"${argument}"` : argument)
  try {
    const result = spawnSync(
      pnpm.command,
      [
        ...pnpm.prefixArgs,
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
      ].map(quote),
      { cwd: root, stdio: 'inherit', shell: pnpm.shell, windowsHide: true }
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
    const unrun = findUnrunFiles(
      path.join(root, packageDir),
      files,
      JSON.parse(readFileSync(report, 'utf8'))
    )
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
  process.exitCode = main(process.argv.slice(2))
}
