import { printSchema, type GraphQLSchema } from 'graphql';
import { useMemo, useState } from 'react';
import { generateOperation, rootFields, type OpKind } from '../graphql';
import type { GqlBody } from '../types';
import { CodeEditor } from './CodeEditor';

interface Props {
  gql: GqlBody;
  onChange: (g: GqlBody) => void;
  schema: GraphQLSchema | null;
  schemaError: string | null;
  loading: boolean;
  onFetchSchema: () => void;
}

export function GraphqlPanel({ gql, onChange, schema, schemaError, loading, onFetchSchema }: Props) {
  const [kind, setKind] = useState<OpKind>('query');
  const [filter, setFilter] = useState('');
  const [depth, setDepth] = useState(2);
  const [view, setView] = useState<'fields' | 'sdl'>('fields');

  const fields = useMemo(() => (schema ? rootFields(schema, kind) : []), [schema, kind]);
  const shown = fields.filter((f) => f.name.toLowerCase().includes(filter.toLowerCase()));
  const sdl = useMemo(() => (schema && view === 'sdl' ? printSchema(schema) : ''), [schema, view]);

  const generate = (name: string) => {
    if (!schema) return;
    if (gql.query.trim() && !confirm(`Replace the current query with a generated "${name}" ${kind}?`)) return;
    onChange(generateOperation(schema, kind, name, depth));
  };

  return (
    <div className="gql">
      <div className="gql-editors">
        <div className="pane-label">
          Query
          <input
            className="op-name"
            placeholder="operationName (optional)"
            value={gql.operationName}
            onChange={(e) => onChange({ ...gql, operationName: e.target.value })}
          />
        </div>
        <div className="editor-box grow">
          <CodeEditor
            value={gql.query}
            lang="graphql"
            schema={schema}
            height="100%"
            placeholder="query { … }  — fetch the schema to autocomplete or generate"
            onChange={(query) => onChange({ ...gql, query })}
          />
        </div>
        <div className="pane-label">Variables (JSON — markers may be unquoted, e.g. "limit": §n§)</div>
        <div className="editor-box vars">
          <CodeEditor value={gql.variables} lang="json" height="100%" onChange={(variables) => onChange({ ...gql, variables })} />
        </div>
      </div>

      <aside className="schema">
        <div className="schema-head">
          <button onClick={onFetchSchema} disabled={loading}>
            {loading ? 'Fetching…' : schema ? '↻ Refetch schema' : 'Fetch schema'}
          </button>
          {schema && (
            <div className="seg small">
              <button className={view === 'fields' ? 'on' : ''} onClick={() => setView('fields')}>Fields</button>
              <button className={view === 'sdl' ? 'on' : ''} onClick={() => setView('sdl')}>SDL</button>
            </div>
          )}
        </div>
        {schemaError && <div className="error-box">{schemaError}</div>}
        {!schema && !schemaError && (
          <p className="muted small">
            Runs an introspection query against the URL above, using the same headers (auth included). Then pick a field to generate
            an operation with a variables skeleton.
          </p>
        )}
        {schema && view === 'fields' && (
          <>
            <div className="seg small">
              {(['query', 'mutation', 'subscription'] as OpKind[]).map((k) => (
                <button key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>
                  {k}
                </button>
              ))}
            </div>
            <div className="row gap">
              <input className="grow" placeholder="Filter fields…" value={filter} onChange={(e) => setFilter(e.target.value)} />
              <label className="muted small" title="How deep to expand nested object fields">
                depth
                <input type="number" min={1} max={5} value={depth} onChange={(e) => setDepth(+e.target.value || 1)} style={{ width: 44 }} />
              </label>
            </div>
            <ul className="field-list">
              {shown.length === 0 && <li className="muted small">No {kind} fields.</li>}
              {shown.map((f) => (
                <li key={f.name} onClick={() => generate(f.name)} title={f.description ?? ''}>
                  <span className="fname">{f.name}</span>
                  {f.args.length > 0 && <span className="fargs">({f.args.map((a) => a.name).join(', ')})</span>}
                  <span className="ftype">{f.type.toString()}</span>
                </li>
              ))}
            </ul>
          </>
        )}
        {schema && view === 'sdl' && (
          <div className="editor-box grow">
            <CodeEditor value={sdl} lang="graphql" readOnly height="100%" />
          </div>
        )}
      </aside>
    </div>
  );
}
