import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { api } from './api';

type User = { id: string; fullName: string; roles: string[]; permissions: string[]; mustChangePasskey: boolean };
type Staff = { id: string; fullName: string; active: boolean; roles: string[]; mustChangePasskey: boolean };
type Permission = { code: string; description: string };
type Role = { id: string; name: string; description: string; systemRole: boolean; permissionCodes: string[] };
type Audit = { id: string; event_type: string; target_type: string | null; created_at: string; details: Record<string, unknown> };
type DrugUnit = { name: string; factorToBase: string };
type DrugBatch = { drug_id: string; name: string; generic_name: string; strength: string; dosage_form: string; base_unit: string; manufacturer: string; low_stock_threshold: string; expiry_warning_days: number; usable_quantity: string; expired_quantity: string; demo_quantity: string; batch_id: string; batch_number: string; received_quantity: string; received_unit: string; received_factor: string; purchase_cost_per_base: string; sale_price_per_base: string; base_quantity: string; remaining_quantity: string; is_demo: boolean; units: DrugUnit[]; expiry_date: string | null; expiry_status: 'expired' | 'expiring' | 'in_date' | 'unknown' };
type DrugAlert = { drug_id: string; name: string; strength: string; base_unit: string; batch_id?: string; batch_number?: string; remaining_quantity?: string; expiry_date?: string };
type DrugAlerts = { expiring: DrugAlert[]; expired: DrugAlert[]; lowStock: DrugAlert[]; outOfStock: DrugAlert[]; demo: { expiring: DrugAlert[]; expired: DrugAlert[]; lowStock: DrugAlert[]; outOfStock: DrugAlert[] } };
type Consumable = { consumable_id: string; name: string; description: string; base_unit: string; low_stock_threshold: string; quantity_on_hand: string; batch_id: string | null; batch_number: string | null; received_quantity: string | null; received_unit: string | null; received_factor: string | null; remaining_quantity: string | null; base_quantity: string | null; units: DrugUnit[] };
type ConsumableAlerts = { lowStock: { consumable_id: string; name: string; base_unit: string; low_stock_threshold: string; quantity_on_hand: string }[]; outOfStock: { consumable_id: string; name: string; base_unit: string }[] };
type DrugAuditReport = { currency: string; range: { from: string | null; to: string | null }; summary: Record<string, string>; bestProfitBatch: { name: string; batch_number: string; sales_profit: string; write_off_loss: string; net_result: string } | null; largestLossBatch: { name: string; batch_number: string; sales_profit: string; write_off_loss: string; net_result: string } | null; bestSellingDrugs: { name: string; base_unit: string; quantity_sold: string; sale_count: string }[]; expiredBatches: { name: string; strength: string; base_unit: string; batch_number: string; remaining_quantity: string; expiry_date: string; at_risk_cost: string; written_off_quantity: string; written_off_loss: string }[]; damagedStock: { name: string; batch_number: string; quantity_base: string; cost_amount: string; notes: string; occurred_at: string; recorded_by: string | null }[]; outOfStock: DrugAlert[] };
type FinanceEntry = { id:string; entry_type:'utility_bill'|'service_fee'; category:string; description:string; amount:string; currency_code:string; status:'recorded'|'paid'|'waived'; reference_number:string; period_start:string|null; period_end:string|null; recorded_by:string|null; created_at:string };
type UtilityItem = {id:string;name:string;base_unit:string;low_stock_limit:string;quantity_on_hand:string;purchase_cost_per_unit:string|null};
type Tab = 'overview' | 'staff' | 'drugs' | 'drug_audit' | 'consumables' | 'consumable_audit' | 'roles' | 'audit' | 'finance';
type ActionResult = { ok: boolean; data?: unknown };
type ConsumableAuditReport = { range: { from: string | null; to: string | null }; summary: { received_count: number; issued_count: number; damaged_count: number; adjustment_count: number; movement_count: number }; mostIssued: { consumable_id: string; name: string; base_unit: string; quantity_issued: string; issue_count: number }[]; movements: { name: string; batch_number: string; base_unit: string; movement_type: 'received' | 'issued' | 'damaged' | 'adjusted_in' | 'adjusted_out'; quantity_base: string; notes: string; occurred_at: string; recorded_by: string | null }[]; currentStock: { consumable_id: string; name: string; base_unit: string; low_stock_threshold: string; quantity_on_hand: string }[] };
const ROUTE_PATHS: Record<Tab, string> = {
  overview: '/dashboard', staff: '/staff', drugs: '/inventory',
  drug_audit: '/inventory/audit', consumables: '/consumables', consumable_audit: '/consumables/audit', roles: '/staff/roles', audit: '/staff/audit-log', finance:'/utilities',
};
function tabFromPath(path: string): Tab {
  if (path === '/audit-log') return 'roles';
  const match = (Object.entries(ROUTE_PATHS) as [Tab, string][]).find(([, route]) => route === path);
  return match?.[0] ?? 'overview';
}
function navigateToTab(tab: Tab) { window.location.assign(ROUTE_PATHS[tab]); }

export default function App() {
  const [user, setUser] = useState<User | null>(null);
  const [booting, setBooting] = useState(true);
  const [tab] = useState<Tab>(() => tabFromPath(window.location.pathname));
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [staff, setStaff] = useState<Staff[]>([]);
  const [roles, setRoles] = useState<Role[]>([]);
  const [permissions, setPermissions] = useState<Permission[]>([]);
  const [audit, setAudit] = useState<Audit[]>([]);
  const [drugs, setDrugs] = useState<DrugBatch[]>([]);
  const [drugAlerts, setDrugAlerts] = useState<DrugAlerts>({ expiring: [], expired: [], lowStock: [], outOfStock: [], demo: { expiring: [], expired: [], lowStock: [], outOfStock: [] } });
  const [consumableAlerts, setConsumableAlerts] = useState<ConsumableAlerts>({ lowStock: [], outOfStock: [] });
  const [busy, setBusy] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    if (!Object.values(ROUTE_PATHS).includes(window.location.pathname)) window.history.replaceState(null, '', ROUTE_PATHS.overview);
  }, []);

  const refreshUser = useCallback(async () => {
    const response = await api<{ user: User }>('/auth/me');
    setUser(response.user);
  }, []);

  const loadAdmin = useCallback(async () => {
    if (!user) return;
    const canManage = user.permissions.includes('*') || user.permissions.includes('roles:manage');
    const canReadStaff = user.permissions.includes('*') || user.permissions.includes('staff:read');
    const canReadAudit = user.permissions.includes('*') || user.permissions.includes('audit:read');
    const canReadDrugs = user.permissions.includes('*') || user.permissions.includes('drugs:read');
    const canReadConsumables = user.permissions.includes('*') || user.permissions.includes('consumables:read');
    const results = await Promise.allSettled([
      canReadStaff ? api<Staff[]>('/admin/staff') : Promise.resolve([]),
      canManage ? api<Role[]>('/admin/roles') : Promise.resolve([]),
      canManage ? api<Permission[]>('/admin/permissions') : Promise.resolve([]),
      canReadAudit ? api<Audit[]>('/admin/audit?limit=12') : Promise.resolve([]),
      canReadDrugs ? api<DrugBatch[]>('/drugs') : Promise.resolve([]),
      canReadDrugs ? api<DrugAlerts>('/drugs/alerts') : Promise.resolve({ expiring: [], expired: [], lowStock: [], outOfStock: [], demo: { expiring: [], expired: [], lowStock: [], outOfStock: [] } }),
      canReadConsumables ? api<ConsumableAlerts>('/consumables/alerts') : Promise.resolve({ lowStock: [], outOfStock: [] }),
    ]);
    if (results[0].status === 'fulfilled') setStaff(results[0].value);
    if (results[1].status === 'fulfilled') setRoles(results[1].value);
    if (results[2].status === 'fulfilled') setPermissions(results[2].value);
    if (results[3].status === 'fulfilled') setAudit(results[3].value);
    if (results[4].status === 'fulfilled') setDrugs(results[4].value);
    if (results[5].status === 'fulfilled') setDrugAlerts(results[5].value);
    if (results[6].status === 'fulfilled') setConsumableAlerts(results[6].value);
  }, [user]);

  useEffect(() => { refreshUser().catch(() => setUser(null)).finally(() => setBooting(false)); }, [refreshUser]);
  useEffect(() => { loadAdmin().catch((e) => setError(e.message)); }, [loadAdmin]);

  async function onLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); setError(''); setBusy(true);
    const form = new FormData(event.currentTarget);
    try {
      await api('/auth/login', { method: 'POST', body: JSON.stringify({ passkey: form.get('passkey') }) });
      await refreshUser(); setNotice('Signed in successfully.');
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }

  async function signOut() {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined);
    setUser(null); setStaff([]); setRoles([]);
  }

  async function doAction(action: () => Promise<unknown>, message: string): Promise<ActionResult> {
    setError(''); setNotice(''); setBusy(true);
    try { const data = await action(); await loadAdmin(); await refreshUser(); setNotice(message); return { ok: true, data }; }
    catch (e) { setError((e as Error).message); return { ok: false }; }
    finally { setBusy(false); }
  }

  if (booting) return <div className="loading">Starting your workspace…</div>;
  if (!user) return <Login onSubmit={onLogin} error={error} busy={busy} />;
  if (user.mustChangePasskey) return <NewPasskey onContinue={refreshUser} error={error} setError={setError} />;

  const isAdmin = user.permissions.includes('*') || user.permissions.includes('roles:manage');
  return <div className="app-shell">
    <aside className="sidebar"><div className="sidebar-header"><Brand /><button className="mobile-menu-toggle" type="button" aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'} aria-expanded={mobileMenuOpen} onClick={() => setMobileMenuOpen((open) => !open)}><span /><span /><span /></button></div>
      <div className={`mobile-nav-menu ${mobileMenuOpen ? 'open' : ''}`}><div className="nav-label">WORKSPACE</div>
        <nav>{([['overview', 'Overview'], ['staff', 'Staff'], ['drugs', 'Drug inventory'], ['consumables', 'Consumables'], ['finance','Utilities inventory']] as [Tab, string][]).filter(([id]) => {
          if (id === 'drugs') return user.permissions.includes('*') || user.permissions.includes('drugs:read');
          if (id === 'consumables') return user.permissions.includes('*') || user.permissions.includes('consumables:read');
          if (id === 'finance') return user.permissions.includes('*') || user.permissions.includes('utilities:read');
          return true;
        }).map(([id, label]) =>
          <a key={id} className={`nav-item ${tab === id ? 'selected' : ''}`} href={ROUTE_PATHS[id]} onClick={() => setMobileMenuOpen(false)}><span className="nav-dot" />{label}</a>)}</nav>
        <div className="sidebar-bottom"><span className="online-dot" /> Local server connected</div>
      </div>
    </aside>
    <main className="main-area"><header className="topbar"><div className="crumb">Administration <span>/</span> {tabLabel(tab)}</div>
      <div className="profile"><div className="avatar">{user.fullName.split(' ').map((v) => v[0]).slice(0, 2).join('').toUpperCase()}</div><div><b>{user.fullName}</b><small>{user.roles.join(', ') || 'Staff'}</small></div><button className="quiet" onClick={signOut}>Sign out</button></div>
    </header>
    <section className={`page-content ${['drugs','consumables','finance'].includes(tab) ? 'inventory-page-content' : ''}`}>
      {(error || notice) && <div className={error ? 'flash error-flash' : 'flash success-flash'}>{error || notice}<button onClick={() => { setError(''); setNotice(''); }}>×</button></div>}
      {tab === 'overview' && <Overview user={user} staff={staff} roles={roles} audit={audit} drugAlerts={drugAlerts} consumableAlerts={consumableAlerts} onOpenDrugs={() => navigateToTab('drugs')} onOpenConsumables={() => navigateToTab('consumables')} />}
      {tab === 'staff' && <StaffPage staff={staff} roles={roles} canCreate={user.permissions.includes('*') || user.permissions.includes('staff:create')} canUpdate={user.permissions.includes('*') || user.permissions.includes('staff:update')} canAssign={isAdmin} busy={busy} act={doAction} />}
      {tab === 'drugs' && <DrugPage drugs={drugs} canManage={user.permissions.includes('*') || user.permissions.includes('drugs:manage')} busy={busy} act={doAction} onOpenAudit={() => navigateToTab('drug_audit')} />}
      {tab === 'consumables' && <ConsumablesPage canManage={user.permissions.includes('*') || user.permissions.includes('consumables:manage')} busy={busy} act={doAction} onOpenAudit={() => navigateToTab('consumable_audit')} />}
      {tab === 'drug_audit' && <DrugAuditPage canManage={user.permissions.includes('*') || user.permissions.includes('drugs:manage')} onOpenInventory={() => navigateToTab('drugs')} />}
      {tab === 'consumable_audit' && <ConsumableAuditPage onOpenInventory={() => navigateToTab('consumables')} />}
      {tab === 'roles' && <RolesPage roles={roles} permissions={permissions} busy={busy} act={doAction} />}
      {tab === 'audit' && <AuditPage events={audit} />}
      {tab === 'finance' && <UtilitiesInventoryPage canManage={user.permissions.includes('*')||user.permissions.includes('utilities:manage')} />}
    </section></main>
  </div>;
}

function tabLabel(tab: Tab) { return ({ overview: 'Overview', staff: 'Staff · Accounts', drugs: 'Drug inventory', drug_audit: 'Drug inventory · Audit', consumables: 'Consumables', consumable_audit: 'Consumables · Audit', roles: 'Staff · Roles & access', audit: 'Staff · Audit log', finance:'Utilities inventory' })[tab]; }
function Brand() { return <div className="brand"><div className="brand-mark">✚</div><div><strong>Carepoint</strong><small>HOSPITAL SYSTEM</small></div></div>; }

function Login({ onSubmit, error, busy }: { onSubmit: (e: FormEvent<HTMLFormElement>) => void; error: string; busy: boolean }) {
  const [showPasskey, setShowPasskey] = useState(false);
  return <main className="login-shell"><form className="login-card" onSubmit={onSubmit}><Brand /><p className="eyebrow">LOCAL HOSPITAL NETWORK</p><h1>Welcome back</h1><p className="muted">Sign in to continue to your workspace.</p>
    <label>Passkey<div className="passkey-field"><input id="staff-passkey" name="passkey" type={showPasskey ? 'text' : 'password'} inputMode="text" autoComplete="off" placeholder="Enter your staff passkey" minLength={24} maxLength={24} required /><button className="passkey-visibility" type="button" aria-label={showPasskey ? 'Hide passkey' : 'Show passkey'} aria-pressed={showPasskey} aria-controls="staff-passkey" title={showPasskey ? 'Hide passkey' : 'Show passkey'} onClick={() => setShowPasskey((visible) => !visible)}><svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M2.5 12s3.4-6 9.5-6 9.5 6 9.5 6-3.4 6-9.5 6-9.5-6-9.5-6Z" /><circle cx="12" cy="12" r="2.8" />{showPasskey && <path d="m4 4 16 16" />}</svg></button></div></label>
    {error && <p className="error">{error}</p>}<button className="primary full" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'} <span>→</span></button>
    <div className="login-footer"><span className="online-dot" /> Secure local connection</div></form><div className="login-side"><div className="side-orb orb-one" /><div className="side-orb orb-two" /><div className="side-copy"><span>CARE, CONNECTED.</span><h2>A calmer way<br />to care for people.</h2><p>Your hospital workspace, available on your local network.</p></div><div className="side-foot">HOSPITAL MANAGEMENT SYSTEM <span>·</span> LOCAL EDITION</div></div></main>;
}

function NewPasskey({ onContinue, error, setError }: { onContinue: () => Promise<void>; error: string; setError: (v: string) => void }) {
  const [value, setValue] = useState(''); const [busy, setBusy] = useState(false);
  async function generate() {
    setBusy(true); setError('');
    try { const response = await api<{ passkey: string }>('/auth/rotate-passkey', { method: 'POST' }); setValue(response.passkey); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <main className="login-shell"><section className="login-card"><Brand /><p className="eyebrow">SECURE YOUR ACCOUNT</p><h1>Create your personal passkey</h1><p className="muted">Generate a private code for future sign-ins. Save it somewhere safe; it will be shown only once.</p>
    {value ? <PasskeyReveal value={value} onDone={() => onContinue()} /> : <><p className="error">{error}</p><button className="primary full" disabled={busy} onClick={generate}>{busy ? 'Generating…' : 'Generate my passkey'} <span>→</span></button></>}
  </section><div className="login-side"><div className="side-copy"><span>CARE, CONNECTED.</span><h2>Your access.<br />Your passkey.</h2><p>This personal code keeps your actions linked to your staff account.</p></div></div></main>;
}

function PasskeyReveal({ value, onDone }: { value: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  async function copy() { try { await navigator.clipboard.writeText(value); setCopied(true); } catch { setCopied(false); } }
  return <div className="passkey-reveal"><p className="hint">Copy or write down this code now. It cannot be displayed again.</p><code>{value}</code><button className="secondary full" onClick={copy}>{copied ? 'Copied' : 'Copy passkey'}</button><button className="primary full" onClick={onDone}>I saved my passkey</button></div>;
}

function Overview({ user, staff, roles, audit, drugAlerts, consumableAlerts, onOpenDrugs, onOpenConsumables }: { user: User; staff: Staff[]; roles: Role[]; audit: Audit[]; drugAlerts: DrugAlerts; consumableAlerts: ConsumableAlerts; onOpenDrugs: () => void; onOpenConsumables: () => void }) {
  return <><div className="welcome-row"><div><p className="eyebrow">ADMINISTRATION</p><h1>Good day, {user.fullName.split(' ')[0]}</h1><p className="muted">Here’s what’s happening across your workspace.</p></div><div className="date-chip">LOCAL SYSTEM <span className="online-dot" /></div></div>
    <div className="stat-grid"><Stat label="Staff accounts" value={String(staff.length).padStart(2, '0')} note={`${staff.filter((s) => s.active).length} active`} icon="♙" /><Stat label="Access roles" value={String(roles.length).padStart(2, '0')} note="Configured roles" icon="⌘" /><Stat label="Recent activity" value={String(audit.length).padStart(2, '0')} note="Latest audit events" icon="◷" /><Stat label="Server status" value="Online" note="PostgreSQL connected" icon="⌁" good /></div>
    {(user.permissions.includes('*') || user.permissions.includes('drugs:read')) && <DrugWarnings alerts={drugAlerts} onOpen={onOpenDrugs} />}
    {(user.permissions.includes('*') || user.permissions.includes('consumables:read')) && <ConsumableWarnings alerts={consumableAlerts} onOpen={onOpenConsumables} />}
    <div className="content-grid"><section className="panel"><div className="panel-heading"><div><h2>Recent activity</h2><p>Latest changes recorded by the system</p></div><span className="subtle-tag">AUDIT</span></div><AuditRows events={audit.slice(0, 6)} /></section>
      <section className="panel access-panel"><div className="panel-heading"><div><h2>Your access</h2><p>Permissions on your account</p></div></div><div className="role-chip">{user.roles.join(' · ') || 'Staff'}</div><div className="permission-count">{user.permissions.includes('*') ? 'All system permissions' : `${user.permissions.length} permissions granted`}</div><div className="permission-list">{user.permissions.slice(0, 5).map((p) => <span key={p}>{p.replace(':', ' · ')}</span>)}</div></section></div>
  </>;
}
function Stat({ label, value, note, icon, good = false }: { label: string; value: string; note: string; icon: string; good?: boolean }) { return <div className="stat-card"><div className="stat-top"><span>{label}</span><i>{icon}</i></div><strong className={good ? 'stat-good' : ''}>{value}</strong><small>{good && <span className="online-dot" />} {note}</small></div>; }

function DrugWarnings({ alerts, onOpen }: { alerts: DrugAlerts; onOpen: () => void }) {
  const sections = [
    { title: 'Near expiry · configured limit', rows: alerts.expiring, tone: 'warning' },
    { title: 'Expired stock on hand', rows: alerts.expired, tone: 'critical' },
    { title: 'At or below low-stock limit', rows: alerts.lowStock, tone: 'warning' },
    { title: 'Drugs out of stock', rows: alerts.outOfStock, tone: 'critical' },
  ];
  return <section className="drug-warnings"><div className="drug-warning-heading"><div><p className="eyebrow">PHARMACY ALERTS</p><h2>Drug stock warnings</h2></div><button className="table-action" onClick={onOpen}>Open inventory →</button></div><div className="drug-warning-grid">{sections.map(({ title, rows, tone }) => <button className={`drug-warning-card ${tone}`} key={title} onClick={onOpen}><strong>{rows.length}</strong><span>{title}</span><small>{rows.slice(0, 2).map((row) => row.name).join(' · ') || 'No alerts'}</small></button>)}</div></section>;
}

function ConsumableWarnings({ alerts, onOpen }: { alerts: ConsumableAlerts; onOpen: () => void }) {
  const sections = [
    { title: 'At or below low-stock limit', rows: alerts.lowStock, tone: 'warning' },
    { title: 'Consumables out of stock', rows: alerts.outOfStock, tone: 'critical' },
  ];
  return <section className="drug-warnings consumable-warnings"><div className="drug-warning-heading"><div><p className="eyebrow">SUPPLIES & EQUIPMENT</p><h2>Consumable stock warnings</h2></div><button className="table-action" onClick={onOpen}>Open consumables →</button></div><div className="drug-warning-grid consumable-warning-grid">{sections.map(({ title, rows, tone }) => <button className={`drug-warning-card ${tone}`} key={title} onClick={onOpen}><strong>{rows.length}</strong><span>{title}</span><small>{rows.slice(0, 2).map((row) => row.name).join(' · ') || 'No alerts'}</small></button>)}</div></section>;
}

function StaffPage({ staff, roles, canCreate, canUpdate, canAssign, busy, act }: { staff: Staff[]; roles: Role[]; canCreate: boolean; canUpdate: boolean; canAssign: boolean; busy: boolean; act: (action: () => Promise<unknown>, message: string) => Promise<ActionResult> }) {
  return <><StaffSectionTabs active="staff" /><div className="page-heading"><div><p className="eyebrow">PEOPLE & ACCESS</p><h1>Staff accounts</h1><p className="muted">Manage staff access to the hospital system.</p></div>{canCreate && <CreateStaff busy={busy} act={act} />}</div>
    <section className="panel table-panel"><div className="panel-heading"><div><h2>All staff</h2><p>{staff.length} account{staff.length === 1 ? '' : 's'} on this server</p></div><span className="subtle-tag">STAFF DIRECTORY</span></div>
      <div className="table-wrap"><table><thead><tr><th>NAME</th><th>ROLE</th><th>STATUS</th><th>PASSKEY</th><th></th></tr></thead><tbody>{staff.map((s) => <tr key={s.id}><td><div className="person"><span className="mini-avatar">{s.fullName.split(' ').map((v) => v[0]).slice(0, 2).join('').toUpperCase()}</span><div><b>{s.fullName}</b></div></div></td><td>{s.roles.map((r) => <span className="role-tag" key={r}>{r}</span>)}</td><td><span className={`status ${s.active ? 'active' : 'inactive'}`}>{s.active ? 'Active' : 'Inactive'}</span></td><td>{s.mustChangePasskey ? <span className="warn-tag">Personal code needed</span> : <span className="muted">Set</span>}</td><td>{canUpdate && s.active && <><ResetPasskey staff={s} busy={busy} act={act} /><button className="table-action" disabled={busy} onClick={() => act(() => api(`/admin/staff/${s.id}`, { method: 'PATCH', body: JSON.stringify({ active: false }) }), 'Staff account deactivated.')}>Deactivate</button></>}{canAssign && <AssignRoles staff={s} roles={roles} busy={busy} act={act} />}</td></tr>)}</tbody></table>{staff.length === 0 && <div className="empty">No staff accounts found.</div>}</div>
    </section></>;
}

function CreateStaff({ busy, act }: { busy: boolean; act: (a: () => Promise<unknown>, m: string) => Promise<ActionResult> }) {
  const [open, setOpen] = useState(false); const [createdPasskey, setCreatedPasskey] = useState('');
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); const form = new FormData(e.currentTarget);
    const result = await act(() => api<{ passkey: string }>('/admin/staff', { method: 'POST', body: JSON.stringify({ fullName: form.get('fullName') }) }), 'Staff account created. Share its passkey securely.');
    if (result.ok) setCreatedPasskey((result.data as { passkey: string }).passkey);
  }
  return <><button className="primary" onClick={() => { setCreatedPasskey(''); setOpen(true); }}>＋ Add staff member</button>{open && <Modal title={createdPasskey ? 'Staff passkey created' : 'Add staff member'} close={() => setOpen(false)}>{createdPasskey ? <PasskeyReveal value={createdPasskey} onDone={() => setOpen(false)} /> : <form className="stack-form" onSubmit={submit}><label>Full name<input name="fullName" required /></label><p className="hint">A unique passkey will be generated and shown once.</p><div className="form-actions"><button type="button" className="secondary" onClick={() => setOpen(false)}>Cancel</button><button className="primary" disabled={busy}>Create account</button></div></form>}</Modal>}</>;
}

function ResetPasskey({ staff, busy, act }: { staff: Staff; busy: boolean; act: (a: () => Promise<unknown>, m: string) => Promise<ActionResult> }) {
  const [value, setValue] = useState('');
  if (value) return <Modal title={`New passkey for ${staff.fullName}`} close={() => setValue('')}><PasskeyReveal value={value} onDone={() => setValue('')} /></Modal>;
  return <button className="table-action" disabled={busy} onClick={async () => { const result = await act(() => api<{ passkey: string }>(`/admin/staff/${staff.id}/reset-passkey`, { method: 'POST' }), 'Passkey reset. Share the new code securely.'); if (result.ok) setValue((result.data as { passkey: string }).passkey); }}>Reset passkey</button>;
}

function AssignRoles({ staff, roles, busy, act }: { staff: Staff; roles: Role[]; busy: boolean; act: (a: () => Promise<unknown>, m: string) => Promise<ActionResult> }) {
  const [selected, setSelected] = useState<string[]>([]); const [open, setOpen] = useState(false);
  async function save() { if ((await act(() => api(`/admin/staff/${staff.id}/roles`, { method: 'PUT', body: JSON.stringify({ roleIds: selected }) }), 'Staff roles updated.')).ok) setOpen(false); }
  return <><button className="table-action" onClick={() => { setSelected(roles.filter((r) => staff.roles.includes(r.name)).map((r) => r.id)); setOpen(true); }}>Roles</button>{open && <Modal title={`Roles for ${staff.fullName}`} close={() => setOpen(false)}><div className="check-list">{roles.map((r) => <label className="check-row" key={r.id}><input type="checkbox" checked={selected.includes(r.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, r.id] : selected.filter((id) => id !== r.id))} /><span><b>{r.name}</b><small>{r.description}</small></span></label>)}</div><div className="form-actions"><button className="secondary" onClick={() => setOpen(false)}>Cancel</button><button className="primary" disabled={busy} onClick={save}>Save roles</button></div></Modal>}</>;
}

function DrugPage({ drugs, canManage, busy, act, onOpenAudit }: { drugs: DrugBatch[]; canManage: boolean; busy: boolean; act: (a: () => Promise<unknown>, m: string) => Promise<ActionResult>; onOpenAudit: () => void }) {
  const [rows, setRows] = useState(drugs);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<DrugBatch | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [baseUnit, setBaseUnit] = useState('tablets');
  const [receivedUnit, setReceivedUnit] = useState('tablets');
  const [customUnits, setCustomUnits] = useState<{ name: string; factorToBase: string }[]>([]);
  const standardUnits = standardConversions(baseUnit);
  const availableUnits = [baseUnit, ...standardUnits.map((unit) => unit.name), ...customUnits.map((unit) => unit.name).filter(Boolean)];
  useEffect(() => setRows(drugs), [drugs]);
  const loadRows = useCallback(async (q: string, status: string) => {
    const params = new URLSearchParams({ q, status });
    return api<DrugBatch[]>(`/drugs?${params.toString()}`);
  }, []);
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      setLoading(true); setLoadError('');
      loadRows(search, filter).then((items) => { if (current) setRows(items); })
        .catch((e) => { if (current) setLoadError((e as Error).message); })
        .finally(() => { if (current) setLoading(false); });
    }, 180);
    return () => { current = false; window.clearTimeout(timer); };
  }, [search, filter, loadRows]);

  async function addBatch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const body = {
      ...Object.fromEntries(values.entries()),
      additionalUnits: [...standardUnits, ...customUnits.filter((unit) => unit.name.trim()).map((unit) => ({ name: unit.name.trim(), factorToBase: Number(unit.factorToBase) }))],
    };
    const result = await act(() => api('/drugs', { method: 'POST', body: JSON.stringify(body) }), 'Drug stock batch added and recorded in the audit log.');
    if (result.ok) {
      setOpen(false);
      try { setRows(await loadRows(search, filter)); } catch (e) { setLoadError((e as Error).message); }
    }
  }

  return <>
    <div className="page-heading"><div><p className="eyebrow">PHARMACY & STOCK</p><h1>Drug inventory</h1><p className="muted">Track quantities by measurement, batch, and expiry date.</p></div><div className="inventory-page-actions"><button className="secondary" onClick={onOpenAudit}>Drug audit</button>{canManage && <button className="primary" onClick={() => setOpen(true)}>＋ Add drug stock</button>}</div></div>
    <section className="panel drug-panel">
      <div className="drug-toolbar"><label className="drug-search"><span>Search drugs</span><input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, generic, strength, or batch number" /></label>
        <label className="drug-filter"><span>Show</span><select value={filter} onChange={(e) => setFilter(e.target.value)}><option value="all">All batches</option><option value="in_stock">In stock</option><option value="expired">Expired stock</option><option value="expiring">Near expiry · configured limit</option><option value="low_stock">Low stock</option></select></label>
      </div>
      {loadError && <div className="flash error-flash">{loadError}</div>}
      <div className="table-wrap"><table><thead><tr><th>DRUG</th><th>BATCH</th><th>RECEIVED</th><th>AMOUNT LEFT</th><th>USABLE ON HAND</th><th>EXPIRED ON HAND</th><th>EXPIRY</th><th>STATUS</th>{canManage && <th>ACTIONS</th>}</tr></thead><tbody>
        {rows.map((row) => <tr key={row.batch_id}><td><div className="drug-name"><b>{row.name}{row.is_demo && <span className="demo-tag">DEMO</span>}</b><small>{[row.generic_name, row.strength, row.dosage_form].filter(Boolean).join(' · ')}</small></div></td><td>{row.batch_number}</td><td><b>{Number(row.received_quantity).toLocaleString()}</b> {row.received_unit}</td><td><b>{formatInventory(Number(row.remaining_quantity), row.units, row.base_unit)}</b></td><td>{formatInventory(Number(row.usable_quantity), row.units, row.base_unit)}{!row.is_demo && Number(row.low_stock_threshold) > 0 && Number(row.usable_quantity) <= Number(row.low_stock_threshold) && <small className="low-stock-tag">Low stock</small>}</td><td>{formatInventory(Number(row.expired_quantity), row.units, row.base_unit)}</td><td>{formatDrugDate(row.expiry_date)}</td><td><span className={`drug-status ${row.expiry_status}`}>{row.expiry_status === 'expired' ? 'Expired' : row.expiry_status === 'expiring' ? 'Expiring soon' : row.expiry_status === 'unknown' ? 'Expiry not recorded' : 'In date'}</span></td><td>{row.is_demo ? <span className="demo-price"><small>Purchase</small>{formatNgn(String(Number(row.purchase_cost_per_base) * Number(row.received_factor)))}<small>Sale</small>{formatNgn(String(Number(row.sale_price_per_base) * Number(row.received_factor)))}</span> : '—'}</td>{canManage && <td>{row.is_demo ? <span className="demo-tag">Read-only demo</span> : <><button className="table-action" onClick={() => setEditing(row)}>Edit details</button><BatchRecordActions row={row} busy={busy} act={act} /></>}</td>}</tr>)}
      </tbody></table>{loading ? <div className="empty">Searching inventory…</div> : rows.length === 0 ? <div className="empty">{search ? 'No matching drug batches.' : 'No drug stock recorded yet.'}</div> : null}</div>
    </section>
    {open && <Modal title="Add drug stock" close={() => setOpen(false)}><form className="stack-form drug-form" onSubmit={addBatch}>
      <label>Drug name<input name="name" required maxLength={160} placeholder="e.g. Paracetamol" /></label>
      <div className="form-grid"><label>Generic name<input name="genericName" maxLength={160} /></label><label>Strength<input name="strength" maxLength={80} placeholder="e.g. 500 mg" /></label></div>
      <div className="form-grid"><label>Dosage form<select name="dosageForm" required defaultValue=""><option value="" disabled>Select form</option>{['Tablet', 'Capsule', 'Oral liquid', 'Injection', 'Cream', 'Ointment', 'Eye drops', 'Inhaler', 'Other'].map((form) => <option key={form}>{form}</option>)}</select></label><label>Smallest stock unit<select name="baseUnit" value={baseUnit} onChange={(event) => { setBaseUnit(event.target.value); setReceivedUnit(event.target.value); setCustomUnits([]); }}>{['tablets', 'capsules', 'units', 'doses', 'mg', 'g', 'kg', 'mL', 'L', 'vials', 'bottles', 'ampoules', 'sachets', 'packs', 'cartons', 'tubes'].map((unit) => <option key={unit}>{unit}</option>)}</select></label></div>
      <div className="unit-conversion-list"><b>Unit conversions</b>{standardUnits.map((unit) => <div className="unit-conversion-row" key={unit.name}>1 {unit.name} = {Number(unit.factorToBase).toLocaleString()} {baseUnit}</div>)}{customUnits.map((unit, index) => <div className="unit-conversion-row custom-unit-row" key={index}><input aria-label="Package unit name" placeholder="e.g. pack, carton" required value={unit.name} onChange={(event) => setCustomUnits((items) => items.map((item, i) => i === index ? { ...item, name: event.target.value } : item))} /><span>=</span><input aria-label="Base units per package" type="number" min="0.000001" step="any" required value={unit.factorToBase} onChange={(event) => setCustomUnits((items) => items.map((item, i) => i === index ? { ...item, factorToBase: event.target.value } : item))} /><span>{baseUnit} per {unit.name || 'package'}</span><button type="button" className="table-action" onClick={() => setCustomUnits((items) => items.filter((_, i) => i !== index))}>Remove</button></div>)}<button type="button" className="secondary" onClick={() => setCustomUnits((items) => [...items, { name: '', factorToBase: '' }])}>＋ Add package unit</button><small>For example, if 1 carton contains 10 packs of 20 tablets, add pack = 20 tablets and carton = 200 tablets.</small></div>
      <label>Manufacturer<input name="manufacturer" maxLength={160} /></label>
      <div className="form-grid"><label>Batch number<input name="batchNumber" required maxLength={100} /></label><label>Expiry date<input name="expiryDate" type="date" required /></label></div>
      <div className="form-grid"><label>Received in<select name="receivedUnit" value={availableUnits.includes(receivedUnit) ? receivedUnit : baseUnit} onChange={(event) => setReceivedUnit(event.target.value)}>{availableUnits.map((unit) => <option key={unit}>{unit}</option>)}</select></label><label>Received quantity<input name="batchQuantity" type="number" min="0.000001" step="any" required /></label></div>
      <div className="form-grid"><label>Purchase cost per received unit (NGN)<input name="purchaseUnitCost" type="number" min="0" step="0.01" required /></label><label>Selling price per received unit (NGN)<input name="saleUnitPrice" type="number" min="0" step="0.01" required /></label></div>
      <div className="form-grid"><label>Low-stock limit ({baseUnit}; 0 disables)<input name="lowStockThreshold" type="number" min="0" step="any" defaultValue="0" /></label><label>Expiry warning lead time (days)<input name="expiryWarningDays" type="number" min="1" max="3650" step="1" defaultValue="90" required /></label></div>
      <p className="hint">The system converts every batch to {baseUnit} for totals and alerts, while preserving its received measurement. Expired quantity stays separate from usable stock.</p>
      <div className="form-actions"><button type="button" className="secondary" onClick={() => setOpen(false)}>Cancel</button><button className="primary" disabled={busy}>Save drug batch</button></div>
    </form></Modal>}
    {editing && <DrugEditModal row={editing} busy={busy} act={act} onClose={() => setEditing(null)} onSaved={async () => { setEditing(null); setRows(await loadRows(search, filter)); }} />}
  </>;
}

function DrugEditModal({row,busy,act,onClose,onSaved}:{row:DrugBatch;busy:boolean;act:(a:()=>Promise<unknown>,m:string)=>Promise<ActionResult>;onClose:()=>void;onSaved:()=>Promise<void>}) {
 const [name,setName]=useState(row.name);const [genericName,setGenericName]=useState(row.generic_name);const [strength,setStrength]=useState(row.strength);const [dosageForm,setDosageForm]=useState(row.dosage_form);const [manufacturer,setManufacturer]=useState(row.manufacturer);const [lowStockThreshold,setLowStockThreshold]=useState(row.low_stock_threshold);const [expiryWarningDays,setExpiryWarningDays]=useState(String(row.expiry_warning_days));
 const [batchNumber,setBatchNumber]=useState(row.batch_number);const [receivedUnit,setReceivedUnit]=useState(row.received_unit);const [receivedQuantity,setReceivedQuantity]=useState(row.received_quantity);const [expiryDate,setExpiryDate]=useState(row.expiry_date??'');
 const factorFor=(unit:string)=>Number(row.units.find(item=>item.name.toLowerCase()===unit.toLowerCase())?.factorToBase??1);const initialFactor=factorFor(row.received_unit);
 const [remainingQuantity,setRemainingQuantity]=useState(String(Number(row.remaining_quantity)/initialFactor));const [purchaseCost,setPurchaseCost]=useState(String(Number(row.purchase_cost_per_base)*Number(row.received_factor)));const [salePrice,setSalePrice]=useState(String(Number(row.sale_price_per_base)*Number(row.received_factor)));
 const today=dateInputOffset(0);const wasExpired=Boolean(row.expiry_date&&row.expiry_date<today);const wasUsable=Boolean(row.expiry_date&&row.expiry_date>=today);
 const otherUsable=Math.max(0,Number(row.usable_quantity)-(wasUsable?Number(row.remaining_quantity):0));const otherExpired=Math.max(0,Number(row.expired_quantity)-(wasExpired?Number(row.remaining_quantity):0));
 function changeUnit(next:string){const before=factorFor(receivedUnit),after=factorFor(next),ratio=after/before;setReceivedQuantity(String(Number(receivedQuantity)*before/after));setRemainingQuantity(String(Number(remainingQuantity)*before/after));setPurchaseCost(String(Number(purchaseCost)*ratio));setSalePrice(String(Number(salePrice)*ratio));setReceivedUnit(next)}
 const remainingBase=Number(remainingQuantity||0)*factorFor(receivedUnit);const usableOnHand=otherUsable+(expiryDate&&expiryDate>=today?remainingBase:0);const expiredOnHand=otherExpired+(expiryDate&&expiryDate<today?remainingBase:0);
 async function save(event:FormEvent<HTMLFormElement>){event.preventDefault();const body={batchId:row.batch_id,name,genericName,strength,dosageForm,manufacturer,lowStockThreshold,expiryWarningDays,batchNumber,receivedQuantity,receivedUnit,remainingQuantity,expiryDate:expiryDate||null,purchaseCostPerReceivedUnit:purchaseCost,salePricePerReceivedUnit:salePrice};if((await act(()=>api(`/drugs/${row.drug_id}`,{method:'PATCH',body:JSON.stringify(body)}),'Drug and batch details updated.')).ok)await onSaved()}
 return <Modal title={`Edit drug batch · ${row.name}`} close={onClose}><form className="stack-form" onSubmit={save}><div className="form-grid"><label>Drug<input value={name} onChange={e=>setName(e.target.value)} maxLength={160} required/></label><label>Generic name<input value={genericName} onChange={e=>setGenericName(e.target.value)} maxLength={160}/></label></div><div className="form-grid"><label>Strength<input value={strength} onChange={e=>setStrength(e.target.value)} maxLength={80}/></label><label>Dosage form<input value={dosageForm} onChange={e=>setDosageForm(e.target.value)} maxLength={80} required/></label></div><label>Manufacturer<input value={manufacturer} onChange={e=>setManufacturer(e.target.value)} maxLength={160}/></label><div className="form-grid"><label>Batch<input value={batchNumber} onChange={e=>setBatchNumber(e.target.value)} maxLength={100} required/></label><label>Expiry date<input type="date" value={expiryDate} onChange={e=>setExpiryDate(e.target.value)}/></label></div><div className="form-grid"><label>Received quantity<input type="number" min="0" step="any" value={receivedQuantity} onChange={e=>setReceivedQuantity(e.target.value)} required/></label><label>Received unit<select value={receivedUnit} onChange={e=>changeUnit(e.target.value)}>{row.units.map(unit=><option key={unit.name} value={unit.name}>{unit.name}</option>)}</select></label></div><div className="form-grid"><label>Amount left ({receivedUnit})<input type="number" min="0" step="any" value={remainingQuantity} onChange={e=>setRemainingQuantity(e.target.value)} required/></label><label>Low-stock limit ({row.base_unit})<input type="number" min="0" step="any" value={lowStockThreshold} onChange={e=>setLowStockThreshold(e.target.value)} required/></label></div><div className="form-grid"><label>Purchase cost per received unit (NGN)<input type="number" min="0" step="any" value={purchaseCost} onChange={e=>setPurchaseCost(e.target.value)} required/></label><label>Sale price per received unit (NGN)<input type="number" min="0" step="any" value={salePrice} onChange={e=>setSalePrice(e.target.value)} required/></label></div><div className="form-grid"><label>Expiry warning lead time (days)<input type="number" min="1" max="3650" step="1" value={expiryWarningDays} onChange={e=>setExpiryWarningDays(e.target.value)} required/></label><label>Usable on hand · calculated<input value={formatInventory(usableOnHand,row.units,row.base_unit)} readOnly/></label></div><label>Expired on hand · calculated<input value={formatInventory(expiredOnHand,row.units,row.base_unit)} readOnly/></label><p className="hint">Usable and expired totals are calculated from every batch’s amount left and expiry date. Editing this batch updates those totals automatically.</p><div className="form-actions"><button type="button" className="secondary" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Save drug details</button></div></form></Modal>
}

function ConsumablesPage({ canManage, busy, act, onOpenAudit }: { canManage: boolean; busy: boolean; act: (a: () => Promise<unknown>, m: string) => Promise<ActionResult>; onOpenAudit: () => void }) {
  const [rows, setRows] = useState<Consumable[]>([]);
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Consumable | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [baseUnit, setBaseUnit] = useState('pieces');
  const [receivedUnit, setReceivedUnit] = useState('pieces');
  const [customUnits, setCustomUnits] = useState<{ name: string; factorToBase: string }[]>([]);
  const standardUnits = standardConversions(baseUnit);
  const availableUnits = [baseUnit, ...standardUnits.map((unit) => unit.name), ...customUnits.map((unit) => unit.name).filter(Boolean)];
  const loadRows = useCallback((q: string, status: string) => {
    const params = new URLSearchParams({ q, status });
    return api<Consumable[]>(`/consumables?${params.toString()}`);
  }, []);
  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(() => {
      setLoading(true); setLoadError('');
      loadRows(search, filter).then((items) => { if (current) setRows(items); })
        .catch((e) => { if (current) setLoadError((e as Error).message); })
        .finally(() => { if (current) setLoading(false); });
    }, 150);
    return () => { current = false; window.clearTimeout(timer); };
  }, [search, filter, loadRows]);
  async function addStock(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const body = { ...Object.fromEntries(values.entries()), additionalUnits: [...standardUnits, ...customUnits.filter((unit) => unit.name.trim()).map((unit) => ({ name: unit.name.trim(), factorToBase: Number(unit.factorToBase) }))] };
    const result = await act(() => api('/consumables', { method: 'POST', body: JSON.stringify(body) }), 'Consumable stock batch added.');
    if (result.ok) {
      setOpen(false);
      try { setRows(await loadRows(search, filter)); } catch (e) { setLoadError((e as Error).message); }
    }
  }
  return <>
    <div className="page-heading"><div><p className="eyebrow">SUPPLIES & EQUIPMENT</p><h1>Consumables</h1><p className="muted">Track syringes, gloves, cannulas, and other supplies by batch and measurement.</p></div><div className="inventory-page-actions"><button className="secondary" onClick={onOpenAudit}>Consumables audit</button>{canManage && <button className="primary" onClick={() => setOpen(true)}>＋ Add consumables</button>}</div></div>
    <section className="panel drug-panel">
      <div className="drug-toolbar"><label className="drug-search"><span>Search consumables</span><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Item name, description, or batch number" /></label><label className="drug-filter"><span>Show</span><select value={filter} onChange={(event) => setFilter(event.target.value)}><option value="all">All items</option><option value="in_stock">In stock</option><option value="low_stock">At or below low-stock limit</option><option value="out_of_stock">Out of stock</option></select></label></div>
      {loadError && <div className="flash error-flash">{loadError}</div>}
      <div className="table-wrap"><table><thead><tr><th>CONSUMABLE</th><th>BATCH</th><th>RECEIVED</th><th>AMOUNT LEFT</th><th>TOTAL ON HAND</th><th>LOW-STOCK LIMIT</th><th>STATUS</th>{canManage && <th>ACTIONS</th>}</tr></thead><tbody>
        {rows.map((row) => {
          const quantity = Number(row.quantity_on_hand);
          const threshold = Number(row.low_stock_threshold);
          const status = quantity <= 0 ? 'Out of stock' : threshold > 0 && quantity <= threshold ? 'Low stock' : 'In stock';
          const statusClass = quantity <= 0 ? 'expired' : status === 'Low stock' ? 'expiring' : 'in_date';
          return <tr key={`${row.consumable_id}-${row.batch_id ?? 'none'}`}><td><div className="drug-name"><b>{row.name}</b><small>{row.description || row.base_unit}</small></div></td><td>{row.batch_number || '—'}</td><td>{row.received_quantity ? <>{Number(row.received_quantity).toLocaleString()} {row.received_unit}</> : '—'}</td><td><b>{row.remaining_quantity === null ? '—' : formatInventory(Number(row.remaining_quantity), row.units, row.base_unit)}</b></td><td><b>{formatInventory(quantity, row.units, row.base_unit)}</b></td><td>{threshold > 0 ? formatInventory(threshold, row.units, row.base_unit) : 'Not set'}</td><td><span className={`drug-status ${statusClass}`}>{status}</span></td>{canManage && <td><button className="table-action" onClick={() => setEditing(row)}>Edit details</button>{row.batch_id && Number(row.remaining_quantity) > 0 && <ConsumableBatchActions row={row} busy={busy} act={act} onSaved={async () => setRows(await loadRows(search, filter))} />}</td>}</tr>;
        })}
      </tbody></table>{loading ? <div className="empty">Loading consumables…</div> : rows.length === 0 ? <div className="empty">{search ? 'No matching consumables.' : 'No consumables recorded yet.'}</div> : null}</div>
    </section>
    {open && <Modal title="Add consumable stock" close={() => setOpen(false)}><form className="stack-form drug-form" onSubmit={addStock}>
      <label>Item name<input name="name" required maxLength={160} placeholder="e.g. Examination gloves" /></label>
      <label>Description (optional)<input name="description" maxLength={300} placeholder="e.g. Nitrile, medium" /></label>
      <div className="form-grid"><label>Smallest stock unit<select name="baseUnit" value={baseUnit} onChange={(event) => { setBaseUnit(event.target.value); setReceivedUnit(event.target.value); setCustomUnits([]); }}>{['pieces','pairs','sets','packs','boxes','cartons','rolls','bottles','tubes','sachets','mL','L','mg','g','kg'].map((unit) => <option key={unit}>{unit}</option>)}</select></label><label>Received in<select name="receivedUnit" value={availableUnits.includes(receivedUnit) ? receivedUnit : baseUnit} onChange={(event) => setReceivedUnit(event.target.value)}>{availableUnits.map((unit) => <option key={unit}>{unit}</option>)}</select></label></div>
      <div className="unit-conversion-list"><b>Package conversions</b>{standardUnits.map((unit) => <div className="unit-conversion-row" key={unit.name}>1 {unit.name} = {Number(unit.factorToBase).toLocaleString()} {baseUnit}</div>)}{customUnits.map((unit, index) => <div className="unit-conversion-row custom-unit-row" key={index}><input aria-label="Package unit name" placeholder="e.g. pack, carton" required value={unit.name} onChange={(event) => setCustomUnits((items) => items.map((item, i) => i === index ? { ...item, name: event.target.value } : item))} /><span>=</span><input aria-label="Base units per package" type="number" min="0.000001" step="any" required value={unit.factorToBase} onChange={(event) => setCustomUnits((items) => items.map((item, i) => i === index ? { ...item, factorToBase: event.target.value } : item))} /><span>{baseUnit} per {unit.name || 'package'}</span><button type="button" className="table-action" onClick={() => setCustomUnits((items) => items.filter((_, i) => i !== index))}>Remove</button></div>)}<button type="button" className="secondary" onClick={() => setCustomUnits((items) => [...items, { name: '', factorToBase: '' }])}>＋ Add package unit</button><small>Example: 1 carton = 10 boxes, 1 box = 100 gloves. Enter the total base units for each package.</small></div>
      <div className="form-grid"><label>Batch / delivery reference<input name="batchNumber" required maxLength={100} /></label><label>Received quantity<input name="batchQuantity" type="number" min="0.000001" step="any" required /></label></div>
      <label>Low-stock limit ({baseUnit}; 0 disables alerts)<input name="lowStockThreshold" type="number" min="0" step="any" defaultValue="0" /><small>Dashboard warning appears when stock is at or below this amount. Zero remaining is shown as out of stock.</small></label>
      <div className="form-actions"><button type="button" className="secondary" onClick={() => setOpen(false)}>Cancel</button><button className="primary" disabled={busy}>Save consumable</button></div>
    </form></Modal>}
    {editing && <ConsumableEditModal row={editing} busy={busy} act={act} onClose={() => setEditing(null)} onSaved={async () => { setEditing(null); setRows(await loadRows(search, filter)); }} />}
  </>;
}

function ConsumableEditModal({row,busy,act,onClose,onSaved}:{row:Consumable;busy:boolean;act:(a:()=>Promise<unknown>,m:string)=>Promise<ActionResult>;onClose:()=>void;onSaved:()=>Promise<void>}) {
 const [name,setName]=useState(row.name);const [description,setDescription]=useState(row.description);const [batchNumber,setBatchNumber]=useState(row.batch_number??'');const [receivedUnit,setReceivedUnit]=useState(row.received_unit??row.base_unit);const [receivedQuantity,setReceivedQuantity]=useState(row.received_quantity??'0');const [lowStockThreshold,setLowStockThreshold]=useState(row.low_stock_threshold);
 const factorFor=(unit:string)=>Number(row.units.find(item=>item.name.toLowerCase()===unit.toLowerCase())?.factorToBase??1);const startingFactor=factorFor(receivedUnit);const otherStock=Math.max(0,Number(row.quantity_on_hand)-Number(row.remaining_quantity??0));
 const [remainingQuantity,setRemainingQuantity]=useState(String(Number(row.remaining_quantity??0)/startingFactor));const [totalOnHand,setTotalOnHand]=useState(row.quantity_on_hand);
 function changeUnit(next:string){const before=factorFor(receivedUnit),after=factorFor(next);setReceivedQuantity(String(Number(receivedQuantity)*before/after));setRemainingQuantity(String(Number(remainingQuantity)*before/after));setReceivedUnit(next)}
 function changeRemaining(value:string){setRemainingQuantity(value);const nextTotal=otherStock+Number(value||0)*factorFor(receivedUnit);setTotalOnHand(String(Number(nextTotal.toFixed(6))))}
 function changeTotal(value:string){setTotalOnHand(value);setRemainingQuantity(String((Number(value||0)-otherStock)/factorFor(receivedUnit)))}
 async function save(event:FormEvent<HTMLFormElement>){event.preventDefault();const body={batchId:row.batch_id,name,description,lowStockThreshold,batchNumber:row.batch_id?batchNumber:null,receivedQuantity,receivedUnit,remainingQuantity,totalOnHand};if((await act(()=>api(`/consumables/${row.consumable_id}`,{method:'PATCH',body:JSON.stringify(body)}),'Consumable and batch details updated.')).ok)await onSaved()}
 return <Modal title={`Edit consumable · ${row.name}`} close={onClose}><form className="stack-form" onSubmit={save}><label>Consumable<input value={name} onChange={e=>setName(e.target.value)} maxLength={160} required/></label><label>Description<input value={description} onChange={e=>setDescription(e.target.value)} maxLength={300}/></label><div className="form-grid"><label>Batch<input value={batchNumber} onChange={e=>setBatchNumber(e.target.value)} maxLength={100} required={Boolean(row.batch_id)} disabled={!row.batch_id}/></label><label>Low-stock limit ({row.base_unit})<input type="number" min="0" step="any" value={lowStockThreshold} onChange={e=>setLowStockThreshold(e.target.value)} required/></label></div><div className="form-grid"><label>Received quantity<input type="number" min="0" step="any" value={receivedQuantity} onChange={e=>setReceivedQuantity(e.target.value)} disabled={!row.batch_id} required/></label><label>Received unit<select value={receivedUnit} onChange={e=>changeUnit(e.target.value)} disabled={!row.batch_id}>{row.units.map(unit=><option key={unit.name} value={unit.name}>{unit.name}</option>)}</select></label></div><div className="form-grid"><label>Amount left in this batch ({receivedUnit})<input type="number" min="0" step="any" value={remainingQuantity} onChange={e=>changeRemaining(e.target.value)} disabled={!row.batch_id} required/></label><label>Total on hand ({row.base_unit})<input type="number" min="0" step="any" value={totalOnHand} onChange={e=>changeTotal(e.target.value)} disabled={!row.batch_id} required/></label></div><p className="hint">Total on hand includes all batches. Changing either stock quantity keeps the total and this batch amount in sync.</p><div className="form-actions"><button type="button" className="secondary" onClick={onClose}>Cancel</button><button className="primary" disabled={busy}>Save details</button></div></form></Modal>
}

function ConsumableBatchActions({ row, busy, act, onSaved }: { row: Consumable; busy: boolean; act: (a: () => Promise<unknown>, m: string) => Promise<ActionResult>; onSaved: () => Promise<void> }) {
  const [mode, setMode] = useState<'issued' | 'damaged' | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const result = await act(() => api('/consumables/adjustments', { method: 'POST', body: JSON.stringify({ batchId: row.batch_id, unitName: values.get('unitName'), quantity: values.get('quantity'), notes: values.get('notes'), movementType: mode }) }), mode === 'issued' ? 'Consumables issued and stock updated.' : 'Consumable damage recorded and stock updated.');
    if (result.ok) { setMode(null); await onSaved(); }
  }
  return <><button className="table-action" disabled={busy} onClick={() => setMode('issued')}>Issue</button><button className="table-action loss-action" disabled={busy} onClick={() => setMode('damaged')}>Record damage</button>{mode && <Modal title={`${mode === 'issued' ? 'Issue' : 'Record damaged'} · ${row.name}`} close={() => setMode(null)}><form className="stack-form" onSubmit={submit}><p className="hint">Batch {row.batch_number} · {formatInventory(Number(row.remaining_quantity),row.units,row.base_unit)} left</p><div className="form-grid"><label>Quantity<input name="quantity" type="number" min="0.000001" step="any" required /></label><label>Measured in<select name="unitName" defaultValue={row.base_unit}>{row.units.map((unit)=><option key={unit.name}>{unit.name}</option>)}</select></label></div><label>{mode==='issued'?'Issued to / note':'Damage note'}<input name="notes" maxLength={500} required /></label><div className="form-actions"><button type="button" className="secondary" onClick={()=>setMode(null)}>Cancel</button><button className={mode==='issued'?'primary':'danger-button'} disabled={busy}>{mode==='issued'?'Confirm issue':'Record damage'}</button></div></form></Modal>}</>;
}

function BatchRecordActions({ row, busy, act }: { row: DrugBatch; busy: boolean; act: (a: () => Promise<unknown>, m: string) => Promise<ActionResult> }) {
  const [mode, setMode] = useState<'sale' | 'damaged' | 'expired' | null>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body = { batchId: row.batch_id, unitName: form.get('unitName'), quantity: form.get('quantity'), notes: form.get('notes'), ...(mode === 'sale' ? {} : { reason: mode }) };
    const url = mode === 'sale' ? '/drugs/sales' : '/drugs/writeoffs';
    const message = mode === 'sale' ? 'Sale recorded; remaining stock and drug profit updated.' : 'Drug loss recorded and remaining stock updated.';
    if ((await act(() => api(url, { method: 'POST', body: JSON.stringify(body) }), message)).ok) setMode(null);
  }
  const remaining = Number(row.remaining_quantity);
  return <>
    {remaining > 0 && <><button className="table-action" disabled={busy} onClick={() => setMode('sale')}>Record sale</button><button className="table-action loss-action" disabled={busy} onClick={() => setMode('damaged')}>Record damage</button>{row.expiry_status === 'expired' && <button className="table-action loss-action" disabled={busy} onClick={() => setMode('expired')}>Write off expired</button>}</>}
    {mode && <Modal title={mode === 'sale' ? `Record sale · ${row.name}` : mode === 'damaged' ? `Record damaged stock · ${row.name}` : `Write off expired stock · ${row.name}`} close={() => setMode(null)}>
      <form className="stack-form" onSubmit={submit}>
        <p className="hint">Batch {row.batch_number} · {formatInventory(remaining, row.units, row.base_unit)} left · expiry {formatDrugDate(row.expiry_date)}</p>
        <div className="form-grid"><label>Quantity<input name="quantity" type="number" min="0.000001" step="any" required /></label><label>Measured in<select name="unitName" defaultValue={row.base_unit}>{row.units.map((unit) => <option key={unit.name}>{unit.name}</option>)}</select></label></div>
        <label>{mode === 'sale' ? 'Sale note (optional)' : 'Reason / damage note'}<input name="notes" maxLength={500} required={mode !== 'sale'} /></label>
        <div className="form-actions"><button type="button" className="secondary" onClick={() => setMode(null)}>Cancel</button><button className={mode === 'sale' ? 'primary' : 'danger-button'} disabled={busy}>{mode === 'sale' ? 'Save sale' : 'Confirm write-off'}</button></div>
      </form>
    </Modal>}
  </>;
}

function formatDrugDate(value: string | null) {
  if (!value) return 'Not recorded';
  return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(`${value.slice(0, 10)}T00:00:00`));
}

function standardConversions(base: string) {
  const conversions: Record<string, { name: string; factorToBase: number }[]> = {
    mg: [{ name: 'g', factorToBase: 1000 }, { name: 'kg', factorToBase: 1_000_000 }],
    g: [{ name: 'mg', factorToBase: 0.001 }, { name: 'kg', factorToBase: 1000 }],
    kg: [{ name: 'g', factorToBase: 0.001 }, { name: 'mg', factorToBase: 0.000001 }],
    mL: [{ name: 'L', factorToBase: 1000 }],
    L: [{ name: 'mL', factorToBase: 0.001 }],
  };
  return conversions[base] ?? [];
}

function formatInventory(quantity: number, units: DrugUnit[], baseUnit: string) {
  if (!Number.isFinite(quantity) || quantity <= 0) return `0 ${baseUnit}`;
  let remaining = quantity;
  const parsed = units.map((unit) => ({ name: unit.name, factor: Number(unit.factorToBase) }))
    .filter((unit) => Number.isFinite(unit.factor) && unit.factor > 0);
  const pieces: string[] = [];
  for (const unit of parsed.filter((item) => item.factor > 1).sort((a, b) => b.factor - a.factor)) {
    const count = Math.floor((remaining + 1e-8) / unit.factor);
    if (count > 0) { pieces.push(`${count.toLocaleString()} ${unit.name}`); remaining -= count * unit.factor; }
  }
  if (remaining >= 1) {
    const count = Math.floor(remaining + 1e-8);
    pieces.push(`${count.toLocaleString()} ${baseUnit}`);
    remaining -= count;
  }
  for (const unit of parsed.filter((item) => item.factor < 1).sort((a, b) => b.factor - a.factor)) {
    const count = Math.floor((remaining + 1e-8) / unit.factor);
    if (count > 0) { pieces.push(`${count.toLocaleString()} ${unit.name}`); remaining -= count * unit.factor; }
  }
  if (remaining > 1e-8) {
    const smallest = parsed.filter((item) => item.factor < 1).sort((a, b) => a.factor - b.factor)[0];
    if (smallest) pieces.push(`${Number((remaining / smallest.factor).toFixed(3)).toLocaleString()} ${smallest.name}`);
    else pieces.push(`${Number(remaining.toFixed(3)).toLocaleString()} ${baseUnit}`);
  }
  return pieces.join(' · ') || `0 ${baseUnit}`;
}

function RolesPage({ roles, permissions, busy, act }: { roles: Role[]; permissions: Permission[]; busy: boolean; act: (a: () => Promise<unknown>, m: string) => Promise<ActionResult> }) {
  const [open, setOpen] = useState(false); const [selected, setSelected] = useState<string[]>([]); const [editing, setEditing] = useState<Role | null>(null);
  async function create(e: FormEvent<HTMLFormElement>) { e.preventDefault(); const form = new FormData(e.currentTarget); if ((await act(() => api('/admin/roles', { method: 'POST', body: JSON.stringify({ name: form.get('name'), description: form.get('description'), permissionCodes: selected }) }), 'Role created.')).ok) { setOpen(false); setSelected([]); } }
  async function savePermissions() { if (!editing) return; if ((await act(() => api(`/admin/roles/${editing.id}/permissions`, { method: 'PUT', body: JSON.stringify({ permissionCodes: selected }) }), `Permissions updated for ${editing.name}.`)).ok) setEditing(null); }
  return <><StaffSectionTabs active="roles" /><div className="page-heading"><div><p className="eyebrow">PEOPLE & ACCESS</p><h1>Roles & access</h1><p className="muted">Manage staff roles and system permissions.</p></div><button className="primary" onClick={() => { setSelected([]); setOpen(true); }}>＋ Create role</button></div>
    <div className="role-grid">{roles.map((role) => <section className="panel role-card" key={role.id}><div className="panel-heading"><div><span className="eyebrow">{role.systemRole ? 'SYSTEM ROLE' : 'CUSTOM ROLE'}</span><h2>{role.name}</h2><p>{role.description}</p></div><span className="count-pill">{role.permissionCodes.includes('*') ? 'All' : role.permissionCodes.length}</span></div><div className="permission-list">{role.permissionCodes.map((p) => <span key={p}>{p}</span>)}</div>{!role.systemRole && <button className="secondary" disabled={busy} onClick={() => { setSelected(role.permissionCodes); setEditing(role); }}>Edit permissions</button>}</section>)}</div>
    {open && <Modal title="Create role" close={() => setOpen(false)}><form className="stack-form" onSubmit={create}><label>Role name<input name="name" required minLength={2} /></label><label>Description<input name="description" /></label><p className="field-label">Permissions</p><PermissionChecks permissions={permissions} selected={selected} setSelected={setSelected} /><div className="form-actions"><button type="button" className="secondary" onClick={() => setOpen(false)}>Cancel</button><button className="primary" disabled={busy}>Create role</button></div></form></Modal>}
    {editing && <Modal title={`Permissions for ${editing.name}`} close={() => setEditing(null)}><PermissionChecks permissions={permissions} selected={selected} setSelected={setSelected} /><div className="form-actions"><button className="secondary" onClick={() => setEditing(null)}>Cancel</button><button className="primary" disabled={busy} onClick={savePermissions}>Save permissions</button></div></Modal>}
  </>;
}

function PermissionChecks({ permissions, selected, setSelected }: { permissions: Permission[]; selected: string[]; setSelected: (v: string[]) => void }) { return <div className="check-list">{permissions.map((p) => <label className="check-row" key={p.code}><input type="checkbox" checked={selected.includes(p.code)} onChange={(e) => setSelected(e.target.checked ? [...selected, p.code] : selected.filter((c) => c !== p.code))} /><span><b>{p.code}</b><small>{p.description}</small></span></label>)}</div>; }

function DrugAuditPage({ canManage, onOpenInventory }: { canManage: boolean; onOpenInventory: () => void }) {
  const [report, setReport] = useState<DrugAuditReport | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [from, setFrom] = useState(() => dateInputOffset(-30));
  const [to, setTo] = useState(() => dateInputOffset(0));
  useEffect(() => {
    let current = true;
    const params = new URLSearchParams();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    setLoading(true); setError('');
    api<DrugAuditReport>(`/drugs/audit?${params.toString()}`).then((value) => { if (current) setReport(value); })
      .catch((e) => { if (current) setError((e as Error).message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [from, to]);
  const summary = report?.summary;
  return <>
    <div className="page-heading"><div><p className="eyebrow">PHARMACY FINANCIAL CONTROL</p><h1>Drug audit</h1><p className="muted">Purchases, sales, margin, stock losses, and current risk by batch.</p></div><div className="audit-tools"><button className="secondary" onClick={onOpenInventory}>← Drug inventory</button><div className="audit-date-range"><label>From<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label><label>To<input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label></div></div></div>
    {error && <div className="flash error-flash">{error}</div>}{loading && !report && <div className="loading-inline">Loading drug audit…</div>}
    <div className="flash audit-info">All amounts are in NGN. Demo batches are excluded from this report. Opening inventory recorded before financial tracking has no historical cost, so its purchase cost starts at ₦0.</div>
    {summary && <>
      <div className="audit-stat-grid"><AuditStat title="Purchases" value={formatNgn(summary.purchases)} note="Recorded cost of stock received" /><AuditStat title="Sales revenue" value={formatNgn(summary.sales_revenue)} note="Recorded drug sales" /><AuditStat title="Cost of goods sold" value={formatNgn(summary.cost_of_goods_sold)} note="Purchase cost of sold stock" /><AuditStat title="Gross profit" value={formatNgn(summary.gross_profit)} note="Sales less purchase cost" /><AuditStat title="Stock losses" value={formatNgn(summary.write_off_losses)} note="Damaged and expired write-offs" /><AuditStat title="Net result" value={formatNgn(summary.net_result)} note="Profit after recorded write-offs" /></div>
      <div className="audit-highlight-grid"><section className="panel audit-highlight"><p className="eyebrow">TOP PROFIT BATCH</p>{report.bestProfitBatch ? <><h2>{report.bestProfitBatch.name} · {report.bestProfitBatch.batch_number}</h2><strong className="money-positive">{formatNgn(report.bestProfitBatch.net_result)}</strong></> : <p className="muted">No profitable batches in this period.</p>}</section><section className="panel audit-highlight"><p className="eyebrow">LARGEST LOSS BATCH</p>{report.largestLossBatch ? <><h2>{report.largestLossBatch.name} · {report.largestLossBatch.batch_number}</h2><strong className="money-negative">{formatNgn(report.largestLossBatch.net_result)}</strong></> : <p className="muted">No batches recorded a loss.</p>}</section><section className="panel audit-highlight"><p className="eyebrow">EXPIRED STOCK AT RISK</p><h2>Not yet written off</h2><strong className="money-negative">{formatNgn(summary.expired_stock_at_cost)}</strong></section></div>
      <section className="panel audit-section"><div className="panel-heading"><div><h2>Fastest selling drugs</h2><p>Ranked by quantity sold in the drug’s base unit</p></div></div><div className="table-wrap"><table><thead><tr><th>DRUG</th><th>QUANTITY SOLD</th><th>SALES</th></tr></thead><tbody>{report.bestSellingDrugs.map((drug) => <tr key={drug.name}><td>{drug.name}</td><td>{Number(drug.quantity_sold).toLocaleString()} {drug.base_unit}</td><td>{drug.sale_count}</td></tr>)}</tbody></table>{report.bestSellingDrugs.length === 0 && <div className="empty">No sales recorded for this period.</div>}</div></section>
      <div className="audit-list-grid"><AuditDataList title="Expired stock" subtitle="Remaining batches past expiry; cost shown as risk until written off." empty="No expired stock on hand or written off in this period." rows={report.expiredBatches.map((batch) => <div className="audit-data-row" key={batch.batch_number}><div><b>{batch.name} · {batch.batch_number}</b><small>{Number(batch.remaining_quantity).toLocaleString()} {batch.base_unit} left · {Number(batch.written_off_quantity).toLocaleString()} written off · expired {formatDrugDate(batch.expiry_date)}</small></div><strong>{formatNgn(batch.at_risk_cost)} at risk{Number(batch.written_off_loss) > 0 ? ` · ${formatNgn(batch.written_off_loss)} loss` : ''}</strong>{canManage && Number(batch.remaining_quantity) > 0 && <button className="table-action loss-action" onClick={onOpenInventory}>Manage</button>}</div>)} />
        <AuditDataList title="Damaged stock" subtitle="Write-offs recorded in the selected period." empty="No damage write-offs recorded." rows={report.damagedStock.map((item, index) => <div className="audit-data-row" key={`${item.batch_number}-${item.occurred_at}-${index}`}><div><b>{item.name} · {item.batch_number}</b><small>{Number(item.quantity_base).toLocaleString()} base units · {item.notes || item.recorded_by || 'No note'}</small></div><strong className="money-negative">−{formatNgn(item.cost_amount)}</strong></div>)} />
      </div>
      <div className="audit-list-grid"><AuditDataList title="Out of stock" subtitle="No unexpired units remain in any batch." empty="No drugs are out of stock." rows={report.outOfStock.map((drug) => <div className="audit-data-row" key={drug.drug_id}><div><b>{drug.name}</b><small>{[drug.strength, drug.base_unit].filter(Boolean).join(' · ')}</small></div><span className="drug-status expired">Out of stock</span></div>)} />
        <AuditDataList title="Top stock losses" subtitle="Batches with the largest recorded net losses." empty="No batch losses in this period." rows={report.largestLossBatch ? <div className="audit-data-row"><div><b>{report.largestLossBatch.name} · {report.largestLossBatch.batch_number}</b><small>Sales profit {formatNgn(report.largestLossBatch.sales_profit)} · write-offs {formatNgn(report.largestLossBatch.write_off_loss)}</small></div><strong className="money-negative">{formatNgn(report.largestLossBatch.net_result)}</strong></div> : null} />
      </div>
    </>}
  </>;
}

function ConsumableAuditPage({ onOpenInventory }: { onOpenInventory: () => void }) {
  const [report, setReport] = useState<ConsumableAuditReport | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [from, setFrom] = useState(() => dateInputOffset(-30));
  const [to, setTo] = useState(() => dateInputOffset(0));
  useEffect(() => {
    let current = true;
    const params = new URLSearchParams();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    setLoading(true); setError('');
    api<ConsumableAuditReport>(`/consumables/audit?${params.toString()}`).then((value) => { if (current) setReport(value); })
      .catch((e) => { if (current) setError((e as Error).message); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [from, to]);
  return <>
    <div className="page-heading"><div><p className="eyebrow">SUPPLIES & EQUIPMENT</p><h1>Consumables audit</h1><p className="muted">Receipts, supply issues, damaged items, and current stock by item.</p></div><div className="audit-tools"><button className="secondary" onClick={onOpenInventory}>← Consumables</button><div className="audit-date-range"><label>From<input type="date" value={from} onChange={(event) => setFrom(event.target.value)} /></label><label>To<input type="date" value={to} onChange={(event) => setTo(event.target.value)} /></label></div></div></div>
    {error && <div className="flash error-flash">{error}</div>}{loading && !report && <div className="loading-inline">Loading consumables audit…</div>}
    <div className="flash audit-info">Quantities in this report are displayed in each item's smallest stock unit. The selected date range filters movement history; current stock is a live snapshot.</div>
    {report && <>
      <div className="audit-stat-grid"><AuditStat title="Stock receipts" value={String(report.summary.received_count)} note="Batches added in this period" /><AuditStat title="Supply issues" value={String(report.summary.issued_count)} note="Issues recorded in this period" /><AuditStat title="Damage records" value={String(report.summary.damaged_count)} note="Damaged stock recorded" /><AuditStat title="Stock corrections" value={String(report.summary.adjustment_count)} note="Edits to batch balances" /><AuditStat title="Total movements" value={String(report.summary.movement_count)} note="All recorded stock changes" /></div>
      <section className="panel audit-section"><div className="panel-heading"><div><h2>Most issued items</h2><p>Ranked by quantity in the item's base unit during the selected period.</p></div></div><div className="table-wrap"><table><thead><tr><th>CONSUMABLE</th><th>QUANTITY ISSUED</th><th>ISSUES</th></tr></thead><tbody>{report.mostIssued.map((item) => <tr key={item.consumable_id}><td>{item.name}</td><td>{Number(item.quantity_issued).toLocaleString()} {item.base_unit}</td><td>{item.issue_count}</td></tr>)}</tbody></table>{report.mostIssued.length===0 && <div className="empty">No consumables issued during this period.</div>}</div></section>
      <section className="panel audit-section"><div className="panel-heading"><div><h2>Current stock position</h2><p>Live remaining quantities and configured low-stock limits.</p></div></div><div className="table-wrap"><table><thead><tr><th>CONSUMABLE</th><th>ON HAND</th><th>LOW-STOCK LIMIT</th><th>STATUS</th></tr></thead><tbody>{report.currentStock.map((item) => { const quantity=Number(item.quantity_on_hand); const limit=Number(item.low_stock_threshold); const status=quantity<=0?'Out of stock':limit>0&&quantity<=limit?'Low stock':'In stock'; return <tr key={item.consumable_id}><td>{item.name}</td><td>{quantity.toLocaleString()} {item.base_unit}</td><td>{limit>0?`${limit.toLocaleString()} ${item.base_unit}`:'Not set'}</td><td><span className={`drug-status ${quantity<=0?'expired':status==='Low stock'?'expiring':'in_date'}`}>{status}</span></td></tr>; })}</tbody></table>{report.currentStock.length===0 && <div className="empty">No consumables have been added yet.</div>}</div></section>
      <section className="panel audit-section"><div className="panel-heading"><div><h2>Stock movement history</h2><p>All recorded receipts, issues, and damage for the selected dates.</p></div></div><div className="table-wrap"><table><thead><tr><th>DATE</th><th>CONSUMABLE / BATCH</th><th>MOVEMENT</th><th>QUANTITY</th><th>NOTE</th><th>RECORDED BY</th></tr></thead><tbody>{report.movements.map((movement,index) => <tr key={`${movement.batch_number}-${movement.occurred_at}-${index}`}><td>{new Date(movement.occurred_at).toLocaleString()}</td><td><b>{movement.name}</b><small className="table-subtext">{movement.batch_number}</small></td><td><span className={`drug-status ${movement.movement_type==='damaged'?'expired':movement.movement_type==='issued'?'expiring':'in_date'}`}>{movement.movement_type}</span></td><td>{Number(movement.quantity_base).toLocaleString()} {movement.base_unit}</td><td>{movement.notes||'—'}</td><td>{movement.recorded_by||'System'}</td></tr>)}</tbody></table>{report.movements.length===0 && <div className="empty">No stock movements recorded for this period.</div>}</div></section>
    </>}
  </>;
}

function AuditStat({ title, value, note }: { title: string; value: string; note: string }) { return <div className="stat-card audit-stat"><span>{title}</span><strong>{value}</strong><small>{note}</small></div>; }
function AuditDataList({ title, subtitle, empty, rows }: { title: string; subtitle: string; empty: string; rows: ReactNode }) { const noRows = !rows || (Array.isArray(rows) && rows.length === 0); return <section className="panel audit-section"><div className="panel-heading"><div><h2>{title}</h2><p>{subtitle}</p></div></div><div className="audit-data-list">{noRows ? <div className="empty">{empty}</div> : rows}</div></section>; }
function dateInputOffset(days: number) { const date = new Date(); date.setDate(date.getDate() + days); return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`; }
function formatNgn(amount: string | undefined) { return new Intl.NumberFormat('en-NG', { style: 'currency', currency: 'NGN', maximumFractionDigits: 2 }).format(Number(amount ?? 0)); }

function UtilitiesInventoryPage({canManage}:{canManage:boolean}) {
 const [items,setItems]=useState<UtilityItem[]>([]);const [error,setError]=useState('');const [show,setShow]=useState(false);const [selected,setSelected]=useState<UtilityItem|null>(null);
 const reload=useCallback(()=>api<UtilityItem[]>('/utilities/inventory').then(setItems),[]);useEffect(()=>{reload().catch(e=>setError((e as Error).message))},[reload]);
 async function add(e:FormEvent<HTMLFormElement>){e.preventDefault();const f=new FormData(e.currentTarget);try{await api('/utilities/inventory',{method:'POST',body:JSON.stringify({name:f.get('name'),baseUnit:f.get('baseUnit'),initialQuantity:f.get('initialQuantity'),lowStockLimit:f.get('lowStockLimit'),purchaseCostPerUnit:f.get('purchaseCostPerUnit')?Number(f.get('purchaseCostPerUnit')):null})});setShow(false);await reload()}catch(err){setError((err as Error).message)}}
 async function useStock(e:FormEvent<HTMLFormElement>){e.preventDefault();if(!selected)return;const f=new FormData(e.currentTarget);try{await api('/utilities/movements',{method:'POST',body:JSON.stringify({utilityId:selected.id,movementType:'used',quantity:f.get('quantity'),notes:f.get('notes')})});setSelected(null);await reload()}catch(err){setError((err as Error).message)}}
 async function edit(item:UtilityItem){const name=prompt('Utility inventory name',item.name);if(name===null)return;const baseUnit=prompt('Inventory unit',item.base_unit);if(baseUnit===null)return;const lowStockLimit=prompt('Low-stock limit',item.low_stock_limit);if(lowStockLimit===null)return;const quantityOnHand=prompt('Available quantity',item.quantity_on_hand);if(quantityOnHand===null)return;const purchase=prompt('Purchase cost per unit in NGN (leave blank if unknown)',item.purchase_cost_per_unit??'');if(purchase===null)return;try{await api(`/utilities/inventory/${item.id}`,{method:'PATCH',body:JSON.stringify({name,baseUnit,lowStockLimit,quantityOnHand,purchaseCostPerUnit:purchase.trim()===''?null:Number(purchase)})});await reload()}catch(e){setError((e as Error).message)}}
 return <><div className="page-heading"><div><p className="eyebrow">FACILITY RESOURCES</p><h1>Utilities inventory</h1><p className="muted">Track available resource balances and record usage. This is not patient billing.</p></div>{canManage&&<button className="primary" onClick={()=>setShow(true)}>＋ Add utility inventory</button>}</div>{error&&<div className="flash error-flash">{error}</div>}
 <section className="panel table-panel"><div className="panel-heading"><div><h2>Resource balances</h2><p>Electricity in kWh, bed occupancy in hours, fuel in litres, and configurable units.</p></div></div><div className="table-wrap"><table><thead><tr><th>UTILITY / RESOURCE</th><th>AVAILABLE</th><th>LOW-STOCK LIMIT</th><th>PURCHASE / UNIT</th><th>STATUS</th><th></th></tr></thead><tbody>{items.map(item=>{const qty=Number(item.quantity_on_hand),limit=Number(item.low_stock_limit),low=limit>0&&qty<=limit;return <tr key={item.id}><td><b>{item.name}</b></td><td>{qty.toLocaleString()} {item.base_unit}</td><td>{limit.toLocaleString()} {item.base_unit}</td><td>{item.purchase_cost_per_unit===null?'—':formatNgn(item.purchase_cost_per_unit)}</td><td><span className={`drug-status ${qty<=0?'expired':low?'expiring':'in_date'}`}>{qty<=0?'Out of stock':low?'Low balance':'Available'}</span></td><td>{canManage&&<><button className="table-action" onClick={()=>edit(item)}>Edit details</button>{qty>0&&<button className="table-action" onClick={()=>setSelected(item)}>Record usage</button>}</>}</td></tr>})}</tbody></table>{items.length===0&&<div className="empty">No utility inventory has been configured.</div>}</div></section>
 {show&&<Modal title="Add utility inventory" close={()=>setShow(false)}><form className="stack-form" onSubmit={add}><label>Utility / resource<input name="name" required placeholder="Electricity, bed occupancy, generator fuel"/></label><div className="form-grid"><label>Inventory unit<input name="baseUnit" required placeholder="kWh, hours, L"/></label><label>Available quantity<input name="initialQuantity" type="number" min="0" step="any" defaultValue="0" required/></label></div><div className="form-grid"><label>Low-stock limit<input name="lowStockLimit" type="number" min="0" step="any" defaultValue="0" required/><small>Set zero to disable the low-stock warning.</small></label><label>Purchase / unit (NGN)<input name="purchaseCostPerUnit" type="number" min="0" step="any" placeholder="Optional"/></label></div><div className="form-actions"><button type="button" className="secondary" onClick={()=>setShow(false)}>Cancel</button><button className="primary">Save inventory</button></div></form></Modal>}
 {selected&&<Modal title={`Record usage · ${selected.name}`} close={()=>setSelected(null)}><form className="stack-form" onSubmit={useStock}><p className="hint">Available: {Number(selected.quantity_on_hand).toLocaleString()} {selected.base_unit}</p><label>Quantity used ({selected.base_unit})<input name="quantity" type="number" min="0.001" step="any" required/></label><label>Usage note<input name="notes" maxLength={500} placeholder="Optional reference"/></label><div className="form-actions"><button type="button" className="secondary" onClick={()=>setSelected(null)}>Cancel</button><button className="primary">Record usage</button></div></form></Modal>}</>;
}

export function UtilitiesPage({ canManage,busy,act }: { canManage:boolean;busy:boolean;act:(a:()=>Promise<unknown>,m:string)=>Promise<ActionResult> }) {
 const [entries,setEntries]=useState<FinanceEntry[]>([]); const [loading,setLoading]=useState(true); const [error,setError]=useState(''); const [kind,setKind]=useState<'utility_bill'|'service_fee'>('utility_bill');
 const canRead=useCallback(()=>api<FinanceEntry[]>('/finance/entries'),[]);
 useEffect(()=>{let active=true;canRead().then(v=>{if(active)setEntries(v)}).catch(e=>{if(active)setError((e as Error).message)}).finally(()=>{if(active)setLoading(false)});return()=>{active=false}},[canRead]);
 async function save(e:FormEvent<HTMLFormElement>){e.preventDefault();const form=new FormData(e.currentTarget);const result=await act(()=>api<FinanceEntry>('/finance/entries',{method:'POST',body:JSON.stringify({entryType:kind,category:form.get('category'),description:form.get('description'),amount:form.get('amount'),status:form.get('status'),referenceNumber:form.get('referenceNumber'),periodStart:form.get('periodStart'),periodEnd:form.get('periodEnd')})}),kind==='utility_bill'?'Utility bill recorded.':'Service fee recorded.');if(result.ok){try{setEntries(await canRead());e.currentTarget.reset()}catch(err){setError((err as Error).message)}}}
 const total=entries.reduce((sum,item)=>item.status==='waived'?sum:sum+Number(item.amount),0);
 return <><div className="page-heading"><div><p className="eyebrow">HOSPITAL FINANCES</p><h1>Utilities & fees</h1><p className="muted">Record operating bills and service charges such as bed fees.</p></div></div>
 <div className="audit-stat-grid"><AuditStat title="Recorded total" value={formatNgn(String(total))} note="Paid and outstanding, excluding waived entries"/><AuditStat title="Utility bills" value={String(entries.filter(e=>e.entry_type==='utility_bill').length)} note="Recorded utility charges"/><AuditStat title="Service fees" value={String(entries.filter(e=>e.entry_type==='service_fee').length)} note="Recorded service charges"/></div>
 {canManage&&<section className="panel finance-entry-panel"><div className="panel-heading"><div><h2>Record a charge</h2><p>Enter a utility bill or a service fee.</p></div></div><form className="stack-form" onSubmit={save}><div className="form-grid"><label>Entry type<select value={kind} onChange={e=>setKind(e.target.value as typeof kind)}><option value="utility_bill">Utility bill / expense</option><option value="service_fee">Service fee</option></select></label><label>Category<select name="category" required>{(kind==='utility_bill'?['Electricity','Water','Internet','Waste','Generator fuel','Other utility']:['Bed fee','Registration fee','Procedure fee','Other service fee']).map(v=><option key={v}>{v}</option>)}</select></label></div><div className="form-grid"><label>Amount (NGN)<input name="amount" type="number" min="0" step="0.01" required/></label><label>Status<select name="status"><option value="recorded">Outstanding / recorded</option><option value="paid">Paid</option><option value="waived">Waived</option></select></label></div><label>Description<input name="description" maxLength={300} placeholder="Optional details"/></label><div className="form-grid"><label>Period start (optional)<input name="periodStart" type="date"/></label><label>Period end (optional)<input name="periodEnd" type="date"/></label></div><label>Reference / receipt number<input name="referenceNumber" maxLength={100}/></label><button className="primary" disabled={busy}>Save entry</button></form></section>}
 {error&&<div className="flash error-flash">{error}</div>}<section className="panel audit-section"><div className="panel-heading"><div><h2>Financial entries</h2><p>Utility bills and fees recorded on this local server.</p></div></div><div className="table-wrap"><table><thead><tr><th>DATE</th><th>TYPE</th><th>CATEGORY</th><th>DESCRIPTION / REFERENCE</th><th>PERIOD</th><th>AMOUNT</th><th>STATUS</th><th>RECORDED BY</th></tr></thead><tbody>{entries.map(e=><tr key={e.id}><td>{new Date(e.created_at).toLocaleDateString()}</td><td>{e.entry_type==='utility_bill'?'Utility bill':'Service fee'}</td><td>{e.category}</td><td>{[e.description,e.reference_number].filter(Boolean).join(' · ')||'—'}</td><td>{e.period_start?formatDrugDate(e.period_start):'—'}{e.period_end?` – ${formatDrugDate(e.period_end)}`:''}</td><td>{formatNgn(e.amount)}</td><td><span className={`drug-status ${e.status==='paid'?'in_date':e.status==='waived'?'expired':'expiring'}`}>{e.status}</span></td><td>{e.recorded_by||'—'}</td></tr>)}</tbody></table>{loading&&<div className="empty">Loading entries…</div>}{!loading&&entries.length===0&&<div className="empty">No utility bills or fees recorded.</div>}</div></section></>;
}
function StaffSectionTabs({ active }: { active: 'staff' | 'roles' | 'audit' }) { return <nav className="section-tabs" aria-label="Staff section">{([['staff','Staff accounts'],['roles','Roles & access'],['audit','Audit log']] as const).map(([key,label])=><a key={key} className={`section-tab ${active===key?'active':''}`} href={ROUTE_PATHS[key]}>{label}</a>)}</nav>; }
function AuditPage({ events }: { events: Audit[] }) { return <><StaffSectionTabs active="audit" /><div className="page-heading"><div><p className="eyebrow">SYSTEM RECORD</p><h1>Audit log</h1><p className="muted">A record of administrative actions on this server.</p></div></div><section className="panel"><div className="panel-heading"><div><h2>Recent events</h2><p>Newest activity appears first</p></div></div><AuditRows events={events} /></section></>; }
function AuditRows({ events }: { events: Audit[] }) { return <div className="activity-list">{events.map((e) => <div className="activity-row" key={e.id}><span className="activity-icon">◷</span><div><b>{e.event_type.replaceAll('.', ' · ').replaceAll('_', ' ')}</b><small>{e.target_type ?? 'System'} {e.target_type ? 'record' : ''}</small></div><time>{new Date(e.created_at).toLocaleString()}</time></div>)}{events.length === 0 && <div className="empty">No activity recorded yet.</div>}</div>; }
function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) { return <div className="modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}><section className="modal"><div className="modal-heading"><h2>{title}</h2><button className="icon-button" onClick={close}>×</button></div>{children}</section></div>; }
