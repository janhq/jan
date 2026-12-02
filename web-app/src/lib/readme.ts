/**
 * Readies a Hugging Face README for display under the model page's own
 * overview: drops the YAML front matter and the title (the page already shows
 * the name), and points relative links and images at the repo, which is
 * where they resolve on huggingface.co.
 */
export function prepareReadme(markdown: string, readmeUrl?: string): string {
  let md = markdown.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n/, '')

  // The first top-level heading, Markdown or HTML, is the model's title.
  md = md.replace(/^\s*(#\s+[^\n]*\n|<h1[^>]*>[\s\S]*?<\/h1>\s*)/i, '')

  const base = readmeUrl ? readmeUrl.replace(/[^/]*$/, '') : null
  if (!base) return md.trim()
  const absolute = (path: string) => {
    if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(path)) return path
    if (path.startsWith('/')) return new URL(path, 'https://huggingface.co').toString()
    return new URL(path.replace(/^\.\//, ''), base).toString()
  }
  md = md.replace(/(!?\[[^\]]*\]\()\s*<?([^)\s>]+)>?/g, (_, lead, path) => `${lead}${absolute(path)}`)
  md = md.replace(/(<(?:img|source)\b[^>]*?\bsrc=["'])([^"']+)(["'])/gi, (_, a, path, b) => `${a}${absolute(path)}${b}`)
  md = md.replace(/(<a\b[^>]*?\bhref=["'])([^"']+)(["'])/gi, (_, a, path, b) => `${a}${absolute(path)}${b}`)
  return md.trim()
}

/**
 * A short plain-text preview of Markdown, for list rows that clamp to a line
 * or two. Rendering full Markdown there costs a parser per row for text the
 * row cuts off anyway.
 */
export function plainTextPreview(markdown: string | undefined, max = 280): string {
  if (!markdown) return ''
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*\|?[\s:-]+\|[\s|:-]*$/gm, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|~~|`|\*/g, '')
    .replace(/\|/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}
