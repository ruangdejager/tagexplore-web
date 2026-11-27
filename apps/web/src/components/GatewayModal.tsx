import { useState } from 'react';

/**
 * "lat, lon" in decimal degrees, as copied out of Google Maps or typed —
 * a comma, a space or both between them. Null for anything that is not a real
 * position (out of range, or the (0, 0) "no fix" sentinel).
 */
export function parseLatLon(text: string): { lat: number; lon: number } | null {
  const parts = text.trim().split(/[\s,;]+/).filter(Boolean);
  if (parts.length !== 2) return null;
  const lat = Number(parts[0]);
  const lon = Number(parts[1]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180 || (lat === 0 && lon === 0)) return null;
  return { lat, lon };
}

export function formatLatLon(lat: number, lon: number): string {
  return `${lat.toFixed(6)}, ${lon.toFixed(6)}`;
}

export interface GatewayDraft {
  name: string;
  gatewayId: string | null;
  lat: number;
  lon: number;
}

/**
 * Places a LoRaWAN gateway on the organisation's map. Opened from a right-click
 * on the map with that spot filled in; the coordinates stay editable.
 */
export function GatewayModal({
  orgName,
  lat,
  lon,
  onClose,
  onSave,
}: {
  orgName: string;
  lat: number;
  lon: number;
  onClose: () => void;
  onSave: (draft: GatewayDraft) => Promise<void>;
}): JSX.Element {
  const [name, setName] = useState('');
  const [gatewayId, setGatewayId] = useState('');
  const [coords, setCoords] = useState(formatLatLon(lat, lon));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (): Promise<void> => {
    const position = parseLatLon(coords);
    if (!name.trim()) return setError('Give the gateway a name.');
    if (!position) return setError('Coordinates must be "lat, lon" in decimal degrees.');
    setBusy(true);
    setError(null);
    try {
      await onSave({ name: name.trim(), gatewayId: gatewayId.trim() || null, ...position });
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not add the gateway.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Add gateway</h2>
          <button className="pill" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="modal-hint">A LoRaWAN gateway on {orgName}&rsquo;s map.</p>
        <form
          className="admin-form gateway-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Hill mast" autoFocus />
          </label>
          <label>
            Coordinates
            <input value={coords} onChange={(e) => setCoords(e.target.value)} placeholder="-33.950000, 18.850000" />
          </label>
          <label title="Ties it to a TTN gateway: its uplinks are then drawn from here, even when it keeps its own location private">
            TTN gateway id (optional)
            <input value={gatewayId} onChange={(e) => setGatewayId(e.target.value)} placeholder="eui-b827ebfffe000000" />
          </label>
          <button className="button-primary" type="submit" disabled={busy}>
            {busy ? '…' : 'Add'}
          </button>
        </form>
        {error && <p className="modal-error">{error}</p>}
      </div>
    </div>
  );
}
