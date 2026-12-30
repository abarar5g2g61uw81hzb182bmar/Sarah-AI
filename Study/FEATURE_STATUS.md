# Feature status

Working on the existing Express app:

- Email signup and login, session cookie, credit percent.
- Streaming chat, stop, history, delete is available on `DELETE /api/chats/:id`.
- Brain upload for PDF, images, DOCX, PPTX, XLSX, TXT, CSV, ZIP, folder, camera, page links, and YouTube captions when the video has captions.
- Keyword chunk retrieval from `brain_chunks`. If that table is missing, chat falls back to the latest files.
- Tutor, notes, quiz with saved score, exam date, 7-day revision, planner, pomodoro, lab calculator, voice input through the browser, career guidance, analytics from saved records.
- Tools page lists the 660 requested study actions. Each one either opens a real control or asks Claude and saves the answer.

Not connected, and the app says so instead of pretending:

- pgvector embeddings.
- Audio and video transcription.
- Google login, phone OTP, two-factor authentication.
- Plagiarism corpus, AR, 3D science models.
- Parent, teacher, and admin accounts.
- Payments and push notification servers.

Phase 1 of this pass did not rewrite the app into Next.js. The working Render service stays `Study`.
