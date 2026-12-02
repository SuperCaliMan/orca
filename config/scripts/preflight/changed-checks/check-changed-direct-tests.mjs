import path from 'node:path'

// Why: `vitest related` follows the whole import graph; a leaf module under src/main reaches
// ~1,800 test files through app entry points. CI runs the full suite, so locally only tests that
// name a changed module are worth their CPU.
const UNIT_TEST_FILE = /\.test\.[cm]?[jt]sx?$/
const SCRIPT_EXTENSION = /\.[cm]?[jt]sx?$/
const SPECIFIER =
  /(?:from|import|require|mock|importActual|importOriginal|doMock)\s*\(?\s*['"]([^'"\n]+)['"]/g
// [test path prefix, alias, target]; first match wins. Mobile's come from mobile/vitest.config.ts
// and mobile/tsconfig.json, where `@/` is mobile/src rather than the renderer.
// Scope: relative and aliased specifiers only. Bare package names (`@orca-cloud/*`,
// `@orca/process-host`) name a package entry, not a changed module, so tests reaching a change
// through one are left to CI's full suites, as transitive importers already are.
const ALIASES = [
  ['mobile/', '@orca/test-host/', 'src/'],
  ['mobile/', '@orca/test-mobile/', 'mobile/src/'],
  ['mobile/', '@/', 'mobile/src/'],
  ['', '@renderer/', 'src/renderer/src/'],
  ['', '@/', 'src/renderer/src/']
]

function moduleKey(file) {
  const withoutExtension = SCRIPT_EXTENSION.test(file) ? file.replace(SCRIPT_EXTENSION, '') : file
  return withoutExtension.replace(/\/index$/, '')
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// One `git grep` pattern for specifiers ending in a changed module's name (`dir` or `dir/index`).
export function importerPattern(files) {
  const names = new Set()
  for (const file of files) {
    names.add(escapeRegExp(path.posix.basename(moduleKey(file))))
    names.add(escapeRegExp(path.posix.basename(file).replace(SCRIPT_EXTENSION, '')))
  }
  return `['"/](${[...names].join('|')})(\\.[cm]?[jt]sx?)?['"]`
}

// Any mention of a changed file's name; a `package.json` match is then checked by testScriptEntries.
export function wrapperPattern(files) {
  return `(${files.map((file) => escapeRegExp(path.posix.basename(file))).join('|')})`
}

function resolveSpecifier(testFile, specifier) {
  if (specifier.startsWith('.')) {
    return moduleKey(path.posix.normalize(path.posix.join(path.posix.dirname(testFile), specifier)))
  }
  for (const [scope, alias, target] of ALIASES) {
    if (testFile.startsWith(scope) && specifier.startsWith(alias)) {
      return moduleKey(target + specifier.slice(alias.length))
    }
  }
  return null
}

/** Test files whose own imports or mocks name one of `changed` (one hop, no transitive fan-out). */
export function selectImportingTests(changed, candidates) {
  const keys = new Set(changed.map(moduleKey))
  const selected = []
  for (const [testFile, source] of candidates) {
    for (const match of source.matchAll(SPECIFIER)) {
      const resolved = resolveSpecifier(testFile, match[1])
      if (resolved && keys.has(resolved)) {
        selected.push(testFile)
        break
      }
    }
  }
  return selected
}

// Script files a package's `test` script runs (`node ../../dev/scripts/run-x.mjs`), repo-relative.
const SCRIPT_ARGUMENT = /(?<=^|\s)[\w.@/-]+\.[cm]?[jt]s(?=\s|$)/g

export function testScriptEntries(packageDir, script) {
  return [...script.matchAll(SCRIPT_ARGUMENT)].map(([entry]) =>
    path.posix.normalize(path.posix.join(packageDir, entry))
  )
}

export function isUnitTestFile(file) {
  return UNIT_TEST_FILE.test(file)
}

/**
 * Splits explicit test files between the root Vitest config and the sub-project runners.
 * Why: the root config collects only `rootInclude`; any other path given to it is a filter miss
 * that `--passWithNoTests` turns into a silent pass. A file goes to the runner whose globs collect
 * it (TEST_RUNNERS in check-test-file-runners.mjs), never to whichever package merely encloses it.
 */
export function routeTestFiles(files, { rootInclude, runners = [] }) {
  const rootFiles = []
  const projects = new Map()
  const unowned = []
  for (const file of files) {
    if (rootInclude.some((glob) => path.posix.matchesGlob(file, glob))) {
      rootFiles.push(file)
      continue
    }
    const runner = runners.find((candidate) => candidate.collects(file))
    if (!runner) {
      unowned.push(file)
      continue
    }
    const relative = path.posix.relative(runner.packageDir, file)
    projects.set(runner.packageDir, [...(projects.get(runner.packageDir) ?? []), relative])
  }
  return {
    rootFiles,
    projects: [...projects].map(([dir, projectFiles]) => ({ dir, files: projectFiles })),
    unowned
  }
}
