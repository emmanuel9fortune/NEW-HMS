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

For a production build, run `npm run build`, then `npm start`. The Node server serves the built Vite app and API from the same origin. On another device, browse to the server computer's configured local address after network binding, firewall rules, and HTTPS are configured. Keep `HOST=127.0.0.1` during local development. Before LAN access, configure TLS, set `COOKIE_SECURE=true`, set `HOST=0.0.0.0`, and allow the chosen server port through the centre computer's firewall.

## Current implementation

- Node.js + Express local API with PostgreSQL SQL migrations.
- Vite + React sign-in and initial super-admin dashboard.
- Electron desktop shell loading that same interface, with context isolation and Node integration disabled.
- Staff sign-in, passkey rotation/recovery, account creation/deactivation, role creation, permission assignment, and audit log.
- Local-console-only creation of the first super admin.
- One unique, cryptographically generated passkey per staff member. Sign-in asks for that code only; email and password are not used. Admins see newly created or reset staff codes once, and staff can generate their own personal code at first sign-in.
- Lost super-admin code recovery from the local server terminal: `npm run reset:superadmin`.

Passkeys are long random individual access codes, not shared PINs. Keep each code private and give each staff member only their own code. Patient care, medicine inventory, finance, production HTTPS, local network discovery, backups, and the Neon publishing workflow are still planned. Do not use this early foundation for real patient data or expose it to the hospital Wi-Fi until deployment security and operations are completed.
