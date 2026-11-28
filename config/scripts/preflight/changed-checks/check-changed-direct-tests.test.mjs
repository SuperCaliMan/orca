import { describe, expect, it } from 'vitest'
import { UNIT_INCLUDE } from '../../ci/unit-selection/dependency-graph/ci-unit-files.mjs'
import { routeTestFiles } from './check-changed-direct-tests.mjs'

const PACKAGE_DIRS = new Set(['mobile', 'cloud', 'cloud/apps/relay', 'src/packages/process-host'])
const route = (files) =>
  routeTestFiles(files, {
    rootInclude: UNIT_INCLUDE,
    isPackageDir: (dir) => PACKAGE_DIRS.has(dir)
  })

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

  it('runs cloud tests from their nearest package directory', () => {
    expect(route(['cloud/apps/relay/src/session.test.ts']).projects).toEqual([
      { dir: 'cloud/apps/relay', files: ['src/session.test.ts'] }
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

  it('reports a test no runner owns instead of dropping it', () => {
    expect(route(['tests/e2e/helpers/z.test.ts']).unowned).toEqual(['tests/e2e/helpers/z.test.ts'])
  })
})
