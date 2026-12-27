import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { promisify } from 'node:util'

import { Cli } from 'clipanion'
import { createTempDir } from '@noahnu/internal-test-utils'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { DependencyCheckerCommand } from './command.mjs'

const execFileAsync = promisify(execFile)

function capture(): { stream: Writable; text: () => string } {
  let data = ''
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      data += String(chunk)
      callback()
    },
  })
  return { stream, text: () => data }
}

async function runChecker(args: string[]): Promise<{
  exitCode: number
  stdout: string
  stderr: string
}> {
  const stdout = capture()
  const stderr = capture()
  const cli = new Cli()
  cli.register(DependencyCheckerCommand)
  const previous = process.cwd()
  try {
    const exitCode = await cli.run(args, { stdout: stdout.stream, stderr: stderr.stream })
    return { exitCode, stdout: stdout.text(), stderr: stderr.text() }
  } finally {
    process.chdir(previous)
  }
}

async function writeJson(filename: string, value: unknown): Promise<void> {
  await fs.promises.mkdir(path.dirname(filename), { recursive: true })
  await fs.promises.writeFile(filename, `${JSON.stringify(value, null, 2)}\n`)
}

// Corepack reads the closest package.json. A fixture without packageManager
// makes `yarn` resolve to Yarn 1, and the Yarn 4 API then rejects that lockfile.
async function repoPackageManager(): Promise<string> {
  const repoRoot = process.env.PROJECT_CWD ?? process.cwd()
  const manifest = JSON.parse(
    await fs.promises.readFile(path.join(repoRoot, 'package.json'), 'utf8'),
  ) as { packageManager?: string }
  if (!manifest.packageManager) {
    throw new Error(`No packageManager field in ${repoRoot}/package.json`)
  }
  return manifest.packageManager
}

describe('yarn-dependency-checker', () => {
  let root = ''
  let appDir = ''
  let dispose: () => Promise<void> = async () => {}

  beforeAll(async () => {
    const context = await createTempDir()
    root = context.dir
    dispose = async () => {
      await context[Symbol.asyncDispose]()
    }
    appDir = path.join(root, 'packages', 'app')

    await fs.promises.writeFile(path.join(root, '.yarnrc.yml'), 'nodeLinker: node-modules\n')
    await writeJson(path.join(root, 'package.json'), {
      name: 'fixture-root',
      private: true,
      packageManager: await repoPackageManager(),
      workspaces: ['packages/*'],
    })
    await writeJson(path.join(appDir, 'package.json'), {
      name: '@fixture/app',
      dependencies: { debug: '^4.4.3', semver: '^7.6.0' },
    })
    await fs.promises.mkdir(path.join(appDir, 'src'), { recursive: true })
    await fs.promises.writeFile(path.join(appDir, 'src', 'index.ts'), 'import "debug"\n')
    await fs.promises.writeFile(path.join(root, 'index.ts'), 'import "debug"\n')

    await execFileAsync('yarn', ['install'], {
      cwd: root,
      env: { ...process.env, YARN_ENABLE_IMMUTABLE_INSTALLS: 'false' },
    })
  }, 60_000)

  afterAll(async () => {
    await dispose()
  })

  async function writeApp({
    dependencies,
    devDependencies,
    peerDependencies,
    source,
    test,
  }: {
    dependencies?: Record<string, string>
    devDependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    source?: string
    test?: string
  }): Promise<void> {
    await writeJson(path.join(appDir, 'package.json'), {
      name: '@fixture/app',
      dependencies,
      devDependencies,
      peerDependencies,
    })
    const sourceFile = path.join(appDir, 'src', 'index.ts')
    const testFile = path.join(appDir, 'src', 'index.test.ts')
    if (source === undefined) {
      await fs.promises.rm(sourceFile, { force: true })
    } else {
      await fs.promises.writeFile(sourceFile, source)
    }
    if (test === undefined) {
      await fs.promises.rm(testFile, { force: true })
    } else {
      await fs.promises.writeFile(testFile, test)
    }
  }

  it('reports a package imported from source that is only declared as a dev dependency', async () => {
    await writeApp({
      devDependencies: { debug: '^4.4.3' },
      source: 'import "debug"\n',
    })

    const result = await runChecker(['--cwd', appDir])

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain('Missing dependencies: debug')
  })

  it('accepts type-only imports as dev dependencies only when requested', async () => {
    await writeApp({
      devDependencies: { debug: '^4.4.3', semver: '^7.6.0' },
      source: 'import type { Debug } from "debug"\nimport { type SemVer } from "semver"\n',
    })

    const result = await runChecker(['--cwd', appDir])
    expect(result.stdout).toContain('Missing dependencies: debug, semver')
    expect((await runChecker(['--cwd', appDir, '--type-imports-as-dev'])).exitCode).toBe(0)
  })

  it('keeps accepting declared peers used by type-only and runtime imports', async () => {
    await writeApp({
      peerDependencies: { debug: '^4.4.3' },
      source: 'import "debug"\nimport type { Debug } from "debug"\n',
    })

    expect((await runChecker(['--cwd', appDir, '--type-imports-as-dev'])).exitCode).toBe(0)
  })

  it('reports undeclared type imports as missing dev dependencies via config', async () => {
    await writeApp({ source: 'import type { Debug } from "debug"\n' })
    const config = path.join(root, 'types.yaml')
    await fs.promises.writeFile(config, 'typeImportsAsDev: true\n')

    const result = await runChecker(['--cwd', appDir, '--config', config])
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain('Missing dev dependencies: debug')
  })

  it('still requires runtime dependencies for mixed and side-effect imports', async () => {
    await writeApp({
      devDependencies: { debug: '^4.4.3', semver: '^7.6.0' },
      source:
        'import "debug"\nimport type { Debug } from "debug"\nimport { type SemVer, valid } from "semver"\n',
    })

    const result = await runChecker(['--cwd', appDir, '--type-imports-as-dev'])
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain('Missing dependencies: debug, semver')
  })

  it('reports a package imported only from tests when it is not declared', async () => {
    await writeApp({
      dependencies: { debug: '^4.4.3' },
      test: 'import "semver"\n',
    })

    const result = await runChecker(['--cwd', appDir])

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain('Missing dev dependencies: semver')
  })

  it('accepts a package imported from source and declared as a dependency', async () => {
    await writeApp({
      dependencies: { debug: '^4.4.3' },
      source: 'import "debug"\n',
    })

    const result = await runChecker(['--cwd', appDir])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toContain('Missing')
  })

  it('ignores packages matched by --ignore-packages', async () => {
    await writeApp({
      source: 'import "debug"\n',
    })

    const result = await runChecker(['--cwd', appDir, '--ignore-packages', 'debug'])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toContain('Missing dependencies: debug')
  })

  it('reads ignore rules from a yaml config file', async () => {
    await writeApp({
      source: 'import "debug"\n',
    })
    const config = path.join(root, 'checker.yaml')
    await fs.promises.writeFile(config, 'ignorePackages:\n  - debug\n')

    const result = await runChecker(['--cwd', appDir, '--config', config])

    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toContain('Missing dependencies: debug')
  })

  it('skips the top-level workspace unless asked to include it', async () => {
    await writeApp({
      dependencies: { debug: '^4.4.3' },
      source: 'import "debug"\n',
    })

    const skipped = await runChecker(['--cwd', root])
    expect(skipped.exitCode).toBe(0)
    expect(skipped.stdout).not.toContain('Missing dependencies: debug')

    const included = await runChecker(['--cwd', root, '--include-top-level-workspace'])
    expect(included.exitCode).not.toBe(0)
    expect(included.stdout).toContain('Missing dependencies: debug')
  })
})
