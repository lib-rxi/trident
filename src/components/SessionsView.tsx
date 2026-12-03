import { useMemo, useState } from 'react';
import { AUTH_KINDS, SESSION_COLORS, decodeJwt, parseFeed, relTime, toVariant, type Session } from '../sessions';
import { Icon } from './Icon';
import { KVTable } from './KVTable';

export function SessionEditor({ s, onChange, onDelete }: { s: Session; onChange: (s: Session) => void; onDelete: () => void }) {
  const [feed, setFeed] = useState('');
  const [feedMsg, setFeedMsg] = useState<string | null>(null);
  const jwt = useMemo(() => (s.kind === 'bearer' || s.kind === 'apiKey' ? decodeJwt(s.token) : null), [s.kind, s.token]);
  const preview = toVariant(s);
  const set = (p: Partial<Session>) => onChange({ ...s, ...p });

  const applyFeed = () => {
    const parsed = parseFeed(feed);
    if (!parsed) return setFeedMsg('Nothing recognised.');
    const headers = parsed.headers?.length ? [...s.headers, ...parsed.headers] : s.headers;
    onChange({ ...s, ...parsed, headers });
    setFeedMsg(`Detected ${AUTH_KINDS.find((k) => k.id === parsed.kind)?.label ?? 'auth'}${parsed.headers?.length ? ` + ${parsed.headers.length} header(s)` : ''}.`);
    setFeed('');
  };

  return (
    <div className="session-editor">
      <header className="se-head">
        <div className="se-title">
          <div className="color-dots">
            {SESSION_COLORS.map((c) => (
              <button key={c} className={`dot ${s.color === c ? 'on' : ''}`} style={{ background: c }} onClick={() => set({ color: c })} aria-label="colour" />
            ))}
          </div>
          <input className="title-input" value={s.name} onChange={(e) => set({ name: e.target.value })} spellCheck={false} />
        </div>
        <button className="ghost danger-text" onClick={onDelete}>
          <Icon name="trash" size={14} /> Delete
        </button>
      </header>

      <section className="card">
        <div className="card-title">Paste anything</div>
        <p className="hint">
          A JWT, an <code>Authorization:</code> line, a <code>Cookie:</code> or <code>Set-Cookie:</code> header, or a whole request copied from
          DevTools as cURL. Trident works out the type and fills the fields.
        </p>
        <textarea className="feed" value={feed} spellCheck={false} placeholder="eyJhbGciOi…   or   curl 'https://api…' -H 'authorization: Bearer …'" onChange={(e) => setFeed(e.target.value)} />
        <div className="row gap">
          <button className="primary" disabled={!feed.trim()} onClick={applyFeed}>
            <Icon name="bolt" size={13} /> Detect &amp; apply
          </button>
          {feedMsg && <span className="hint">{feedMsg}</span>}
        </div>
      </section>

      <section className="card">
        <div className="card-title">Token type</div>
        <div className="kind-grid">
          {AUTH_KINDS.map((k) => (
            <button key={k.id} className={`kind ${s.kind === k.id ? 'on' : ''}`} onClick={() => set({ kind: k.id })}>
              <strong>{k.label}</strong>
              <span>{k.hint}</span>
            </button>
          ))}
        </div>

        {s.kind === 'bearer' && (
          <div className="fields">
            <label className="f narrow">
              <span>Scheme</span>
              <input value={s.scheme} onChange={(e) => set({ scheme: e.target.value })} placeholder="Bearer" />
            </label>
            <label className="f">
              <span>Token</span>
              <textarea className="token" value={s.token} spellCheck={false} onChange={(e) => set({ token: e.target.value.trim() })} placeholder="eyJhbGciOi…" />
            </label>
          </div>
        )}
        {s.kind === 'cookie' && (
          <label className="f">
            <span>Cookie header</span>
            <textarea className="token" value={s.cookies} spellCheck={false} onChange={(e) => set({ cookies: e.target.value })} placeholder="session=abc123; csrftoken=xyz" />
          </label>
        )}
        {s.kind === 'apiKey' && (
          <div className="fields">
            <label className="f narrow">
              <span>Name</span>
              <input value={s.keyName} onChange={(e) => set({ keyName: e.target.value })} />
            </label>
            <label className="f narrow">
              <span>Sent in</span>
              <div className="seg">
                {(['header', 'query'] as const).map((w) => (
                  <button key={w} className={s.keyIn === w ? 'on' : ''} onClick={() => set({ keyIn: w })}>
                    {w}
                  </button>
                ))}
              </div>
            </label>
            <label className="f">
              <span>Key</span>
              <input value={s.token} spellCheck={false} onChange={(e) => set({ token: e.target.value })} />
            </label>
          </div>
        )}
        {s.kind === 'basic' && (
          <div className="fields">
            <label className="f">
              <span>Username</span>
              <input value={s.username} onChange={(e) => set({ username: e.target.value })} />
            </label>
            <label className="f">
              <span>Password</span>
              <input type="password" value={s.password} onChange={(e) => set({ password: e.target.value })} />
            </label>
          </div>
        )}

        {jwt && (
          <div className="jwt">
            <div className="jwt-head">
              <span className="pill">JWT · {String(jwt.header.alg ?? '?')}</span>
              {jwt.exp && <span className={`pill ${jwt.exp * 1000 < Date.now() ? 'bad' : 'good'}`}>{relTime(jwt.exp)}</span>}
              {['sub', 'role', 'roles', 'scope', 'email', 'user_id', 'uid'].map((k) =>
                jwt.payload[k] != null ? (
                  <span key={k} className="pill dim">
                    {k}: {String(JSON.stringify(jwt.payload[k])).replace(/^"|"$/g, '').slice(0, 40)}
                  </span>
                ) : null,
              )}
            </div>
            <pre>{JSON.stringify(jwt.payload, null, 2)}</pre>
          </div>
        )}
      </section>

      <section className="card">
        <div className="card-title">Extra headers</div>
        <p className="hint">Sent with every request in this session, e.g. a CSRF token or tenant header. They replace request headers with the same name.</p>
        <KVTable rows={s.headers} onChange={(headers) => set({ headers })} keyPlaceholder="X-CSRF-Token" />
      </section>

      <section className="card">
        <div className="card-title">Variables</div>
        <p className="hint">
          Use <code className="var">{'{{name}}'}</code> anywhere in a request (URL, headers, body, GraphQL variables). <code className="var">{'{{token}}'}</code> and{' '}
          <code className="var">{'{{session}}'}</code> are always available. Handy for this user’s own IDs.
        </p>
        <KVTable rows={s.vars} onChange={(vars) => set({ vars })} keyPlaceholder="userId" valuePlaceholder="1042" />
      </section>

      <section className="card">
        <div className="card-title">What gets sent</div>
        <div className="sent">
          {preview.headers.map((h, i) => (
            <div key={i}>
              <span>{h.key}</span>
              <code>{h.value.length > 90 ? h.value.slice(0, 90) + '…' : h.value}</code>
            </div>
          ))}
          {preview.query.map((q, i) => (
            <div key={'q' + i}>
              <span>?{q.key}</span>
              <code>{q.value}</code>
            </div>
          ))}
          {!preview.headers.length && !preview.query.length && <p className="hint">Nothing yet — fill in a token above.</p>}
        </div>
      </section>
    </div>
  );
}
