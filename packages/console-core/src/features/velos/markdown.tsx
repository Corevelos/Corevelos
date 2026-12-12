import { memo, useCallback, useMemo, useRef, type ReactNode } from 'react'
import { Block, Streamdown, defaultRehypePlugins, type BlockProps, type Components, type StreamdownProps } from 'streamdown'
import { Lexer } from 'marked'

import { CodeBlock } from '../../components/ui/code-block'
import { markdownBlocks, streamingMarkdownPlan } from './markdown-blocks'
import { streamingMarkdownSource } from './markdown-stream'
import { useMarkdownStream } from './use-markdown-stream'

/** No raw-HTML processor, diagram engine, highlighter, animation spans or global
 * source cache. Stable options share Streamdown's bounded processor cache. */
const rehypePlugins: StreamdownProps['rehypePlugins'] = [defaultRehypePlugins.sanitize!]
const remend: StreamdownProps['remend'] = { linkMode: 'text-only', katex: false, inlineKatex: false }
const wholeDocument = (source: string): string[] => [source]
const className = 'space-y-2 text-sm leading-relaxed text-text-secondary break-words'
const literalClassName = `whitespace-normal [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 ${className}`

/** Model output cannot navigate to script/data/file/app protocols or relative API
 * paths. Footnote fragments and explicit HTTP(S)/mailto links remain usable. */
export function markdownUrl(url: string): string | undefined {
  if (/[\u0000-\u0020\u007f\\]/.test(url)) return undefined
  if (/^#[^\s]*$/.test(url)) return url
  if (!/^(?:https?:\/\/|mailto:)/i.test(url)) return undefined
  try {
    const parsed = new URL(url)
    return parsed.username || parsed.password ? undefined : url
  } catch { return undefined }
}

const components: Components = {
  h1: ({ children }) => <h3 className="mt-1 text-base font-semibold text-text-primary">{children}</h3>,
  h2: ({ children, id }) => <h3 id={id} className="mt-1 text-base font-semibold text-text-primary">{children}</h3>,
  h3: ({ children }) => <h4 className="mt-1 text-sm font-semibold text-text-primary">{children}</h4>,
  h4: ({ children }) => <h5 className="mt-1 text-sm font-semibold text-text-secondary">{children}</h5>,
  h5: ({ children }) => <h5 className="mt-1 text-sm font-semibold text-text-secondary">{children}</h5>,
  h6: ({ children }) => <h6 className="mt-1 text-xs font-semibold uppercase tracking-wide text-text-muted">{children}</h6>,
  p: ({ children }) => <p className="whitespace-pre-wrap break-words">{children}</p>,
  a: ({ href, children, id, 'aria-label': label, 'aria-describedby': describedBy }) => href ? <a id={id} href={href} aria-label={label} aria-describedby={describedBy} target={href.startsWith('#') ? undefined : '_blank'} rel="noreferrer noopener" className="text-text-link underline underline-offset-2">{children}</a> : <span>{children}</span>,
  // Arbitrary model-emitted image URLs must not trigger automatic requests
  // containing conversation data. Keep images accessible as ordinary links.
  img: ({ src, alt }) => src && /^https?:\/\//i.test(src) ? <a href={src} target="_blank" rel="noreferrer noopener" className="text-text-link underline underline-offset-2">{alt || 'View image'}</a> : null,
  strong: ({ children }) => <strong className="font-semibold text-text-primary">{children}</strong>,
  em: ({ children }) => <em className="italic">{children}</em>,
  ul: ({ children }) => <ul className="list-disc space-y-1 pl-5 marker:text-text-faint">{children}</ul>,
  ol: ({ children, start }) => <ol start={start} className="list-decimal space-y-1 pl-5 marker:text-text-faint">{children}</ol>,
  li: ({ children, id }) => <li id={id} className="break-words">{children}</li>,
  blockquote: ({ children }) => <blockquote className="border-l-2 border-border-strong pl-3 text-text-muted italic">{children}</blockquote>,
  hr: () => <hr className="border-border-subtle" />,
  table: ({ children }) => <div className="overflow-x-auto"><table className="w-full border-collapse text-left text-xs">{children}</table></div>,
  thead: ({ children }) => <thead>{children}</thead>,
  tbody: ({ children }) => <tbody>{children}</tbody>,
  tr: ({ children }) => <tr>{children}</tr>,
  th: ({ children }) => <th className="border-b border-border-strong px-2 py-1 font-semibold text-text-primary">{children}</th>,
  td: ({ children }) => <td className="border-b border-border-subtle px-2 py-1 align-top text-text-secondary">{children}</td>,
  // Read the code AST at <pre>, since Streamdown's inline-code dispatch also
  // sees language-less fences. Preserve those as blocks, including blank lines.
  pre: ({ node, children }) => {
    const code = node?.children.find(child => child.type === 'element' && child.tagName === 'code')
    if (code?.type !== 'element') return <pre>{children}</pre>
    const body = code.children.map(child => child.type === 'text' ? child.value : '').join('').replace(/\n$/, '')
    return <CodeBlock copyValue={body} wrap>{body}</CodeBlock>
  },
  code: ({ children }) => {
    const body = String(children ?? '').replace(/\n$/, '')
    return <CodeBlock copyValue={body} wrap>{body}</CodeBlock>
  },
  inlineCode: ({ children }) => <code className="rounded-xs bg-surface-sunken px-1 py-0.5 font-mono text-[0.85em]">{children}</code>,
}

/** Keep the literal fence fast path: an 8k growing code fence needs no Markdown
 * AST or syntax-highlighter cache. Never interpret code contents as HTML. */
function fencedCode(source: string): string | null {
  if (!/^ {0,3}(?:`{3,}|~{3,})/.test(source)) return null
  const tokens = Lexer.lex(source, { gfm: true })
  return tokens[0]?.type === 'code' && tokens.slice(1).every(token => token.type === 'space') ? tokens[0].text : null
}

const MarkdownBlock = memo(function MarkdownBlock(props: BlockProps) {
  const code = useMemo(() => fencedCode(props.content), [props.content])
  return code === null ? <Block {...props} /> : <CodeBlock copyValue={code} wrap>{code}</CodeBlock>
})

const options = { components, rehypePlugins, remend, controls: false, linkSafety: { enabled: false }, skipHtml: true, urlTransform: markdownUrl } as const

/** Static mode never repairs source; completion/corrections are authoritative.
 * The caller's existing preview/section budgets bound this renderer's input. */
export const Markdown = memo(function Markdown({ text }: { text: string }): ReactNode {
  const code = useMemo(() => fencedCode(text), [text])
  return code !== null ? <div className={literalClassName}><CodeBlock copyValue={code} wrap>{code}</CodeBlock></div>
    : <Streamdown {...options} mode="static" parseIncompleteMarkdown={false} parseMarkdownIntoBlocksFn={wholeDocument} className={className}>{text}</Streamdown>
})

/** Only prose observes this cadence. Bash/MCP events and completed content use
 * independent paths. Upstream memoizes current blocks; no AST history is kept. */
export const StreamingMarkdown = memo(function StreamingMarkdown({ text }: { text: string }): ReactNode {
  const workDuration = useRef(0)
  const cachedBlocks = useRef<{ source: string; blocks: string[] } | null>(null)
  const snapshot = useMarkdownStream(text, workDuration)
  const view = useMemo(() => {
    const started = performance.now()
    const result = streamingMarkdownPlan(streamingMarkdownSource(snapshot))
    workDuration.current = performance.now() - started
    cachedBlocks.current = { source: result.source, blocks: result.blocks }
    return result
  }, [snapshot])
  const parseBlocks = useCallback((source: string) => (
    cachedBlocks.current?.source === source ? cachedBlocks.current.blocks : markdownBlocks(source)
  ), [])
  return <>
    <Streamdown {...options} mode="streaming" isAnimating parseMarkdownIntoBlocksFn={parseBlocks} BlockComponent={MarkdownBlock} className={className}>{view.source}</Streamdown>
    {view.pending ? <p className="mt-2 text-xs text-text-muted">More of this section will appear when it finishes…</p> : null}
  </>
})
