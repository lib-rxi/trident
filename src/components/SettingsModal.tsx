import { DEFAULT_SETTINGS, type Settings } from '../types';

type NumKey = { [K in keyof Settings]: Settings[K] extends number ? K : never }[keyof Settings];

const NUMS: { k: NumKey; label: string; help: string; min: number }[] = [
  { k: 'concurrency', label: 'Concurrency', help: 'Requests in flight at once.', min: 1 },
  { k: 'delayMs', label: 'Delay between requests (ms)', help: 'Minimum gap between request starts, across all workers. 100 ms ≈ 10 req/s max.', min: 0 },
  { k: 'jitterMs', label: 'Random jitter (ms)', help: 'Extra random 0…N ms added to each gap so traffic looks less robotic.', min: 0 },
  { k: 'timeoutMs', label: 'Timeout (ms)', help: 'Per request, including reading the body.', min: 1 },
  { k: 'maxRequests', label: 'Max requests per run', help: '0 = no cap. A safety net for big cluster-bomb runs.', min: 0 },
  { k: 'bodyPreviewBytes', label: 'Body kept per response (bytes)', help: 'Longer bodies are truncated in the UI; length is still exact.', min: 256 },
];

export function SettingsModal({ settings, onChange, onClose }: { settings: Settings; onChange: (s: Settings) => void; onClose: () => void }) {
  const rate = settings.delayMs > 0 ? (1000 / (settings.delayMs + settings.jitterMs / 2)).toFixed(1) : '∞';
  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <div className="modal" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Settings</h2>
          <button className="icon ghost" onClick={onClose}>×</button>
        </div>
        <h3>Throttle</h3>
        <div className="settings-grid">
          {NUMS.map(({ k, label, help, min }) => (
            <label key={k}>
              <span>{label}</span>
              <input type="number" min={min} value={settings[k]} onChange={(e) => onChange({ ...settings, [k]: Math.max(min, +e.target.value || 0) })} />
              <small>{help}</small>
            </label>
          ))}
        </div>
        <p className="muted small">≈ {rate} requests/second at most with these settings.</p>
        <h3>Network</h3>
        <div className="settings-grid">
          <label>
            <span>Proxy</span>
            <input placeholder="http://127.0.0.1:8080" value={settings.proxy} onChange={(e) => onChange({ ...settings, proxy: e.target.value })} />
            <small>Send traffic through Burp/ZAP/mitmproxy. Leave empty for direct.</small>
          </label>
          <Toggle label="Follow redirects" checked={settings.followRedirects} onChange={(v) => onChange({ ...settings, followRedirects: v })} help="Off shows 30x responses as they are." />
          <Toggle label="Back off on 429" checked={settings.backoffOn429} onChange={(v) => onChange({ ...settings, backoffOn429: v })} help="Pause all workers (Retry-After or 2/4/8 s) and retry up to 3 times." />
          <Toggle label="Accept invalid TLS certificates" checked={settings.insecureTls} onChange={(v) => onChange({ ...settings, insecureTls: v })} help="For self-signed test hosts or an intercepting proxy." />
        </div>
        <div className="modal-foot">
          <button className="ghost" onClick={() => onChange(DEFAULT_SETTINGS)}>Reset to defaults</button>
          <button className="primary" onClick={onClose}>Done</button>
        </div>
      </div>
    </div>
  );
}

function Toggle({ label, checked, onChange, help }: { label: string; checked: boolean; onChange: (v: boolean) => void; help: string }) {
  return (
    <label className="toggle">
      <span>
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} /> {label}
      </span>
      <small>{help}</small>
    </label>
  );
}
