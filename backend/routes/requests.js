/**
 * routes/requests.js
 *
 * POST   /api/requests          — create (public, customer site)
 * GET    /api/requests          — list all (admin)
 * GET    /api/requests/:id      — single detail (admin)
 * PATCH  /api/requests/:id      — update status/notes/quote/closure (admin)
 * DELETE /api/requests/:id      — hard delete (admin)
 */

const router      = require("express").Router();
const rateLimit   = require("express-rate-limit");
const { pool }    = require("../db.js");
const requireAuth = require("../middleware/auth.js");
const { cleanField, isValidDate, cleanServices } = require("../lib/validate.js");
const { can } = require("../lib/roles.js");
const { getMaintenance } = require("../lib/systemSettings.js");
const { sendNewRequestNotification, sendQuoteToCustomer } = require("../lib/email.js");

// A JSON body field is attacker-controlled and can be any type, not just a
// string — `value?.trim()` throws on a number/boolean/object/array (optional
// chaining only guards null/undefined), which is how a malformed public
// quote submission used to crash the whole process.
function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// Catches a synchronous throw or a rejected promise from an async route
// handler and hands it to Express's error-handling middleware (see
// server.js) instead of letting it become an unhandled rejection, which
// kills the Node process.
function asyncRoute(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

/* ── Rate limiting — quote submission (public, unauthenticated) ─ */
const quoteLimiter = rateLimit({
  windowMs:        60 * 60 * 1000, // 1 hour
  max:             10,              // 10 submissions per IP per hour
  standardHeaders: true,
  legacyHeaders:   false,
  message:         { error: "Too many quote requests from this IP. Please try again later." },
});

/* ── Audit log helper ─────────────────────────────────────────── */
async function logAction(adminId, adminEmail, action, entityId, detail) {
  try {
    await pool.query(
      `INSERT INTO audit_log (admin_id, admin_email, action, entity, entity_id, detail)
       VALUES ($1, $2, $3, 'quote_request', $4, $5)`,
      [adminId, adminEmail, action, entityId, detail || null]
    );
  } catch {}
}

/* ── Helpers ─────────────────────────────────────────────────── */

// Validate RR-### format to prevent path traversal / injection via ID
function isValidId(id) {
  return /^RR-\d{1,6}$/.test(id);
}

// Lowest free number, so a number freed up by deleting a mistake/test
// request gets used again (delete RR-004 → the next request is RR-004).
function nextId(existing) {
  const used = new Set(
    existing
      .map(r => parseInt(String(r.id).replace("RR-", ""), 10))
      .filter(n => !isNaN(n))
  );
  let next = 1;
  while (used.has(next)) next++;
  return `RR-${String(next).padStart(3, "0")}`;
}

// Strip any keys not in the allow-list from an object
function pick(obj, keys) {
  return keys.reduce((acc, k) => {
    if (obj[k] !== undefined) acc[k] = obj[k];
    return acc;
  }, {});
}

/* ── POST /api/requests — customer submits quote ─────────────── */
router.post("/", quoteLimiter, asyncRoute(async (req, res, next) => {
  // Maintenance mode (System Admin → System Controls) turns new website
  // quote requests away. Manual entries by staff still work.
  try {
    const m = await getMaintenance();
    if (m.enabled) return res.status(503).json({ error: m.message });
  } catch (err) {
    console.error("Maintenance check error:", err); // fail open
  }
  return createWebsiteRequest(req, res, next);
}));

async function createWebsiteRequest(req, res) {
  const {
    name, phone, email, event, location,
    duration, date, startDate, endDate,
    services, tentSize, tentConfig,
    other, message,
  } = req.body;

  // Basic input validation
  if (!isNonEmptyString(name) || !isNonEmptyString(phone) || !isNonEmptyString(email)) {
    return res.status(400).json({ error: "Name, phone and email are required" });
  }

  // Email format check
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return res.status(400).json({ error: "Invalid email address" });
  }
  if (email.trim().length > 255) {
    return res.status(400).json({ error: "Email is too long" });
  }

  // Duration must be one of the known values
  const validDurations = ["single", "overnight", "multiple"];
  if (duration && !validDurations.includes(duration)) {
    return res.status(400).json({ error: "Invalid duration value" });
  }

  // services must be an array
  if (services !== undefined && !Array.isArray(services)) {
    return res.status(400).json({ error: "services must be an array" });
  }

  // Date fields, when provided, must be real calendar dates
  for (const [label, val] of [["date", date], ["startDate", startDate], ["endDate", endDate]]) {
    if (val !== undefined && val !== null && val !== "" && !isValidDate(val)) {
      return res.status(400).json({ error: `Invalid ${label}` });
    }
  }

  try {
    const { rows: existing } = await pool.query("SELECT id FROM quote_requests");
    const id = nextId(existing);

    const { rows } = await pool.query(
      `INSERT INTO quote_requests
         (id, name, phone, email, event, location,
          duration, date, start_date, end_date,
          services, tent_size, tent_config, other, message)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
       RETURNING *`,
      [
        id,
        cleanField(name, 150),
        cleanField(phone, 40),
        email.trim().toLowerCase().slice(0, 255),
        cleanField(event, 150),
        cleanField(location, 255),
        duration            || "single",
        date                || null,
        startDate           || null,
        endDate              || null,
        JSON.stringify(cleanServices(services) || []),
        cleanField(tentSize, 20),
        cleanField(tentConfig, 20),
        cleanField(other, 2000),
        cleanField(message, 2000),
      ]
    );

    // Fire-and-forget — never let email sending delay or break the response.
    sendNewRequestNotification(rows[0]).catch(err => console.error("New-request email error:", err.message));

    res.status(201).json({ request: rows[0] });
  } catch (err) {
    console.error("Create request error:", err);
    res.status(500).json({ error: "Server error" });
  }
}

/* ── POST /api/requests/manual — admin creates on behalf of a client
   who contacted via WhatsApp/call (not the customer-facing form) ──── */
router.post("/manual", requireAuth, async (req, res) => {
  // Same roles that can move a request into review: ADMIN, MANAGER, STAFF.
  // FINANCE and VIEWER are denied.
  if (!await can(req.admin.id, "review")) {
    return res.status(403).json({ error: "You do not have permission to perform this action." });
  }

  const {
    name, phone, email, event, location,
    duration, date, startDate, endDate,
    services, tentSize, tentConfig,
    other, message,
  } = req.body;

  // Required fields — email is optional for manual entries (walk-in/phone
  // clients don't always have one on hand), unlike the customer-site form.
  if (!name?.trim() || !phone?.trim()) {
    return res.status(400).json({ error: "Customer name and phone are required" });
  }
  if (email?.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    return res.status(400).json({ error: "Invalid email address" });
  }
  if (!event?.trim()) {
    return res.status(400).json({ error: "Event name is required" });
  }
  if (!location?.trim()) {
    return res.status(400).json({ error: "Delivery address is required" });
  }

  const validDurations = ["single", "overnight", "multiple"];
  if (!duration || !validDurations.includes(duration)) {
    return res.status(400).json({ error: "Invalid duration value" });
  }
  if (duration === "multiple") {
    if (!startDate || !endDate) {
      return res.status(400).json({ error: "Start and end date are required" });
    }
  } else if (!date) {
    return res.status(400).json({ error: "Event date is required" });
  }

  if (!Array.isArray(services) || services.length === 0) {
    return res.status(400).json({ error: "At least one service is required" });
  }

  // Date fields, when provided, must be real calendar dates
  for (const [label, val] of [["date", date], ["startDate", startDate], ["endDate", endDate]]) {
    if (val !== undefined && val !== null && val !== "" && !isValidDate(val)) {
      return res.status(400).json({ error: `Invalid ${label}` });
    }
  }

  try {
    const { rows: existing } = await pool.query("SELECT id FROM quote_requests");
    const id = nextId(existing);

    const { rows } = await pool.query(
      `INSERT INTO quote_requests
         (id, name, phone, email, event, location,
          duration, date, start_date, end_date,
          services, tent_size, tent_config, other, message, source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
      [
        id,
        cleanField(name, 150),
        cleanField(phone, 40),
        email?.trim().toLowerCase().slice(0, 255) || null,
        cleanField(event, 150),
        cleanField(location, 255),
        duration,
        date       || null,
        startDate  || null,
        endDate    || null,
        JSON.stringify(cleanServices(services) || []),
        cleanField(tentSize, 20),
        cleanField(tentConfig, 20),
        cleanField(other, 2000),
        cleanField(message, 2000),
        "manual",
      ]
    );

    await logAction(
      req.admin.id, req.admin.email,
      "MANUAL_REQUEST_CREATED", id,
      `Created manually for ${name.trim()}`
    );

    // Fire-and-forget — never let email sending delay or break the response.
    sendNewRequestNotification(rows[0]).catch(err => console.error("New-request email error:", err.message));

    res.status(201).json({ request: rows[0] });
  } catch (err) {
    console.error("Create manual request error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

/* ── GET /api/requests — list (admin) ───────────────────────── */
router.get("/", requireAuth, async (req, res) => {
  // Every business role has "view"; the System Admin deliberately doesn't.
  if (!await can(req.admin.id, "view")) {
    return res.status(403).json({ error: "You do not have permission to perform this action." });
  }
  const { status, search, sort = "submitted_at", order = "desc" } = req.query;

  // Whitelist sort columns to prevent injection
  const safeSort  = ["submitted_at", "name", "status", "event"].includes(sort)
    ? sort : "submitted_at";
  const safeOrder = order === "asc" ? "ASC" : "DESC";

  // Whitelist status values
  const validStatuses = ["NEW", "REVIEW", "QUOTED", "CLOSED"];
  if (status && !validStatuses.includes(status.toUpperCase())) {
    return res.status(400).json({ error: "Invalid status filter" });
  }

  const conditions = [];
  const values     = [];

  if (status) {
    values.push(status.toUpperCase());
    conditions.push(`status = $${values.length}`);
  }

  if (search) {
    // Trim and limit search length to prevent abuse
    const q = search.trim().slice(0, 100);
    values.push(`%${q}%`);
    const n = values.length;
    conditions.push(
      `(name ILIKE $${n} OR email ILIKE $${n} OR event ILIKE $${n} OR location ILIKE $${n})`
    );
  }

  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const sql   = `SELECT * FROM quote_requests ${where} ORDER BY ${safeSort} ${safeOrder}`;

  try {
    const { rows } = await pool.query(sql, values);
    res.json({ requests: rows });
  } catch (err) {
    console.error("List requests error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

/* ── GET /api/requests/:id — single (admin) ─────────────────── */
router.get("/:id", requireAuth, async (req, res) => {
  if (!await can(req.admin.id, "view")) {
    return res.status(403).json({ error: "You do not have permission to perform this action." });
  }
  if (!isValidId(req.params.id)) {
    return res.status(400).json({ error: "Invalid request ID format" });
  }
  try {
    const { rows } = await pool.query(
      "SELECT * FROM quote_requests WHERE id = $1",
      [req.params.id]
    );
    if (rows.length === 0) return res.status(404).json({ error: "Request not found" });
    res.json({ request: rows[0] });
  } catch (err) {
    console.error("Get request error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

// A field counts as "being changed" only if its incoming value actually
// differs from what's in the DB right now — not merely present in the body.
// Without this, a client that sends the whole row back (even unchanged
// fields) would trip a permission check for a field it isn't touching, and
// would re-trigger quote_data's side effect (emailing the customer) on every
// unrelated save of an already-quoted request.
function valuesEqual(a, b) {
  if (a instanceof Date) a = a.toISOString();
  if (b instanceof Date) b = b.toISOString();
  if ((typeof a === "object" && a !== null) || (typeof b === "object" && b !== null)) {
    return JSON.stringify(a) === JSON.stringify(b);
  }
  return a === b;
}

/* ── PATCH /api/requests/:id — update (admin) ───────────────── */
router.patch("/:id", requireAuth, async (req, res) => {
  if (!isValidId(req.params.id)) {
    return res.status(400).json({ error: "Invalid request ID format" });
  }

  const allowed   = ["status", "notes", "quote_data", "reply_channels", "quoted_at", "closed_reason", "closed_note"];
  const jsonbCols = ["quote_data", "reply_channels"];

  // Workflow order: a status change must follow the real NEW → REVIEW →
  // QUOTED → CLOSED flow (CLOSED is terminal), not jump arbitrarily. Staying
  // on the same status is always allowed — that's the "revise quote" flow
  // re-sending QUOTED while already QUOTED, or any other redundant save —
  // only an actual transition (checked below, once we know the current
  // status) is checked against this graph.
  const STATUS_TRANSITIONS = {
    NEW:    ["REVIEW"],
    REVIEW: ["QUOTED", "CLOSED"],
    QUOTED: ["CLOSED"],
    CLOSED: [],
  };

  try {
    const { rows: currentRows } = await pool.query("SELECT * FROM quote_requests WHERE id = $1", [req.params.id]);
    if (currentRows.length === 0) return res.status(404).json({ error: "Request not found" });
    const current = currentRows[0];

    // Which allowed fields is this request actually trying to change?
    // (jsonbCols with an incoming `null` mean "leave existing value intact",
    // same as before — never treated as a change.)
    const changing = new Set(
      allowed.filter(key => {
        const val = req.body[key];
        if (val === undefined) return false;
        if (jsonbCols.includes(key) && val === null) return false;
        return !valuesEqual(val, current[key]);
      })
    );

    // Role-based permission checks — only for fields genuinely changing
    if (changing.has("quote_data") && !await can(req.admin.id, "quote")) {
      return res.status(403).json({ error: "You do not have permission to perform this action." });
    }
    if (changing.has("closed_reason") && !await can(req.admin.id, "close")) {
      return res.status(403).json({ error: "You do not have permission to perform this action." });
    }
    if (changing.has("status")) {
      // STAFF and above can set REVIEW; FINANCE and VIEWER cannot
      if (req.body.status === "REVIEW" && !await can(req.admin.id, "review")) {
        return res.status(403).json({ error: "You do not have permission to perform this action." });
      }
      // Any other status change (QUOTED, CLOSED, NEW) requires the same
      // access as building a quote / closing a request — STAFF and VIEWER denied.
      if (req.body.status !== "REVIEW" && !await can(req.admin.id, "close")) {
        return res.status(403).json({ error: "You do not have permission to perform this action." });
      }
    }
    if (changing.has("notes") && !await can(req.admin.id, "notes")) {
      return res.status(403).json({ error: "You do not have permission to perform this action." });
    }
    // reply_channels/quoted_at are byproducts of sending a quote; closed_note
    // is a byproduct of closing — gate them like the field they come from.
    // Previously ungated: any authenticated role, including VIEWER, could
    // change these three.
    if ((changing.has("reply_channels") || changing.has("quoted_at")) && !await can(req.admin.id, "quote")) {
      return res.status(403).json({ error: "You do not have permission to perform this action." });
    }
    if (changing.has("closed_note") && !await can(req.admin.id, "close")) {
      return res.status(403).json({ error: "You do not have permission to perform this action." });
    }

    // Whitelist status values
    if (req.body.status !== undefined) {
      const validStatuses = ["NEW", "REVIEW", "QUOTED", "CLOSED"];
      if (!validStatuses.includes(req.body.status)) {
        return res.status(400).json({ error: "Invalid status value" });
      }
    }

    // Workflow order — only checked when status is genuinely changing;
    // same-state "changes" (e.g. the revise-quote flow) are already excluded
    // from `changing` by valuesEqual above.
    if (changing.has("status")) {
      const from = current.status;
      const to   = req.body.status;
      if (!(STATUS_TRANSITIONS[from] || []).includes(to)) {
        return res.status(400).json({ error: `Cannot change status from ${from} to ${to}` });
      }
    }

    // JSONB payloads (quote_data, reply_channels) are admin-constructed but
    // still capped to prevent an oversized/malformed payload reaching the DB.
    const MAX_JSONB_BYTES = 200_000;
    for (const key of jsonbCols) {
      const val = req.body[key];
      if (val === undefined || val === null) continue;
      if (Buffer.byteLength(JSON.stringify(val), "utf8") > MAX_JSONB_BYTES) {
        return res.status(400).json({ error: `${key} payload is too large` });
      }
    }

    const updates = [];
    const values  = [];
    const textCols = { notes: 5000, closed_note: 2000 };

    for (const key of allowed) {
      if (!changing.has(key)) continue;
      let val = req.body[key];

      if (key in textCols && typeof val === "string") {
        val = cleanField(val, textCols[key]) ?? "";
      }

      values.push(
        typeof val === "object" && val !== null
          ? JSON.stringify(val)
          : val
      );
      updates.push(`${key} = $${values.length}`);
    }

    // Auto-set quoted_at when status genuinely transitions to QUOTED
    if (changing.has("status") && req.body.status === "QUOTED" && req.body.quoted_at === undefined) {
      values.push(new Date().toISOString());
      updates.push(`quoted_at = $${values.length}`);
    }

    if (updates.length === 0) {
      // Nothing actually changed — not an error (e.g. a redundant save),
      // unless the body had no recognised field at all.
      if (!allowed.some(key => req.body[key] !== undefined)) {
        return res.status(400).json({ error: "No valid fields to update" });
      }
      return res.json({ request: current });
    }

    values.push(req.params.id);
    const sql = `UPDATE quote_requests SET ${updates.join(", ")} WHERE id = $${values.length} RETURNING *`;

    const { rows } = await pool.query(sql, values);

    // Audit log for status changes
    if (changing.has("status")) {
      await logAction(
        req.admin.id, req.admin.email,
        `STATUS_${req.body.status}`,
        req.params.id,
        `Status changed to ${req.body.status}`
      );
    } else if (changing.has("quote_data")) {
      await logAction(
        req.admin.id, req.admin.email,
        "QUOTE_SENT",
        req.params.id,
        "Quote built and sent"
      );
    }

    // Fire-and-forget — never let email sending delay or break the response.
    if (changing.has("quote_data")) {
      sendQuoteToCustomer(rows[0], req.body.quote_data).catch(err => console.error("Quote email error:", err.message));
    }

    res.json({ request: rows[0] });
  } catch (err) {
    console.error("Update request error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

/* ── DELETE /api/requests/:id (admin) ───────────────────────── */
router.delete("/:id", requireAuth, async (req, res) => {
  if (!isValidId(req.params.id)) {
    return res.status(400).json({ error: "Invalid request ID format" });
  }
  // Hard delete is irreversible — restrict to the same roles that can close requests.
  if (!await can(req.admin.id, "close")) {
    return res.status(403).json({ error: "You do not have permission to perform this action." });
  }
  try {
    const { rowCount } = await pool.query(
      "DELETE FROM quote_requests WHERE id = $1",
      [req.params.id]
    );
    if (rowCount === 0) return res.status(404).json({ error: "Request not found" });

    await logAction(req.admin.id, req.admin.email, "REQUEST_DELETED", req.params.id, null);

    res.json({ message: "Deleted" });
  } catch (err) {
    console.error("Delete request error:", err);
    res.status(500).json({ error: "Server error" });
  }
});

module.exports = router;