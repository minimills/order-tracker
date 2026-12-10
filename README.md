# Belfast Mini Mills – Order Tracker

A web app to track orders, the shop board, machines, serial numbers and payments for Belfast Mini Mills.
It replaces the old Google Sheet. The full project spec lives in [CLAUDE.md](CLAUDE.md).

Built with Vite + React + TypeScript + Tailwind CSS, with Supabase as the database.

## 1. What you need on your computer

- **Node.js 20 or newer** – download the "LTS" version from <https://nodejs.org> and install it.
- **Git** – <https://git-scm.com/downloads>.
- A free **Supabase** account – <https://supabase.com>.

To check Node is installed, open a terminal (Mac: *Terminal*; Windows: *PowerShell*) and run:

```bash
node -v
```

You should see something like `v22.x.x`.

## 2. Get the code and install

```bash
git clone https://github.com/minimills/order-tracker.git
```

```bash
cd order-tracker
```

```bash
npm install
```

## 3. Connect to Supabase

1. In Supabase, click **New project**. Name it `order-tracker`, choose the **Canada (Central)** region, set a database password and save it somewhere safe.
2. When the project is ready, open **Project Settings → API** (in newer versions: **Project Settings → Data API** for the URL and **API Keys** for the key).
3. In the project folder, make a copy of `.env.example` and name it `.env.local`:

   ```bash
   cp .env.example .env.local
   ```

4. Open `.env.local` in a text editor and paste in:
   - `VITE_SUPABASE_URL` – the **Project URL** (looks like `https://abcd1234.supabase.co`)
   - `VITE_SUPABASE_ANON_KEY` – the **anon / public** key

> **Never** put the `service_role` key, AI keys or email passwords in `.env.local` or anywhere in the frontend.
> Those go only in Supabase secrets and GitHub Actions secrets. `.env.local` is ignored by git, so it is never uploaded.

## 4. Set up the database

Run each file in `supabase/migrations/` **in number order**, one at a time:

1. In Supabase, open **SQL Editor** (left menu) and click **New query** (or **+**).
2. Open the migration file, copy all of it, paste it in, and click **Run**.
3. You should see **Success. No rows returned**. Then do the next file.

| File | What it does |
| --- | --- |
| `0001_tables.sql` | Creates the tables (customers, machine types, orders, machines, payments, activity log, allowed users) |
| `0002_seed_machine_types.sql` | Adds the 31 machine types |
| `0003_serials_and_board.sql` | Serial numbers and the shop board (`next_serial`, `move_board`) |
| `0004_payments_and_activity_log.sql` | Balance = total − down payment; records every change |
| `0005_order_summary_view.sql` | The `order_summary` view (delay, machines ready, paid, outstanding) |
| `0006_security.sql` | Only signed-in, allowed users can see or change anything |
| `0007_roles_options_archiving.sql` | Admin/staff roles, editable dropdown lists, archive instead of delete |
| `0008_create_order.sql` | Saves a new order in one step; hand-typed serials |
| `0009_board_moves.sql` | Orders board moves (with a preview of serial changes); payment status for badges |
| `0010_payments_received.sql` | Received amounts (part payments), payment status per payment, "Mark received" |
| `0011_alerts.sql` | Alerts (payments due/overdue, ship dates, unknown voltage), per-user snooze/dismiss, alert settings |
| `0012_admin.sql` | Admin area: admin-only rules and tools (serials, board, permanent delete), company details |
| `0013_import.sql` | "Needs serial" flag for imported machines |
| `0014_import_page.sql` | Import page: creates new orders and updates existing ones |
| `0015_change_order_machines.sql` | Add or remove machines on an existing order |
| `0016_departments.sql` | Departments, who belongs to which, department on every activity line |
| `0017_crating.sql` | Crates per machine (sizes, weight, plywood, hours), Imperial/Metric choice per person, crating report |
| `0018_permissions.sql` | Fine-grained permissions: each user sees only what an admin ticks (enforced by the database for money, contacts, edits, crating and Admin) |
| `0019_ready_stage_and_machine_chips.sql` | New stage “Ready” (built, being tested), renameable stage names, machine chips on the board, “final checklist done” per machine |
| `0020_final_checklists.sql` | Final checklist per machine: templates, item status (complete / not applicable), sign-off with signature (Storage), lock/unlock, no Ready to ship until signed |
| `0021_start_page_and_safe_notes.sql` | Start page per person; formatted notes are checked so no scripts can be saved |
| `0022_scheduling.sql` | Order defaults, scheduling settings, build times, department deadlines, “Crate?” per machine, department delays report; fixes staff creating orders |
| `0023_kanban_boards.sql` | Boards (personal now; production, parts and service later): stages, cards, labels, people, due dates, checklists, Start / Finish times, comments, history, sharing, groups, notifications bell, board templates |
| `0024_user_logins.sql` | Admin → Users makes real logins (with the `admin-users` Edge Function, see below); sign-in page checks access first |
| `0025_wording.sql` | Professional wording for two final check messages (no change in behaviour) |
| `0026_notification_channels.sql` | Notifications by email, phone push or in the app (each person chooses), daily summary, email log, automatic sending every minute |
| `0027_production_flow.sql` | Production board per order (stages per department, one card per machine), build checklists, leftover cards, stage times, build-time reports |
| `0028_cancel_renumber.sql` | Cancelling an order makes it C-<number> and moves every later order number down by one; the cancelled order's production board is archived |
| `0029_service.sql` | Service: training fields on orders, service day log, Admin → Templates, commissioning certificates with on-screen signatures and email |
| `0030_service_calls_calendar.sql` | Service Calls board, service reports, technician calendar, private phone-calendar link (needs the `calendar-feed` Edge Function) |
| `0031_phone_calendar_import.sql` | Technicians' own phone calendars (Apple / Google iCal link) read into the technician calendar every 15 minutes (needs the `calendar-import` Edge Function) |
| `0032_chat.sql` | Chat: direct messages, group chats, department and group channels, live updates, notifications (email after 30 minutes unread), quiet hours, Admin → Chat |

Then let yourself in (change the email to yours), in a new SQL Editor query:

```sql
insert into public.allowed_users (email, name) values ('you@example.com', 'Your name');
```

After the first admin exists, add and manage people in the app under **Admin → Users** instead.

New users are **users** and see **nothing** until an admin ticks what they need in **Admin → Users → Permissions**
(start from a department preset, a template, or another person). Admins see and do everything. To make someone an admin:

```sql
update public.allowed_users set role = 'admin' where email = 'them@example.com';
```

To remove someone later: `delete from public.allowed_users where email = 'them@example.com';`

**Before entering real orders**, set each machine type's next serial number: **Table Editor → machine_types**,
change `next_serial_number` (e.g. `2073` if the last Large Carder was LCR-2072). Types with an empty `code`
get no serial numbers until you fill in a code.

### Sign-in settings

In Supabase, open **Authentication → URL Configuration**:

- **Site URL**: `http://localhost:5173`
- **Redirect URLs**: add `http://localhost:5173/**` (and later the GitHub Pages address, e.g. `https://minimills.github.io/order-tracker/**`)

Sign-in uses a 6-digit code sent by email. In Supabase → **Authentication → Emails → Magic Link**, the email must show the code: put `{{ .Token }}` in the message.
Recommended wording (paste it there and click **Save**):

- **Subject:** `Your Belfast Mini Mills sign-in code`
- **Message body:**

  ```html
  <p>Hello,</p>
  <p>Your sign-in code for the Belfast Mini Mills Order Tracker is:</p>
  <p style="font-size:24px;font-weight:bold;letter-spacing:4px">{{ .Token }}</p>
  <p>Enter this code on the sign-in page at https://order.minimills.net. The code can be used once and expires after a short time.</p>
  <p>If you did not request this code, you can ignore this email.</p>
  <p>Belfast Mini Mills</p>
  ```
Supabase's built-in email sender only allows a few emails per hour; that is fine for a small team.

### The `admin-users` Edge Function (makes logins)

Sign-ups stay **off** in Supabase (Authentication → Sign In / Providers → "Allow new users to sign up" unticked).
Admin → Users makes each person's login through this function. It needs no extra secret: Supabase gives every Edge
Function its own service role key automatically.

1. Supabase → **Edge Functions** → **Deploy a new function** → **Via Editor**.
2. Name it exactly `admin-users`.
3. Replace the example code with all of `supabase/functions/admin-users/index.ts`, then click **Deploy function**.
4. Leave **Verify JWT** (JWT verification) switched on.

To update it later, open the function, paste the new code and deploy again.

### Email and phone notifications (`send-email` Edge Function)

The step-by-step setup (cPanel mailbox details, Supabase secrets, deploying the function, phone keys, turning on
automatic sending) is in **Admin → Email** in the app and in the notes that came with this feature. In short:

1. cPanel → **Email Accounts** → the mailbox → **Connect Devices**: note the outgoing server (SMTP, port 465, SSL) and
   the username (the full email address).
2. Supabase → **Edge Functions** → **Secrets**: add `SMTP_HOST`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM_NAME`
   (and later `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` from Admin → Email → Create Keys).
3. Supabase → **Edge Functions** → **Deploy a new function** → **Via Editor**: name `send-email`, paste
   `supabase/functions/send-email/index.ts`, deploy, then switch **Verify JWT** (JWT verification) **off** for it.
4. Supabase → **Database → Extensions**: make sure `pg_cron` and `pg_net` are on.
5. App → **Admin → Email**: Check Now, Send Test Email, Turn On Automatic Sending.

### Photos and files (Cloudflare R2 and the `files` Edge Function)

Photos and files are kept in a private Cloudflare R2 bucket (free up to 10 GB), so they never fill up Supabase.
Supabase keeps only each file's details. Do these steps once, in this order.

**A. Create the Cloudflare account**

1. Go to https://dash.cloudflare.com/sign-up, enter the office email and a password, and click **Sign Up**.
2. Open the email from Cloudflare and click the link to confirm the address.
3. You do not need to add a website. If Cloudflare asks to add a domain, skip it and go to the dashboard.

**B. Turn on R2 and create the bucket**

1. In the left menu, click **R2 Object Storage** (under **Storage & databases**).
2. Click **Purchase R2 Plan** / **Add R2 subscription**. Cloudflare asks for a credit card even for the free plan;
   nothing is charged while you stay under 10 GB. The app refuses new uploads at the limit (Admin → File Storage →
   "Refuse uploads when full"), so the bill stays at zero.
3. Click **Create bucket**. Name: `bmm-files`. Location: **Automatic**. Default storage class: **Standard**.
   Click **Create bucket**.
4. In the bucket, open **Settings**. Under **Public access**, leave **R2.dev subdomain** and **Custom domains**
   switched **off** (the bucket must stay private).
5. Still in **Settings**, find **CORS Policy** → **Add CORS policy** (or **Edit**), delete what is there, paste this
   and click **Save**:

   ```json
   [
     {
       "AllowedOrigins": ["https://order.minimills.net", "https://myorder.minimills.net", "http://localhost:5173"],
       "AllowedMethods": ["PUT", "GET", "HEAD"],
       "AllowedHeaders": ["content-type"],
       "ExposeHeaders": ["ETag"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```

**C. Create the API keys**

1. Go back to **R2 Object Storage** (overview page). On the right, note the **Account ID** (a long code of letters and
   numbers). Copy it into a note.
2. Click **Manage API tokens** (or **API** → **Manage API tokens**) → **Create API token** (the R2 / "Account API token" kind).
3. Token name: `order-tracker files`. Permissions: **Object Read & Write**. Specify bucket(s): **Apply to specific
   buckets only** → `bmm-files`. TTL: **Forever**. Click **Create API Token**.
4. The next page shows the keys **once**. Copy into your note:
   - **Access Key ID**
   - **Secret Access Key**
   Ignore the "Token value" and the endpoint shown there.

**D. Add the keys to Supabase**

1. Supabase → **Edge Functions** → **Secrets** (in older layouts: Project Settings → Edge Functions).
2. Add these four secrets (name exactly as written, value from your note), then click **Save**:

   | Name | Value |
   | --- | --- |
   | `R2_ACCOUNT_ID` | the Account ID |
   | `R2_ACCESS_KEY_ID` | the Access Key ID |
   | `R2_SECRET_ACCESS_KEY` | the Secret Access Key |
   | `R2_BUCKET` | `bmm-files` |

3. Delete the note with the keys. If the secret key is ever lost, delete the token in Cloudflare and make a new one.

**E. Deploy the `files` Edge Function and run the migration**

1. Supabase → **SQL Editor**: run `supabase/migrations/0060_file_storage.sql` (like every other migration).
2. Supabase → **Edge Functions** → **Deploy a new function** → **Via Editor**. Name it exactly `files`.
3. Replace the example code with all of `supabase/functions/files/index.ts` and click **Deploy function**.
   Leave **Verify JWT** (JWT verification) switched **on**.

**F. Check it**

1. App → **Admin → File Storage**: both lines under **Set-Up** must show a check mark ("The bucket “bmm-files” answers").
2. App → **Admin → System Status**: the **Photos and files** line says **Operational** and the storage bar shows 0 %.
3. Allow the photo permissions to the people who need them in **Admin → Users → Permissions** (Final check: photos,
   Boards: photos and files on cards, Service / Training: photos, Machine page: photos and documents,
   Refurbishment: photos). **View** shows the files, **Edit** lets the person add and archive them.

## 5. Run it

```bash
npm run dev
```

Open <http://localhost:5173> in your browser. You will see the sign-in page. Enter your email, type the 6-digit code from the
email, and you should see the sidebar with Dashboard, Orders board, Orders list, Payments, Agent and Settings.

If a yellow bar saying "Not connected to the database yet" shows at the top, `.env.local` is missing or empty.
Fix it, then stop `npm run dev` (Ctrl+C) and start it again.

## Customer order tracking page (myorder.minimills.net)

Customers type the code we send them (for example `BMM-7K4P-Q9XD`) and see their order's progress without logging in.
The page is one file (`index.html`) on the HostGator hosting; it asks the Supabase Edge Function `order-status`, which
returns only what that code is allowed to show. Do these steps once, in this order.

**A. Database and functions (Supabase)**

1. **SQL Editor**: run `supabase/migrations/0070_customer_tracking.sql`. Every confirmed order gets a code.
2. **Edge Functions** → **Deploy a new function** → **Via Editor**. Name it exactly `order-status`, replace the example
   code with all of `supabase/functions/order-status/index.ts` and click **Deploy function**. Then open the function's
   **Details** and switch **Verify JWT** (JWT verification) **off** (customers have no login), and save.
   It uses the R2 secrets you already added for files. Optional secrets: `TRACKING_ALLOWED_ORIGIN` =
   `https://myorder.minimills.net` (only that page may call it), `TRACKING_SALT` = any long random text.
3. **Edge Functions** → `send-email` → **Code**: paste all of `supabase/functions/send-email/index.ts` and deploy
   (version 2026-12-09 adds "Email to Customer").

**B. The subdomain (HostGator cPanel)**

1. Log in to HostGator → **cPanel**. Under **Domains**, open **Domains** (older cPanel: **Subdomains**).
2. Click **Create A New Domain**. Domain: `myorder.minimills.net`. Leave **Share document root** unchecked; the
   document root fills in as `myorder.minimills.net` (a folder in your home directory). Click **Submit**.
   cPanel adds the DNS record by itself.
3. Check the DNS: cPanel → **Zone Editor** → **Manage** next to `minimills.net`. Search `myorder`. You should see an
   **A** record `myorder.minimills.net` pointing to the same IP address as `minimills.net`. If it is missing, click
   **+ Add Record** → Type **A**, Name `myorder`, Record = that IP address → **Save Record**. Do NOT change the
   `order` CNAME record (that is the staff app on GitHub Pages).
4. cPanel → **SSL/TLS Status** → select `myorder.minimills.net` → **Run AutoSSL**. Wait until it shows a green lock
   (up to an hour after the DNS record is new).

**C. Upload the page**

1. In the app: **Admin → Customer Tracking** → **Download the Tracking Page**. It saves `index.html` with this app's
   function address already in it.
2. cPanel → **File Manager** → open the folder `myorder.minimills.net` → **Upload** → choose that `index.html`
   (replace the existing one if asked).
3. Open <https://myorder.minimills.net>: you should see the letterhead and the code box.

**D. Photos and videos for customers**

Cloudflare → R2 → bucket `bmm-files` → **Settings** → **CORS Policy** → **Edit**: add `"https://myorder.minimills.net"`
to `AllowedOrigins` and click **Save**.

**E. Permissions and a test**

1. **Admin → Users → Permissions** → Order page → "Customer tracking page": allow what each person needs (see the code,
   email it, make a new code, choose serial numbers, add customer updates).
2. Open a confirmed order → **Customer Updates** → **Copy Link**, open it in a private browser window, and check what it
   shows. Add a photo or link with **Share with customer** on and reload the page.

## Importing the old Google Sheet

Everything happens in the browser: **Admin → Import & backup**. Download the template, paste your rows in, upload it,
check the preview (fix or untick red rows), then press **Import**. **Download all data** there makes a backup in the same
layout. Never commit spreadsheets with customer data to GitHub (`.xlsx` files are ignored by git).

## Going live (GitHub Pages at https://order.minimills.net)

Every push to `main` builds the app and publishes it (`.github/workflows/deploy.yml`).
One-time setup:

1. GitHub → repo → **Settings → Secrets and variables → Actions → Variables** → add
   `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (same values as in `.env.local`).
2. GitHub → **Settings → Pages → Build and deployment → Source: GitHub Actions**.
3. cPanel → **Zone Editor** → minimills.net → **+ Add Record**: type **CNAME**, name `order`, record
   `minimills.github.io`.
4. GitHub → **Settings → Pages → Custom domain**: `order.minimills.net` → Save. When the DNS check is green and the
   certificate is ready, tick **Enforce HTTPS**.
5. Supabase → **Authentication → URL Configuration**: Site URL `https://order.minimills.net`, and add
   `https://order.minimills.net/**` to the Redirect URLs (keep `http://localhost:5173/**` for testing on your computer).

## Other commands

| Command | What it does |
| --- | --- |
| `npm run build` | Checks the code and builds the site into the `dist` folder |
| `npm run preview` | Shows the built site at <http://localhost:4173> |
| `npm run lint` | Checks the code for common mistakes |
| `npm run check:perms` | Checks every screen element has a permission (runs by itself before each commit) |

## Project layout

```
src/
  App.tsx                page routes
  components/Layout.tsx  sidebar + page frame
  components/AuthProvider.tsx, RequireAuth.tsx   sign-in handling
  pages/                 one file per page (LoginPage.tsx = sign-in)
  lib/supabase.ts        the shared database connection
  lib/auth.ts            useAuth(): who is signed in
supabase/migrations/     database changes, as numbered SQL files
CLAUDE.md                project spec
```

## Notes

- The app uses `#` in its addresses (e.g. `/#/board`) so it works on GitHub Pages. It is published at https://order.minimills.net.
- Times are shown in Atlantic time (America/Halifax).
