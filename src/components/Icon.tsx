const PATHS: Record<string, string> = {
  requests: 'M4 6h16M4 12h16M4 18h10',
  sessions: 'M15 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0ZM5 20a7 7 0 0 1 14 0M19 8v4M21 10h-4',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-2-1.2L14.5 3h-5l-.4 2.6a7.6 7.6 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.4 7.4 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7.6 7.6 0 0 0 2 1.2l.4 2.6h5l.4-2.6a7.6 7.6 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z',
  plus: 'M12 5v14M5 12h14',
  play: 'M7 5v14l11-7z',
  stop: 'M7 7h10v10H7z',
  send: 'M5 12h13M13 6l6 6-6 6',
  mark: 'M9 4 7 20M17 4l-2 16M4 9h16M3 15h16',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  trash: 'M5 7h14M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  close: 'M6 6l12 12M18 6 6 18',
  key: 'M14 10a4 4 0 1 0-3.9 4H11v2h2v2h2v-2l-1-1v-1.1A4 4 0 0 0 14 10Z',
  bolt: 'M13 3 4 14h7l-1 7 9-11h-7z',
  shield: 'M12 3 5 6v6c0 4 3 7.5 7 9 4-1.5 7-5 7-9V6z',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  chevron: 'm9 6 6 6-6 6',
  back: 'M19 12H6M11 6l-6 6 6 6',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM20 20l-4-4',
  sidebar: 'M4 5h16v14H4zM9.5 5v14',
  schema: 'M12 3 4 7.5v9L12 21l8-4.5v-9zM12 12l8-4.5M12 12v9M12 12 4 7.5',
  flow: 'M5 6h4v4H5zM15 14h4v4h-4zM9 8h3a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2',
  layout: 'M4 5h6v5H4zM14 5h6v5h-6zM9 14h6v5H9zM7 10v2h10v-2M12 12v2',
  undo: 'M9 14 4 9l5-5M4 9h10a6 6 0 0 1 0 12h-3',
  redo: 'm15 14 5-5-5-5M20 9H10a6 6 0 0 0 0 12h3',
  collection: 'M4 7a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z',
  home: 'M4 10.5 12 4l8 6.5V20H4zM10 20v-5h4v5',
  chevdown: 'm6 9 6 6 6-6',
  rest: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18ZM3.5 9h17M3.5 15h17M12 3c-2.8 3-2.8 15 0 18M12 3c2.8 3 2.8 15 0 18',
  graphql: 'M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9zM12 3 4.2 16.5h15.6z',
  terminal: 'M4 5h16v14H4zM8 10l3 2-3 2M13 15h3',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  expand: 'M14 4h6v6M20 4l-8 8M10 20H4v-6',
  save: 'M5 3h11l3 3v15H5zM8 3v5h7V3M8 21v-7h8v7',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v1H3zM3 10h18l-2 9H5z',
  share: 'M12 15V4M7 9l5-5 5 5M5 14v6h14v-6',
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21a8 8 0 0 1 16 0',
};

export function Icon({ name, size = 16, className = '' }: { name: keyof typeof PATHS | string; size?: number; className?: string }) {
  const fill = name === 'play' || name === 'stop' || name === 'bolt';
  return (
    <svg
      className={`ico ${className}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={fill ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={fill ? 0 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={PATHS[name] ?? ''} />
    </svg>
  );
}
