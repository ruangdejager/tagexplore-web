import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  describeSchedule,
  formatAge,
  formatMinuteOfDay,
  parseGatewayCsv,
  parseMinuteOfDay,
  shortDeviceId,
} from '@tagexplore/core';
import * as api from '../api.js';
import { IdentityCell, IdentityEvidenceRow, pushStatusClass } from './DeviceIdentity.js';
import { formatLatLon, parseLatLon } from './GatewayModal.js';
import { MODE_LABEL } from './ModeMismatchPanel.js';
import type {
  AdminUserRow,
  DeviceRow,
  DiscoveryMode,
  ManualGatewayRow,
  ModeMismatchRow,
  OrgAccessRequestRow,
  OrgTagRow,
  OrganisationRow,
  TtnApplicationRow,
  UnclaimedTagRow,
  UserRole,
} from '../api.js';

interface Props {
  currentUserId: string;
  onClose: () => void;
  /** Called after a change that the map behind this panel should pick up. */
  onDataChanged: () => void;
}

type Tab = 'orgs' | 'users' | 'devices' | 'lorawan' | 'tags' | 'requests';

const TABS: Array<{ id: Tab; label: string }> = [
  { id: 'orgs', label: 'Organisations' },
  { id: 'users', label: 'Users' },
  { id: 'devices', label: 'Devices' },
  { id: 'lorawan', label: 'LoRaWAN' },
  { id: 'tags', label: 'Tags' },
  { id: 'requests', label: 'Requests' },
];

const ROLES: UserRole[] = ['client', 'dev', 'admin'];

function seenLabel(ms: number | null): string {
  return ms === null ? 'never' : `${formatAge(Date.now() - ms)} ago`;
}

export function AdminPanel({ currentUserId, onClose, onDataChanged }: Props): JSX.Element {
  const [tab, setTab] = useState<Tab>('orgs');
  const [orgs, setOrgs] = useState<OrganisationRow[]>([]);
  const [pendingRequestCount, setPendingRequestCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadOrgs = useCallback(() => {
    api
      .fetchOrgs()
      .then((res) => setOrgs(res.orgs))
      .catch((err: unknown) => setError(err instanceof Error ? err.message : 'Could not load organisations.'));
  }, []);

  useEffect(loadOrgs, [loadOrgs]);

  // Counts both explicit "join this org" requests and plain signups that
  // never picked one — a fresh account has nothing to do to be counted here,
  // so this badge is what makes signing up alone reach the admin.
  const loadPendingCount = useCallback(() => {
    Promise.all([api.fetchAdminOrgRequests(), api.fetchAdminUsers()])
      .then(([reqRes, usersRes]) => {
        const requestedIds = new Set(reqRes.requests.map((r) => r.userId));
        const unassigned = usersRes.users.filter((u) => u.orgs.length === 0 && !requestedIds.has(u.id)).length;
        setPendingRequestCount(reqRes.requests.length + unassigned);
      })
      .catch(() => setPendingRequestCount(0));
  }, []);

  useEffect(loadPendingCount, [loadPendingCount]);

  /** Every mutating call in this panel funnels through here, so one place owns
   *  error reporting, the success notice, and telling the map to reload. */
  const run = useCallback(
    async (action: () => Promise<unknown>, message?: string): Promise<void> => {
      setError(null);
      setNotice(null);
      try {
        await action();
        if (message) setNotice(message);
        loadOrgs();
        loadPendingCount();
        onDataChanged();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'That did not work.');
      }
    },
    [loadOrgs, loadPendingCount, onDataChanged],
  );

  return (
    <div className="modal-overlay" onClick={onClose}>
      <div className="modal modal-wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>Admin</h2>
          <span className="modal-count">{orgs.length} organisations</span>
          <button className="pill" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="admin-tabs">
          {TABS.map((t) => (
            <button key={t.id} className="pill" data-on={tab === t.id ? '1' : '0'} onClick={() => setTab(t.id)}>
              {t.label}
              {t.id === 'requests' && pendingRequestCount > 0 ? ` (${pendingRequestCount})` : ''}
            </button>
          ))}
        </div>

        {error && <p className="modal-error">{error}</p>}
        {notice && <p className="modal-ok">{notice}</p>}

        {tab === 'orgs' && <OrgsTab orgs={orgs} run={run} />}
        {tab === 'users' && <UsersTab orgs={orgs} currentUserId={currentUserId} run={run} />}
        {tab === 'devices' && <DevicesTab orgs={orgs} run={run} />}
        {tab === 'lorawan' && <LoRaWanTab orgs={orgs} run={run} />}
        {tab === 'tags' && <TagsTab orgs={orgs} run={run} />}
        {tab === 'requests' && <RequestsTab orgs={orgs} run={run} />}
      </div>
    </div>
  );
}

type Run = (action: () => Promise<unknown>, message?: string) => Promise<void>;

// --- Organisations ----------------------------------------------------------

function OrgsTab({ orgs, run }: { orgs: OrganisationRow[]; run: Run }): JSX.Element {
  const [name, setName] = useState('');
  const [mismatches, setMismatches] = useState<ModeMismatchRow[]>([]);
  const reloadMismatches = (): void => {
    api.fetchAdminModeMismatches().then((res) => setMismatches(res.mismatches)).catch(() => setMismatches([]));
  };
  useEffect(reloadMismatches, [orgs]);
  const refusedFor = (orgId: string): number =>
    new Set(mismatches.filter((m) => m.orgId === orgId).map((m) => `${m.deviceImei}|${m.sender}`)).size;

  return (
    <>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!name.trim()) return;
          void run(() => api.createOrg(name.trim()), `Added ${name.trim()}.`).then(() => setName(''));
        }}
      >
        <label>
          New organisation
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Groenvley" />
        </label>
        <button className="button-primary" type="submit">
          Add
        </button>
      </form>

      <table className="admin-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Users</th>
            <th>Devices</th>
            <th>Tags</th>
            <th title="An organisation runs one discovery mode; data in the other is refused and listed for it">
              Discovery mode
            </th>
            <th />
          </tr>
        </thead>
        <tbody>
          {orgs.map((org) => (
            <tr key={org.id}>
              <td>
                <input
                  defaultValue={org.name}
                  onBlur={(e) => {
                    const next = e.target.value.trim();
                    if (next && next !== org.name) void run(() => api.renameOrg(org.id, next), 'Renamed.');
                  }}
                />
              </td>
              <td className="mono">{org.userCount}</td>
              <td className="mono">{org.deviceCount}</td>
              <td className="mono">{org.tagCount}</td>
              <td>
                <select
                  value={org.discoveryMode ?? ''}
                  onChange={(e) => {
                    const next = e.target.value === '' ? null : (e.target.value as DiscoveryMode);
                    void run(
                      () => api.setOrgDiscoveryMode(org.id, next),
                      next ? `${org.name} now accepts ${MODE_LABEL[next]} only.` : `${org.name} accepts both modes.`,
                    );
                  }}
                >
                  <option value="">Not set (accept both)</option>
                  <option value="advanced">{MODE_LABEL.advanced}</option>
                  <option value="basic">{MODE_LABEL.basic}</option>
                </select>
                {refusedFor(org.id) > 0 && (
                  <div className="admin-subtle">
                    {refusedFor(org.id)} refused ·{' '}
                    <button
                      className="link-button"
                      onClick={() =>
                        void run(() => api.clearModeMismatches(org.id), `Cleared ${org.name}'s refused list.`).then(
                          reloadMismatches,
                        )
                      }
                    >
                      clear
                    </button>
                  </div>
                )}
              </td>
              <td>
                <div className="actions">
                  <button
                    className="button-danger"
                    onClick={() => {
                      // Deleting an organisation takes its devices and all of
                      // their readings with it, so make that explicit first.
                      const ok = window.confirm(
                        `Delete ${org.name}? Its ${org.deviceCount} device(s) and every reading they collected go with it. This cannot be undone.`,
                      );
                      if (ok) void run(() => api.deleteOrg(org.id), `Deleted ${org.name}.`);
                    }}
                  >
                    Delete
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

// --- LoRaWAN (TTN) ------------------------------------------------------------

/**
 * Gateways placed on an organisation's map by hand: by typing coordinates
 * here, or by right-clicking the map. Tied to a TTN gateway id, one also
 * places that gateway's uplinks, which is how a gateway that keeps its own
 * location private still gets drawn.
 */
function ManualGateways({ orgs, run }: { orgs: OrganisationRow[]; run: Run }): JSX.Element {
  const [rows, setRows] = useState<ManualGatewayRow[]>([]);
  const [orgId, setOrgId] = useState('');
  const [name, setName] = useState('');
  const [gatewayId, setGatewayId] = useState('');
  const [coords, setCoords] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [importReport, setImportReport] = useState<string[] | null>(null);

  const reload = useCallback(() => {
    api
      .fetchManualGateways()
      .then((res) => setRows(res.gateways))
      .catch(() => setRows([]));
  }, []);
  useEffect(reload, [reload]);

  const chosenOrg = orgId || orgs[0]?.id || '';

  return (
    <>
      <h3 className="admin-section-title">Gateways</h3>
      <p className="modal-hint">
        Place a LoRaWAN gateway by coordinates, or right-click the map and pick <em>Add gateway here</em>. With a TTN
        gateway id it also positions that gateway when it keeps its own location private.
      </p>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          const position = parseLatLon(coords);
          if (!name.trim()) return setFormError('Give the gateway a name.');
          if (!position) return setFormError('Coordinates must be "lat, lon" in decimal degrees.');
          setFormError(null);
          void run(
            () => api.createManualGateway({ orgId: chosenOrg, name: name.trim(), gatewayId: gatewayId.trim() || null, ...position }),
            `Placed ${name.trim()}.`,
          ).then(() => {
            setName('');
            setGatewayId('');
            setCoords('');
            reload();
          });
        }}
      >
        <label>
          Organisation
          <select value={chosenOrg} onChange={(e) => setOrgId(e.target.value)}>
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Hill mast" />
        </label>
        <label>
          Coordinates
          <input value={coords} onChange={(e) => setCoords(e.target.value)} placeholder="-33.950000, 18.850000" />
        </label>
        <label>
          TTN gateway id (optional)
          <input value={gatewayId} onChange={(e) => setGatewayId(e.target.value)} placeholder="eui-b827ebfffe000000" />
        </label>
        <button className="button-primary" type="submit">
          Add
        </button>
      </form>
      {formError && <p className="modal-error">{formError}</p>}

      <div className="admin-form">
        <label>
          Import CSV into {orgs.find((o) => o.id === chosenOrg)?.name ?? 'the organisation above'}
          <input
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => {
              const input = e.target;
              const file = input.files?.[0];
              input.value = '';
              if (!file) return;
              setImportReport(null);
              void file.text().then((text) => {
                const parsed = parseGatewayCsv(text);
                const orgName = orgs.find((o) => o.id === chosenOrg)?.name ?? chosenOrg;
                if (parsed.rows.length === 0) {
                  setImportReport(['No gateways read from that file.', ...parsed.errors]);
                  return;
                }
                const unreadable = parsed.errors.length > 0 ? ` ${parsed.errors.length} line(s) could not be read.` : '';
                if (!window.confirm(`Place ${parsed.rows.length} gateways from ${file.name} on the ${orgName} map?${unreadable}`)) return;
                void run(async () => {
                  const res = await api.importManualGateways({
                    orgId: chosenOrg,
                    gateways: parsed.rows.map(({ name: n, gatewayId: g, lat, lon }) => ({ name: n, gatewayId: g, lat, lon })),
                  });
                  setImportReport([
                    `${orgName}: ${res.created} added, ${res.updated} updated, ${res.unchanged} unchanged, ${res.skipped.length + parsed.errors.length} skipped.`,
                    ...parsed.errors,
                    ...res.skipped.map((s) => `${s.name}: ${s.reason}`),
                  ]);
                }).then(reload);
              });
            }}
          />
        </label>
      </div>
      <p className="modal-hint">
        Columns by header: <code>label</code> or <code>name</code>, <code>latitude</code>, <code>longitude</code>, and
        optionally <code>gateway_id</code>. Importing again updates gateways already placed instead of adding them twice.
      </p>
      {importReport && (
        <ul className="modal-hint">
          {importReport.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}

      {rows.length > 0 && (
        <table className="admin-table">
          <thead>
            <tr>
              <th>Organisation</th>
              <th>Name</th>
              <th>Coordinates</th>
              <th>TTN gateway id</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((g) => (
              <tr key={g.id}>
                <td>{g.orgName ?? g.orgId}</td>
                <td>
                  <input
                    defaultValue={g.name}
                    onBlur={(e) => {
                      const next = e.target.value.trim();
                      if (next && next !== g.name) void run(() => api.updateManualGateway(g.id, { name: next }), 'Renamed.').then(reload);
                    }}
                  />
                </td>
                <td>
                  <input
                    className="mono"
                    defaultValue={formatLatLon(g.lat, g.lon)}
                    onBlur={(e) => {
                      const position = parseLatLon(e.target.value);
                      if (!position) {
                        e.target.value = formatLatLon(g.lat, g.lon);
                        return;
                      }
                      if (position.lat !== g.lat || position.lon !== g.lon) {
                        void run(() => api.updateManualGateway(g.id, position), 'Moved.').then(reload);
                      }
                    }}
                  />
                </td>
                <td>
                  <input
                    className="mono"
                    defaultValue={g.gatewayId ?? ''}
                    placeholder="—"
                    onBlur={(e) => {
                      const next = e.target.value.trim() || null;
                      if (next !== g.gatewayId) void run(() => api.updateManualGateway(g.id, { gatewayId: next }), 'Saved.').then(reload);
                    }}
                  />
                </td>
                <td>
                  <div className="actions">
                    <button
                      className="button-danger"
                      onClick={() => {
                        if (window.confirm(`Remove ${g.name} from ${g.orgName ?? 'the'} map?`)) {
                          void run(() => api.deleteManualGateway(g.id), `Removed ${g.name}.`).then(reload);
                        }
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

/**
 * TTN applications and the organisation each one's uplinks belong to. A tag
 * reporting over LoRaWAN names no reader, so this mapping is what places its
 * readings: each application gets a virtual reader, `ttn:<application id>`,
 * which then shows up in Devices like any other.
 */
function LoRaWanTab({ orgs, run }: { orgs: OrganisationRow[]; run: Run }): JSX.Element {
  const [apps, setApps] = useState<TtnApplicationRow[]>([]);
  const [applicationId, setApplicationId] = useState('');
  const [orgId, setOrgId] = useState('');
  const [label, setLabel] = useState('');

  const reload = useCallback(() => {
    api
      .fetchTtnApplications()
      .then((res) => setApps(res.applications))
      .catch(() => setApps([]));
  }, []);
  useEffect(reload, [reload]);

  const firstOrg = orgs[0]?.id ?? '';
  const chosenOrg = orgId || firstOrg;

  return (
    <>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          const id = applicationId.trim();
          if (!id || !chosenOrg) return;
          void run(() => api.createTtnApplication(id, chosenOrg, label.trim()), `Mapped ${id}.`).then(() => {
            setApplicationId('');
            setLabel('');
            reload();
          });
        }}
      >
        <label>
          TTN application id
          <input value={applicationId} onChange={(e) => setApplicationId(e.target.value)} placeholder="farmranger-collars" />
        </label>
        <label>
          Organisation
          <select value={chosenOrg} onChange={(e) => setOrgId(e.target.value)}>
            {orgs.map((o) => (
              <option key={o.id} value={o.id}>
                {o.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Label
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Collars" />
        </label>
        <button className="button-primary" type="submit">
          Add
        </button>
      </form>

      <table className="admin-table">
        <thead>
          <tr>
            <th>Application</th>
            <th>Organisation</th>
            <th>Label</th>
            <th>Uplinks</th>
            <th>Last uplink</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {apps.map((a) => (
            <tr key={a.applicationId}>
              <td className="mono">{a.applicationId}</td>
              <td>
                <select
                  value={a.orgId}
                  onChange={(e) =>
                    void run(() => api.updateTtnApplication(a.applicationId, { orgId: e.target.value }), 'Moved.').then(reload)
                  }
                >
                  {orgs.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input
                  defaultValue={a.label}
                  onBlur={(e) => {
                    const next = e.target.value.trim();
                    if (next !== a.label) void run(() => api.updateTtnApplication(a.applicationId, { label: next }), 'Renamed.').then(reload);
                  }}
                />
              </td>
              <td className="mono">{a.uplinkCount}</td>
              <td className="mono">{seenLabel(a.lastUplinkAt)}</td>
              <td>
                <div className="actions">
                  <button
                    className="button-danger"
                    onClick={() => {
                      const ok = window.confirm(
                        `Unmap ${a.applicationId}? Its uplinks will be refused from now on. Readings already stored stay under ${a.deviceImei} in Devices.`,
                      );
                      if (ok) void run(() => api.deleteTtnApplication(a.applicationId), `Unmapped ${a.applicationId}.`).then(reload);
                    }}
                  >
                    Unmap
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <ManualGateways orgs={orgs} run={run} />
    </>
  );
}

// --- Users ------------------------------------------------------------------

/**
 * A user's organisation memberships as removable chips plus a one-at-a-time
 * "add" dropdown — the multi-select this replaced needed a ctrl/cmd-click to
 * do anything, which nobody discovers on their own.
 */
function OrgChipPicker({
  orgs,
  selectedIds,
  onAdd,
  onRemove,
}: {
  orgs: OrganisationRow[];
  selectedIds: string[];
  onAdd: (orgId: string) => void;
  onRemove: (orgId: string) => void;
}): JSX.Element {
  const nameFor = (id: string): string => orgs.find((o) => o.id === id)?.name ?? id;
  const remaining = orgs.filter((o) => !selectedIds.includes(o.id));

  return (
    <div className="org-chip-picker">
      <div className="chips">
        {selectedIds.length === 0 && <span className="org-chip-none">no organisations</span>}
        {selectedIds.map((id) => (
          <span key={id} className="chip org-chip">
            {nameFor(id)}
            <button type="button" aria-label={`Remove ${nameFor(id)}`} onClick={() => onRemove(id)}>
              ×
            </button>
          </span>
        ))}
      </div>
      {remaining.length > 0 && (
        <select
          value=""
          onChange={(e) => {
            if (e.target.value) onAdd(e.target.value);
            e.target.value = '';
          }}
        >
          <option value="">+ add organisation</option>
          {remaining.map((org) => (
            <option key={org.id} value={org.id}>
              {org.name}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

function UsersTab({
  orgs,
  currentUserId,
  run,
}: {
  orgs: OrganisationRow[];
  currentUserId: string;
  run: Run;
}): JSX.Element {
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [nonce, setNonce] = useState(0);
  const [passwordFor, setPasswordFor] = useState<string | null>(null);

  useEffect(() => {
    api.fetchAdminUsers().then((res) => setUsers(res.users)).catch(() => setUsers([]));
  }, [nonce]);

  const reload = (): void => setNonce((n) => n + 1);

  return (
    <>
      <NewUserForm orgs={orgs} run={run} reload={reload} />

      <table className="admin-table">
        <thead>
          <tr>
            <th>Username</th>
            <th>Organisations</th>
            <th>Access</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {users.map((user) => (
            <tr key={user.id}>
              <td className="mono">
                {user.username}
                {user.id === currentUserId && <span style={{ opacity: 0.6 }}> (you)</span>}
              </td>
              <td>
                <OrgChipPicker
                  orgs={orgs}
                  selectedIds={user.orgs.map((o) => o.id)}
                  onAdd={(orgId) => void run(() => api.addUserOrg(user.id, orgId)).then(reload)}
                  onRemove={(orgId) => void run(() => api.removeUserOrg(user.id, orgId)).then(reload)}
                />
              </td>
              <td>
                <select
                  value={user.role}
                  onChange={(e) => void run(() => api.updateUser(user.id, { role: e.target.value as UserRole })).then(reload)}
                >
                  {ROLES.map((role) => (
                    <option key={role} value={role}>
                      {role}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                {passwordFor === user.id ? (
                  <PasswordEditor
                    onCancel={() => setPasswordFor(null)}
                    onSet={(password) =>
                      void run(() => api.setUserPassword(user.id, password), 'Password changed.').then(() =>
                        setPasswordFor(null),
                      )
                    }
                  />
                ) : (
                  <div className="actions">
                    <button className="pill" onClick={() => setPasswordFor(user.id)}>
                      Change password
                    </button>
                    <button
                      className="button-danger"
                      onClick={() => {
                        if (window.confirm(`Delete the account "${user.username}"?`)) {
                          void run(() => api.deleteUser(user.id), 'Account deleted.').then(reload);
                        }
                      }}
                    >
                      Delete
                    </button>
                  </div>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <p className="modal-hint">
        <strong>client</strong> and <strong>dev</strong> both see only their organisations' whitelisted tags — the same
        access today, kept as separate labels for a difference that doesn't exist yet. <strong>admin</strong> — that, plus
        this panel and every organisation, regardless of what's listed for them above. A user can belong to any number of
        organisations — none, one, or several — and switches between them from the dropdown in the header. Anyone can
        sign up, but a new account sees nothing until it's placed in an organisation — here, by approving its request on
        the Requests tab, or added directly above.
      </p>
    </>
  );
}

/** A small inline form for an admin to create an account directly, already placed in organisations. */
function NewUserForm({ orgs, run, reload }: { orgs: OrganisationRow[]; run: Run; reload: () => void }): JSX.Element {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<UserRole>('client');
  const [orgIds, setOrgIds] = useState<string[]>([]);

  const submit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!username.trim() || password.length < 8) return;
    void run(() => api.createAdminUser(username.trim(), password, role, orgIds), `Added ${username.trim()}.`).then(
      () => {
        setUsername('');
        setPassword('');
        setRole('client');
        setOrgIds([]);
        reload();
      },
    );
  };

  return (
    <form className="admin-form" onSubmit={submit}>
      <label>
        Username
        <input value={username} onChange={(e) => setUsername(e.target.value)} placeholder="jsmith" />
      </label>
      <label>
        Password
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} />
      </label>
      <label>
        Access
        <select value={role} onChange={(e) => setRole(e.target.value as UserRole)}>
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
      </label>
      <label>
        Organisations
        <OrgChipPicker
          orgs={orgs}
          selectedIds={orgIds}
          onAdd={(orgId) => setOrgIds((prev) => [...prev, orgId])}
          onRemove={(orgId) => setOrgIds((prev) => prev.filter((id) => id !== orgId))}
        />
      </label>
      <button className="button-primary" type="submit">
        Add user
      </button>
    </form>
  );
}

/** Inline password field that replaces the row's action buttons until confirmed or cancelled. */
function PasswordEditor({ onCancel, onSet }: { onCancel: () => void; onSet: (password: string) => void }): JSX.Element {
  const [value, setValue] = useState('');

  return (
    <div className="actions" style={{ alignItems: 'center' }}>
      <input
        type="password"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="new password"
        minLength={8}
        autoFocus
        style={{ width: 140 }}
      />
      <button className="pill" disabled={value.length < 8} onClick={() => onSet(value)}>
        Set
      </button>
      <button className="pill" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
}

// --- Devices ----------------------------------------------------------------

function DevicesTab({ orgs, run }: { orgs: OrganisationRow[]; run: Run }): JSX.Element {
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [nonce, setNonce] = useState(0);
  const [imei, setImei] = useState('');
  const [label, setLabel] = useState('');
  const [radioId, setRadioId] = useState('');
  const [carriedTagId, setCarriedTagId] = useState('');
  const [orgId, setOrgId] = useState('');
  const [busyImei, setBusyImei] = useState<string | null>(null);
  // Which device's identity evidence is expanded, if any — one at a time, so
  // the table doesn't turn into a wall of candidate rows.
  const [openIdentity, setOpenIdentity] = useState<string | null>(null);

  useEffect(() => {
    api.fetchAdminDevices().then((res) => setDevices(res.devices)).catch(() => setDevices([]));
  }, [nonce]);

  const reload = (): void => setNonce((n) => n + 1);

  return (
    <>
      <form
        className="admin-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!imei.trim() || !orgId) return;
          void run(
            () => api.createDevice(imei.trim(), orgId, label.trim(), radioId.trim(), carriedTagId.trim()),
            `Added ${imei.trim()}.`,
          ).then(() => {
            setImei('');
            setLabel('');
            setRadioId('');
            setCarriedTagId('');
            reload();
          });
        }}
      >
        <label>
          IMEI
          <input value={imei} onChange={(e) => setImei(e.target.value)} placeholder="866049074634379" />
        </label>
        <label>
          Label
          <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="North reader" />
        </label>
        <label>
          Radio ID
          <input
            value={radioId}
            onChange={(e) => setRadioId(e.target.value)}
            placeholder="E20"
            title="This reader's own id, as it appears in a tag's RssiSrc column when the tag reached it directly. Left blank, it is worked out from the readings."
          />
        </label>
        <label>
          Carried tag
          <input
            value={carriedTagId}
            onChange={(e) => setCarriedTagId(e.target.value)}
            placeholder="3E1E"
            title="The ordinary tag on the same animal that carries this reader — its position stands in when the reader's own fix is too old to apply. Left blank, it is worked out from the readings."
          />
        </label>
        <label>
          Organisation
          <select value={orgId} onChange={(e) => setOrgId(e.target.value)}>
            <option value="">— pick one —</option>
            {orgs.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </select>
        </label>
        <button className="button-primary" type="submit">
          Add device
        </button>
      </form>

      <table className="admin-table">
        <thead>
          <tr>
            <th>IMEI</th>
            <th>Label</th>
            <th>Radio ID</th>
            <th>Carried tag</th>
            <th>Organisation</th>
            <th>Ingest</th>
            <th>First report</th>
            <th>Every</th>
            <th>Per day</th>
            <th>Offset</th>
            <th>Log read at</th>
            <th>Last ingest</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {devices.map((device) => {
            const pushed = device.effectiveIngestMode === 'push';
            return (
            <Fragment key={device.imei}>
            <tr>
              <td className="mono" title={device.imei}>
                …{shortDeviceId(device.imei)}
              </td>
              <td>
                <input
                  defaultValue={device.label}
                  onBlur={(e) => {
                    const next = e.target.value.trim();
                    if (next !== device.label) void run(() => api.updateDevice(device.imei, { label: next })).then(reload);
                  }}
                />
              </td>
              <IdentityCell
                device={device}
                field="radioId"
                title="This reader's own id, as it appears in a tag's RssiSrc column when the tag reached it directly. Clearing it hands the field back to the inference."
                expanded={openIdentity === device.imei}
                onToggleExpanded={() => setOpenIdentity((v) => (v === device.imei ? null : device.imei))}
                run={run}
                reload={reload}
              />
              <IdentityCell
                device={device}
                field="carriedTagId"
                title="The ordinary tag on the same animal that carries this reader. Clearing it hands the field back to the inference; “no tag” states that there is none to find."
                expanded={openIdentity === device.imei}
                onToggleExpanded={() => setOpenIdentity((v) => (v === device.imei ? null : device.imei))}
                run={run}
                reload={reload}
              />
              <td>
                <select
                  value={device.orgId}
                  onChange={(e) => void run(() => api.updateDevice(device.imei, { orgId: e.target.value })).then(reload)}
                >
                  {orgs.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                {/* The auto option names what it currently resolves to, so the
                    table answers "is this one being scraped?" without anyone
                    having to reason about the grace period. */}
                <select
                  value={device.ingestMode}
                  title={
                    device.lastPushAt === null
                      ? 'This reader has never pushed a campaign.'
                      : `Last push ${seenLabel(device.lastPushAt)}.`
                  }
                  onChange={(e) =>
                    void run(() =>
                      api.updateDevice(device.imei, { ingestMode: e.target.value as DeviceRow['ingestMode'] }),
                    ).then(reload)
                  }
                >
                  <option value="auto">auto ({device.effectiveIngestMode})</option>
                  <option value="push">push</option>
                  <option value="scrape">scrape</option>
                </select>
              </td>
              <td className="mono" data-dead={pushed ? '1' : '0'}>
                <input
                  disabled={pushed}
                  type="time"
                  defaultValue={formatMinuteOfDay(device.reportStartMinute)}
                  onBlur={(e) => {
                    const minute = parseMinuteOfDay(e.target.value);
                    if (minute !== null && minute !== device.reportStartMinute) {
                      void run(() => api.updateDevice(device.imei, { reportStartMinute: minute })).then(reload);
                    }
                  }}
                />
              </td>
              <td className="mono" style={{ whiteSpace: 'nowrap' }} data-dead={pushed ? '1' : '0'}>
                <input
                  disabled={pushed}
                  style={{ width: 56, display: 'inline-block' }}
                  type="number"
                  min={1}
                  max={1440}
                  defaultValue={device.reportIntervalMinutes}
                  onBlur={(e) =>
                    void run(() =>
                      api.updateDevice(device.imei, { reportIntervalMinutes: Number(e.target.value) }),
                    ).then(reload)
                  }
                />
                m
              </td>
              <td className="mono" data-dead={pushed ? '1' : '0'}>
                <input
                  disabled={pushed}
                  style={{ width: 52 }}
                  type="number"
                  min={1}
                  max={1440}
                  defaultValue={device.reportCountPerDay}
                  onBlur={(e) =>
                    void run(() => api.updateDevice(device.imei, { reportCountPerDay: Number(e.target.value) })).then(
                      reload,
                    )
                  }
                />
              </td>
              <td className="mono" style={{ whiteSpace: 'nowrap' }} data-dead={pushed ? '1' : '0'}>
                +
                <input
                  disabled={pushed}
                  style={{ width: 48, display: 'inline-block' }}
                  type="number"
                  min={0}
                  max={1440}
                  defaultValue={device.pollOffsetMinutes}
                  onBlur={(e) =>
                    void run(() => api.updateDevice(device.imei, { pollOffsetMinutes: Number(e.target.value) })).then(
                      reload,
                    )
                  }
                />
                m
              </td>
              <td className="mono" style={{ whiteSpace: 'nowrap' }} data-dead={pushed ? '1' : '0'}>
                {pushed ? 'not scraped' : describeSchedule(device)}
              </td>
              {/* A pushing reader's "last ingest" is when it last posted, not
                  when we last read its log — and a pinned push device never
                  falls back to scraping, so a long silence has to be visible
                  here or it is visible nowhere. */}
              {pushed ? (
                <td className={pushStatusClass(device)} title="Last pushed campaign">
                  {device.lastPushAt === null ? 'never pushed' : seenLabel(device.lastPushAt)}
                </td>
              ) : (
                <td className={statusClass(device.lastIngestStatus)} title={device.lastIngestStatus ?? ''}>
                  {device.lastIngestAt === null ? 'never' : seenLabel(device.lastIngestAt)}
                </td>
              )}
              <td>
                <div className="actions">
                  <button
                    className="pill"
                    data-on={device.active ? '1' : '0'}
                    onClick={() => void run(() => api.updateDevice(device.imei, { active: !device.active })).then(reload)}
                  >
                    {device.active ? 'Active' : 'Paused'}
                  </button>
                  <button
                    className="pill"
                    disabled={busyImei === device.imei}
                    onClick={() => {
                      setBusyImei(device.imei);
                      void run(async () => {
                        const res = await api.ingestNow(device.imei);
                        return res;
                      }, `Read ${device.imei}.`)
                        .then(reload)
                        .finally(() => setBusyImei(null));
                    }}
                  >
                    {busyImei === device.imei ? '…' : 'Read now'}
                  </button>
                  <button
                    className="button-danger"
                    onClick={() => {
                      if (window.confirm(`Delete ${device.imei}? Every reading it collected goes with it.`)) {
                        void run(() => api.deleteDevice(device.imei), 'Device deleted.').then(reload);
                      }
                    }}
                  >
                    Delete
                  </button>
                </div>
              </td>
                </tr>
                {openIdentity === device.imei && (
                  <IdentityEvidenceRow device={device} run={run} reload={reload} colSpan={13} />
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>

      <p className="modal-hint">
        A device is read <em>report time + offset</em>. The fleet default — first report 04:10, every 60 minutes, 19 a
        day, read 10 minutes later — means logs are fetched at 04:20, 05:20 … 22:20, and the device is left alone
        overnight. With the settings API configured these four numbers are refreshed from the device itself every few
        hours, so editing them by hand only matters for a device whose settings cannot be read.
      </p>
      <p className="modal-hint">
        All of that describes <em>scraping</em> a device&rsquo;s syslog. A device that posts its campaigns to us has
        nothing to schedule, so its schedule is greyed out and its log is left alone. On <em>auto</em> that is decided
        by whether it has actually pushed in the last three hours — so a unit whose modem goes quiet falls back to
        scraping on its own, and the fallback read backfills whatever the silence cost. Pinning a device to{' '}
        <em>push</em> switches that safety net off.
      </p>
    </>
  );
}

function statusClass(status: string | null): string {
  if (!status) return 'status-idle';
  return status.startsWith('error') ? 'status-error' : 'status-ok';
}

// --- Tag whitelist ----------------------------------------------------------

function TagsTab({ orgs, run }: { orgs: OrganisationRow[]; run: Run }): JSX.Element {
  const [orgId, setOrgId] = useState<string>(orgs[0]?.id ?? '');
  const [tags, setTags] = useState<OrgTagRow[]>([]);
  const [unclaimed, setUnclaimed] = useState<UnclaimedTagRow[]>([]);
  const [paste, setPaste] = useState('');
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    if (!orgId && orgs[0]) setOrgId(orgs[0].id);
  }, [orgs, orgId]);

  useEffect(() => {
    if (!orgId) return;
    api.fetchAdminOrgTags(orgId).then((res) => setTags(res.tags)).catch(() => setTags([]));
    api.fetchUnclaimedTags(orgId).then((res) => setUnclaimed(res.tags)).catch(() => setUnclaimed([]));
  }, [orgId, nonce]);

  const reload = (): void => setNonce((n) => n + 1);

  return (
    <>
      <div className="admin-form">
        <label>
          Organisation
          <select value={orgId} onChange={(e) => setOrgId(e.target.value)}>
            {orgs.map((org) => (
              <option key={org.id} value={org.id}>
                {org.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Add tag IDs (space, comma or newline separated; 4-digit frtag2 or 8-digit frtag3)
          <textarea value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="3E1E 441F 01A2ABCD" />
        </label>
        <button
          className="button-primary"
          onClick={() => {
            if (!paste.trim() || !orgId) return;
            void run(async () => {
              const res = await api.addOrgTags(orgId, paste);
              setPaste('');
              return res;
            }, 'Whitelist updated.').then(reload);
          }}
        >
          Add to whitelist
        </button>
      </div>

      {unclaimed.length > 0 && (
        <>
          <p className="modal-hint" style={{ marginBottom: 6 }}>
            Heard by this organisation's devices but not on its whitelist:
          </p>
          <div className="chips" style={{ marginBottom: 14 }}>
            {unclaimed.map((tag) => (
              <button
                key={`${tag.tagId}-${tag.deviceImei}`}
                className="chip"
                title={`Last heard ${seenLabel(tag.lastSeenAt)} by …${shortDeviceId(tag.deviceImei)}`}
                onClick={() => void run(() => api.addOrgTags(orgId, [tag.tagId]), `Added ${tag.tagId}.`).then(reload)}
              >
                + {tag.tagId}
                <span className="count">{seenLabel(tag.lastSeenAt)}</span>
              </button>
            ))}
          </div>
        </>
      )}

      <table className="admin-table">
        <thead>
          <tr>
            <th>Tag</th>
            <th>Label</th>
            <th>Last heard</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {tags.map((tag) => (
            <tr key={tag.tagId}>
              <td className="mono">{tag.tagId}</td>
              <td>
                <input
                  defaultValue={tag.label ?? ''}
                  placeholder="—"
                  onBlur={(e) => {
                    const next = e.target.value.trim();
                    if (next !== (tag.label ?? '')) {
                      void run(() => api.setOrgTagLabel(orgId, tag.tagId, next)).then(reload);
                    }
                  }}
                />
              </td>
              <td className="mono">{seenLabel(tag.lastSeenAt)}</td>
              <td>
                <div className="actions">
                  <button
                    className="button-danger"
                    onClick={() =>
                      void run(() => api.removeOrgTag(orgId, tag.tagId), `Removed ${tag.tagId}.`).then(reload)
                    }
                  >
                    Remove
                  </button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <p className="modal-hint">
        Removing a tag only drops this organisation's claim on it — the readings stay, so adding it back brings its whole
        history with it.
      </p>
    </>
  );
}

// --- Access requests ---------------------------------------------------------

function RequestsTab({ orgs, run }: { orgs: OrganisationRow[]; run: Run }): JSX.Element {
  const [requests, setRequests] = useState<OrgAccessRequestRow[]>([]);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [nonce, setNonce] = useState(0);
  const [busyId, setBusyId] = useState<number | null>(null);

  useEffect(() => {
    api.fetchAdminOrgRequests().then((res) => setRequests(res.requests)).catch(() => setRequests([]));
    api.fetchAdminUsers().then((res) => setUsers(res.users)).catch(() => setUsers([]));
  }, [nonce]);

  const reload = (): void => setNonce((n) => n + 1);

  const decide = (id: number, decision: 'approve' | 'reject'): void => {
    setBusyId(id);
    const action = decision === 'approve' ? api.approveOrgRequest : api.rejectOrgRequest;
    void run(() => action(id), decision === 'approve' ? 'Approved.' : 'Rejected.')
      .then(reload)
      .finally(() => setBusyId(null));
  };

  // A signup is itself a request for access — it never asks which org, so it
  // shows up here too rather than needing the user to file anything further.
  // Excludes anyone already listed above with an explicit pending request.
  const requestedUserIds = new Set(requests.map((r) => r.userId));
  const unassigned = users.filter((u) => u.orgs.length === 0 && !requestedUserIds.has(u.id));

  if (requests.length === 0 && unassigned.length === 0) {
    return <p className="modal-hint">No pending requests.</p>;
  }

  return (
    <>
      {requests.length > 0 && (
        <table className="admin-table">
          <thead>
            <tr>
              <th>User</th>
              <th>Wants to join</th>
              <th>Asked</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {requests.map((r) => (
              <tr key={r.id}>
                <td className="mono">{r.username}</td>
                <td>{r.orgName ?? '—'}</td>
                <td className="mono">{seenLabel(r.createdAt)}</td>
                <td>
                  <div className="actions">
                    <button className="pill" disabled={busyId === r.id} onClick={() => decide(r.id, 'approve')}>
                      Approve
                    </button>
                    <button className="button-danger" disabled={busyId === r.id} onClick={() => decide(r.id, 'reject')}>
                      Reject
                    </button>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {unassigned.length > 0 && (
        <>
          <p className="modal-hint" style={{ marginTop: requests.length > 0 ? 16 : 0 }}>
            Signed up, waiting on an organisation:
          </p>
          <table className="admin-table">
            <thead>
              <tr>
                <th>User</th>
                <th>Signed up</th>
                <th>Assign</th>
              </tr>
            </thead>
            <tbody>
              {unassigned.map((u) => (
                <tr key={u.id}>
                  <td className="mono">{u.username}</td>
                  <td className="mono">{seenLabel(u.createdAt)}</td>
                  <td>
                    <OrgChipPicker
                      orgs={orgs}
                      selectedIds={[]}
                      onAdd={(orgId) => void run(() => api.addUserOrg(u.id, orgId)).then(reload)}
                      onRemove={() => {}}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
