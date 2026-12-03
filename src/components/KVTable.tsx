import { useRef } from 'react';
import { setActiveField } from '../markable';
import { kv, type KV } from '../types';

/** A text input that can be the target of "Mark §". */
export function MInput({
  value,
  onChange,
  className = '',
  ...rest
}: { value: string; onChange: (v: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange'>) {
  const el = useRef<HTMLInputElement>(null);
  const cb = useRef(onChange);
  cb.current = onChange;
  const marked = /§[^§]+§/.test(value);
  return (
    <input
      {...rest}
      ref={el}
      value={value}
      spellCheck={false}
      className={`${className} ${marked ? 'has-marker' : ''}`}
      onChange={(e) => onChange(e.target.value)}
      onFocus={() =>
        setActiveField({
          getSel: () => {
            const i = el.current!;
            const from = i.selectionStart ?? i.value.length;
            const to = i.selectionEnd ?? from;
            return { text: i.value.slice(from, to), from, to };
          },
          replace: (from, to, text) => {
            const v = el.current!.value;
            cb.current(v.slice(0, from) + text + v.slice(to));
          },
          focus: () => el.current?.focus(),
        })
      }
    />
  );
}

export function KVTable({
  rows,
  onChange,
  keyPlaceholder = 'name',
  valuePlaceholder = 'value',
  suggestions,
}: {
  rows: KV[];
  onChange: (rows: KV[]) => void;
  keyPlaceholder?: string;
  valuePlaceholder?: string;
  suggestions?: string[];
}) {
  const listId = useRef('kv-' + Math.random().toString(36).slice(2)).current;
  const update = (id: string, patch: Partial<KV>) => onChange(rows.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  // Always keep one empty row at the end for quick entry.
  const ghost = useRef(kv());
  if (rows.some((r) => r.id === ghost.current.id)) ghost.current = kv();
  const display = rows.length && !rows[rows.length - 1].key && !rows[rows.length - 1].value ? rows : [...rows, ghost.current];
  return (
    <div className="kv">
      {suggestions && (
        <datalist id={listId}>
          {suggestions.map((s) => (
            <option key={s} value={s} />
          ))}
        </datalist>
      )}
      {display.map((r, i) => {
        const isGhost = i === display.length - 1 && !rows.includes(r);
        const set = (patch: Partial<KV>) => (isGhost ? onChange([...rows, { ...r, ...patch }]) : update(r.id, patch));
        return (
          <div key={r.id} className={`kv-row ${r.enabled ? '' : 'off'}`}>
            <input
              type="checkbox"
              checked={r.enabled}
              disabled={isGhost}
              onChange={(e) => set({ enabled: e.target.checked })}
            />
            <MInput value={r.key} placeholder={keyPlaceholder} list={suggestions ? listId : undefined} onChange={(key) => set({ key })} />
            <MInput value={r.value} placeholder={valuePlaceholder} onChange={(value) => set({ value })} />
            <button className="icon ghost" disabled={isGhost} title="Remove" onClick={() => onChange(rows.filter((x) => x.id !== r.id))}>
              ×
            </button>
          </div>
        );
      })}
    </div>
  );
}
