// Builds @orca/process-host's dist for Cloud's relay pretest and typecheck.
// Why not plain tsc: other gates and builds in the same checkout read and publish that dist, and only
// the root builder holds its publication lock, so it is used whenever the root install provides it.
// A Cloud-only install has no root toolchain, hence no other dist writer, and compiles directly.
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

const cloudDir = resolve(import.meta.dirname, '../..')
const repoRoot = dirname(cloudDir)
const processHostDir = join(repoRoot, 'src/packages/process-host')
// What the root builder needs from process-host's own install (see its build-dist.mjs).
const ROOT_BUILD_PACKAGES = ['proper-lockfile', 'tsx/package.json', 'typescript/package.json']

function resolvesFrom(directory, specifier) {
  try {
    createRequire(join(directory, 'package.json')).resolve(specifier)
    return true
  } catch {
    return false
  }
}

function cloudCompiler() {
  const manifestPath = createRequire(join(cloudDir, 'package.json')).resolve(
    'typescript/package.json'
  )
  const { bin } = JSON.parse(readFileSync(manifestPath, 'utf8'))
  return join(dirname(manifestPath), typeof bin === 'string' ? bin : bin.tsc)
}

export function processHostBuildCommand() {
  if (ROOT_BUILD_PACKAGES.every((specifier) => resolvesFrom(processHostDir, specifier))) {
    return {
      args: [join(repoRoot, 'config/scripts/workspace-package-build/build-workspace-packages.mjs')],
      cwd: repoRoot
    }
  }
  return {
    args: [
      cloudCompiler(),
      '-p',
      join(processHostDir, 'tsconfig.json'),
      '--typeRoots',
      join(cloudDir, 'node_modules/@types')
    ],
    cwd: cloudDir
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename) {
  const { args, cwd } = processHostBuildCommand()
  const result = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' })
  if (result.error) {
    throw result.error
  }
  process.exitCode = result.status ?? 1
}
