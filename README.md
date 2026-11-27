# Pie Household

A phone-friendly household chore organizer with username-based sign-in, a private board, repeatable chore assignments, and point totals.

On the board, select the **done** or **points** total to change what the contribution pie chart displays.

## Run it

Requires Node.js 22.5 or later (uses Node's built-in SQLite module).

```sh
npm start
```

Open <http://127.0.0.1:3000>. Create an account with a display name, a unique username, and a password. Usernames are 3–32 characters and may contain letters, numbers, periods, underscores, and hyphens. No email address is required. Add family members, assign chores, set each chore's points, and optionally make it permanent so it returns to the pending list after completion. Completing a chore adds one to the assigned member's lifetime total and awards its points. Completed one-time chores and repeat-chore completions appear in the activity list; repeat chores also return to pending. Long pending and completed lists scroll independently.

Select **Delete profile** and confirm with your username to permanently remove your account, family members, chores, and completion history.

The SQLite database is created as `family-chores.sqlite` next to `server.js`. Set `DATA_DIR` to store it elsewhere, `PORT` to change the listening port, or `HOST` to change the network interface. By default, the server listens on localhost.

For deployment, put the app behind HTTPS, configure the host to listen on an appropriate interface, and set `NODE_ENV=production` so session cookies are marked `Secure`. The server uses an HTTP-only, same-site session cookie and stores password hashes rather than passwords.

## How the code works

- `server.js` is the Node.js HTTP server. It validates requests, handles the API, reads and writes SQLite records, serves the browser app, and closes the database when the process stops.
- `public/index.html` contains the sign-in form, family board, and dialogs.
- `public/styles.css` defines the responsive layout and visual styling.
- `public/app.js` sends API requests, renders the board, and wires up form and button actions.

## Database notes

The database contains only the records needed by the app:

- `users`: account display name, unique username, and password hash plus salt. Passwords are never stored as plain text.
- `sessions`: a hash of the browser's session token, its account, and its expiration time. The raw token stays in an HTTP-only cookie.
- `family_members`: each account's members and their lifetime completed-chore and current points totals. The totals remain here so manual point deductions are reflected in the current score.
- `chores`: each chore's account, assigned member, title, optional description, points, repeat setting, and pending/done status.
- `chore_completions`: one timestamped record for each new completion, including repeat chores. A repeat chore itself stays pending; each completion appears separately in its history.

Foreign keys keep each record attached to its account and automatically remove related records when a profile is deleted. Unique constraints prevent duplicate usernames and duplicate member names within one account. The indexes support account, member, status, completion-history, and session-expiration lookups.

Only the ten most recent completed entries are kept. When a new entry takes the list over ten, the oldest entry is deleted; lifetime member totals are unchanged. Older repeat completions cannot be reconstructed because they were not recorded individually.

On startup, the server adds required columns and the completion-history table to older databases, and removes unused timestamp columns left by earlier versions. Existing accounts, chores, and totals are preserved.

## API notes

- `POST /api/register` creates an account and signs it in.
- `POST /api/login` signs in; `POST /api/logout` signs out.
- `DELETE /api/profile` permanently deletes the signed-in account and its related data.
- `GET /api/dashboard` returns the signed-in account's members, chores, and totals.
- `POST /api/members` adds a family member.
- `POST /api/members/:id/deduct-point` removes one point from one of the signed-in account's members, if they have points available.
- `POST /api/chores` creates and assigns a chore.
- `POST /api/chores/:id/complete` completes a pending chore and updates its member's totals.

Private API routes require a valid session. Request bodies are size-limited, user-provided text is bounded, and the static server only serves the known app files.
