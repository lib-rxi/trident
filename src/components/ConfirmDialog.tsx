import { useEffect, useState } from 'react';

// window.confirm() is a no-op (returns false) in the Tauri WebView, so use an in-app dialog.
type Choice = { id: string; label: string; kind?: 'primary' | 'danger' };
type Pending = { message: string; choices: Choice[]; resolve: (id: string | null) => void };
let show: ((p: Pending) => void) | null = null;

/** Shows a message with buttons; resolves to the chosen id, or null on Esc / click outside. The last choice is the default (Enter). */
export function askChoice(message: string, choices: Choice[]): Promise<string | null> {
  return new Promise((resolve) => (show ? show({ message, choices, resolve }) : resolve(window.confirm(message) ? choices[choices.length - 1].id : null)));
}

export async function askConfirm(message: string): Promise<boolean> {
  return (await askChoice(message, [{ id: 'cancel', label: 'Cancel' }, { id: 'ok', label: 'OK', kind: 'primary' }])) === 'ok';
}

export function ConfirmHost() {
  const [p, setP] = useState<Pending | null>(null);
  useEffect(() => {
    show = setP;
    return () => void (show = null);
  }, []);
  useEffect(() => {
    if (!p) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') done(null);
      if (e.key === 'Enter') done(p.choices[p.choices.length - 1].id);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  if (!p) return null;
  const done = (id: string | null) => (p.resolve(id === 'cancel' ? null : id), setP(null));
  return (
    <div className="modal-bg" onMouseDown={() => done(null)}>
      <div className="modal" style={{ width: 440 }} onMouseDown={(e) => e.stopPropagation()}>
        <p style={{ margin: 0, whiteSpace: 'pre-line' }}>{p.message}</p>
        <div className="modal-foot" style={{ justifyContent: 'flex-end', gap: 8 }}>
          {p.choices.map((c, i) => (
            <button key={c.id} className={c.kind === 'primary' ? 'primary' : c.kind === 'danger' ? 'ghost danger-text' : 'ghost'} autoFocus={i === p.choices.length - 1} onClick={() => done(c.id)}>
              {c.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
