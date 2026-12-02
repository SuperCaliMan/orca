import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { expect, it } from 'vitest'
import { processHostBuildCommand } from '../../../cloud/dev/scripts/build-process-host.mjs'

const repoRoot = path.resolve(import.meta.dirname, '../../..')
const dist = path.join(repoRoot, 'src/packages/process-host/dist')

function runNode({ args, cwd }) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8' })
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0)
}

function distSnapshot() {
  return readdirSync(dist, { encoding: 'utf8', recursive: true })
    .sort()
    .map((file) => `${file}:${statSync(path.join(dist, file)).mtimeMs}`)
}

// Other gates read and publish this dist under the root builder's lock; Cloud's relay pretest must
// go through that builder, never a bare tsc that rewrites every file outside the lock.
it("Cloud's process-host build leaves a current dist to the root builder", () => {
  runNode({
    args: [
      path.join(repoRoot, 'config/scripts/workspace-package-build/build-workspace-packages.mjs')
    ],
    cwd: repoRoot
  })
  const before = distSnapshot()
  runNode(processHostBuildCommand())
  expect(distSnapshot()).toEqual(before)
})
