# Pie Household
Trenger Node.js 22.5
```sh
npm start
```
Åpne <http://127.0.0.1:3000> for å kunne se nettsiden. 

For deployment, put the app behind HTTPS, configure the host to listen on an appropriate interface, and set `NODE_ENV=production` so session cookies are marked `Secure`. The server uses an HTTP-only, same-site session cookie and stores password hashes rather than passwords.

## How the code works
- `server.js` is the Node.js HTTP server. It validates requests, handles the API, reads and writes SQLite records, serves the browser app, and closes the database when the process stops.
- `public/index.html` contains the sign-in form, family board, and dialogs.
- `public/styles.css` defines the responsive layout and visual styling.
- `public/app.js` sends API requests, renders the board, and wires up form and button actions.

## Database 
- `users`: account display name, unique username, and password hash plus salt. Passwords are never stored as plain text.
- `sessions`: a hash of the browser's session token, its account, and its expiration time. The raw token stays in an HTTP-only cookie.
- `family_members`: each account's members and their lifetime completed-chore and current points totals. The totals remain here so manual point deductions are reflected in the current score.
- `chores`: each chore's account, assigned member, title, optional description, points, repeat setting, and pending/done status.
- `chore_completions`: one timestamped record for each new completion, including repeat chores. A repeat chore itself stays pending; each completion appears separately in its history.

## API 
- `POST /api/register` creates an account and signs it in.
- `POST /api/login` signs in; `POST /api/logout` signs out.
- `DELETE /api/profile` permanently deletes the signed-in account and its related data.
- `GET /api/dashboard` returns the signed-in account's members, chores, and totals.
- `POST /api/members` adds a family member.
- `POST /api/members/:id/deduct-point` removes one point from one of the signed-in account's members, if they have points available.
- `POST /api/chores` creates and assigns a chore.
- `POST /api/chores/:id/complete` completes a pending chore and updates its member's totals.

Private API routes require a valid session. Request bodies are size-limited, user-provided text is bounded, and the static server only serves the known app files.
