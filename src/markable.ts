/**
 * Tracks the last focused editable field so the "Mark §" button and the
 * Ctrl/Cmd+Shift+M shortcut can wrap that field's selection in a fuzz marker.
 */
export interface Markable {
  getSel(): { text: string; from: number; to: number };
  replace(from: number, to: number, text: string): void;
  focus(): void;
}

let active: Markable | null = null;
export const setActiveField = (m: Markable) => {
  active = m;
};
export const getActiveField = () => active;
