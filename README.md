# Hospital Management System

A local-first hospital management platform built with a Node.js server, PostgreSQL, a Vite + React web interface, and an Electron desktop client. The local hospital server is the source of truth. Browser and desktop clients connect to the same server; Neon is planned as a super-admin initiated, one-way publish destination.

## View the current interface locally

You need Node.js 20.19 or newer and a local PostgreSQL database.

1. Create a PostgreSQL database and login for the application.
2. Copy `.env.example` to `.env`. Set `DATABASE_URL`. Replace `JWT_SECRET` with a random secret, for example:

   ```powershell
   node --input-type=module -e "import { randomBytes } from 'node:crypto'; console.log(randomBytes(48).toString('base64url'))"
   ```

3. Install the JavaScript packages: `npm install`.
4. Create the local tables: `npm run migrate`.
5. Create the first super admin from the server computer's terminal: `npm run bootstrap:admin`. Enter the administrator's name; the command generates and displays one 24-character passkey. Save it because it is shown only once.
6. Start the local server and Vite development interface: `npm run dev`.
7. Open **http://127.0.0.1:5173** in a browser and sign in with the account you created.

To open the same interface in Electron, leave `npm run dev` running and start a second terminal in the project folder, then run `npm run dev:desktop`. Electron opens the shared Vite interface and connects to the same local API and database.

## Centre PC and staff desktops

The centre PC runs PostgreSQL and the production Node server. Staff desktops run the Electron client, which connects to that server over the centre's LAN; the database stays on the centre PC. The server serves the production web app and API together on port `3000`.

On the centre PC, set `.env` with the database connection and a private JWT secret, set `HOST=0.0.0.0`, and keep `PORT=3000`. Build the production app with `npm run build`, then run `npm start`. Allow inbound TCP port 3000 on the centre PC's firewall for the trusted hospital LAN. The centre PC should have a reserved DHCP address or static LAN address so staff can reconnect to the same IP after restarts.

Build the Windows staff installer with `npm run build:desktop`; the installer is written under `apps/desktop/release-build-<timestamp>/installer`. Staff install **Carepoint Staff** on the same LAN as the centre PC. It automatically discovers the centre server, checks PostgreSQL readiness, and opens staff sign-in without asking staff to enter the server IP.

Create the all-in-one centre installer with `npm run package:server`; it is written under `apps/server/release-build-<timestamp>/Carepoint Center Server Setup.exe`. The installer bundles the Node runtime and PostgreSQL runtime, creates a fresh empty database, runs all migrations, generates local credentials, opens the required private-LAN firewall ports, and registers the app and database to start with Windows. It needs the normal Windows administrator approval at install time so it can install services and firewall rules. It does not include any records from the build computer.

This LAN setup uses HTTP unless a trusted HTTPS reverse proxy is configured. For deployment with real patient data, configure HTTPS on the centre server or a reverse proxy, use the HTTPS address in the desktop client, and set `COOKIE_SECURE=true` in the server environment. Do not expose the server port to the public internet.

## Current implementation

- Node.js + Express local API with PostgreSQL SQL migrations.
- Vite + React sign-in and initial super-admin dashboard.
- Electron desktop shell loading that same interface, with context isolation and Node integration disabled.
- Staff sign-in, passkey rotation/recovery, account creation/deactivation, role creation, permission assignment, and audit log.
- Local-console-only creation of the first super admin.
- One unique, cryptographically generated passkey per staff member. Sign-in asks for that code only; email and password are not used. Admins see newly created or reset staff codes once, and staff can generate their own personal code at first sign-in.
- Lost super-admin code recovery from the local server terminal: `npm run reset:superadmin`.

Passkeys are long random individual access codes, not shared PINs. Keep each code private and give each staff member only their own code. Patient care, medicine inventory, finance, production HTTPS, local network discovery, backups, and the Neon publishing workflow are still planned. Do not use this early foundation for real patient data or expose it to the hospital Wi-Fi until deployment security and operations are completed.
