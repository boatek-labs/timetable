const express = require("express");
const crypto = require("crypto");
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
app.use(express.json({ limit: "1mb", verify: (req, _res, buffer) => { req.rawBody = Buffer.from(buffer); } }));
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
      
    ];
    cb(allowed.includes(file.mimetype) ? null : new Error("Only PDF and Excel files are accepted."), allowed.includes(file.mimetype));
  }
});

const asyncRoute = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const timeToSeconds = value => { const [h,m,s="0"]=value.split(":").map(Number); return h*3600+m*60+s; };
const query = async (text, values = []) => {
  if (!pool) throw Object.assign(new Error("DATABASE_URL is not configured."), { status: 503 });
  return pool.query(text, values);
};

function auth(requiredRoles = []) {
  return asyncRoute(async (req, res, next) => {
    const token = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!token) return res.status(401).json({ error: "Authentication required." });
    try {
      if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) return res.status(503).json({ error: "Authentication is not configured." });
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

app.get("/api/me", auth(), asyncRoute(async (req, res) => {
  const school = await query("SELECT name,slug FROM schools WHERE id=$1",[req.user.school_id]);
  res.json({ user: req.user, school: school.rows[0] || null });
}));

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
  let teacherId = null;
  if (req.user.role === "teacher") {
    const profile = await query("SELECT id FROM teachers WHERE school_id=$1 AND user_id=$2 AND is_active=TRUE", [req.user.school_id, req.user.id]);
    if (!profile.rowCount) return res.status(403).json({ error: "Your teacher profile has not been linked. Contact the school administrator." });
    teacherId = profile.rows[0].id;
  }
  const { rows } = await query(
    `SELECT e.id, e.day_of_week, e.period_number, e.starts_at, e.ends_at, e.room,
      c.display_name AS class_name, s.name AS subject_name, t.full_name AS teacher_name,
      v.id AS version_id, v.title AS version_title, v.effective_from
     FROM timetable_versions v JOIN schools sc ON sc.id=v.school_id
     JOIN timetable_entries e ON e.version_id=v.id AND e.school_id=v.school_id
     JOIN school_classes c ON c.id=e.class_id AND c.school_id=e.school_id
     JOIN subjects s ON s.id=e.subject_id AND s.school_id=e.school_id
     JOIN teachers t ON t.id=e.teacher_id AND t.school_id=e.school_id
     WHERE v.school_id=$1 AND v.status='published'
       AND (v.effective_from IS NULL OR v.effective_from <= (NOW() AT TIME ZONE sc.timezone)::date)
       AND (v.effective_to IS NULL OR v.effective_to >= (NOW() AT TIME ZONE sc.timezone)::date)
       AND ($2::uuid IS NULL OR e.teacher_id=$2)
     ORDER BY e.day_of_week,e.period_number`,
    [req.user.school_id, teacherId]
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


const bootstrapSchema = z.object({
  secret: z.string().min(20),
  school_name: z.string().min(2).max(160),
  school_slug: z.string().regex(/^[a-z0-9-]{3,80}$/),
  owner_name: z.string().min(2).max(120),
  owner_email: z.string().email().max(254),
  owner_password: z.string().min(12).max(128)
});

// First-school bootstrap is available only while the database has no schools.
app.post("/api/setup/bootstrap", asyncRoute(async (req, res) => {
  const input = bootstrapSchema.safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: "Provide valid school and owner details. Owner password must be at least 12 characters." });
  if (!pool) return res.status(503).json({error:"Database is not configured."});
  if (!process.env.BOOTSTRAP_SECRET || input.data.secret !== process.env.BOOTSTRAP_SECRET) return res.status(403).json({ error: "Bootstrap authorization failed." });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("LOCK TABLE schools IN EXCLUSIVE MODE");
    const existing = await client.query("SELECT 1 FROM schools LIMIT 1");
    if (existing.rowCount) { await client.query("ROLLBACK"); return res.status(409).json({ error: "Initial setup has already been completed." }); }
    const school = await client.query(
      "INSERT INTO schools(name,slug) VALUES($1,$2) RETURNING id,name,slug",
      [input.data.school_name, input.data.school_slug]
    );
    const passwordHash = await bcrypt.hash(input.data.owner_password, 12);
    const owner = await client.query(
      "INSERT INTO users(school_id,full_name,email,password_hash,role) VALUES($1,$2,lower($3),$4,'owner') RETURNING id,full_name,email,role",
      [school.rows[0].id, input.data.owner_name, input.data.owner_email, passwordHash]
    );
    await client.query("COMMIT");
    res.status(201).json({ school: school.rows[0], owner: owner.rows[0], message: "School workspace created. Remove BOOTSTRAP_SECRET from deployment settings after setup." });
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}));


app.get("/api/teachers", auth(adminRoles), asyncRoute(async (req,res) => {
  const {rows}=await query(
    `SELECT t.id,t.full_name,t.staff_code,t.phone_e164,t.whatsapp_opt_in,
      (t.whatsapp_verified_at IS NOT NULL) AS whatsapp_verified,u.email,t.is_active
     FROM teachers t LEFT JOIN users u ON u.id=t.user_id AND u.school_id=t.school_id
     WHERE t.school_id=$1 ORDER BY t.full_name`,[req.user.school_id]);
  res.json({teachers:rows});
}));

app.post("/api/teachers", auth(["owner","school_admin"]), asyncRoute(async (req,res) => {
  const input=z.object({
    full_name:z.string().min(2).max(120),email:z.string().email().max(254),
    initial_password:z.string().min(12).max(128),staff_code:z.string().max(40).optional().nullable(),
    phone_e164:z.string().regex(/^\+[1-9]\d{7,14}$/).optional().nullable(),
    whatsapp_opt_in:z.boolean().default(false)
  }).safeParse(req.body);
  if(!input.success) return res.status(400).json({error:"Provide a name, valid email, 12+ character initial password and optional E.164 phone number."});
  if (!pool) return res.status(503).json({error:"Database is not configured."});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const hash=await bcrypt.hash(input.data.initial_password,12);
    const user=await client.query(
      "INSERT INTO users(school_id,full_name,email,password_hash,role) VALUES($1,$2,lower($3),$4,'teacher') RETURNING id,full_name,email",
      [req.user.school_id,input.data.full_name,input.data.email,hash]);
    const teacher=await client.query(
      "INSERT INTO teachers(school_id,user_id,staff_code,full_name,phone_e164,whatsapp_opt_in) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,full_name,staff_code,phone_e164,whatsapp_opt_in",
      [req.user.school_id,user.rows[0].id,input.data.staff_code || null,input.data.full_name,input.data.phone_e164 || null,input.data.whatsapp_opt_in]);
    await client.query("INSERT INTO audit_logs(school_id,actor_user_id,action,entity_type,entity_id) VALUES($1,$2,'teacher.created','teacher',$3)",[req.user.school_id,req.user.id,teacher.rows[0].id]);
    await client.query("COMMIT");
    res.status(201).json({teacher:teacher.rows[0],login:user.rows[0]});
  } catch(error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}));

app.get("/api/academic-years", auth(), asyncRoute(async (req,res) => {
  const {rows}=await query("SELECT id,label,starts_on,ends_on,status FROM academic_years WHERE school_id=$1 ORDER BY starts_on DESC",[req.user.school_id]);
  res.json({academicYears:rows});
}));

app.post("/api/academic-years", auth(["owner","school_admin"]), asyncRoute(async (req,res) => {
  const input=z.object({label:z.string().min(4).max(40),starts_on:z.string().date(),ends_on:z.string().date(),status:z.enum(["planning","active"]).default("planning")}).safeParse(req.body);
  if(!input.success || input.data.ends_on<=input.data.starts_on) return res.status(400).json({error:"Enter a valid academic-year label and date range."});
  if (!pool) return res.status(503).json({error:"Database is not configured."});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if(input.data.status==="active") await client.query("UPDATE academic_years SET status='completed' WHERE school_id=$1 AND status='active'",[req.user.school_id]);
    const result=await client.query(
      "INSERT INTO academic_years(school_id,label,starts_on,ends_on,status) VALUES($1,$2,$3,$4,$5) RETURNING id,label,starts_on,ends_on,status",
      [req.user.school_id,input.data.label,input.data.starts_on,input.data.ends_on,input.data.status]);
    await client.query("COMMIT");
    res.status(201).json({academicYear:result.rows[0]});
  } catch(error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}));

app.get("/api/subjects", auth(), asyncRoute(async (req,res) => {
  const {rows}=await query("SELECT id,name,code FROM subjects WHERE school_id=$1 ORDER BY name",[req.user.school_id]);
  res.json({subjects:rows});
}));

app.post("/api/subjects", auth(adminRoles), asyncRoute(async (req,res) => {
  const input=z.object({name:z.string().min(2).max(100),code:z.string().max(30).optional().nullable()}).safeParse(req.body);
  if(!input.success) return res.status(400).json({error:"Enter a valid subject name."});
  const {rows}=await query("INSERT INTO subjects(school_id,name,code) VALUES($1,$2,$3) RETURNING id,name,code",[req.user.school_id,input.data.name,input.data.code || null]);
  res.status(201).json({subject:rows[0]});
}));

app.post("/api/classes", auth(adminRoles), asyncRoute(async (req,res) => {
  const input=z.object({academic_year_id:z.string().uuid(),programme_id:z.string().uuid().optional().nullable(),level:z.number().int().min(1).max(3),stream:z.string().max(40).optional(),display_name:z.string().min(2).max(100)}).safeParse(req.body);
  if(!input.success) return res.status(400).json({error:"Enter a valid academic year, class level and display name."});
  const {rows}=await query(
    "INSERT INTO school_classes(school_id,academic_year_id,programme_id,level,stream,display_name) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,display_name,level,stream",
    [req.user.school_id,input.data.academic_year_id,input.data.programme_id || null,input.data.level,input.data.stream || "",input.data.display_name]);
  res.status(201).json({class:rows[0]});
}));


app.get("/api/programmes", auth(), asyncRoute(async (req,res) => {
  const {rows}=await query("SELECT id,name,code FROM programmes WHERE school_id=$1 ORDER BY name",[req.user.school_id]);
  res.json({programmes:rows});
}));

app.post("/api/programmes", auth(adminRoles), asyncRoute(async (req,res) => {
  const input=z.object({name:z.string().min(2).max(100),code:z.string().max(30).optional().nullable()}).safeParse(req.body);
  if(!input.success) return res.status(400).json({error:"Enter a valid programme name."});
  const {rows}=await query("INSERT INTO programmes(school_id,name,code) VALUES($1,$2,$3) RETURNING id,name,code",[req.user.school_id,input.data.name,input.data.code || null]);
  res.status(201).json({programme:rows[0]});
}));

app.get("/api/teacher-assignments", auth(adminRoles), asyncRoute(async (req,res) => {
  const {rows}=await query(
    `SELECT a.id,y.label AS academic_year,c.display_name AS class_name,s.name AS subject_name,t.full_name AS teacher_name
     FROM teacher_assignments a JOIN academic_years y ON y.id=a.academic_year_id AND y.school_id=a.school_id
     JOIN school_classes c ON c.id=a.class_id AND c.school_id=a.school_id
     JOIN subjects s ON s.id=a.subject_id AND s.school_id=a.school_id
     JOIN teachers t ON t.id=a.teacher_id AND t.school_id=a.school_id
     WHERE a.school_id=$1 ORDER BY y.starts_on DESC,c.display_name,s.name`,[req.user.school_id]);
  res.json({assignments:rows});
}));

app.post("/api/teacher-assignments", auth(adminRoles), asyncRoute(async (req,res) => {
  const input=z.object({academic_year_id:z.string().uuid(),class_id:z.string().uuid(),subject_id:z.string().uuid(),teacher_id:z.string().uuid(),effective_from:z.string().date().optional().nullable(),effective_to:z.string().date().optional().nullable()}).safeParse(req.body);
  if(!input.success) return res.status(400).json({error:"Select a valid academic year, class, subject and teacher."});
  const cls=await query("SELECT id FROM school_classes WHERE id=$1 AND school_id=$2 AND academic_year_id=$3",[input.data.class_id,req.user.school_id,input.data.academic_year_id]);
  if(!cls.rowCount) return res.status(400).json({error:"The class does not belong to the selected academic year."});
  const {rows}=await query(
    "INSERT INTO teacher_assignments(school_id,academic_year_id,class_id,subject_id,teacher_id,effective_from,effective_to) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",
    [req.user.school_id,input.data.academic_year_id,input.data.class_id,input.data.subject_id,input.data.teacher_id,input.data.effective_from || null,input.data.effective_to || null]);
  res.status(201).json({assignment_id:rows[0].id});
}));

// Promotion creates next-year class records and history links, but deliberately copies no teacher assignments.
app.post("/api/academic-years/:yearId/promote-classes", auth(["owner","school_admin"]), asyncRoute(async (req,res) => {
  const input=z.object({target_academic_year_id:z.string().uuid(),mappings:z.array(z.object({from_class_id:z.string().uuid(),display_name:z.string().min(2).max(100)})).min(1)}).safeParse(req.body);
  if(!input.success) return res.status(400).json({error:"Provide the destination academic year and at least one class mapping."});
  const sourceYear=await query("SELECT id FROM academic_years WHERE id=$1 AND school_id=$2",[req.params.yearId,req.user.school_id]);
  const targetYear=await query("SELECT id FROM academic_years WHERE id=$1 AND school_id=$2",[input.data.target_academic_year_id,req.user.school_id]);
  if(!sourceYear.rowCount || !targetYear.rowCount || req.params.yearId===input.data.target_academic_year_id) return res.status(400).json({error:"Choose two different academic years belonging to this school."});
  const client=await pool.connect(),created=[];
  try {
    await client.query("BEGIN");
    for(const mapping of input.data.mappings) {
      const source=await client.query("SELECT id,level,programme_id,stream,display_name FROM school_classes WHERE id=$1 AND school_id=$2 AND academic_year_id=$3 FOR UPDATE",[mapping.from_class_id,req.user.school_id,req.params.yearId]);
      if(!source.rowCount) throw Object.assign(new Error("A source class was not found in the selected academic year."),{status:400});
      if(source.rows[0].level>=3) throw Object.assign(new Error("SHS 3 classes are graduating and cannot be promoted to another SHS level."),{status:400});
      const next=await client.query(
        "INSERT INTO school_classes(school_id,academic_year_id,programme_id,level,stream,display_name) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,display_name,level",
        [req.user.school_id,input.data.target_academic_year_id,source.rows[0].programme_id,source.rows[0].level+1,source.rows[0].stream,mapping.display_name]);
      await client.query(
        "INSERT INTO cohort_promotions(school_id,from_academic_year_id,to_academic_year_id,from_class_id,to_class_id,status,created_by) VALUES($1,$2,$3,$4,$5,'completed',$6)",
        [req.user.school_id,req.params.yearId,input.data.target_academic_year_id,mapping.from_class_id,next.rows[0].id,req.user.id]);
      created.push(next.rows[0]);
    }
    await client.query("INSERT INTO audit_logs(school_id,actor_user_id,action,entity_type,details) VALUES($1,$2,'classes.promoted','academic_year',$3::jsonb)",[req.user.school_id,req.user.id,JSON.stringify({from: req.params.yearId,to:input.data.target_academic_year_id,created:created.length,teacherAssignmentsCopied:false})]);
    await client.query("COMMIT");
    res.status(201).json({createdClasses:created,teacherAssignmentsCopied:false,message:"Classes were promoted. Create fresh teacher assignments for the new academic year; previous-year assignments and timetables remain unchanged."});
  } catch(error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}));

app.get("/api/audit-logs", auth(adminRoles), asyncRoute(async (req,res) => {
  const limit=Math.min(Math.max(Number.parseInt(req.query.limit,10)||50,1),100);
  const {rows}=await query(
    `SELECT l.id,l.action,l.entity_type,l.entity_id,l.details,l.created_at,u.full_name AS actor_name
     FROM audit_logs l LEFT JOIN users u ON u.id=l.actor_user_id AND u.school_id=l.school_id
     WHERE l.school_id=$1 ORDER BY l.created_at DESC,l.id DESC LIMIT $2`,
    [req.user.school_id,limit]);
  res.json({logs:rows});
}));

app.get("/api/timetable-versions", auth(adminRoles), asyncRoute(async (req, res) => {
  const { rows } = await query(
    `SELECT v.id,v.version_number,v.title,v.status,v.effective_from,v.effective_to,v.created_at,
      a.label AS academic_year,COUNT(e.id)::int AS lesson_count
     FROM timetable_versions v
     JOIN academic_years a ON a.id=v.academic_year_id AND a.school_id=v.school_id
     LEFT JOIN timetable_entries e ON e.version_id=v.id AND e.school_id=v.school_id
     WHERE v.school_id=$1
     GROUP BY v.id,a.label ORDER BY v.created_at DESC`,
    [req.user.school_id]
  );
  res.json({ versions: rows });
}));

app.post("/api/timetable-versions", auth(adminRoles), asyncRoute(async (req, res) => {
  const input = z.object({
    academic_year_id: z.string().uuid(),
    term_id: z.string().uuid().optional().nullable(),
    title: z.string().min(3).max(140),
    effective_from: z.string().date().optional().nullable(),
    effective_to: z.string().date().optional().nullable()
  }).safeParse(req.body);
  if (!input.success || (input.data.effective_from && input.data.effective_to && input.data.effective_to < input.data.effective_from)) return res.status(400).json({ error: "Enter a valid academic year, title and effective date range." });
  const year = await query("SELECT id FROM academic_years WHERE id=$1 AND school_id=$2", [input.data.academic_year_id, req.user.school_id]);
  if (!year.rowCount) return res.status(404).json({ error: "Academic year not found in this school." });
  if (input.data.term_id) {
    const term = await query("SELECT id FROM terms WHERE id=$1 AND school_id=$2 AND academic_year_id=$3", [input.data.term_id, req.user.school_id, input.data.academic_year_id]);
    if (!term.rowCount) return res.status(400).json({ error: "The selected term does not belong to this academic year." });
  }
  const result = await query(
    `INSERT INTO timetable_versions(school_id,academic_year_id,term_id,version_number,title,effective_from,effective_to,created_by)
     VALUES($1,$2,$3,(SELECT COALESCE(MAX(version_number),0)+1 FROM timetable_versions WHERE school_id=$1 AND academic_year_id=$2),$4,$5,$6,$7)
     RETURNING id,version_number,title,status`,
    [req.user.school_id,input.data.academic_year_id,input.data.term_id || null,input.data.title,input.data.effective_from || null,input.data.effective_to || null,req.user.id]
  );
  res.status(201).json({ version: result.rows[0] });
}));

app.post("/api/timetable-versions/:versionId/entries", auth(adminRoles), asyncRoute(async (req, res) => {
  const input = z.object({
    class_id:z.string().uuid(), subject_id:z.string().uuid(), teacher_id:z.string().uuid(),
    day_of_week:z.number().int().min(1).max(6), period_number:z.number().int().min(1).max(12),
    starts_at:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/),
    ends_at:z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/),
    room:z.string().max(80).optional().nullable()
  }).safeParse(req.body);
  if (!input.success) return res.status(400).json({ error: "Invalid lesson details." });
  if (timeToSeconds(input.data.ends_at) <= timeToSeconds(input.data.starts_at)) return res.status(400).json({ error: "Lesson end time must be after its start time." });
  const version = await query("SELECT id,academic_year_id,status,effective_from,effective_to FROM timetable_versions WHERE id=$1 AND school_id=$2", [req.params.versionId,req.user.school_id]);
  if (!version.rowCount) return res.status(404).json({ error: "Timetable version not found." });
  if (!["draft","review"].includes(version.rows[0].status)) return res.status(409).json({ error: "Only draft or review versions can be edited." });
  const assignment = await query(
    `SELECT 1 FROM teacher_assignments
     WHERE school_id=$1 AND academic_year_id=$2 AND class_id=$3 AND subject_id=$4 AND teacher_id=$5
       AND (effective_from IS NULL OR effective_from<=COALESCE($6::date,CURRENT_DATE))
       AND (effective_to IS NULL OR effective_to>=COALESCE($6::date,CURRENT_DATE)) LIMIT 1`,
    [req.user.school_id,version.rows[0].academic_year_id,input.data.class_id,input.data.subject_id,input.data.teacher_id,version.rows[0].effective_from]
  );
  if (!assignment.rowCount) return res.status(400).json({ error: "This teacher is not assigned to this subject and class for the selected academic year. Update teacher assignments first." });
  const clash = await query(
    `SELECT id FROM timetable_entries WHERE school_id=$1 AND version_id=$2 AND day_of_week=$3
      AND (teacher_id=$4 OR class_id=$5) AND starts_at < $7::time AND ends_at > $6::time LIMIT 1`,
    [req.user.school_id,req.params.versionId,input.data.day_of_week,input.data.teacher_id,input.data.class_id,input.data.starts_at,input.data.ends_at]
  );
  if (clash.rowCount) return res.status(409).json({ error: "This lesson overlaps another lesson for the same teacher or class." });
  const result = await query(
    `INSERT INTO timetable_entries(school_id,version_id,class_id,subject_id,teacher_id,day_of_week,period_number,starts_at,ends_at,room)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [req.user.school_id,req.params.versionId,input.data.class_id,input.data.subject_id,input.data.teacher_id,input.data.day_of_week,input.data.period_number,input.data.starts_at,input.data.ends_at,input.data.room || null]
  );
  await query("UPDATE timetable_versions SET status='draft' WHERE id=$1 AND school_id=$2",[req.params.versionId,req.user.school_id]);
  res.status(201).json({ entry_id: result.rows[0].id });
}));

// Read and maintain lessons while a timetable version is still a draft or under review.
app.get("/api/timetable-versions/:versionId/entries", auth(adminRoles), asyncRoute(async (req,res) => {
  const version = await query("SELECT id,status FROM timetable_versions WHERE id=$1 AND school_id=$2",[req.params.versionId,req.user.school_id]);
  if (!version.rowCount) return res.status(404).json({error:"Timetable version not found."});
  const {rows}=await query(
    `SELECT e.id,e.class_id,e.subject_id,e.teacher_id,e.day_of_week,e.period_number,
      to_char(e.starts_at,'HH24:MI') AS starts_at,to_char(e.ends_at,'HH24:MI') AS ends_at,e.room,
      c.display_name AS class_name,s.name AS subject_name,t.full_name AS teacher_name
     FROM timetable_entries e
     JOIN school_classes c ON c.id=e.class_id AND c.school_id=e.school_id
     JOIN subjects s ON s.id=e.subject_id AND s.school_id=e.school_id
     JOIN teachers t ON t.id=e.teacher_id AND t.school_id=e.school_id
     WHERE e.school_id=$1 AND e.version_id=$2
     ORDER BY e.day_of_week,e.starts_at,c.display_name`,
    [req.user.school_id,req.params.versionId]);
  res.json({entries:rows,version:version.rows[0]});
}));

app.put("/api/timetable-versions/:versionId/entries/:entryId", auth(adminRoles), asyncRoute(async (req,res) => {
  const input=z.object({
    class_id:z.string().uuid(),subject_id:z.string().uuid(),teacher_id:z.string().uuid(),
    day_of_week:z.number().int().min(1).max(6),period_number:z.number().int().min(1).max(12),
    starts_at:z.string().regex(/^([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d)?$/),
    ends_at:z.string().regex(/^([01]\\d|2[0-3]):[0-5]\\d(:[0-5]\\d)?$/),
    room:z.string().max(80).optional().nullable()
  }).safeParse(req.body);
  if(!input.success) return res.status(400).json({error:"Invalid lesson details."});
  if(timeToSeconds(input.data.ends_at)<=timeToSeconds(input.data.starts_at)) return res.status(400).json({error:"Lesson end time must be after its start time."});
  const version=await query("SELECT id,academic_year_id,status,effective_from FROM timetable_versions WHERE id=$1 AND school_id=$2",[req.params.versionId,req.user.school_id]);
  if(!version.rowCount) return res.status(404).json({error:"Timetable version not found."});
  if(!["draft","review"].includes(version.rows[0].status)) return res.status(409).json({error:"Only draft or review versions can be edited."});
  const existing=await query("SELECT id FROM timetable_entries WHERE id=$1 AND version_id=$2 AND school_id=$3",[req.params.entryId,req.params.versionId,req.user.school_id]);
  if(!existing.rowCount) return res.status(404).json({error:"Lesson not found in this version."});
  const assignment=await query(
    `SELECT 1 FROM teacher_assignments WHERE school_id=$1 AND academic_year_id=$2 AND class_id=$3 AND subject_id=$4 AND teacher_id=$5
      AND (effective_from IS NULL OR effective_from<=COALESCE($6::date,CURRENT_DATE))
      AND (effective_to IS NULL OR effective_to>=COALESCE($6::date,CURRENT_DATE)) LIMIT 1`,
    [req.user.school_id,version.rows[0].academic_year_id,input.data.class_id,input.data.subject_id,input.data.teacher_id,version.rows[0].effective_from]);
  if(!assignment.rowCount) return res.status(400).json({error:"This teacher is not assigned to this subject and class for the selected academic year."});
  const clash=await query(
    `SELECT id FROM timetable_entries WHERE school_id=$1 AND version_id=$2 AND id<>$3 AND day_of_week=$4
      AND (teacher_id=$5 OR class_id=$6) AND starts_at<$8::time AND ends_at>$7::time LIMIT 1`,
    [req.user.school_id,req.params.versionId,req.params.entryId,input.data.day_of_week,input.data.teacher_id,input.data.class_id,input.data.starts_at,input.data.ends_at]);
  if(clash.rowCount) return res.status(409).json({error:"This lesson overlaps another lesson for the same teacher or class."});
  await query(
    `UPDATE timetable_entries SET class_id=$1,subject_id=$2,teacher_id=$3,day_of_week=$4,period_number=$5,starts_at=$6,ends_at=$7,room=$8
     WHERE id=$9 AND version_id=$10 AND school_id=$11`,
    [input.data.class_id,input.data.subject_id,input.data.teacher_id,input.data.day_of_week,input.data.period_number,input.data.starts_at,input.data.ends_at,input.data.room||null,req.params.entryId,req.params.versionId,req.user.school_id]);
  await query("UPDATE timetable_versions SET status='draft' WHERE id=$1 AND school_id=$2",[req.params.versionId,req.user.school_id]);
  await query("INSERT INTO audit_logs(school_id,actor_user_id,action,entity_type,entity_id) VALUES($1,$2,'timetable.lesson.updated','timetable_entry',$3)",[req.user.school_id,req.user.id,req.params.entryId]);
  res.json({message:"Lesson updated."});
}));

app.delete("/api/timetable-versions/:versionId/entries/:entryId", auth(adminRoles), asyncRoute(async (req,res) => {
  const version=await query("SELECT status FROM timetable_versions WHERE id=$1 AND school_id=$2",[req.params.versionId,req.user.school_id]);
  if(!version.rowCount) return res.status(404).json({error:"Timetable version not found."});
  if(!["draft","review"].includes(version.rows[0].status)) return res.status(409).json({error:"Published timetable lessons cannot be deleted. Create a new version first."});
  const result=await query("DELETE FROM timetable_entries WHERE id=$1 AND version_id=$2 AND school_id=$3 RETURNING id",[req.params.entryId,req.params.versionId,req.user.school_id]);
  if(!result.rowCount) return res.status(404).json({error:"Lesson not found in this version."});
  await query("UPDATE timetable_versions SET status='draft' WHERE id=$1 AND school_id=$2",[req.params.versionId,req.user.school_id]);
  await query("INSERT INTO audit_logs(school_id,actor_user_id,action,entity_type,entity_id) VALUES($1,$2,'timetable.lesson.deleted','timetable_entry',$3)",[req.user.school_id,req.user.id,req.params.entryId]);
  res.json({message:"Lesson deleted."});
}));

app.post("/api/timetable-versions/:versionId/validate", auth(adminRoles), asyncRoute(async (req, res) => {
  const version = await query("SELECT id,academic_year_id,status,effective_from FROM timetable_versions WHERE id=$1 AND school_id=$2", [req.params.versionId,req.user.school_id]);
  if (!version.rowCount) return res.status(404).json({ error: "Timetable version not found." });
  const [empty, teacherClashes, classClashes, unassigned] = await Promise.all([
    query("SELECT COUNT(*)::int AS count FROM timetable_entries WHERE school_id=$1 AND version_id=$2", [req.user.school_id,req.params.versionId]),
    query(`SELECT COUNT(*)::int AS count FROM timetable_entries a JOIN timetable_entries b
      ON a.version_id=b.version_id AND a.id<b.id AND a.teacher_id=b.teacher_id AND a.day_of_week=b.day_of_week
      AND a.starts_at<b.ends_at AND a.ends_at>b.starts_at WHERE a.school_id=$1 AND a.version_id=$2`,[req.user.school_id,req.params.versionId]),
    query(`SELECT COUNT(*)::int AS count FROM timetable_entries a JOIN timetable_entries b
      ON a.version_id=b.version_id AND a.id<b.id AND a.class_id=b.class_id AND a.day_of_week=b.day_of_week
      AND a.starts_at<b.ends_at AND a.ends_at>b.starts_at WHERE a.school_id=$1 AND a.version_id=$2`,[req.user.school_id,req.params.versionId]),
    query(`SELECT COUNT(*)::int AS count FROM timetable_entries e
      WHERE e.school_id=$1 AND e.version_id=$2 AND NOT EXISTS (
        SELECT 1 FROM teacher_assignments a WHERE a.school_id=e.school_id AND a.academic_year_id=$3
          AND a.class_id=e.class_id AND a.subject_id=e.subject_id AND a.teacher_id=e.teacher_id
          AND (a.effective_from IS NULL OR a.effective_from<=COALESCE($4::date,CURRENT_DATE))
          AND (a.effective_to IS NULL OR a.effective_to>=COALESCE($4::date,CURRENT_DATE)))`,
      [req.user.school_id,req.params.versionId,version.rows[0].academic_year_id,version.rows[0].effective_from])
  ]);
  const report = { lessonCount:empty.rows[0].count, teacherClashes:teacherClashes.rows[0].count, classClashes:classClashes.rows[0].count, unassignedLessons:unassigned.rows[0].count };
  const valid = report.lessonCount > 0 && report.teacherClashes === 0 && report.classClashes === 0 && report.unassignedLessons === 0;
  await query("UPDATE timetable_versions SET status=$3 WHERE id=$1 AND school_id=$2 AND status IN ('draft','review')",[req.params.versionId,req.user.school_id,valid?"review":"draft"]);
  res.json({ valid, report, message: valid ? "Validation passed. The version is ready for administrator approval and publication." : "Resolve all reported issues before publishing." });
}));


app.get("/api/timetable-versions/:versionId/impact", auth(adminRoles), asyncRoute(async (req,res) => {
  const version=await query("SELECT id,academic_year_id FROM timetable_versions WHERE id=$1 AND school_id=$2",[req.params.versionId,req.user.school_id]);
  if(!version.rowCount) return res.status(404).json({error:"Timetable version not found."});
  const previous=await query("SELECT id FROM timetable_versions WHERE school_id=$1 AND academic_year_id=$2 AND status='published' ORDER BY published_at DESC LIMIT 1",[req.user.school_id,version.rows[0].academic_year_id]);
  const previousId=previous.rows[0]?.id || null;
  const result=await query(
    `WITH old_entries AS (SELECT * FROM timetable_entries WHERE school_id=$1 AND version_id=$3),
      new_entries AS (SELECT * FROM timetable_entries WHERE school_id=$1 AND version_id=$2),
      changed AS (
        SELECT o.teacher_id,o.class_id FROM old_entries o WHERE NOT EXISTS(
          SELECT 1 FROM new_entries n WHERE n.class_id=o.class_id AND n.subject_id=o.subject_id AND n.teacher_id=o.teacher_id
            AND n.day_of_week=o.day_of_week AND n.period_number=o.period_number AND n.starts_at=o.starts_at AND n.ends_at=o.ends_at)
        UNION
        SELECT n.teacher_id,n.class_id FROM new_entries n WHERE $3::uuid IS NULL OR NOT EXISTS(
          SELECT 1 FROM old_entries o WHERE o.class_id=n.class_id AND o.subject_id=n.subject_id AND o.teacher_id=n.teacher_id
            AND o.day_of_week=n.day_of_week AND o.period_number=n.period_number AND o.starts_at=n.starts_at AND o.ends_at=n.ends_at)
      )
      SELECT COUNT(DISTINCT teacher_id)::int AS affected_teachers,COUNT(DISTINCT class_id)::int AS affected_classes,
        (SELECT COUNT(*)::int FROM new_entries) AS lessons_in_new_version,
        (SELECT COUNT(*)::int FROM (
          SELECT a.id FROM new_entries a JOIN new_entries b ON a.id<b.id AND a.day_of_week=b.day_of_week
            AND (a.teacher_id=b.teacher_id OR a.class_id=b.class_id) AND a.starts_at<b.ends_at AND a.ends_at>b.starts_at
        ) clashes) AS clashes
      FROM changed`,
    [req.user.school_id,req.params.versionId,previousId]
  );
  res.json({previousVersionId:previousId,impact:result.rows[0]});
}));

app.post("/api/timetable-versions/:versionId/publish", auth(["owner","school_admin"]), asyncRoute(async (req, res) => {
  if (!pool) return res.status(503).json({error:"Database is not configured."});
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const found = await client.query("SELECT * FROM timetable_versions WHERE id=$1 AND school_id=$2 FOR UPDATE",[req.params.versionId,req.user.school_id]);
    if (!found.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({error:"Timetable version not found."}); }
    const version = found.rows[0];
    if (version.status !== "review") { await client.query("ROLLBACK"); return res.status(409).json({error:"Run validation successfully before publishing."}); }
    const schoolClock=await client.query("SELECT (NOW() AT TIME ZONE timezone)::date::text AS today FROM schools WHERE id=$1",[req.user.school_id]);
    if(version.effective_from && String(version.effective_from).slice(0,10)>String(schoolClock.rows[0].today).slice(0,10)) { await client.query("ROLLBACK"); return res.status(400).json({error:"This release does not activate future-dated versions automatically. Publish on the effective date to avoid replacing the current timetable early."}); }
    const count = await client.query("SELECT COUNT(*)::int AS count FROM timetable_entries WHERE school_id=$1 AND version_id=$2",[req.user.school_id,version.id]);
    if (!count.rows[0].count) { await client.query("ROLLBACK"); return res.status(400).json({error:"An empty timetable cannot be published."}); }
    const clashes = await client.query(
      `SELECT COUNT(*)::int AS count FROM (
        SELECT a.id FROM timetable_entries a JOIN timetable_entries b ON a.version_id=b.version_id AND a.id<b.id
        AND a.day_of_week=b.day_of_week AND (a.teacher_id=b.teacher_id OR a.class_id=b.class_id)
        AND a.starts_at<b.ends_at AND a.ends_at>b.starts_at
        WHERE a.school_id=$1 AND a.version_id=$2) conflicts`,
      [req.user.school_id,version.id]
    );
    if (clashes.rows[0].count) { await client.query("ROLLBACK"); return res.status(409).json({error:"Timetable conflicts were found. Validate and resolve them before publishing."}); }
    const invalidAssignments=await client.query("SELECT COUNT(*)::int AS count FROM timetable_entries e WHERE e.school_id=$1 AND e.version_id=$2 AND NOT EXISTS (SELECT 1 FROM teacher_assignments a WHERE a.school_id=e.school_id AND a.academic_year_id=$3 AND a.class_id=e.class_id AND a.subject_id=e.subject_id AND a.teacher_id=e.teacher_id AND (a.effective_from IS NULL OR a.effective_from<=COALESCE($4::date,CURRENT_DATE)) AND (a.effective_to IS NULL OR a.effective_to>=COALESCE($4::date,CURRENT_DATE)))",[req.user.school_id,version.id,version.academic_year_id,version.effective_from]);
    if(invalidAssignments.rows[0].count) { await client.query("ROLLBACK"); return res.status(409).json({error:"Teacher assignments changed after validation. Validate the timetable again before publishing."}); }
    const previous = await client.query(
      "SELECT id FROM timetable_versions WHERE school_id=$1 AND academic_year_id=$2 AND status='published' AND id<>$3 ORDER BY published_at DESC LIMIT 1",
      [req.user.school_id,version.academic_year_id,version.id]
    );
    const previousId = previous.rows[0]?.id || null;
    await client.query("UPDATE timetable_versions SET status='archived' WHERE school_id=$1 AND academic_year_id=$2 AND status='published'",[req.user.school_id,version.academic_year_id]);
    await client.query("UPDATE timetable_versions SET status='published',published_by=$3,published_at=NOW() WHERE id=$1 AND school_id=$2",[version.id,req.user.school_id,req.user.id]);
    // Notify only teachers whose lesson rows differ between the old and new versions.
    await client.query(
      `WITH old_entries AS (
         SELECT * FROM timetable_entries WHERE school_id=$1 AND version_id=$3
       ), new_entries AS (
         SELECT * FROM timetable_entries WHERE school_id=$1 AND version_id=$2
       ), affected AS (
         SELECT o.teacher_id FROM old_entries o
         WHERE NOT EXISTS (SELECT 1 FROM new_entries n WHERE n.class_id=o.class_id AND n.subject_id=o.subject_id
           AND n.teacher_id=o.teacher_id AND n.day_of_week=o.day_of_week AND n.period_number=o.period_number
           AND n.starts_at=o.starts_at AND n.ends_at=o.ends_at)
         UNION
         SELECT n.teacher_id FROM new_entries n
         WHERE $3::uuid IS NULL OR NOT EXISTS (SELECT 1 FROM old_entries o WHERE o.class_id=n.class_id
           AND o.subject_id=n.subject_id AND o.teacher_id=n.teacher_id AND o.day_of_week=n.day_of_week
           AND o.period_number=n.period_number AND o.starts_at=n.starts_at AND o.ends_at=n.ends_at)
       )
       INSERT INTO notification_queue(school_id,teacher_id,channel,template_name,payload)
       SELECT DISTINCT $1,t.id,'whatsapp','timetable_update',
         jsonb_build_object('version_id',$2::text,'version_title',$4,'effective_from',$5::text)
       FROM affected a JOIN teachers t ON t.id=a.teacher_id AND t.school_id=$1
       WHERE t.whatsapp_opt_in=TRUE AND t.whatsapp_verified_at IS NOT NULL AND t.phone_e164 IS NOT NULL`,
      [req.user.school_id,version.id,previousId,version.title,version.effective_from]
    );
    await client.query(
      "INSERT INTO audit_logs(school_id,actor_user_id,action,entity_type,entity_id,details) VALUES($1,$2,'timetable.published','timetable_version',$3,$4::jsonb)",
      [req.user.school_id,req.user.id,version.id,JSON.stringify({title:version.title,lessonCount:count.rows[0].count})]
    );
    await client.query("COMMIT");
    res.json({published:true,version_id:version.id,queuedNotifications:true,message:"Timetable published. WhatsApp updates for opted-in, verified teachers have been queued for delivery."});
  } catch(error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}));

app.get("/api/whatsapp/webhook", (req, res) => {

  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token && token === process.env.WHATSAPP_VERIFY_TOKEN) return res.status(200).send(challenge);
  res.sendStatus(403);
});


async function sendWhatsAppMessage(to, message) {
  if (!process.env.WHATSAPP_ACCESS_TOKEN || !process.env.WHATSAPP_PHONE_NUMBER_ID) throw new Error("WhatsApp Cloud API credentials are not configured.");
  const version = process.env.WHATSAPP_GRAPH_API_VERSION || "v22.0";
  const response = await fetch(`https://graph.facebook.com/${version}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method:"POST",
    headers:{ Authorization:`Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, "Content-Type":"application/json" },
    body:JSON.stringify({ messaging_product:"whatsapp", recipient_type:"individual", to, type:"text", text:{preview_url:false,body:message} })
  });
  const data = await response.json().catch(()=>({}));
  if (!response.ok) throw new Error(data.error?.message || "WhatsApp message delivery failed.");
  return data.messages?.[0]?.id || null;
}

app.post("/api/whatsapp/dispatch", auth(["owner","school_admin"]), asyncRoute(async (req,res) => {
  if (!process.env.WHATSAPP_ACCESS_TOKEN || !process.env.WHATSAPP_PHONE_NUMBER_ID) return res.status(503).json({error:"Configure WhatsApp Cloud API credentials before dispatching notifications."});
  const pending = await query(
    `SELECT q.id,q.payload,t.phone_e164,t.full_name FROM notification_queue q
     JOIN teachers t ON t.id=q.teacher_id AND t.school_id=q.school_id
     WHERE q.school_id=$1 AND q.channel='whatsapp' AND q.status='pending'
       AND q.scheduled_at<=NOW() AND t.whatsapp_opt_in=TRUE AND t.whatsapp_verified_at IS NOT NULL
     ORDER BY q.created_at LIMIT 50`,
    [req.user.school_id]
  );
  let sent=0,failed=0;
  for (const item of pending.rows) {
    try {
      const payload = item.payload || {};
      const version = process.env.WHATSAPP_GRAPH_API_VERSION || "v22.0";
      const response = await fetch(`https://graph.facebook.com/${version}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,{
        method:"POST",
        headers:{Authorization:`Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`,"Content-Type":"application/json"},
        body:JSON.stringify({
          messaging_product:"whatsapp",to:item.phone_e164.replace(/^\+/,""),type:"template",
          template:{name:"timetable_update",language:{code:"en"},components:[{type:"body",parameters:[
            {type:"text",text:item.full_name.slice(0,80)},
            {type:"text",text:String(payload.version_title || "Updated timetable").slice(0,120)},
            {type:"text",text:String(payload.effective_from || "Immediately").slice(0,40)}
          ]}]}
        })
      });
      const data=await response.json().catch(()=>({}));
      if(!response.ok) throw new Error(data.error?.message || "WhatsApp provider rejected the message.");
      await query("UPDATE notification_queue SET status='sent',sent_at=NOW(),provider_message_id=$3,attempts=attempts+1 WHERE id=$1 AND school_id=$2",[item.id,req.user.school_id,data.messages?.[0]?.id || null]);
      sent++;
    } catch(error) {
      await query("UPDATE notification_queue SET status='failed',last_error=$3,attempts=attempts+1 WHERE id=$1 AND school_id=$2",[item.id,req.user.school_id,String(error.message).slice(0,500)]);
      failed++;
    }
  }
  res.json({processed:pending.rowCount,sent,failed,message:"Only opted-in and verified teacher numbers were processed. Failed items can be reviewed and retried after correcting the cause."});
}));

app.post("/api/whatsapp/webhook", asyncRoute(async (req, res) => {
  const signature = req.get("x-hub-signature-256") || "";
  if (!process.env.WHATSAPP_APP_SECRET || !req.rawBody || !signature.startsWith("sha256=")) return res.sendStatus(401);
  const expected = crypto.createHmac("sha256",process.env.WHATSAPP_APP_SECRET).update(req.rawBody).digest();
  let supplied;
  try { supplied=Buffer.from(signature.slice(7),"hex"); } catch { return res.sendStatus(401); }
  if (supplied.length!==expected.length || !crypto.timingSafeEqual(supplied,expected)) return res.sendStatus(401);
  const messages=(req.body?.entry || []).flatMap(entry=>(entry.changes || []).flatMap(change=>change.value?.messages || []));
  for (const message of messages) {
    try {
      const sender=String(message.from || "").replace(/\D/g,"");
      const text=String(message.text?.body || "").trim().toUpperCase();
      if (!sender || !["TODAY","MY TIMETABLE","WEEK","HELP","LINK","STOP"].includes(text)) continue;
      if (text === "STOP") {
        const optedOut = await query("UPDATE teachers SET whatsapp_opt_in=FALSE,whatsapp_verified_at=NULL WHERE replace(phone_e164, chr(43), '')=$1 AND is_active=TRUE AND whatsapp_opt_in=TRUE RETURNING id",[sender]);
        await sendWhatsAppMessage(sender, optedOut.rowCount ? "You have been opted out of ClassTime timetable notifications. Contact your school administrator if you want to opt in again." : "No active ClassTime WhatsApp subscription was found for this number.");
        continue;
      }
      const teacherResult=await query(
        `SELECT t.id,t.school_id,t.full_name,t.whatsapp_verified_at,s.timezone
         FROM teachers t JOIN schools s ON s.id=t.school_id
         WHERE replace(t.phone_e164,'+','')=$1
           AND t.whatsapp_opt_in=TRUE AND t.is_active=TRUE
         LIMIT 2`,[sender]
      );
      if (teacherResult.rowCount!==1) {
        await sendWhatsAppMessage(sender,teacherResult.rowCount>1?"Your number is linked to more than one school account. Please contact your school administrator.":"This number is not linked to a verified, opted-in teacher account. Please contact your school administrator.");
        continue;
      }
      const teacher=teacherResult.rows[0];
      if(text==="LINK") {
        if (teacher.whatsapp_verified_at) await sendWhatsAppMessage(sender,"Your WhatsApp number is already linked to your ClassTime account.");
        else {
          await query("UPDATE teachers SET whatsapp_verified_at=NOW() WHERE id=$1 AND school_id=$2 AND whatsapp_opt_in=TRUE",[teacher.id,teacher.school_id]);
          await sendWhatsAppMessage(sender,"Your WhatsApp number is now linked to your ClassTime teacher account. Send TODAY or MY TIMETABLE whenever you need your schedule.");
        }
        continue;
      }
      if(!teacher.whatsapp_verified_at) {
        await sendWhatsAppMessage(sender,"Please send LINK first to verify this number before requesting timetable updates.");
        continue;
      }
      if(text==="HELP") { await sendWhatsAppMessage(sender,"ClassTime commands:\nTODAY — today's lessons\nMY TIMETABLE or WEEK — your weekly timetable"); continue; }
      const dayResult=await query("SELECT EXTRACT(ISODOW FROM NOW() AT TIME ZONE $1)::int AS day",[teacher.timezone || "Africa/Accra"]);
      const day=dayResult.rows[0].day;
      const result=await query(
        `SELECT e.day_of_week,e.starts_at,e.ends_at,c.display_name AS class_name,su.name AS subject_name
         FROM timetable_versions v JOIN schools sc ON sc.id=v.school_id JOIN timetable_entries e ON e.version_id=v.id AND e.school_id=v.school_id
         JOIN school_classes c ON c.id=e.class_id AND c.school_id=e.school_id
         JOIN subjects su ON su.id=e.subject_id AND su.school_id=e.school_id
         WHERE v.school_id=$1 AND v.status='published' AND e.teacher_id=$2
           AND (v.effective_from IS NULL OR v.effective_from<=(NOW() AT TIME ZONE sc.timezone)::date)
           AND (v.effective_to IS NULL OR v.effective_to>=(NOW() AT TIME ZONE sc.timezone)::date)
           AND ($3::boolean=FALSE OR e.day_of_week=$4)
         ORDER BY e.day_of_week,e.starts_at`,
        [teacher.school_id,teacher.id,text==="TODAY",day]
      );
      if(!result.rowCount) { await sendWhatsAppMessage(sender,text==="TODAY"?"You have no lessons listed for today.":"No published timetable is available for your account."); continue; }
      const dayNames=["","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
      const lines=result.rows.map(row=>`${text==="TODAY"?"":dayNames[row.day_of_week]+" · "}${String(row.starts_at).slice(0,5)}–${String(row.ends_at).slice(0,5)} | ${row.subject_name} | ${row.class_name}`);
      await sendWhatsAppMessage(sender,`${teacher.full_name} — ${text==="TODAY"?"Today's timetable":"Your weekly timetable"}\n\n${lines.join("\n")}`);
    } catch(error) { console.error("WhatsApp inbound processing failed:",error.message); }
  }
  res.sendStatus(200);
}));

app.use((err, _req, res, _next) => {
  console.error(err);
  if (err instanceof multer.MulterError) return res.status(400).json({ error: "The upload is too large or invalid." });
  const status = err.status || 500;
  res.status(status).json({ error: status === 500 ? "Something went wrong. Please try again." : err.message });
});

module.exports = app;
