import fs from 'node:fs'
import path from 'node:path'

import HtmlWebpackPlugin from 'html-webpack-plugin'
import { createTempDir } from '@noahnu/internal-test-utils'
import { describe, expect, it } from 'vitest'
import webpack from 'webpack'

import InjectInlineHtmlWebpackPlugin from '.'

async function compile(options: webpack.Configuration): Promise<void> {
  const compiler = webpack(options)
  await new Promise<void>((resolve, reject) => {
    compiler.run((error, stats) => {
      if (error) {
        reject(error)
        return
      }
      if (!stats || stats.hasErrors()) {
        reject(new Error(stats?.toString() ?? 'webpack failed'))
        return
      }
      resolve()
    })
  })
  await new Promise<void>((resolve, reject) => {
    compiler.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

describe('InjectInlineHtmlWebpackPlugin', () => {
  it('inlines the scripts named by HtmlWebpackPlugin into the document head', async () => {
    await using context = await createTempDir()
    await context.writeFile('index.js', 'globalThis.APP = true')
    await context.writeFile('inline.js', 'globalThis.INLINE_SENTINEL = 1')

    await compile({
      mode: 'development',
      devtool: false,
      context: context.dir,
      entry: path.join(context.dir, 'index.js'),
      output: { path: path.join(context.dir, 'dist'), filename: '[name].js' },
      plugins: [
        new HtmlWebpackPlugin({
          inlineScripts: [path.join(context.dir, 'inline.js')],
        }),
        new InjectInlineHtmlWebpackPlugin(),
      ],
    })

    const html = await fs.promises.readFile(path.join(context.dir, 'dist', 'index.html'), 'utf8')
    expect(html).toContain('INLINE_SENTINEL')
    expect(html).toContain('data-inline-chunk')
  })

  it('inlines the runtime chunk and removes its script tag', async () => {
    await using context = await createTempDir()
    await context.writeFile('index.js', 'globalThis.APP = true')

    await compile({
      mode: 'development',
      devtool: false,
      context: context.dir,
      entry: path.join(context.dir, 'index.js'),
      output: { path: path.join(context.dir, 'dist'), filename: '[name].js' },
      optimization: { runtimeChunk: { name: 'runtime' } },
      plugins: [new HtmlWebpackPlugin(), new InjectInlineHtmlWebpackPlugin()],
    })

    const html = await fs.promises.readFile(path.join(context.dir, 'dist', 'index.html'), 'utf8')
    expect(html).toContain('data-inline-chunk')
    expect(html).not.toMatch(/src="[^"]*runtime\.js"/)
  })
})
