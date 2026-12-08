import { loader } from '@monaco-editor/react'
import * as monaco from 'monaco-editor'
// These specifiers look shorter than the on-disk paths because they are: monaco 0.56
// ships an `exports` map of `"./*": "./esm/vs/*.js"`, so `monaco-editor/esm/vs/…`
// resolves to a doubled `esm/vs/esm/vs/…` path that does not exist. The extension is
// required for the same reason — an exports map does no extension guessing.
import cssWorker from 'monaco-editor/language/css/css.worker.js?worker'
import editorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import htmlWorker from 'monaco-editor/language/html/html.worker.js?worker'
import jsonWorker from 'monaco-editor/language/json/json.worker.js?worker'
import tsWorker from 'monaco-editor/language/typescript/ts.worker.js?worker'

import { tokenHex } from './colour'

/**
 * Monaco, self-hosted.
 *
 * `@monaco-editor/react` loads the editor from a CDN by default. That is
 * unacceptable here for two independent reasons: an operator console for isolated
 * infrastructure should not need egress to a third party to render a file, and the
 * loaded version would then be whatever the CDN serves rather than the version this
 * bundle was audited against (including the pinned `dompurify` override). Handing
 * `loader` the locally imported instance removes the network from the path entirely.
 *
 * The workers are wired explicitly for the same reason: without them Monaco falls
 * back to running language services on the main thread, which stalls typing on a
 * large file.
 */

self.MonacoEnvironment = {
  getWorker(_workerId: string, label: string): Worker {
    if (label === 'json') return new jsonWorker()
    if (label === 'css' || label === 'scss' || label === 'less') return new cssWorker()
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new htmlWorker()
    if (label === 'typescript' || label === 'javascript') return new tsWorker()
    return new editorWorker()
  },
}

export const MONACO_THEME = 'corevelos-dark'
export const MONACO_FONT_FAMILY =
  '"JetBrains Mono", "SFMono-Regular", "SF Mono", "Cascadia Mono", Consolas, "Liberation Mono", "DejaVu Sans Mono", monospace'

/** Syntax colours, kept to the ramps the rest of the console already uses. */
const RULES: readonly { token: string; colour: string; style?: 'italic' }[] = [
  { token: 'comment', colour: '--color-ink-500', style: 'italic' },
  { token: 'string', colour: '--color-brand-300' },
  { token: 'number', colour: '--color-warn-300' },
  { token: 'keyword', colour: '--color-accent-300' },
  { token: 'type', colour: '--color-info-300' },
  { token: 'delimiter', colour: '--color-ink-400' },
  { token: 'variable', colour: '--color-ink-100' },
]

/** Monaco wants hex without the `#`, and rejects the token outright if it is wrong. */
function bare(token: string): string | undefined {
  return tokenHex(token)?.replace('#', '').slice(0, 6)
}

function defineTheme(): void {
  const colours: Record<string, string> = {}
  const add = (key: string, token: string) => {
    const value = tokenHex(token)
    if (value !== undefined) colours[key] = value
  }

  add('editor.background', '--surface-sunken')
  add('editor.foreground', '--text-primary')
  add('editorLineNumber.foreground', '--color-ink-600')
  add('editorLineNumber.activeForeground', '--color-ink-400')
  add('editorCursor.foreground', '--color-brand-400')
  add('editor.selectionBackground', '--surface-selected')
  add('editor.lineHighlightBackground', '--surface-hover')
  add('editorIndentGuide.background1', '--border-subtle')
  add('editorWidget.background', '--surface-control')
  add('editorWidget.foreground', '--text-primary')
  add('editorWidget.border', '--border-default')
  add('editorSuggestWidget.background', '--surface-control')
  add('editorSuggestWidget.foreground', '--text-primary')
  add('input.background', '--surface-control')
  add('input.foreground', '--text-primary')
  add('input.placeholderForeground', '--text-muted')
  add('dropdown.background', '--surface-control')
  add('dropdown.foreground', '--text-primary')
  add('menu.background', '--surface-control')
  add('menu.foreground', '--text-primary')
  add('editorGutter.background', '--surface-sunken')
  add('scrollbarSlider.background', '--border-default')
  add('scrollbarSlider.hoverBackground', '--border-strong')

  const rules = RULES.flatMap((rule) => {
    const foreground = bare(rule.colour)
    return foreground === undefined
      ? []
      : [{ token: rule.token, foreground, ...(rule.style === undefined ? {} : { fontStyle: rule.style }) }]
  })

  monaco.editor.defineTheme(MONACO_THEME, { base: 'vs-dark', inherit: true, rules, colors: colours })
}

/**
 * Runs once, at import. Both panels that use Monaco import this module, and the
 * bundler splits it into the `monaco` chunk, so the cost is paid when the workspace
 * route opens and not before.
 */
let ready = false

export function setupMonaco(): void {
  if (ready) return
  ready = true
  defineTheme()
  loader.config({ monaco })
}

setupMonaco()

/**
 * Extension → Monaco language id.
 *
 * Only the languages a sandbox is actually likely to hold. An unknown extension maps
 * to `plaintext`, which is a correct answer: the alternative is guessing a grammar
 * and colouring the file wrongly.
 */
const LANGUAGES: Record<string, string> = {
  py: 'python',
  pyi: 'python',
  ipynb: 'json',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  json: 'json',
  jsonc: 'json',
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  less: 'less',
  md: 'markdown',
  markdown: 'markdown',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'ini',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  sql: 'sql',
  r: 'r',
  rs: 'rust',
  go: 'go',
  java: 'java',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  xml: 'xml',
  svg: 'xml',
  dockerfile: 'dockerfile',
  txt: 'plaintext',
  log: 'plaintext',
}

/** Dotfiles and extensionless names Monaco still has a grammar for. */
const FILENAMES: Record<string, string> = {
  dockerfile: 'dockerfile',
  makefile: 'plaintext',
  '.gitignore': 'plaintext',
  '.env': 'ini',
  'requirements.txt': 'plaintext',
}

export function languageForPath(path: string): string {
  const name = (path.split('/').at(-1) ?? path).toLowerCase()
  const byName = FILENAMES[name]
  if (byName !== undefined) return byName
  const extension = name.includes('.') ? (name.split('.').at(-1) ?? '') : ''
  return LANGUAGES[extension] ?? 'plaintext'
}
