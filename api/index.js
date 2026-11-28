const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { z } = require("zod");
const multer = require("multer");
const ExcelJS = require("exceljs");
const pdfParse = require("pdf-parse");

const app = express();
const pool = process.env.DATABASE_URL ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.NODE_ENV === "production" ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 10000,
  connectionTimeoutMillis: 10000
}) : null;

app.set("trust proxy", 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.APP_URL ? [process.env.APP_URL] : true }));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false }));
app.use("/api/auth", rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false }));
app.use(express.static("public"));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      "application/pdf",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/vnd.ms-excel"
    ];
    cb(allowed.includes(file.mimetype) ? null : new Error("Only PDF and Excel files are accepted."), allowed.includes(file.mimetype));
  }
});

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const query = async (text, values = []) => {
  if (!pool) throw Object.assign(new Error("DATABASE_URL is not configured."), { status: 503 });
  return pool.query(text, values);
};

function auth(requiredRoles = []) {
  return asyncRoute(async (req, res, next) => {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Authentication required." });
    try {
      const claims = jwt.verify(token, process.env.JWT_SECRET);
      const result = await query(
        "SELECT id, school_id, full_name, email, role FROM users WHERE id=$1 AND school_id=$2 AND is_active=TRUE",
        [claims.sub, claims.school_id]
      );
      if (!result.rowCount) return res.status(401).json({ error: "Account is unavailable." });
      req.user = result.rows[0];
      if (requiredRoles.length && !requiredRoles.includes(req.user.role)) return res.status(403).json({ error: "You do not have permission to do this." });
      next();
    } catch (error) {
      if (error.name === "JsonWebTokenError" || error.name === "TokenExpiredError") return res.status(401).json({ error: "Session expired. Please sign in again." });
      throw error;
    }
  });
}

const adminRoles = ["owner", "school_admin", "timetable_officer"];
const loginSchema = z.object({ email: z.string().email().max(254), password: z.string().min(8).max(128), school_slug: z.string().min(2).max(80) });

app.get("/api/health", (_req, res) => res.json({ ok: true, service: "ClassTime API", databaseConfigured: Boolean(pool) }));

app.post("/api/auth/login", asyncRoute(async (req, res) => {
  const input = loginSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: "Enter a valid school, email and password." });
  const { email, password, school_slug } = input.data;
  const result = await query(
    `SELECT u.id, u.school_id, u.full_name, u.email, u.password_hash, u.role
     FROM users u JOIN schools s ON s.id=u.school_id
     WHERE lower(u.email)=lower($1) AND s.slug=$2 AND s.is_active=TRUE AND u.is_active=TRUE`,
    [email, school_slug]
  );
  const user = result.rows[0];
  if (!user || !(await bcrypt.compare(password, user.password_hash))) return res.status(401).json({ error: "The login details do not match an active account." });
  if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) return res.status(503).json({ error: "Authentication is not configured by the administrator." });
  const token = jwt.sign({ school_id: user.school_id, role: user.role }, process.env.JWT_SECRET, { subject: user.id, expiresIn: process.env.JWT_EXPIRES_IN || "8h" });
  res.json({ token, user: { id: user.id, school_id: user.school_id, full_name: user.full_name, email: user.email, role: user.role } });
}));

app.get("/api/me", auth(), (req, res) => res.json({ user: req.user }));

app.get("/api/dashboard", auth(), asyncRoute(async (req, res) => {
  const active = await query(
    "SELECT id, label, starts_on, ends_on FROM academic_years WHERE school_id=$1 AND status='active' ORDER BY starts_on DESC LIMIT 1",
    [req.user.school_id]
  );
  const current = active.rows[0];
  if (!current) return res.json({ academicYear: null, counts: { teachers: 0, classes: 0, publishedVersions: 0 }, message: "Create an academic year to begin." });
  const [teachers, classes, versions] = await Promise.all([
    query("SELECT COUNT(*)::int AS count FROM teachers WHERE school_id=$1 AND is_active=TRUE", [req.user.school_id]),
    query("SELECT COUNT(*)::int AS count FROM school_classes WHERE school_id=$1 AND academic_year_id=$2 AND is_active=TRUE", [req.user.school_id, current.id]),
    query("SELECT COUNT(*)::int AS count FROM timetable_versions WHERE school_id=$1 AND academic_year_id=$2 AND status='published'", [req.user.school_id, current.id])
  ]);
  res.json({ academicYear: current, counts: { teachers: teachers.rows[0].count, classes: classes.rows[0].count, publishedVersions: versions.rows[0].count } });
}));

app.get("/api/timetables/current", auth(), asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT e.id, e.day_of_week, e.period_number, e.starts_at, e.ends_at, e.room,
      c.display_name AS class_name, s.name AS subject_name, t.full_name AS teacher_name,
      v.id AS version_id, v.title AS version_title, v.effective_from
     FROM timetable_versions v
     JOIN timetable_entries e ON e.version_id=v.id AND e.school_id=v.school_id
     JOIN school_classes c ON c.id=e.class_id AND c.school_id=e.school_id
     JOIN subjects s ON s.id=e.subject_id AND s.school_id=e.school_id
     JOIN teachers t ON t.id=e.teacher_id AND t.school_id=e.school_id
     WHERE v.school_id=$1 AND v.status='published'
       AND (v.effective_from IS NULL OR v.effective_from <= CURRENT_DATE)
       AND (v.effective_to IS NULL OR v.effective_to >= CURRENT_DATE)
       AND ($2::uuid IS NULL OR e.teacher_id=$2)
     ORDER BY e.day_of_week,e.period_number`,
    [req.user.school_id, req.user.role === "teacher" ? (await query("SELECT id FROM teachers WHERE school_id=$1 AND user_id=$2", [req.user.school_id, req.user.id])).rows[0]?.id || null : null]
  );
  res.json({ entries: rows });
}));

app.get("/api/classes", auth(adminRoles), asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT c.id,c.display_name,c.level,c.stream,p.name AS programme,a.label AS academic_year
     FROM school_classes c JOIN academic_years a ON a.id=c.academic_year_id AND a.school_id=c.school_id
     LEFT JOIN programmes p ON p.id=c.programme_id AND p.school_id=c.school_id
     WHERE c.school_id=$1 ORDER BY a.starts_on DESC,c.level,c.display_name`,
    [req.user.school_id]
  );
  res.json({ classes: rows });
}));

// Upload is deliberately a draft extraction only. No timetable is published automatically.
app.post("/api/imports/preview", auth(adminRoles), upload.single("timetable"), asyncRoute(async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "Choose a PDF or Excel timetable first." });
  let preview;
  if (req.file.mimetype === "application/pdf") {
    const parsed = await pdfParse(req.file.buffer);
    preview = { format: "pdf", text: parsed.text.slice(0, 60000), needsManualReview: true };
  } else {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(req.file.buffer);
    preview = {
      format: "xlsx",
      sheets: workbook.worksheets.map(sheet => ({
        name: sheet.name,
        rows: sheet.getSheetValues().slice(1, 251).map(row => Array.isArray(row) ? row.map(cell => cell == null ? "" : String(cell).slice(0, 200)) : [])
      })),
      needsManualReview: true
    };
  }
  res.json({ filename: req.file.originalname, preview, message: "Import extracted. Review and map every class, teacher, subject, day and period before validation or publication." });
}));

app.get("/api/whatsapp/webhook", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token && token === process.env.WHATSAPP_VERIFY_TOKEN) return res.status(200).send(challenge);
  res.sendStatus(403);
});

app.post("/api/whatsapp/webhook", express.json({ type: "application/json" }), asyncRoute(async (req, res) => {
  // Acknowledge quickly. Message signature validation should be enabled with WHATSAPP_APP_SECRET
  // before accepting production traffic; webhook events are not treated as authenticated users.
  res.sendStatus(200);
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err instanceof multer.MulterError) return res.status(400).json({ error: "The upload is too large or invalid." });
  const status = err.status || 500;
  res.status(status).json({ error: status === 500 ? "Something went wrong. Please try again." : err.message });
});

module.exports = app;
