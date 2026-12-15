const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const frontendRequire = createRequire(path.join(__dirname, '../package.json'))
const { parse: parseSfc } = frontendRequire('@vue/compiler-sfc')
const { parse: parseTemplate } = frontendRequire('@vue/compiler-dom')
const source = fs.readFileSync(path.join(__dirname, '../app/pages/login/index.vue'), 'utf8')
const template = parseTemplate(parseSfc(source).descriptor.template.content)

function collect(node, ancestors = [], result = []) {
  if (node.type === 1) {
    result.push({ node, ancestors })
    for (const child of node.children || []) collect(child, [...ancestors, node], result)
  } else {
    for (const child of node.children || []) collect(child, ancestors, result)
  }
  return result
}

const elements = collect(template)
const prop = (node, name) => node.props.find(item => item.name === name || item.arg?.content === name)

test('password visibility control is separate from its label and exposes state and hint', () => {
  const password = elements.find(({ node }) => node.tag === 'input' && node.props.some(item => item.name === 'model' && item.exp.content === 'form.password'))
  assert.ok(password, 'Password input exists')
  assert.ok(!password.ancestors.some(ancestor => ancestor.tag === 'label' && ancestor.children.some(child => child.type === 1 && child.tag === 'span' && child.children.some(item => item.type === 1 && item.tag === 'button'))), 'The password label must not contain the visibility button')

  const toggle = elements.find(({ node }) => node.tag === 'button' && node.props.some(item => item.name === 'on' && item.exp.content.includes('showPassword')))
  assert.ok(toggle, 'Password visibility button exists')
  assert.ok(prop(toggle.node, 'aria-label'), 'Password visibility button has an accessible name')
  assert.ok(prop(toggle.node, 'aria-pressed'), 'Password visibility button exposes its pressed state')
  assert.ok(prop(password.node, 'aria-describedby'), 'Password input references its requirement hint')
})
