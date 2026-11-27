const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");

const scrypt = promisify(crypto.scrypt);
const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";
const DATA_DIR = process.env.DATA_DIR || __dirname;
const DB_PATH = path.join(DATA_DIR, "family-chores.sqlite");
const PUBLIC_DIR = path.join(__dirname, "public");
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_COMPLETED_HISTORY = 10;
const COOKIE_NAME = "family_session";

// Create the configured storage folder before opening the persistent database.
fs.mkdirSync(DATA_DIR, { recursive: true });

// Reuse one database connection and let SQLite enforce relationships and safely
// coordinate reads and writes.
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;

  -- Accounts own every other record; sessions store only hashed cookie tokens.
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    password_hash TEXT NOT NULL,
    password_salt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  );

  -- Keep lifetime chore counts and current points after manual deductions.
  CREATE TABLE IF NOT EXISTS family_members (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    chores_done INTEGER NOT NULL DEFAULT 0,
    points INTEGER NOT NULL DEFAULT 0,
    UNIQUE (user_id, name)
  );

  -- Chores belong to both an account and one of that account's members.
  CREATE TABLE IF NOT EXISTS chores (
    id INTEGER PRIMARY KEY,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    member_id INTEGER NOT NULL REFERENCES family_members(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    points INTEGER NOT NULL DEFAULT 1 CHECK (points >= 0),
    permanent INTEGER NOT NULL DEFAULT 0 CHECK (permanent IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done'))
  );

  -- Keep one history row for each completion, including repeats.
  CREATE TABLE IF NOT EXISTS chore_completions (
    id INTEGER PRIMARY KEY,
    chore_id INTEGER NOT NULL REFERENCES chores(id) ON DELETE CASCADE,
    completed_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );

  CREATE INDEX IF NOT EXISTS idx_chores_user_status ON chores(user_id, status);
  CREATE INDEX IF NOT EXISTS idx_chores_member ON chores(member_id);
  CREATE INDEX IF NOT EXISTS idx_chore_completions_chore_time ON chore_completions(chore_id, completed_at);
  CREATE INDEX IF NOT EXISTS idx_sessions_expiration ON sessions(expires_at);
  DROP INDEX IF EXISTS idx_family_members_user;
`);

// Drop timestamps left by older versions; the app does not read or display them.
function hasColumn(table, column) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  return columns.some((entry) => entry.name === column);
}

function dropColumnIfPresent(table, column) {
  if (hasColumn(table, column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

for (const [table, columns] of Object.entries({
  users: ["created_at"],
  family_members: ["created_at"],
  chores: ["created_at", "completed_at"],
})) {
  for (const column of columns) dropColumnIfPresent(table, column);
}

// Add fields introduced in newer versions without replacing existing records.
function addColumnIfMissing(table, column, definition) {
  if (hasColumn(table, column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}

const memberTotalsAdded = addColumnIfMissing("family_members", "chores_done", "INTEGER NOT NULL DEFAULT 0");
const memberPointsAdded = addColumnIfMissing("family_members", "points", "INTEGER NOT NULL DEFAULT 0");
addColumnIfMissing("chores", "points", "INTEGER NOT NULL DEFAULT 1 CHECK (points >= 0)");
addColumnIfMissing("chores", "permanent", "INTEGER NOT NULL DEFAULT 0 CHECK (permanent IN (0, 1))");
if (memberTotalsAdded) {
  db.exec(`
    UPDATE family_members
    SET chores_done = (
      SELECT COUNT(*) FROM chores
      WHERE chores.member_id = family_members.id AND chores.status = 'done'
    )
  `);
}
if (memberPointsAdded) {
  db.exec(`
    UPDATE family_members
    SET points = (
      SELECT COALESCE(SUM(chores.points), 0) FROM chores
      WHERE chores.member_id = family_members.id AND chores.status = 'done'
    )
  `);
}
const mimeTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

// API responses are JSON and must not be cached because they contain private data.
function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(JSON.stringify(data));
}

// Read bounded JSON request bodies and return clear client errors for invalid input.
function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        reject(Object.assign(new Error("Request body is too large"), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      let parsed;
      try {
        const body = Buffer.concat(chunks).toString("utf8");
        parsed = body ? JSON.parse(body) : {};
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        reject(Object.assign(new Error("Request body must be a JSON object"), { status: 400 }));
        return;
      }
      resolve(parsed);
    });
    req.on("error", reject);
  });
}

function cleanText(value, maxLength) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function isUniqueConstraint(error) {
  return error?.code === "SQLITE_CONSTRAINT_UNIQUE" || error?.errcode === 2067;
}

function getCookie(req, name) {
  const cookies = req.headers.cookie || "";
  const prefix = `${name}=`;
  const entry = cookies.split(";").map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!entry) return "";
  try {
    return decodeURIComponent(entry.slice(prefix.length));
  } catch {
    return "";
  }
}

function sessionCookie(token, maxAge) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secure}`;
}

function sessionHash(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Resolve a valid, unexpired session cookie to its account.
function getUser(req) {
  const token = getCookie(req, COOKIE_NAME);
  if (!token) return null;
  const record = db.prepare(`
    SELECT users.id, users.name, users.username, sessions.token_hash
    FROM sessions
    JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = ? AND sessions.expires_at > ?
  `).get(sessionHash(token), Date.now());
  return record || null;
}

function requireUser(req, res) {
  const user = getUser(req);
  if (!user) sendJson(res, 401, { error: "Please sign in to continue." });
  return user;
}

// Return the signed-in account's members, chores, and lifetime totals.
function dashboardData(userId) {
  const members = db.prepare(`
    SELECT family_members.id, family_members.name,
      family_members.chores_done AS choreCount, family_members.points
    FROM family_members
    WHERE family_members.user_id = ?
    ORDER BY family_members.id
  `).all(userId);
  const totalDone = members.reduce((sum, member) => sum + member.choreCount, 0);
  const totalPoints = members.reduce((sum, member) => sum + member.points, 0);
  const familyMembers = members.map((member) => ({
    id: member.id,
    name: member.name,
    choreCount: member.choreCount,
    points: member.points,
  }));
  const chores = db.prepare(`
    SELECT id, memberId, memberName, title, description, points, permanent, status,
      completedAt, completionId
    FROM (
      SELECT chores.id, chores.member_id AS memberId, family_members.name AS memberName,
        chores.title, chores.description, chores.points, chores.permanent, chores.status,
        NULL AS completedAt, 0 AS completionId
      FROM chores
      JOIN family_members ON family_members.id = chores.member_id
      WHERE chores.user_id = ? AND chores.status = 'pending'

      UNION ALL

      SELECT chores.id, chores.member_id AS memberId, family_members.name AS memberName,
        chores.title, chores.description, chores.points, chores.permanent, chores.status,
        NULL AS completedAt, 0 AS completionId
      FROM chores
      JOIN family_members ON family_members.id = chores.member_id
      WHERE chores.user_id = ? AND chores.status = 'done'
        AND NOT EXISTS (
          SELECT 1 FROM chore_completions
          WHERE chore_completions.chore_id = chores.id
        )

      UNION ALL

      SELECT chores.id, chores.member_id AS memberId, family_members.name AS memberName,
        chores.title, chores.description, chores.points, chores.permanent, 'done' AS status,
        chore_completions.completed_at AS completedAt, chore_completions.id AS completionId
      FROM chore_completions
      JOIN chores ON chores.id = chore_completions.chore_id
      JOIN family_members ON family_members.id = chores.member_id
      WHERE chores.user_id = ?
    )
    ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END,
      completionId DESC, id DESC
  `).all(userId, userId, userId);
  return { familyMembers, chores, totalDone, totalPoints };
}

// Keep only the most recent ten completed entries for this account.
function trimCompletedHistory(userId) {
  const oldestEntries = db.prepare(`
    SELECT entryType, entryId, choreId, permanent
    FROM (
      SELECT 'legacy' AS entryType, chores.id AS entryId, chores.id AS choreId,
        chores.permanent, 0 AS completionId
      FROM chores
      WHERE chores.user_id = ? AND chores.status = 'done'
        AND NOT EXISTS (
          SELECT 1 FROM chore_completions
          WHERE chore_completions.chore_id = chores.id
        )

      UNION ALL

      SELECT 'completion' AS entryType, chore_completions.id AS entryId,
        chores.id AS choreId, chores.permanent,
        chore_completions.id AS completionId
      FROM chore_completions
      JOIN chores ON chores.id = chore_completions.chore_id
      WHERE chores.user_id = ?
    )
    ORDER BY completionId DESC, entryId DESC
    LIMIT -1 OFFSET ?
  `).all(userId, userId, MAX_COMPLETED_HISTORY);

  for (const entry of oldestEntries) {
    if (entry.entryType === "legacy" || !entry.permanent) {
      db.prepare("DELETE FROM chores WHERE id = ? AND user_id = ?").run(entry.choreId, userId);
    } else {
      db.prepare("DELETE FROM chore_completions WHERE id = ?").run(entry.entryId);
    }
  }
}

function createSession(userId) {
  const token = crypto.randomBytes(32).toString("base64url");
  db.prepare("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(
    sessionHash(token),
    userId,
    Date.now() + SESSION_TTL_MS,
  );
  return token;
}

// Handle account, member, chore, and dashboard API routes.
async function handleApi(req, res, url) {
  const { pathname } = url;

  if (req.method === "POST" && pathname === "/api/register") {
    const body = await readJson(req);
    const name = cleanText(body.name, 60);
    const username = cleanText(body.username, 32).toLowerCase();
    const password = typeof body.password === "string" ? body.password : "";
    if (!name || !/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username) || password.length < 8 || password.length > 200) {
      return sendJson(res, 400, { error: "Enter a display name, a username (3–32 letters, numbers, periods, underscores, or hyphens), and a password of at least 8 characters." });
    }

    const salt = crypto.randomBytes(16).toString("hex");
    const passwordHash = (await scrypt(password, salt, 64)).toString("hex");
    let result;
    let token;
    db.exec("BEGIN");
    try {
      result = db.prepare(
        "INSERT INTO users (name, username, password_hash, password_salt) VALUES (?, ?, ?, ?)",
      ).run(
        name, username, passwordHash, salt,
      );
      token = createSession(Number(result.lastInsertRowid));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      if (isUniqueConstraint(error) && db.prepare("SELECT id FROM users WHERE username = ?").get(username)) {
        return sendJson(res, 409, { error: "That username is already in use." });
      }
      throw error;
    }
    return sendJson(res, 201, { user: { name, username }, ...dashboardData(Number(result.lastInsertRowid)) }, {
      "Set-Cookie": sessionCookie(token, SESSION_TTL_MS / 1000),
    });
  }

  if (req.method === "POST" && pathname === "/api/login") {
    const body = await readJson(req);
    const username = cleanText(body.username, 32).toLowerCase();
    const password = typeof body.password === "string" && body.password.length <= 200 ? body.password : "";
    const user = db.prepare("SELECT id, name, username, password_hash, password_salt FROM users WHERE username = ?").get(username);
    const candidate = await scrypt(password, user?.password_salt || "invalid-account-salt", 64);
    const expected = user ? Buffer.from(user.password_hash, "hex") : Buffer.alloc(64);
    if (!user || expected.length !== candidate.length || !crypto.timingSafeEqual(candidate, expected)) {
      return sendJson(res, 401, { error: "Username or password is incorrect." });
    }
    const token = createSession(user.id);
    return sendJson(res, 200, { user: { name: user.name, username: user.username }, ...dashboardData(user.id) }, {
      "Set-Cookie": sessionCookie(token, SESSION_TTL_MS / 1000),
    });
  }

  if (req.method === "POST" && pathname === "/api/logout") {
    const token = getCookie(req, COOKIE_NAME);
    if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sessionHash(token));
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
  }

  const user = requireUser(req, res);
  if (!user) return;

  if (req.method === "DELETE" && pathname === "/api/profile") {
    // One DELETE is atomic; foreign-key cascades remove the account's data.
    db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
    return sendJson(res, 200, { ok: true }, { "Set-Cookie": sessionCookie("", 0) });
  }

  if (req.method === "GET" && pathname === "/api/dashboard") {
    return sendJson(res, 200, { user: { name: user.name, username: user.username }, ...dashboardData(user.id) });
  }

  if (req.method === "POST" && pathname === "/api/members") {
    const body = await readJson(req);
    const name = cleanText(body.name, 50);
    if (!name) return sendJson(res, 400, { error: "Enter a family member's name." });
    try {
      db.prepare("INSERT INTO family_members (user_id, name) VALUES (?, ?)").run(user.id, name);
    } catch (error) {
      if (isUniqueConstraint(error)) {
        return sendJson(res, 409, { error: "That family member is already on your board." });
      }
      throw error;
    }
    return sendJson(res, 201, dashboardData(user.id));
  }

  const deductPointMatch = pathname.match(/^\/api\/members\/(\d+)\/deduct-point$/);
  if (req.method === "POST" && deductPointMatch) {
    const memberId = Number(deductPointMatch[1]);
    if (!Number.isSafeInteger(memberId)) return sendJson(res, 404, { error: "Family member not found." });
    const result = db.prepare(`
      UPDATE family_members
      SET points = points - 1
      WHERE id = ? AND user_id = ? AND points > 0
    `).run(memberId, user.id);
    if (!result.changes) {
      const member = db.prepare(
        "SELECT id FROM family_members WHERE id = ? AND user_id = ?",
      ).get(memberId, user.id);
      return sendJson(res, member ? 400 : 404, {
        error: member ? "This member has no points to remove." : "Family member not found.",
      });
    }
    return sendJson(res, 200, dashboardData(user.id));
  }

  if (req.method === "POST" && pathname === "/api/chores") {
    const body = await readJson(req);
    const memberId = Number(body.memberId);
    const title = cleanText(body.title, 100);
    const description = cleanText(body.description, 500);
    const points = body.points;
    if (!Number.isSafeInteger(memberId) || !title || !Number.isSafeInteger(points) || points < 0 || points > 10000) {
      return sendJson(res, 400, { error: "Enter a chore name, choose a family member, and set points from 0 to 10,000." });
    }
    const member = db.prepare("SELECT id FROM family_members WHERE id = ? AND user_id = ?").get(memberId, user.id);
    if (!member) return sendJson(res, 400, { error: "Choose a member from your family board." });
    db.prepare(
      "INSERT INTO chores (user_id, member_id, title, description, points, permanent) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      user.id, memberId, title, description, points, body.permanent === true ? 1 : 0,
    );
    return sendJson(res, 201, dashboardData(user.id));
  }

  const completeMatch = pathname.match(/^\/api\/chores\/(\d+)\/complete$/);
  if (req.method === "POST" && completeMatch) {
    const chore = db.prepare(`
      SELECT member_id, points, permanent FROM chores
      WHERE id = ? AND user_id = ? AND status = 'pending'
    `).get(Number(completeMatch[1]), user.id);
    if (!chore) return sendJson(res, 404, { error: "That pending chore could not be found." });
    // Completing a chore changes both its status and the member's lifetime totals.
    db.exec("BEGIN");
    try {
      db.prepare(`
        UPDATE chores SET status = ?
        WHERE id = ? AND user_id = ? AND status = 'pending'
      `).run(chore.permanent ? "pending" : "done", Number(completeMatch[1]), user.id);
      db.prepare("INSERT INTO chore_completions (chore_id) VALUES (?)").run(Number(completeMatch[1]));
      db.prepare(`
        UPDATE family_members
        SET chores_done = chores_done + 1, points = points + ?
        WHERE id = ?
      `).run(chore.points, chore.member_id);
      trimCompletedHistory(user.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return sendJson(res, 200, dashboardData(user.id));
  }

  return sendJson(res, 404, { error: "Not found." });
}

// Serve only the app's three public files; never map arbitrary URLs to disk paths.
function serveStatic(res, pathname, headOnly = false) {
  const fileName = pathname === "/" ? "index.html" : pathname.slice(1);
  if (!["index.html", "styles.css", "app.js"].includes(fileName)) {
    res.writeHead(404);
    return res.end(headOnly ? undefined : "Not found");
  }
  const filePath = path.join(PUBLIC_DIR, fileName);
  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(500);
      return res.end(headOnly ? undefined : "Unable to load the app.");
    }
    res.writeHead(200, {
      "Content-Type": mimeTypes[path.extname(filePath)],
      "Cache-Control": "no-cache",
      "Content-Length": content.length,
    });
    res.end(headOnly ? undefined : content);
  });
}

const server = http.createServer(async (req, res) => {
  // Apply baseline browser protections to both API and static responses.
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");

  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  try {
    if (url.pathname.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      return res.end();
    }
    serveStatic(res, url.pathname, req.method === "HEAD");
  } catch (error) {
    if (res.headersSent || res.destroyed) return;
    const status = Number.isInteger(error.status) ? error.status : 500;
    if (status === 500) console.error("Request failed:", error);
    sendJson(res, status, { error: status === 500 ? "Something went wrong. Please try again." : error.message });
  }
});

// Start listening and report where persistent data is stored.
server.listen(PORT, HOST, () => {
  console.log(`Family Chore Board is running at http://${HOST}:${PORT}`);
  console.log(`SQLite database: ${DB_PATH}`);
});

function closeDatabase() {
  server.close(() => db.close());
}

// Finish active requests and close SQLite cleanly during normal shutdown.
process.on("SIGINT", closeDatabase);
process.on("SIGTERM", closeDatabase);
