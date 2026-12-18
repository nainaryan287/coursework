# Coursework

A minimal black-and-white web app for tracking numbered coursework (lectures, chapters, assignments, anything), with deadlines, progress, and optional sharing with a teacher.

- Student creates a group such as **"Ancient History Lecture", 1 to 13** and gets 13 checkable tasks named "Ancient History Lecture 1" … "Ancient History Lecture 13".
- Progress (`5/13 completed · 38%`), optional deadlines, overdue indicators, search, filters, sorting, manual ordering.
- Teacher accounts join a student's work with an invitation code and see everything **live and read-only**.
- Installable PWA, works on phones, tablets and desktops, hosted as plain static files on GitHub Pages.
- No backend server. Supabase provides accounts, the database, Row Level Security and realtime.

**You can run the whole thing now without Supabase.** Until you add credentials it runs in *demo mode*, saving to your browser only. Demo mode never pretends to sync (there is a permanent banner saying so).

---

## 1. Try it locally (demo mode)

Browsers need a web server (not `file://`) for the service worker and PWA install.

```bash
cd coursework-tracker
python3 -m http.server 8080
# open http://localhost:8080
```

(Any static server works: `npx serve`, VS Code Live Server, etc.)

**Try the student/teacher flow in demo mode**

1. Create a **Student** account, make a group, then open **Sharing** and create a code.
2. Open a **second browser tab** on the same address, sign out if it shows the student, and create a **Teacher** account.
3. In the teacher tab open **Students**, enter the code. Tick tasks in the student tab and watch the teacher tab update.

Each tab remembers its own signed-in user, so both can be open side by side. Demo data lives in `localStorage` and is not secure; **Account → Erase all demo data** wipes it.

---

## 2. Set up Supabase (turns on real accounts, sync and security)

### 2.1 Create the project
1. Sign in at <https://supabase.com> and create a new project. Save the database password somewhere safe.
2. Wait until the project finishes provisioning.

### 2.2 Install the database schema
1. Open **SQL Editor → New query**.
2. Paste the **entire** contents of [`supabase/schema.sql`](supabase/schema.sql) and press **Run**.
3. You should see "Success. No rows returned". The script can be re-run safely.

This creates the tables, triggers, RLS policies, the server functions the app calls, and enables realtime.

### 2.3 Configure authentication
**Authentication → Providers → Email**: keep *Email* enabled.

- **Confirm email** (recommended for production): users must click a link in their inbox before first sign-in. The app handles this and tells new users to check their email.
- For quick testing you can switch *Confirm email* off. Supabase's built-in email sender is rate limited, so for real classes configure custom SMTP under **Authentication → SMTP Settings**.

**Authentication → URL Configuration** (needed so confirmation and password-reset links come back to your site):
- **Site URL**: your deployed address, e.g. `https://YOUR-USER.github.io/YOUR-REPO/`
- **Redirect URLs**: add the same address, and `http://localhost:8080/` for local testing.

### 2.4 Check realtime
**Database → Replication** (or **Publications → supabase_realtime**): `groups`, `tasks` and `workspace_members` should be listed. The schema script adds them; if your project hides this, add them by hand.

### 2.5 Add your keys to the app
Open **Project Settings → API** and copy:
- **Project URL**
- **Publishable (anon) key**

Edit [`js/config.js`](js/config.js):

```js
window.APP_CONFIG = {
  SUPABASE_URL: "https://abcdefghijkl.supabase.co",
  SUPABASE_ANON_KEY: "your-publishable-or-anon-key",
  APP_NAME: "Coursework"
};
```

That is the only change needed. The banner disappears, the header shows **Live**, and the app uses Supabase. If only one of the two values is set the app refuses to start with a clear message instead of silently using demo data.

> The publishable/anon key is **meant to be public**; it ships in the browser. Security comes from Row Level Security, not from hiding it. **Never** put a `service_role` key in this project (the app refuses to start if it sees one).

---

## 3. Deploy to GitHub Pages

1. Create a GitHub repository and upload the contents of this folder to the repository root (so `index.html` is at the top level).
2. **Settings → Pages → Build and deployment**: *Deploy from a branch*, branch `main`, folder `/ (root)`. Save.
3. After a minute your site is live at `https://YOUR-USER.github.io/YOUR-REPO/`.
4. Put that address into Supabase **Site URL / Redirect URLs** (section 2.3).

Why this works on GitHub Pages: all asset paths are relative, navigation uses `#/` routes (no server rewrites needed), `404.html` sends stray paths to the start page, and `.nojekyll` makes Pages serve the files untouched. The Supabase client library is included in `js/vendor/`, so there is no CDN dependency.

To update the site, commit your changes. The service worker is network-first, so people see new versions as soon as they are online.

---

## 4. Install as an app (PWA)

- **Android (Chrome):** open the site → menu **⋮ → Install app** (or **Add to Home screen**).
- **iPhone/iPad (Safari):** **Share → Add to Home Screen**.
- **Desktop (Chrome/Edge):** click the install icon in the address bar.

The installed app opens full-screen. The app shell works offline. Saving changes still needs a connection in Supabase mode, and the app says so.

---

## 5. How access works

| | Student | Teacher |
|---|---|---|
| Own account & workspace | yes (created automatically at sign-up) | no workspace of their own |
| Create / edit / delete groups and tasks, tick tasks | yes | **no (read-only)** |
| See the student's groups, deadlines, progress live | yes | yes, after joining with a code |
| Create / change / turn off the invitation code | yes | no |
| Remove a teacher's access | yes | can leave on their own |

- Roles are chosen at sign-up and **cannot be changed by users** (enforced by the database).
- The student creates an 8-character code (letters/digits without look-alikes, valid 7 days). The teacher enters it on the **Students** page. Making a new code invalidates the old one; teachers who already joined keep access until removed.
- Codes are checked on the server. Each teacher is limited to 10 wrong guesses per 10 minutes.
- Deleting is "soft": items go to **Trash** and can be restored (also via the *Undo* button right after deleting). *Empty trash* deletes permanently.

### What Row Level Security guarantees
Every table has RLS on and the anonymous role can read nothing. A student can only read/write their own workspace. A teacher can only **read** workspaces they joined. A teacher can never write, and nobody can read another student's data, invitation codes, or profiles beyond people they share a workspace with.

These rules are tested: `tests/rls.test.mjs` runs the schema in a real Postgres engine (PGlite) and checks 88 allow/deny cases (isolation between students, teacher read-only, code expiry, rate limiting, cascade deletes and more). See section 8.

---

## 6. Features checklist

- Groups with title, description, optional deadline; rename, edit, delete, restore, manual reorder
- Numbered range generation (title + start + end, reversed ranges handled, max 500 per range)
- Add a single task, add another range later (existing numbers are skipped), edit name/number/note, delete/restore
- Per-task checkbox, *Mark all complete / incomplete*
- Progress bar and `done/total · %` per group and overall; groups/overdue/due-soon summary
- Deadline display, "Due in N days", "Overdue by N days" tags
- Search (groups and task names), filter (all/pending/completed/overdue), sort (deadline/date created/name/manual)
- Confirmation dialogs for destructive actions, undo toasts
- Loading, empty and error states; offline banner; form validation with inline messages
- Student and Teacher roles, invitation codes, member management
- Realtime sync with a gentle polling fallback if the realtime connection drops
- Responsive layout with bottom navigation on phones, keyboard accessible, no horizontal scrolling

---

## 7. Project structure

```
index.html              page shell
404.html                GitHub Pages fallback (redirects to start)
manifest.webmanifest    PWA manifest
sw.js                   service worker (network-first app-shell cache)
.nojekyll               tells GitHub Pages not to process files
css/style.css           all styling (black / white / grey, Arial)
icons/                  app icons (SVG + PNG, maskable variant)
js/config.js            ← the only file you edit: Supabase URL + key
js/util.js              pure helpers: ranges, dates, progress, validation
js/ui.js                dialogs, toasts, focus-preserving rendering
js/views.js             HTML for every screen (pure functions of state)
js/app.js               routing, events and all user actions
js/data/index.js        picks the data layer (Supabase only if configured)
js/data/local.js        demo data layer (browser-only)
js/data/supabase.js     Supabase data layer (same API as local.js)
js/vendor/supabase.js   supabase-js v2 (MIT), bundled
supabase/schema.sql     tables, RLS policies, functions, realtime
tests/                  data-layer tests and RLS tests
```

Both data layers expose the same methods, so the UI never knows which one is active. To add a feature, add the method to both layers (and a SQL function/policy if needed).

---

## 8. Running the tests (optional)

```bash
cd tests
npm install
npm test          # data-layer tests, then the 88 database/RLS tests
```

---

## 9. Troubleshooting

| Problem | Fix |
|---|---|
| Banner says "Demo mode" after adding keys | `js/config.js` wasn't deployed/refreshed. Hard-refresh; the service worker is network-first so it picks it up when online. |
| "Can't start: only one of SUPABASE_URL…" | Set both values or neither. |
| Confirmation / reset email link opens the wrong site | Fix **Site URL** and **Redirect URLs** in Supabase (section 2.3). |
| Sign-up works but nothing loads ("workspace could not be found") | The schema wasn't installed, or ran with errors. Re-run `supabase/schema.sql`. |
| Changes don't appear live on the other device | Check the header says **Live**; verify the tables are in the `supabase_realtime` publication (2.4). The app polls every 30 s as a fallback. |
| "Too many attempts" when joining | Wait 10 minutes; teachers get 10 wrong guesses per window. |
| Install option missing | Must be served over HTTPS (GitHub Pages is) or `localhost`. |
| Need every device to drop old cached files | Change `CACHE_VERSION` in `sw.js`. |

## 10. Known limits (by design, easy to extend)

- Teachers are read-only. Allowing teacher comments or ticking would need new tables/policies.
- One workspace per student; a teacher can follow many students.
- Demo mode has no password reset or change-password (those require Supabase).
- Email addresses are shown to the student and teacher who share a workspace, so each can recognise the other.
