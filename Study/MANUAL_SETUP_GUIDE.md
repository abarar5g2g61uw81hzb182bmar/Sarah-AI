# Sarah Mam manual setup

The live app is the `Study` folder. It is Node.js and Express, not Next.js. Do not create a second Render service for a frontend.

## 1. Supabase SQL

1. Open [supabase.com/dashboard](https://supabase.com/dashboard) and select the project already used by Sarah.
2. Left menu: **SQL Editor**.
3. Click **New query**.
4. Paste the entire file `Study/schema.sql` from this repo.
5. Click **Run**.
6. You should see **Success**. If a policy already exists, the script drops it first and creates it again.

This creates or updates `brain_files`, `brain_chunks`, `chats`, `messages`, `study_records`, and `study_settings`, then grants the service role permission. Without this, History and Brain return `permission denied`.

The app does **not** use pgvector yet. Search is keyword matching over chunks. Do not enable a paid embedding provider for this deploy.

## 2. Supabase keys already on Render

If chat login already works, do not rotate keys. The service needs these environment variables:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `ANTHROPIC_API_KEY`
- `SESSION_SECRET`

`SUPABASE_SERVICE_ROLE_KEY` is server-only. Never put it in the browser.

## 3. Render

1. Open [dashboard.render.com](https://dashboard.render.com).
2. Open the existing **Sarah Study** web service, the one whose root directory is `Study`.
3. **Settings**: Root Directory = `Study`. Build command can stay empty. Start command = `npm start`.
4. **Manual Deploy** → **Deploy latest commit**.
5. Wait until the log says `Sarah Mam running`.
6. Open `https://YOUR-SERVICE.onrender.com/api/health`. It should return `{"ok":true,"service":"sarah-mam"}`.

There is no separate worker service. File text is extracted during the upload request. Audio and video transcription are not connected.

## 4. Check after deploy

1. Sign in with email.
2. Home should show your name and zeros or your real quiz numbers, not sample students.
3. Upload a small PDF or text file. Brain should list it.
4. Ask a question in Chat. The reply should stream. Stop should cut it.
5. History should open the same chat after refresh.
