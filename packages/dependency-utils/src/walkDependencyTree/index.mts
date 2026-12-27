import fs from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import path from 'node:path'

import { TSESTree, parse, simpleTraverse } from '@typescript-eslint/typescript-estree'
import createDebug from 'debug'
import micromatch from 'micromatch'

import {
  type ImportDescriptor,
  ImportDescriptorKind,
  ImportDescriptorSet,
} from '@noahnu/dependency-utils/structs'
import { type Resolver } from '@noahnu/dependency-utils/types'

import { resolveRealpath } from '../utils.mjs'

const debug = createDebug('dependency-utils:walk')

const formatLoc = (loc: TSESTree.SourceLocation | null | undefined): string => {
  if (!loc) return 'unknown'
  return `${loc.start.line}:${loc.start.column}-${loc.end.line}:${loc.end.column}`
}

const DEFAULT_DEPTH_LIMIT = -1 // no depth limit
const VALID_EXTENSIONS = new Set<string>(['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'])

export interface DependencyTreeItem extends ImportDescriptor {
  /** The resolved dependency path. */
  dependency: string
}

export interface WalkDependencyTreeOptions {
  resolvers?: Resolver[]
  visited?: Set<string>
  depth?: number
  ignorePatterns?: string[]
  /** Whether to include NodeJS builtins. */
  includeBuiltins?: boolean
  /** Report explicit type-only imports separately from runtime imports. */
  distinguishTypeImports?: boolean
  /** Whether to suppress resolver failures, i.e. best effort. */
  suppressResolverFailures?: boolean
}

export async function* walkDependencyTree(
  source: string,
  {
    resolvers,
    visited,
    depth = DEFAULT_DEPTH_LIMIT,
    ignorePatterns,
    includeBuiltins = false,
    distinguishTypeImports = false,
    suppressResolverFailures = false,
  }: WalkDependencyTreeOptions = {},
): AsyncGenerator<DependencyTreeItem, void, void> {
  const ext = path.extname(source).substring(1)
  if (!VALID_EXTENSIONS.has(ext)) {
    debug(`${source}: Unknown file extension '${ext}' [skipping]`)
    return
  }

  // Convert to realpath if possible
  source = await resolveRealpath(source)

  const visitedSet = visited ?? new Set<string>()
  if (visitedSet.has(source)) return
  visitedSet.add(source)

  const code = await fs.promises.readFile(source, { encoding: 'utf-8' })
  const ast = parse(code, {
    allowInvalidAST: true,
    comment: false,
    suppressDeprecatedPropertyWarnings: true,
    errorOnUnknownASTType: false,
    filePath: source,
    jsDocParsingMode: 'none',
    errorOnTypeScriptSyntacticAndSemanticIssues: false,
    jsx: ['jsx', 'tsx'].includes(ext),
  })

  const imports = new ImportDescriptorSet()

  const visitors = {
    [TSESTree.AST_NODE_TYPES.ImportDeclaration]: (node: TSESTree.ImportDeclaration) => {
      const typeOnly =
        node.importKind === 'type' ||
        (node.specifiers.length > 0 &&
          node.specifiers.every(
            (specifier) =>
              specifier.type === TSESTree.AST_NODE_TYPES.ImportSpecifier &&
              specifier.importKind === 'type',
          ))
      imports.add({
        kind:
          distinguishTypeImports && typeOnly
            ? ImportDescriptorKind.TypeImport
            : ImportDescriptorKind.Import,
        source: node.source.value,
      })
    },
    [TSESTree.AST_NODE_TYPES.CallExpression]: (node: TSESTree.CallExpression) => {
      if (
        node.callee.type === TSESTree.AST_NODE_TYPES.Identifier &&
        node.callee.name === 'require'
      ) {
        const arg = node.arguments[0]
        if (arg?.type === TSESTree.AST_NODE_TYPES.Literal && typeof arg.value === 'string') {
          imports.add({
            kind: ImportDescriptorKind.Require,
            source: arg.value,
          })
        } else {
          debug(`${source}: Dynamic require expression found at ${formatLoc(node.loc)}`)
        }
      }
    },
    [TSESTree.AST_NODE_TYPES.ImportExpression]: (node: TSESTree.ImportExpression) => {
      if (node.source.type === TSESTree.AST_NODE_TYPES.Literal) {
        if (typeof node.source.value === 'string') {
          imports.add({
            kind: ImportDescriptorKind.DynamicImport,
            source: node.source.value,
          })
        }
      } else if (
        node.source.type === TSESTree.AST_NODE_TYPES.TemplateLiteral &&
        !node.source.expressions.length &&
        node.source.quasis.length === 1 &&
        node.source.quasis[0].value.cooked
      ) {
        imports.add({
          kind: ImportDescriptorKind.DynamicImport,
          source: node.source.quasis[0].value.cooked,
        })
      } else {
        // We're seeing node.loc occasionally be null
        debug(`${source}: Dynamic import expression found at ${formatLoc(node.loc)}`)
      }
    },
  }

  for (const body of ast.body) {
    simpleTraverse(body, { visitors } as Parameters<typeof simpleTraverse>[1])
  }

  const resolveToAbsPath = async (request: string): Promise<string | undefined> => {
    for (const resolver of resolvers ?? []) {
      try {
        const resolution = await resolver({ context: source, request })
        if (resolution) {
          return path.resolve(resolution.result)
        }
      } catch (error) {
        if (!suppressResolverFailures) {
          console.error(error)
        }
      }
    }

    const require = createRequire(source)
    try {
      return require.resolve(request)
    } catch (outerError) {
      try {
        if (request.endsWith('.mjs')) {
          return require.resolve(`${request.substring(0, request.length - 4)}.mts`)
        }
        if (request.endsWith('.cjs')) {
          return require.resolve(`${request.substring(0, request.length - 4)}.cts`)
        }
        if (!path.extname(request)) {
          for (const extension of ['.ts', '.mts', '.tsx', '.js', '.mjs', '.cjs']) {
            try {
              return require.resolve(`${request}${extension}`)
            } catch {}
          }
        }
        throw outerError
      } catch (innerError) {
        if (!suppressResolverFailures) {
          console.error(innerError)
        }
      }
    }

    return undefined
  }

  for (const importValue of imports.values()) {
    if (isBuiltin(importValue.source)) {
      if (includeBuiltins) {
        yield {
          ...importValue,
          dependency: importValue.source.startsWith('node:')
            ? importValue.source
            : `node:${importValue.source}`,
        }
      }
      continue
    }

    if (ignorePatterns && micromatch.isMatch(importValue.source, ignorePatterns)) {
      // ignorePatterns is used on the initial request so it doesn't get to the resolvers
      // as well as on the returned result
      continue
    }

    const absPath = await resolveToAbsPath(importValue.source)
    if (absPath) {
      if (ignorePatterns && micromatch.isMatch(absPath, ignorePatterns)) {
        continue
      }

      yield { ...importValue, dependency: absPath }
      if (depth === -1 || depth > 0) {
        yield* walkDependencyTree(absPath, {
          resolvers,
          visited: visitedSet,
          depth: depth === -1 ? depth : depth - 1,
          ignorePatterns,
          distinguishTypeImports,
        })
      }
    } else {
      debug(`${source}: Unable to resolve '${importValue.source}'`)
    }
  }
}
