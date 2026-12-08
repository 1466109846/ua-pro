import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from './harness.mjs'

const css = readFileSync(new URL('../ui/pro.css', import.meta.url), 'utf8')

const block = (source, needle) => {
  const at = source.indexOf(needle)
  assert.notEqual(at, -1, `missing ${needle}`)
  const open = source.indexOf('{', at)
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1
    else if (source[index] === '}') {
      depth -= 1
      if (depth === 0) return source.slice(open + 1, index)
    }
  }
  assert.fail(`unclosed ${needle}`)
}

const tokens = source => Object.fromEntries(
  [...source.matchAll(/(--[a-z-]+)\s*:\s*([^;}]+)/g)].map(([, key, value]) => [key, value.trim()]),
)

const palette = needle => tokens(block(css, needle))

const light = {
  '--ink': '#171717',
  '--muted': '#525252',
  '--canvas': '#ffffff',
  '--paper': '#ffffff',
  '--panel': '#ffffff',
  '--line': '#e5e5e5',
  '--accent': '#b45a3c',
  '--accent-soft': '#faf0eb',
  '--danger': '#b13c45',
  '--warn': '#795516',
  '--input': '#ffffff',
  '--input-border': '#d4d4d4',
  '--placeholder': '#737373',
  '--focus': '#b45a3c',
  '--focus-ring': '#b45a3c33',
  '--button': '#b45a3c',
  '--button-ink': '#ffffff',
  '--button-hover': '#96472e',
  '--brand-bg': '#3b2b24',
  '--brand-ink': '#ffffff',
  '--success': '#28654d',
  '--error-bg': '#fff5f5',
  '--error-border': '#e8c9cc',
  '--warning-bg': '#fffaf0',
  '--warning-border': '#e7d8b8',
  '--table-head': '#f5f5f5',
  '--shade': '#00000014',
  '--backdrop': '#00000066',
}

const dark = {
  '--ink': '#ededed',
  '--muted': '#a3a3a3',
  '--canvas': '#000000',
  '--paper': '#000000',
  '--panel': '#0d0d0d',
  '--line': '#262626',
  '--accent': '#e6a184',
  '--accent-soft': '#241813',
  '--danger': '#f0a4ad',
  '--warn': '#e3c286',
  '--input': '#0d0d0d',
  '--input-border': '#333333',
  '--placeholder': '#8f8f8f',
  '--focus': '#e6a184',
  '--focus-ring': '#e6a18440',
  '--button': '#9a5236',
  '--button-ink': '#ffffff',
  '--button-hover': '#ac6244',
  '--brand-bg': '#3b2b24',
  '--brand-ink': '#ffffff',
  '--success': '#8fd4b5',
  '--error-bg': '#1a0f11',
  '--error-border': '#5a353b',
  '--warning-bg': '#1a1409',
  '--warning-border': '#5e4d2e',
  '--table-head': '#0d0d0d',
  '--shade': '#00000099',
  '--backdrop': '#000000cc',
}

for (const [name, needle] of [
  ['light', ':root'],
  ['dark', ':root[data-theme=dark]'],
  ['system dark', ':root:not([data-theme=light])'],
]) {
  test(`UA PRO ${name} palette uses neutral surfaces and warm orange`, () => {
    const actual = palette(needle)
    const expected = name === 'light' ? light : dark
    for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, key)
  })
}

test('UA PRO keeps pure page surfaces with layered controls', () => {
  const lightTokens = palette(':root')
  const darkTokens = palette(':root[data-theme=dark]')
  assert.equal(lightTokens['--canvas'], '#ffffff')
  assert.equal(lightTokens['--paper'], '#ffffff')
  assert.equal(lightTokens['--panel'], '#ffffff')
  assert.equal(lightTokens['--input'], '#ffffff')
  assert.equal(darkTokens['--canvas'], '#000000')
  assert.equal(darkTokens['--paper'], '#000000')
  assert.equal(darkTokens['--panel'], '#0d0d0d')
  assert.equal(darkTokens['--input'], '#0d0d0d')
})

const rgb = hex => {
  const value = hex.replace('#', '')
  return {
    r: Number.parseInt(value.slice(0, 2), 16),
    g: Number.parseInt(value.slice(2, 4), 16),
    b: Number.parseInt(value.slice(4, 6), 16),
  }
}

test('UA PRO borders and surfaces stay neutral gray', () => {
  for (const needle of [':root', ':root[data-theme=dark]']) {
    const values = palette(needle)
    for (const key of ['--line', '--input-border', '--table-head', '--panel']) {
      const { r, g, b } = rgb(values[key])
      assert.ok(r === g && g === b, `${needle} ${key} must be neutral`)
    }
  }
})

test('UA PRO accent stays warm orange', () => {
  for (const needle of [':root', ':root[data-theme=dark]']) {
    const { r, g, b } = rgb(palette(needle)['--accent'])
    assert.ok(r > g && g > b, `${needle} accent is not warm orange`)
  }
})

test('UA PRO drops the old blue-gray palette and decorative effects', () => {
  assert.doesNotMatch(css, /#f4f8fb|#121820|#19222d|#18354b/i)
  assert.doesNotMatch(css, /(?:linear|radial|conic)-gradient/i)
  assert.doesNotMatch(css, /backdrop-filter/i)
})

test('UA PRO shell uses a compact readable layout', () => {
  const shell = block(css, '.pro-shell')
  const width = Number(shell.match(/grid-template-columns:\s*(\d+)px/)?.[1])
  assert.ok(width >= 220 && width <= 240, `sidebar width ${width}`)
  const body = block(css, 'body')
  const size = Number(body.match(/font-size:\s*(\d+)px/)?.[1])
  assert.ok(size >= 14 && size <= 15, `body font-size ${size}`)
  assert.match(block(css, '.pro-side'), /background:\s*var\(--canvas\)/)
  assert.match(block(css, '.pro-main'), /background:\s*var\(--paper\)/)
  assert.match(block(css, '.panel'), /background:\s*var\(--panel\)/)
})

test('UA PRO form controls support the test model picker', () => {
  for (const selector of ['.test-model-picker', '.test-model-actions', '.test-model-status', '.test-model-select', '.test-model-manual', '.test-step-meta']) {
    assert.ok(css.includes(selector), `${selector} is not styled`)
  }
  assert.match(css, /\.field input,[^{]*\{[^}]*min-width:\s*0/)
})

test('UA PRO mobile layout avoids horizontal overflow and keeps touch targets', () => {
  const mobile = block(css, '@media (max-width: 700px)')
  assert.match(mobile, /\.field input,[^{]*\{[^}]*font-size:\s*16px/)
  assert.match(mobile, /min-height:\s*44px/)
  assert.match(mobile, /\.test-model-picker[^{]*\{[^}]*grid-template-columns:\s*1fr/)
  assert.match(mobile, /\.pro-main[^{]*\{[^}]*padding/)
  assert.match(css, /body\s*\{[^}]*overflow-x:\s*clip/)
})

test('UA PRO honours reduced motion', () => {
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
  assert.match(css, /transition:\s*none!important/)
})
