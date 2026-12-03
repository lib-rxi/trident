import CodeMirror, { type ReactCodeMirrorRef } from '@uiw/react-codemirror';
import { json } from '@codemirror/lang-json';
import { Prec, EditorState, type Extension } from '@codemirror/state';
import { Decoration, EditorView, MatchDecorator, ViewPlugin, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { graphql } from 'cm6-graphql';
import type { GraphQLSchema } from 'graphql';
import { useMemo, useRef } from 'react';
import { setActiveField } from '../markable';

const fuzzMark = Decoration.mark({ class: 'cm-fuzz-marker' });
const varMark = Decoration.mark({ class: 'cm-var' });
const markerDeco = new MatchDecorator({
  regexp: /§[^§\n]+§|\{\{\s*[\w.-]+\s*\}\}/g,
  decoration: (m) => (m[0].startsWith('§') ? fuzzMark : varMark),
});

const markerHighlight = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = markerDeco.createDeco(view);
    }
    update(u: ViewUpdate) {
      this.decorations = markerDeco.updateDeco(u, this.decorations);
    }
  },
  { decorations: (v) => v.decorations },
);

const theme = EditorView.theme(
  {
    '&': { backgroundColor: 'transparent', fontSize: '12.5px' },
    '.cm-content': { fontFamily: 'var(--mono)' },
    '.cm-gutters': { backgroundColor: 'transparent', border: 'none', color: 'var(--text-3)' },
    '.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'rgba(255,255,255,0.03)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-tooltip': { backgroundColor: 'var(--bg-2)', border: '1px solid var(--line)' },
  },
  { dark: true },
);

const singleLine: Extension = [
  EditorState.transactionFilter.of((tr) => (tr.newDoc.lines > 1 ? [] : tr)),
  EditorView.theme({ '.cm-content': { padding: '7px 0' }, '.cm-line': { padding: '0 10px' } }),
];

interface Props {
  value: string;
  onChange?: (v: string) => void;
  lang?: 'json' | 'graphql' | 'text';
  schema?: GraphQLSchema | null;
  height?: string;
  single?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  onEnter?: () => void;
}

export function CodeEditor({ value, onChange, lang = 'text', schema, height, single, readOnly, placeholder, onEnter }: Props) {
  const ref = useRef<ReactCodeMirrorRef>(null);
  const enterRef = useRef(onEnter);
  enterRef.current = onEnter;

  const extensions = useMemo(() => {
    const ext: Extension[] = [markerHighlight, theme];
    if (lang === 'json') ext.push(json());
    if (lang === 'graphql') ext.push(graphql(schema ?? undefined));
    if (single) {
      ext.push(singleLine);
      ext.push(Prec.highest(keymap.of([{ key: 'Enter', run: () => (enterRef.current?.(), true) }])));
    } else {
      ext.push(EditorView.lineWrapping);
    }
    if (!readOnly) {
      ext.push(
        EditorView.domEventHandlers({
          focus: (_e, view) => {
            setActiveField({
              getSel: () => {
                const r = view.state.selection.main;
                return { text: view.state.sliceDoc(r.from, r.to), from: r.from, to: r.to };
              },
              replace: (from, to, insert) =>
                view.dispatch({ changes: { from, to, insert }, selection: { anchor: from + insert.length } }),
              focus: () => view.focus(),
            });
          },
        }),
      );
    }
    return ext;
  }, [lang, schema, single, readOnly]);

  return (
    <CodeMirror
      ref={ref}
      className={single ? 'cm-single' : 'cm-multi'}
      value={value}
      onChange={onChange}
      extensions={extensions}
      theme="dark"
      height={height}
      readOnly={readOnly}
      editable={!readOnly}
      placeholder={placeholder}
      basicSetup={{
        lineNumbers: !single,
        foldGutter: !single,
        highlightActiveLine: !single && !readOnly,
        highlightActiveLineGutter: !single,
        autocompletion: lang === 'graphql',
      }}
    />
  );
}
