# EduNova AI

EduNova AI is a college companion for organizing study tasks, tracking subjects
and attendance, practicing quizzes, and managing student finances. Its AI
assistant can tailor study guidance to a student's tracked subjects and plans.

## Run locally

1. Install frontend dependencies from the repository root:

   ```sh
   npm ci
   ```

2. Install server dependencies:

   ```sh
   npm ci --prefix server
   ```

3. Configure the server environment. Copy `.env.example` to `server/.env` and
   set `JWT_SECRET` plus at least one AI provider key (`GEMINI_API_KEY` or
   `OPENAI_API_KEY`). To enable password reset emails, also configure
   `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, and
   `SMTP_FROM`.

4. Start the server and frontend in separate terminals:

   ```sh
   npm run start-server
   npm run dev
   ```

The server API health endpoint is available at `http://localhost:5174/api/health`.
For a production-like single-origin setup, build with `npm run build`; the
Express server serves the generated `dist` directory.

Syllabus and study-notes PDF uploads extract embedded text first and use bundled
English OCR for scanned pages, so OCR does not require an external AI key. Scanned
PDF uploads are limited to 30 pages; split larger scanned documents before uploading.
Syllabus parsing groups topics under explicit subject names or course codes and
splits listed topics into individual entries. If the PDF has no reliably
identifiable subjects, the upload reports that rather than saving guessed subjects.
Finance receipt PDFs and screenshots are parsed locally first, then opened as a
review form; if amount or transaction type is missing and an AI provider is
configured, it may be used to fill the gap. Transactions are saved only after
confirmation. Multi-transaction bank statements should be reviewed and entered
one transaction at a time.

AI quizzes use the selected syllabus topics and saved notes, avoid previously
asked questions, and validate answer choices before display. If the AI cannot
produce enough distinct, well-formed questions, the app asks the user to retry
instead of filling the quiz with generic placeholders. Quiz generation requires
an AI provider configured on the server.

## Deployment

`render.yaml` configures the Render web service. Set the required AI provider
key in the service environment. For persistent storage, create a free MongoDB
Atlas M0 cluster and configure `MONGODB_URI` in Render with the cluster's
connection string; keep the URI private. Set Atlas network access to allow
connections from Render, and use a database user with only the required
database access. `MONGODB_DATABASE` defaults to `edunova_ai`. Render generates
`JWT_SECRET` for the service. Add the SMTP settings as Render secrets to enable
email OTP password resets.

Existing PostgreSQL records are not automatically copied to MongoDB. If an
account is missing from the new database, register it again after MongoDB is
connected.

## Password reset

The login page can send a six-digit verification code to the account email.
Codes expire after 10 minutes, are single-use, and allow at most five guesses.
Password reset is rate-limited and requires a new password of at least eight
characters. Configure SMTP before use; SMTP credentials should only be stored
in the server environment, never committed to source control.

## Compatibility

The browser continues using the existing `campusmate_*` local-storage keys so
existing EduNova AI users keep their sessions and locally saved study data
after the brand update.
