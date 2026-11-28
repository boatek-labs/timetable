# ClassTime — School Timetable Management

A multi-school timetable management platform, starting with Tarkwa Senior High School. ClassTime is designed for school administrators and teachers, with academic-year progression, verified PDF/Excel imports, versioned class and teacher timetables, clash detection, and WhatsApp distribution.

## Product principles

- A timetable belongs to a school, academic year, term, and immutable published version.
- Teacher-subject-class assignments are scoped to an academic period. Promoting a cohort never silently carries old teacher assignments into the next year.
- Imports are drafts until an administrator reviews and validates them.
- Publishing is atomic: validate the complete version, calculate its impact, then activate it and queue notifications.
- Previous published versions remain available for audit and historical lookup.
- Every tenant-scoped record is isolated by `school_id`; roles are checked server-side.

## Planned capabilities

- Multi-school tenancy and role-based access (school owner, school admin, timetable officer, teacher).
- Academic years, terms, programmes, streams/classes, subjects, teachers and time periods.
- PDF and XLSX timetable import, extraction preview, manual correction and validation.
- Class, teacher and school-wide timetable views.
- Teacher clash and class clash detection; workload and free-period summaries.
- Draft/review/scheduled/published/archived timetable lifecycle and version comparison/rollback.
- Cohort progression workflow with new-year teacher assignment review.
- Substitution management and emergency whole-school timetable replacement.
- WhatsApp Business Cloud API webhook, verified teacher-number linking, opt-in and notification queue.
- PDF export, audit log and in-app notifications.

## Current repository state

This repository was empty at connection time. The initial commit establishes the application foundation, database model and deployment entry point. External services (Neon, Vercel, Meta WhatsApp Cloud API) still require credentials and configuration in their respective dashboards; no secrets are committed.

## Local development

1. Install Node.js 20+.
2. Copy `.env.example` to `.env` and configure `DATABASE_URL` and `JWT_SECRET`.
3. Create a Neon PostgreSQL database and run `database/schema.sql`.
4. Run `npm install` and `npm run dev`.
5. Open `http://localhost:3000`.

## Environment variables

See `.env.example`. Never commit real credentials.

## Deployment

The project includes a Vercel serverless entry point. Configure environment variables in Vercel and connect a Neon PostgreSQL database. WhatsApp requires a Meta WhatsApp Business Cloud API app, a verified business phone number, webhook configuration and approved templates for business-initiated notifications.

## Security notes

- Use HTTPS in production.
- Set a long random `JWT_SECRET` and strong database credentials.
- Keep WhatsApp access tokens and webhook verification tokens server-side.
- Require explicit teacher consent before sending WhatsApp messages.
- Restrict admin actions to school-scoped roles and retain audit history.
- Do not publish an import until all blocking validation errors are resolved.


Operational setup, first-school bootstrap, teacher onboarding, academic progression, WhatsApp linking and production checklist: see [docs/OPERATIONS.md](docs/OPERATIONS.md).
