import { createContext } from 'react';
import type { Session } from './sessions';

export const SessionsCtx = createContext<{ sessions: Session[]; update: (s: Session) => void }>({ sessions: [], update: () => {} });
