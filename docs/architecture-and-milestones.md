# Architecture and initial milestones

## Local-first deployment

The centre computer runs the Node.js application server and PostgreSQL. In production the Node server serves the built Vite web application and API from one origin. Staff can use a browser on the local Wi-Fi or an Electron desktop client pointed at the same server. Neither client owns a second copy of the hospital database. Bonjour/mDNS can provide a friendly local address, with a reserved IP as a fallback.

The API must keep PostgreSQL reachable only by the local application server and authorized maintenance. The local workflows must work without internet access.

## Online publishing boundary

Neon is a destination for a deliberate one-way publish initiated by a super admin. It is not a second writable source of truth. The publish design should include:

- a server-side Neon connection secret, never stored in browser or Electron renderer code;
- a preview of the scope and record counts before execution;
- an explicit confirmation step and permission check on the server;
- stable local identifiers and schema/version tracking;
- batches with durable status, timestamps, and actor identity;
- idempotent writes so interrupted pushes can safely resume;
- an audit event for preview, start, completion, and failure;
- transport encryption and a decision about which patient data may be published online.

Publishing must not be an unreviewed full-database copy. Define the permitted online data scope and retention before enabling it with real records.

## Initial domains

- **Identity and access:** staff accounts, unique individual passkeys, role assignments, granular permissions, sessions, local-console passkey recovery and account status.
- **Patient care:** patient identity, encounters, allergies, diagnoses, orders and clinical notes, with access controls and change history.
- **Medicines and stock:** catalogue, suppliers, receiving, batch/lot, expiry, dispensing, adjustments and movement ledger. Track quantities as movements rather than silently overwriting balances.
- **Finance:** charges, invoices, receipts, refunds/adjustments and reconciliation. Keep a traceable ledger and separate operational permissions from clinical permissions.
- **Administration:** settings, audit events, backup/restore status and online publish batches.

## Delivery sequence

1. **Workflow and access definition:** document registration, encounters, prescribing/dispensing, stock receiving/counting, billing/payments, staff administration, exact role actions, and which patient data may be published.
2. **Local foundation:** Node.js server, PostgreSQL schema/migrations, configuration, authentication, authorization, audit trail, and backup/restore process.
3. **Super-admin tools:** first-admin bootstrap, manage staff and roles, inspect audit events, configure the server, and view backup/publish status. The initial Vite dashboard and API cover sign-in, staff, roles, permissions and audit history.
4. **Patient workflow:** patient registration and encounter tracking, with validation and audit history.
5. **Medicine workflow:** prescribing, dispensing, batch/expiry-aware stock movements and stock reconciliation.
6. **Financial workflow:** charges and payments with adjustment history and reconciliation.
7. **Desktop packaging:** package the Electron client, configure the server address, and verify update and connection behavior.
8. **Local operations:** configure HTTPS, network firewall, stable address/mDNS, backup, restore, and pilot the system on the hospital Wi-Fi.
9. **Online publishing:** implement and validate the super-admin initiated, one-way Neon push after the online data scope and operational controls are settled.

## Decisions to settle before wider deployment

- Server and staff desktop operating systems and the network administrator.
- Fixed/reserved server address and local TLS certificate strategy.
- Staff roles and per-action permissions; avoid default access to all patient or financial records.
- Whether Neon receives identifiable patient data, a limited dataset, or only operational summaries, and who can see it online.
- Backup location, encryption, retention, and who will rehearse restoration.
- Required patient identifiers and existing records or workflows to migrate.
