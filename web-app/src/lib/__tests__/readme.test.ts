import { describe, it, expect } from 'vitest'
import { plainTextPreview, prepareReadme } from '../readme'

const URL = 'https://huggingface.co/janhq/Jan-v3.5-4B-GGUF/resolve/main/README.md'

describe('prepareReadme', () => {
  it('drops front matter and the title', () => {
    const md = '---\nlicense: apache-2.0\n---\n# Jan-v3.5-4B: The first Jan personality\n\n## Overview\nText'
    expect(prepareReadme(md, URL)).toBe('## Overview\nText')
  })

  it('drops an HTML title too', () => {
    expect(prepareReadme('<h1 align="center">Jan</h1>\nBody', URL)).toBe('Body')
  })

  it('points relative images and links at the repo', () => {
    const md = '# T\n![demo](./images/demo.gif) [docs](docs/a.md) <img src="assets/x.png" width="40">'
    const out = prepareReadme(md, URL)
    expect(out).toContain('![demo](https://huggingface.co/janhq/Jan-v3.5-4B-GGUF/resolve/main/images/demo.gif)')
    expect(out).toContain('[docs](https://huggingface.co/janhq/Jan-v3.5-4B-GGUF/resolve/main/docs/a.md)')
    expect(out).toContain('src="https://huggingface.co/janhq/Jan-v3.5-4B-GGUF/resolve/main/assets/x.png"')
  })

  it('leaves absolute URLs and anchors alone', () => {
    const md = '# T\n[a](https://x.y/z) [b](#usage) ![c](https://img.shields.io/badge/x)'
    expect(prepareReadme(md, URL)).toBe('[a](https://x.y/z) [b](#usage) ![c](https://img.shields.io/badge/x)')
  })
})

describe('plainTextPreview', () => {
  it('reduces Markdown to its words', () => {
    const md = '**Jan-nano** is a [4B model](https://x.y) for `tools`.\n\n![img](a.png)\n- fast\n- Q4_K_M ready'
    expect(plainTextPreview(md)).toBe('Jan-nano is a 4B model for tools. fast Q4_K_M ready')
  })

  it('drops HTML, tables and code blocks', () => {
    const md = '<p align="center">Hi</p>\n| a | b |\n|---|---|\n| 1 | 2 |\n```py\nx=1\n```\nend'
    expect(plainTextPreview(md)).toBe('Hi a b 1 2 end')
  })
})
