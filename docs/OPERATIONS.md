# ClassTime Operations Guide

## First-school setup

Install the database schema from database/schema.sql and configure DATABASE_URL, JWT_SECRET, APP_URL and BOOTSTRAP_SECRET. Generate separate random values for the JWT and bootstrap secrets. Do not commit .env.

Start the application with npm install followed by npm run dev. Then make one POST request to /api/setup/bootstrap with JSON fields: secret, school_name, school_slug, owner_name, owner_email and owner_password. The owner password must be at least 12 characters. The endpoint only works while the schools table is empty. Remove BOOTSTRAP_SECRET from the deployment environment after setup.

Example values for the first school:

- school_name: Tarkwa Senior High School
- school_slug: tarkwa-senior-high-school
- owner_name: School Administrator
- owner_email: an administrator-controlled school email
- owner_password: a unique password of at least 12 characters

## Recommended initial data entry

1. Create the academic year and set its status to active.
2. Create programmes such as General Science, General Arts, Business, Home Economics and Visual Arts.
3. Create the subject catalogue.
4. Register teachers and issue their initial login credentials securely.
5. Create each SHS 1, SHS 2 and SHS 3 class for the academic year.
6. Create teacher-subject-class assignments for that academic year.
7. Create a draft timetable version, add lessons, validate, review impact and publish.

## Academic progression

Create the destination academic year first. Use the Promote a cohort workflow to map each continuing class to a new class record. SHS 1 advances to SHS 2 and SHS 2 advances to SHS 3; SHS 3 is treated as graduating. The promotion operation deliberately does not copy teacher assignments. Create fresh assignments for the destination year so subject-teacher changes are handled cleanly. Prior-year class, assignment and timetable records remain intact.

## Whole-school timetable replacement

Create a new timetable version under the relevant academic year. Add the complete set of lessons and run validation. Validation checks teacher overlaps, class overlaps and teacher assignments. Review the impact report before publishing. Publishing archives the previous published version, activates the new one, writes an audit event and queues notifications only for teachers whose lesson rows changed.

## WhatsApp setup

Configure WHATSAPP_ACCESS_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_VERIFY_TOKEN, WHATSAPP_APP_SECRET and WHATSAPP_GRAPH_API_VERSION. Set the Meta webhook callback to the application's /api/whatsapp/webhook endpoint. Use the same verify token in the Meta webhook setup.

Create and get approval for a WhatsApp template named timetable_update. Its body must contain three text placeholders in this order: teacher name, timetable version title and effective date. The application sends template notifications only to teachers whose WhatsApp opt-in is recorded and whose number has been verified.

Teachers initiate the link by messaging LINK to the configured bot number. That inbound message demonstrates control of the number and marks it verified when the school has already recorded the teacher's consent. Supported bot commands are TODAY, WEEK, MY TIMETABLE and HELP. Inbound webhook signatures are checked using WHATSAPP_APP_SECRET.

After publishing a timetable, an authorised school owner or administrator can dispatch pending notifications from the WhatsApp distribution page. Check the returned sent/failed counts. A queue item is not considered delivered merely because it was queued.

## Import notes

PDF and XLSX uploads are currently extraction previews. XLSX sheets are shown as rows and PDF text is extracted for human review. No imported data is published automatically. Scanned PDF OCR, guided column mapping and direct conversion of reviewed import rows into timetable entries are still required before this can be treated as a complete import workflow.

## Production checklist

- Configure database backups and test a restore.
- Set a long random JWT_SECRET and a separate one-time BOOTSTRAP_SECRET.
- Configure the production APP_URL and HTTPS.
- Configure Meta credentials and an approved WhatsApp template.
- Review teacher consent and privacy wording before enabling notifications.
- Add a scheduled notification worker and delivery retry controls.
- Add per-school WhatsApp integration settings before onboarding multiple schools with separate sender accounts.
- Add audit-log browsing, rollback UI, substitutions and room-conflict rules.
- Add scanned-PDF OCR and a guided import-mapping workflow.
- Run the application against a staging Neon database and test the complete admin/teacher journey before real deployment.