-- ClassTime PostgreSQL schema
-- Run once against a fresh Neon database. All tenant-owned records carry school_id.
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS schools (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  timezone TEXT NOT NULL DEFAULT 'Africa/Accra',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','school_admin','timetable_officer','teacher')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school_id, email),
  UNIQUE (id, school_id)
);

CREATE TABLE IF NOT EXISTS teachers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  user_id UUID,
  staff_code TEXT,
  full_name TEXT NOT NULL,
  phone_e164 TEXT,
  whatsapp_opt_in BOOLEAN NOT NULL DEFAULT FALSE,
  whatsapp_verified_at TIMESTAMPTZ,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (user_id, school_id) REFERENCES users(id, school_id),
  UNIQUE (school_id, staff_code),
  UNIQUE (id, school_id)
);

CREATE TABLE IF NOT EXISTS academic_years (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'planning' CHECK (status IN ('planning','active','completed','archived')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (ends_on > starts_on),
  UNIQUE (school_id, label),
  UNIQUE (id, school_id)
);

CREATE TABLE IF NOT EXISTS terms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  academic_year_id UUID NOT NULL,
  name TEXT NOT NULL,
  starts_on DATE NOT NULL,
  ends_on DATE NOT NULL,
  FOREIGN KEY (academic_year_id, school_id) REFERENCES academic_years(id, school_id),
  UNIQUE (id, school_id)
);

CREATE TABLE IF NOT EXISTS programmes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  code TEXT,
  UNIQUE (school_id, name),
  UNIQUE (id, school_id)
);

CREATE TABLE IF NOT EXISTS school_classes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  academic_year_id UUID NOT NULL,
  programme_id UUID,
  level SMALLINT NOT NULL CHECK (level BETWEEN 1 AND 3),
  stream TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  FOREIGN KEY (academic_year_id, school_id) REFERENCES academic_years(id, school_id),
  FOREIGN KEY (programme_id, school_id) REFERENCES programmes(id, school_id),
  UNIQUE (id, school_id),
  UNIQUE (school_id, academic_year_id, display_name)
);

CREATE TABLE IF NOT EXISTS subjects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  code TEXT,
  UNIQUE (school_id, name),
  UNIQUE (id, school_id)
);

-- Assignments are year-scoped: promotion creates new assignments; it never edits history.
CREATE TABLE IF NOT EXISTS teacher_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  academic_year_id UUID NOT NULL,
  class_id UUID NOT NULL,
  subject_id UUID NOT NULL,
  teacher_id UUID NOT NULL,
  effective_from DATE,
  effective_to DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (academic_year_id, school_id) REFERENCES academic_years(id, school_id),
  FOREIGN KEY (class_id, school_id) REFERENCES school_classes(id, school_id),
  FOREIGN KEY (subject_id, school_id) REFERENCES subjects(id, school_id),
  FOREIGN KEY (teacher_id, school_id) REFERENCES teachers(id, school_id),
  UNIQUE (id, school_id)
);

CREATE TABLE IF NOT EXISTS timetable_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  academic_year_id UUID NOT NULL,
  term_id UUID,
  version_number INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','review','scheduled','published','archived')),
  effective_from DATE,
  effective_to DATE,
  source_import_name TEXT,
  created_by UUID,
  published_by UUID,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (academic_year_id, school_id) REFERENCES academic_years(id, school_id),
  FOREIGN KEY (term_id, school_id) REFERENCES terms(id, school_id),
  FOREIGN KEY (created_by, school_id) REFERENCES users(id, school_id),
  FOREIGN KEY (published_by, school_id) REFERENCES users(id, school_id),
  UNIQUE (school_id, academic_year_id, version_number),
  UNIQUE (id, school_id)
);

CREATE TABLE IF NOT EXISTS timetable_entries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  version_id UUID NOT NULL,
  class_id UUID NOT NULL,
  subject_id UUID NOT NULL,
  teacher_id UUID NOT NULL,
  day_of_week SMALLINT NOT NULL CHECK (day_of_week BETWEEN 1 AND 6),
  period_number SMALLINT NOT NULL CHECK (period_number BETWEEN 1 AND 12),
  starts_at TIME NOT NULL,
  ends_at TIME NOT NULL,
  room TEXT,
  notes TEXT,
  FOREIGN KEY (version_id, school_id) REFERENCES timetable_versions(id, school_id) ON DELETE CASCADE,
  FOREIGN KEY (class_id, school_id) REFERENCES school_classes(id, school_id),
  FOREIGN KEY (subject_id, school_id) REFERENCES subjects(id, school_id),
  FOREIGN KEY (teacher_id, school_id) REFERENCES teachers(id, school_id),
  CHECK (ends_at > starts_at)
);

CREATE INDEX IF NOT EXISTS idx_entries_version_day ON timetable_entries(version_id, day_of_week, period_number);
CREATE INDEX IF NOT EXISTS idx_entries_teacher ON timetable_entries(school_id, teacher_id, version_id);
CREATE INDEX IF NOT EXISTS idx_entries_class ON timetable_entries(school_id, class_id, version_id);

CREATE TABLE IF NOT EXISTS timetable_imports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  version_id UUID,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'uploaded' CHECK (status IN ('uploaded','parsed','needs_review','validated','failed')),
  parsed_payload JSONB,
  errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  uploaded_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (version_id, school_id) REFERENCES timetable_versions(id, school_id),
  FOREIGN KEY (uploaded_by, school_id) REFERENCES users(id, school_id)
);

CREATE TABLE IF NOT EXISTS cohort_promotions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  from_academic_year_id UUID NOT NULL,
  to_academic_year_id UUID NOT NULL,
  from_class_id UUID NOT NULL,
  to_class_id UUID,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','approved','completed')),
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (from_academic_year_id, school_id) REFERENCES academic_years(id, school_id),
  FOREIGN KEY (to_academic_year_id, school_id) REFERENCES academic_years(id, school_id),
  FOREIGN KEY (from_class_id, school_id) REFERENCES school_classes(id, school_id),
  FOREIGN KEY (to_class_id, school_id) REFERENCES school_classes(id, school_id),
  FOREIGN KEY (created_by, school_id) REFERENCES users(id, school_id)
);

CREATE TABLE IF NOT EXISTS notification_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  teacher_id UUID,
  channel TEXT NOT NULL DEFAULT 'whatsapp' CHECK (channel IN ('whatsapp','in_app')),
  template_name TEXT,
  payload JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed','cancelled')),
  provider_message_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  scheduled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (teacher_id, school_id) REFERENCES teachers(id, school_id)
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  school_id UUID NOT NULL REFERENCES schools(id) ON DELETE CASCADE,
  actor_user_id UUID,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id UUID,
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (actor_user_id, school_id) REFERENCES users(id, school_id)
);

-- Prevent overlapping lessons for the same teacher or class within a version.
CREATE EXTENSION IF NOT EXISTS btree_gist;
ALTER TABLE timetable_entries DROP CONSTRAINT IF EXISTS no_teacher_overlap;
ALTER TABLE timetable_entries ADD CONSTRAINT no_teacher_overlap
  EXCLUDE USING gist (version_id WITH =, teacher_id WITH =, day_of_week WITH =,
    (tsrange((DATE '2000-01-01' + starts_at), (DATE '2000-01-01' + ends_at), '[)')) WITH &&);
ALTER TABLE timetable_entries DROP CONSTRAINT IF EXISTS no_class_overlap;
ALTER TABLE timetable_entries ADD CONSTRAINT no_class_overlap
  EXCLUDE USING gist (version_id WITH =, class_id WITH =, day_of_week WITH =,
    (tsrange((DATE '2000-01-01' + starts_at), (DATE '2000-01-01' + ends_at), '[)')) WITH &&);

CREATE INDEX IF NOT EXISTS idx_classes_year ON school_classes(school_id, academic_year_id, level);
CREATE INDEX IF NOT EXISTS idx_assignments_year ON teacher_assignments(school_id, academic_year_id, class_id, subject_id);
CREATE INDEX IF NOT EXISTS idx_versions_status ON timetable_versions(school_id, status, effective_from);
CREATE INDEX IF NOT EXISTS idx_notifications_pending ON notification_queue(school_id, status, scheduled_at);
