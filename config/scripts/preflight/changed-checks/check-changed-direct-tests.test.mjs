import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UNIT_INCLUDE } from '../../ci/unit-selection/dependency-graph/ci-unit-files.mjs'
import { TEST_RUNNERS, collects } from '../../ci/unit-selection/check-test-file-runners.mjs'
import { routeTestFiles, selectImportingTests } from './check-changed-direct-tests.mjs'
import { planUnitTestRuns } from './check-changed.mjs'
import { findUnrunFiles } from './run-sub-project-tests.mjs'

const repoRoot = path.resolve(import.meta.dirname, '../../../..')

const runners = TEST_RUNNERS.filter((runner) => runner.packageDir).map((runner) => ({
  packageDir: runner.packageDir,
  collects: (file) => collects(runner, file)
}))
const route = (files) => routeTestFiles(files, { rootInclude: UNIT_INCLUDE, runners })

describe('routeTestFiles', () => {
  it('never hands mobile tests to the root config, where --passWithNoTests drops them', () => {
    const routed = route([
      'mobile/src/agent-history/agent-history-resume-target.test.ts',
      'mobile/src/bots/MobileBotGroupItems.ask-refresh.test.tsx',
      'mobile/scripts/check-thing.test.ts',
      'src/shared/foo.test.ts'
    ])
    expect(routed.rootFiles).toEqual(['src/shared/foo.test.ts'])
    expect(routed.projects).toEqual([
      {
        dir: 'mobile',
        files: [
          'src/agent-history/agent-history-resume-target.test.ts',
          'src/bots/MobileBotGroupItems.ask-refresh.test.tsx',
          'scripts/check-thing.test.ts'
        ]
      }
    ])
    expect(routed.unowned).toEqual([])
  })

  it('routes cloud tests to the package whose runner collects them', () => {
    expect(
      route(['cloud/apps/relay/src/session.test.ts', 'cloud/apps/relay-edge/test/edge.test.ts'])
        .projects
    ).toEqual([
      { dir: 'cloud/apps/relay', files: ['src/session.test.ts'] },
      { dir: 'cloud/apps/relay-edge', files: ['test/edge.test.ts'] }
    ])
  })

  it('reports a test no runner collects instead of sending it to the enclosing package', () => {
    const routed = route([
      'mobile/src/collected.test.ts',
      'mobile/modules/orca-mobile-web-shell/src/nested.test.ts',
      'cloud/apps/relay-edge/src/outside-include.test.ts',
      'tests/e2e/helpers/z.test.ts'
    ])
    expect(routed.projects).toEqual([{ dir: 'mobile', files: ['src/collected.test.ts'] }])
    expect(routed.unowned).toEqual([
      'mobile/modules/orca-mobile-web-shell/src/nested.test.ts',
      'cloud/apps/relay-edge/src/outside-include.test.ts',
      'tests/e2e/helpers/z.test.ts'
    ])
  })

  it('keeps tests the root config collects on the root runner, even inside a package', () => {
    const routed = route([
      'src/packages/process-host/src/run-process.test.ts',
      'config/scripts/x/y.test.mjs',
      'tests/e2e/helpers/z.unit.test.ts'
    ])
    expect(routed.rootFiles).toHaveLength(3)
    expect(routed.projects).toEqual([])
  })
})

describe('TEST_RUNNERS packageDir rows', () => {
  it('name a package whose test script check:changed can run on files under it', () => {
    const rows = TEST_RUNNERS.filter((runner) => runner.packageDir)
    expect(rows.map((runner) => runner.packageDir)).toContain('mobile')
    for (const { packageDir, include } of rows) {
      const manifest = JSON.parse(
        readFileSync(path.join(repoRoot, packageDir, 'package.json'), 'utf8')
      )
      expect(manifest.scripts?.test, packageDir).toBeTruthy()
      for (const glob of include) {
        expect(glob.startsWith(`${packageDir}/`), glob).toBe(true)
      }
    }
  })
})

describe('planUnitTestRuns', () => {
  let scratch
  afterEach(() => rmSync(scratch, { recursive: true, force: true }))

  it('fails instead of silently skipping sub-project importers when git grep fails', async () => {
    // Not a git repository, so git grep cannot run.
    scratch = mkdtempSync(path.join(tmpdir(), 'check-changed-grep-'))
    mkdirSync(path.join(scratch, 'src'))
    writeFileSync(path.join(scratch, 'src/changed.ts'), '')
    const runs = await planUnitTestRuns(
      scratch,
      { unitTests: { related: ['src/changed.ts'], colocated: [] } },
      false
    )
    expect(runs.useRelated).toBe(true)
    expect(runs.failures).toHaveLength(1)
    expect(runs.failures[0]).toMatch(/^git grep failed/)
  })

  it('marks a sub-project whose tests build shared outputs, by hook or inline, as exclusive', async () => {
    const runs = await planUnitTestRuns(
      repoRoot,
      {
        unitTests: {
          related: [],
          colocated: [
            'cloud/apps/relay/src/authentication/stale-if-error-jwks.test.ts',
            'cloud/packages/postgres-schema/src/schema-lock-target.test.ts',
            'cloud/packages/relay-contract/src/contract.test.ts',
            'mobile/src/accounts/usage/usage-selectors.test.ts'
          ]
        }
      },
      false
    )
    expect(runs.projects.map(({ dir, exclusive }) => ({ dir, exclusive }))).toEqual([
      { dir: 'cloud/apps/relay', exclusive: true },
      { dir: 'cloud/packages/postgres-schema', exclusive: true },
      { dir: 'cloud/packages/relay-contract', exclusive: false },
      { dir: 'mobile', exclusive: false }
    ])
  })
})

describe('test wrapper selection', () => {
  it("runs relay's whole suite when its test wrapper changes, instead of selecting nothing", async () => {
    const runs = await planUnitTestRuns(
      repoRoot,
      { unitTests: { related: ['cloud/dev/scripts/run-relay-tests.mjs'], colocated: [] } },
      false
    )
    expect(runs.failures).toEqual([])
    expect(runs.rootFiles).toEqual([])
    expect(runs.projects).toEqual([{ dir: 'cloud/apps/relay', files: [], exclusive: true }])
  })
})

describe('selectImportingTests aliases', () => {
  it("resolves mobile's own aliases instead of the renderer's", () => {
    const candidates = [
      ['mobile/src/a.test.ts', "import { x } from '@/transport/codec'"],
      ['mobile/src/b.test.ts', "import { y } from '@orca/test-host/shared/wire'"],
      ['src/renderer/src/c.test.ts', "import { z } from '@/transport/codec'"]
    ]
    expect(
      selectImportingTests(['mobile/src/transport/codec.ts', 'src/shared/wire.ts'], candidates)
    ).toEqual(['mobile/src/a.test.ts', 'mobile/src/b.test.ts'])
  })
})

describe('findUnrunFiles', () => {
  let directory
  afterEach(() => rmSync(directory, { recursive: true, force: true }))

  it('flags a selected file the config skipped while another selected file ran', () => {
    directory = mkdtempSync(path.join(tmpdir(), 'check-changed-unrun-'))
    for (const name of ['ran.test.ts', 'skipped.test.ts']) {
      writeFileSync(path.join(directory, name), '')
    }
    const report = { testResults: [{ name: path.join(directory, 'ran.test.ts') }] }
    expect(findUnrunFiles(directory, ['ran.test.ts', 'skipped.test.ts'], report)).toEqual([
      'skipped.test.ts'
    ])
  })

  it('counts a collected file whose suites are all skipped as run (skip policy)', () => {
    directory = mkdtempSync(path.join(tmpdir(), 'check-changed-unrun-'))
    writeFileSync(path.join(directory, 'all-skipped.test.ts'), '')
    const report = {
      testResults: [
        {
          name: path.join(directory, 'all-skipped.test.ts'),
          status: 'passed',
          assertionResults: [{ status: 'skipped' }]
        }
      ]
    }
    expect(findUnrunFiles(directory, ['all-skipped.test.ts'], report)).toEqual([])
  })
})
