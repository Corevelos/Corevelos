import {
  File,
  FileCode2,
  FileCog,
  FileImage,
  FileJson,
  FileText,
  FileTerminal,
  Folder,
  FolderOpen,
  type LucideIcon,
} from 'lucide-react'

/**
 * Colour and glyph for an entry in the file explorer and editor header.
 *
 * Colours stay inside the console's existing syntax palette so a file type is
 * recognisable at a glance without introducing another accent colour. The light
 * overrides mirror the same steps used by template icons and code previews.
 */
export interface FileVisual {
  Icon: LucideIcon
  className: string
}

const FOLDER_CLASS = 'text-brand-500 [[data-theme=light]_&]:text-brand-700'
const CODE_CLASS = 'text-info-300 [[data-theme=light]_&]:text-info-600'
const CONFIG_CLASS = 'text-warn-300 [[data-theme=light]_&]:text-warn-600'
const MEDIA_CLASS = 'text-agent-300 [[data-theme=light]_&]:text-agent-600'
const SHELL_CLASS = 'text-brand-300 [[data-theme=light]_&]:text-brand-700'
const DEFAULT_CLASS = 'text-text-muted'

const SHELL_EXTENSIONS = new Set(['sh', 'bash', 'zsh', 'fish', 'ps1', 'bat', 'cmd'])
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'bmp', 'avif'])
const JSON_EXTENSIONS = new Set(['json', 'jsonc'])
const CONFIG_EXTENSIONS = new Set(['yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env'])
const TEXT_EXTENSIONS = new Set(['md', 'markdown', 'txt', 'rst', 'log', 'csv'])
const CODE_EXTENSIONS = new Set([
  'py',
  'pyi',
  'ipynb',
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'tsx',
  'html',
  'htm',
  'css',
  'scss',
  'less',
  'sql',
  'r',
  'rs',
  'go',
  'java',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'rb',
  'php',
  'swift',
  'kt',
  'kts',
  'vue',
  'svelte',
  'astro',
  'lua',
  'pl',
  'dart',
  'scala',
  'hs',
  'clj',
])

function extensionOf(name: string): string {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot <= 0 ? '' : lower.slice(dot + 1)
}

export function folderVisual(open: boolean): FileVisual {
  return { Icon: open ? FolderOpen : Folder, className: FOLDER_CLASS }
}

export function fileVisual(name: string): FileVisual {
  const lower = name.toLowerCase()
  const extension = extensionOf(lower)

  if (lower === 'dockerfile' || lower.endsWith('.dockerfile')) {
    return { Icon: FileCode2, className: CODE_CLASS }
  }
  if (SHELL_EXTENSIONS.has(extension)) {
    return { Icon: FileTerminal, className: SHELL_CLASS }
  }
  if (IMAGE_EXTENSIONS.has(extension)) {
    return { Icon: FileImage, className: MEDIA_CLASS }
  }
  if (JSON_EXTENSIONS.has(extension)) {
    return { Icon: FileJson, className: CONFIG_CLASS }
  }
  if (CONFIG_EXTENSIONS.has(extension)) {
    return { Icon: FileCog, className: CONFIG_CLASS }
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    return { Icon: FileText, className: DEFAULT_CLASS }
  }
  if (CODE_EXTENSIONS.has(extension)) {
    return { Icon: FileCode2, className: CODE_CLASS }
  }
  return { Icon: File, className: DEFAULT_CLASS }
}
