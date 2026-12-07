import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';

type Props = {
  newRest: () => void;
  newGraphql: () => void;
  newFlow: () => void;
};

/** Start page: one big + that offers a new REST request, GraphQL request or flow. */
export default function HomeView({ newRest, newGraphql, newFlow }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [open]);

  const pick = (fn: () => void) => () => (setOpen(false), fn());

  return (
    <div className="home-view">
      <div className="home-new" ref={ref}>
        <button className={`home-plus ${open ? 'on' : ''}`} title="Create new" onClick={() => setOpen(!open)}>
          <Icon name="plus" size={48} />
        </button>
        <div className="home-label">Create new</div>
        {open && (
          <div className="home-menu">
            <button onClick={pick(newRest)}>
              <Icon name="rest" size={16} className="req-kind k-rest" /> REST request
            </button>
            <button onClick={pick(newGraphql)}>
              <Icon name="graphql" size={16} className="req-kind k-gql" /> GraphQL request
            </button>
            <button onClick={pick(newFlow)}>
              <Icon name="flow" size={16} className="req-kind k-flow" /> Flow
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
