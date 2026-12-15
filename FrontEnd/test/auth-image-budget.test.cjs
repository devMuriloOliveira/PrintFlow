const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')
const { normalizeViteManifest } = require('vue-bundle-renderer')
const { createRendererContext, renderResourceHints } = require('vue-bundle-renderer/runtime')

test('authentication illustration stays within the image budget without reducing dimensions', () => {
  const assetDirectory = join(__dirname, '../app/assets/img')
  const original = readFileSync(join(assetDirectory, 'imagemLoginEntrar.png'))
  const optimized = readFileSync(join(assetDirectory, 'imagemLoginEntrar.webp'))
  assert.equal(original.subarray(1, 4).toString(), 'PNG')
  assert.equal(optimized.subarray(0, 4).toString(), 'RIFF')
  assert.equal(optimized.subarray(8, 12).toString(), 'WEBP')
  assert.ok(optimized.length <= 256 * 1024, `Authentication image exceeds 256 KiB: ${optimized.length} bytes`)
  assert.ok(optimized.length < original.length / 4, 'Optimized illustration must save at least 75% of the original bytes')

  let dimensions
  for (let offset = 12; offset + 8 <= optimized.length;) {
    const kind = optimized.subarray(offset, offset + 4).toString()
    const length = optimized.readUInt32LE(offset + 4)
    const payload = offset + 8
    if (kind === 'VP8X') dimensions = [optimized.readUIntLE(payload + 4, 3) + 1, optimized.readUIntLE(payload + 7, 3) + 1]
    if (kind === 'VP8 ') dimensions = [optimized.readUInt16LE(payload + 6) & 0x3fff, optimized.readUInt16LE(payload + 8) & 0x3fff]
    offset = payload + length + (length % 2)
  }
  assert.deepEqual(dimensions, [original.readUInt32BE(16), original.readUInt32BE(20)], 'Preserve the source dimensions and crop')
})

for (const baseURL of ['/', '/subapp/']) {
  test(`authentication image alternatives load on CSS demand instead of resource hints under ${baseURL}`, () => {
    const source = readFileSync(join(__dirname, '../nuxt.config.ts'), 'utf8')
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText
    const context = { exports: {}, process: { env: {} }, defineNuxtConfig: config => config }
    vm.runInNewContext(compiled, context)
    const assets = ['imagemLoginEntrar.abc123.png', 'imagemLoginEntrar.def456.webp', 'logo.abc123.png', 'product.def456.webp']
    const manifest = normalizeViteManifest({ entry: { file: 'entry.js', isEntry: true, css: ['entry.css'], assets } })
    context.exports.default.hooks?.['build:manifest']?.(manifest)
    const renderer = createRendererContext({ manifest, buildAssetsURL: file => `${baseURL}_nuxt/${file}` })
    const hints = renderResourceHints({}, renderer)
    for (const asset of assets.slice(0, 2)) {
      assert.ok(!hints.includes(asset), `Unselected hero format must not be prefetched: ${asset}`)
      assert.equal(manifest[asset].file, asset, 'Keep the file available for CSS fallback')
    }
    for (const asset of assets.slice(2)) assert.ok(hints.includes(`${baseURL}_nuxt/${asset}`), `Preserve unrelated image hints: ${asset}`)
    assert.ok(hints.includes(`${baseURL}_nuxt/entry.js`), 'Keep the application entry preload')
  })
}
