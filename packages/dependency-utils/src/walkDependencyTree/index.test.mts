import path from 'node:path'

import { describe, expect, it, vi } from 'vitest'
import { createTempDir } from '@noahnu/internal-test-utils'

import { ImportDescriptorKind } from '../index.mjs'

import { type DependencyTreeItem, walkDependencyTree } from './index.mjs'

describe('walkDependencyTree', () => {
  it('detects dynamic imports', async () => {
    await using context = await createTempDir()

    const file = await context.writeFile('file.ts', ['import("fs")'].join('\n'))

    const imports = await Array.fromAsync(walkDependencyTree(file, { includeBuiltins: true }))
    expect(imports).toEqual(
      expect.arrayContaining([
        {
          kind: ImportDescriptorKind.DynamicImport,
          source: 'fs',
          dependency: 'node:fs',
        } satisfies DependencyTreeItem,
      ]),
    )
  })

  it('detects require statements', async () => {
    await using context = await createTempDir()

    const file = await context.writeFile('file.ts', ['require("node:fs")'].join('\n'))

    const imports = await Array.fromAsync(walkDependencyTree(file, { includeBuiltins: true }))
    expect(imports).toEqual(
      expect.arrayContaining([
        {
          kind: ImportDescriptorKind.Require,
          source: 'node:fs',
          dependency: 'node:fs',
        } satisfies DependencyTreeItem,
      ]),
    )
  })

  it('detects import statements', async () => {
    await using context = await createTempDir()

    await context.writeFile('relative.js', 'export default {}')
    const file = await context.writeFile('file.ts', ['import x from "./relative.js"'].join('\n'))

    const imports = await Array.fromAsync(walkDependencyTree(file, { includeBuiltins: true }))
    expect(imports).toEqual(
      expect.arrayContaining([
        {
          kind: ImportDescriptorKind.Import,
          source: './relative.js',
          dependency: expect.stringContaining('relative.js') as unknown as string,
        } satisfies DependencyTreeItem,
      ]),
    )
  })

  it('does not follow imports beyond the depth limit', async () => {
    await using context = await createTempDir()

    await context.writeFile('c.ts', 'export {}')
    await context.writeFile('b.ts', 'import "./c"')
    const entry = await context.writeFile('a.ts', 'import "./b"')

    const imports = await Array.fromAsync(walkDependencyTree(entry, { depth: 0 }))

    expect(imports.map((item) => path.basename(item.dependency))).toEqual(['b.ts'])
  })

  it('walks each file once when imports form a cycle', async () => {
    await using context = await createTempDir()

    await context.writeFile('b.ts', 'import "./a"')
    const entry = await context.writeFile('a.ts', 'import "./b"')

    const imports = await Array.fromAsync(walkDependencyTree(entry))

    expect(
      imports.map((item) => `${item.source}:${path.basename(item.dependency)}`).sort(),
    ).toEqual(['./a:a.ts', './b:b.ts'])
  })

  it('resolves an .mjs import to a sibling .mts file', async () => {
    await using context = await createTempDir()

    await context.writeFile('dep.mts', 'export {}')
    const entry = await context.writeFile('entry.ts', 'import "./dep.mjs"')

    const imports = await Array.fromAsync(walkDependencyTree(entry))

    expect(imports).toEqual([
      {
        kind: ImportDescriptorKind.Import,
        source: './dep.mjs',
        dependency: expect.stringContaining('dep.mts') as unknown as string,
      },
    ])
  })

  it('skips imports that match ignore patterns', async () => {
    await using context = await createTempDir()

    await context.writeFile('kept.ts', 'export {}')
    const entry = await context.writeFile('entry.ts', 'import "./kept"\nimport "debug"')

    const imports = await Array.fromAsync(walkDependencyTree(entry, { ignorePatterns: ['debug'] }))

    expect(imports.map((item) => item.source)).toEqual(['./kept'])
  })

  it('skips files it does not know how to parse', async () => {
    await using context = await createTempDir()

    const entry = await context.writeFile('notes.txt', 'import "./nope"')

    await expect(Array.fromAsync(walkDependencyTree(entry))).resolves.toEqual([])
  })

  it('omits an import when every resolver fails and failures are suppressed', async () => {
    await using context = await createTempDir()

    const entry = await context.writeFile('entry.ts', 'import "./missing"')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})

    const imports = await Array.fromAsync(
      walkDependencyTree(entry, {
        suppressResolverFailures: true,
        resolvers: [
          () => {
            throw new Error('resolver failed')
          },
        ],
      }),
    )

    expect(imports).toEqual([])
    expect(consoleError).not.toHaveBeenCalled()
  })
})
