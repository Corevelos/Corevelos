import Editor from '@monaco-editor/react'
import { languageForPath, MONACO_FONT_FAMILY, MONACO_THEME } from '../../lib/monaco'

/** Mounted only for the selected, bounded text preview. A key change disposes
 * the old model; no multi-file model/view-state cache is retained. */
export default function FilePreview({ conversationId, path, content }: { conversationId: string; path: string; content: string }) {
  return <div className="monaco-host"><Editor
    path={`velos-preview://${encodeURIComponent(conversationId)}/${encodeURIComponent(path)}`}
    value={content}
    language={content.length > 64_000 ? 'plaintext' : languageForPath(path)}
    theme={MONACO_THEME}
    keepCurrentModel={false}
    saveViewState={false}
    loading={<p role="status" className="p-4 text-xs text-text-muted">Opening preview…</p>}
    options={{
      readOnly: true, domReadOnly: true, ariaLabel: `Read-only preview of ${path}`,
      automaticLayout: true, fontFamily: MONACO_FONT_FAMILY, fontSize: 13,
      minimap: { enabled: false }, scrollBeyondLastLine: false, wordWrap: 'on',
      links: false, codeLens: false, folding: false, occurrencesHighlight: 'off',
      selectionHighlight: false, renderValidationDecorations: 'off',
      hover: { enabled: 'off' }, parameterHints: { enabled: false },
      quickSuggestions: 'off', suggestOnTriggerCharacters: false,
      wordBasedSuggestions: 'off', stickyScroll: { enabled: false },
    }}
  /></div>
}
