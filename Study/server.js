require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const session = require('express-session');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const JSZip = require('jszip');
const XLSX = require('xlsx');
const { createClient } = require('@supabase/supabase-js');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
const PORT = process.env.PORT || 3001;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
const supabaseAdmin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const ALLOWED = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif',
  'application/pdf', 'text/plain', 'text/csv', 'text/markdown',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/zip', 'application/x-zip-compressed'
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 15 }
});

app.set('trust proxy', 1);
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const isProduction = process.env.NODE_ENV === 'production' || process.env.RENDER;
app.use(session({
  secret: process.env.SESSION_SECRET || 'sarah-mam-secret',
  resave: false,
  saveUninitialized: false,
  proxy: true,
  cookie: {
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    secure: !!isProduction,
    sameSite: isProduction ? 'none' : 'lax'
  }
}));

const CREDIT_UNITS = 100;
const MODELS = new Set(['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2']);

function modelOf(value) {
  return MODELS.has(value) ? value : 'claude-sonnet-5-6';
}

function dbError(error) {
  const message = error?.message || 'Database error';
  if (/permission denied/i.test(message)) {
    return message + ' — run Study/schema.sql in the Supabase SQL editor, then redeploy.';
  }
  return message;
}

async function charge(req, usage) {
  const used = Math.max(1, Math.ceil(((usage?.input_tokens || 0) + (usage?.output_tokens || 0)) / 500));
  const next = Math.min(CREDIT_UNITS, (req.session.user.credit_used || 0) + used);
  await supabaseAdmin.from('profiles').update({ credit_used: next }).eq('id', req.session.user.id);
  req.session.user.credit_used = next;
  return Math.min(100, Math.round((next / CREDIT_UNITS) * 100));
}

function requireUser(req, res) {
  if (!req.session.user) {
    res.status(401).json({ error: 'Please login' });
    return null;
  }
  if ((req.session.user.credit_used || 0) >= CREDIT_UNITS) {
    res.status(403).json({ error: 'Credit limit reached' });
    return null;
  }
  return req.session.user;
}

async function askClaude(model, system, messages, maxTokens) {
  const response = await anthropic.messages.create({
    model,
    max_tokens: maxTokens,
    system,
    messages
  });
  const reply = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return { reply, usage: response.usage };
}

async function brainContext(userId) {
  const { data, error } = await supabaseAdmin
    .from('brain_files')
    .select('filename, extracted_text')
    .eq('user_id', userId)
    .not('extracted_text', 'is', null)
    .order('created_at', { ascending: false })
    .limit(8);
  if (error) return { text: '', warning: dbError(error) };
  const text = (data || [])
    .map((f) => `--- File: ${f.filename} ---\n${(f.extracted_text || '').slice(0, 3500)}`)
    .join('\n\n');
  return { text, warning: '' };
}

async function saveExchange(userId, chatId, title, userText, reply) {
  let id = chatId;
  let warning = '';
  if (!id) {
    const { data, error } = await supabaseAdmin.from('chats').insert({ user_id: userId, title: title.slice(0, 80) }).select().single();
    if (error) return { id: null, warning: dbError(error) };
    id = data?.id;
  } else {
    const { error } = await supabaseAdmin.from('chats').update({ updated_at: new Date().toISOString(), title }).eq('id', id).eq('user_id', userId);
    if (error) warning = dbError(error);
  }
  if (id) {
    const { error } = await supabaseAdmin.from('messages').insert([
      { chat_id: id, user_id: userId, role: 'user', content: userText },
      { chat_id: id, user_id: userId, role: 'assistant', content: reply }
    ]);
    if (error) warning = dbError(error);
  }
  return { id, warning };
}

function stripXml(xml) {
  return [...xml.matchAll(/<a:t[^>]*>([^<]*)<\/a:t>/g)].map((m) => m[1]).join(' ');
}

async function textFromBuffer(name, mime, buffer) {
  const lower = name.toLowerCase();
  if (mime === 'application/pdf' || lower.endsWith('.pdf')) {
    const parsed = await pdfParse(buffer);
    return { fileType: 'pdf', text: (parsed.text || '').slice(0, 30000) };
  }
  if (mime.startsWith('text/') || /\.(txt|md|csv)$/i.test(lower)) {
    return { fileType: lower.endsWith('.csv') ? 'csv' : 'text', text: buffer.toString('utf8').slice(0, 30000) };
  }
  if (lower.endsWith('.docx') || mime.includes('wordprocessingml')) {
    const result = await mammoth.extractRawText({ buffer });
    return { fileType: 'docx', text: (result.value || '').slice(0, 30000) };
  }
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || mime.includes('spreadsheet')) {
    const book = XLSX.read(buffer, { type: 'buffer' });
    const text = book.SheetNames.slice(0, 4)
      .map((sheet) => `# ${sheet}\n` + XLSX.utils.sheet_to_csv(book.Sheets[sheet]).slice(0, 7000))
      .join('\n');
    return { fileType: 'xlsx', text: text.slice(0, 30000) };
  }
  if (lower.endsWith('.pptx') || mime.includes('presentationml')) {
    const zip = await JSZip.loadAsync(buffer);
    const slides = Object.keys(zip.files).filter((n) => /ppt\/slides\/slide\d+\.xml$/.test(n)).sort();
    const parts = [];
    for (const slide of slides.slice(0, 40)) parts.push(stripXml(await zip.files[slide].async('string')));
    return { fileType: 'pptx', text: parts.join('\n').slice(0, 30000) };
  }
  return null;
}

async function readImage(file, model) {
  const media = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.mimetype) ? file.mimetype : 'image/png';
  const result = await askClaude(model, 'You extract study material.', [{
    role: 'user',
    content: [
      { type: 'image', source: { type: 'base64', media_type: media, data: file.buffer.toString('base64') } },
      { type: 'text', text: 'Read this study image. Extract visible text, handwriting, labels, and formulas in plain text. If it is a diagram, describe what a student needs to remember. Do not invent text that is not visible.' }
    ]
  }], 1800);
  return result;
}

async function storeBrain(userId, filename, mimetype, size, fileType, text) {
  const { error } = await supabaseAdmin.from('brain_files').insert({
    user_id: userId,
    filename,
    mimetype,
    size,
    extracted_text: text || '',
    file_type: fileType
  });
  if (error) throw new Error(dbError(error));
}

async function ingest(userId, file, model) {
  const name = file.originalname || 'file';
  const lower = name.toLowerCase();
  if (file.mimetype.startsWith('video/') || file.mimetype.startsWith('audio/') || /\.(mp4|mp3|wav|m4a|webm)$/i.test(lower)) {
    throw new Error('Audio and video need a transcription service, which is not connected. Upload notes, a PDF, or a photo of the board instead.');
  }
  if (lower.endsWith('.zip') || file.mimetype.includes('zip')) {
    const zip = await JSZip.loadAsync(file.buffer);
    const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir).slice(0, 12);
    if (!names.length) throw new Error('Zip is empty');
    const saved = [];
    for (const entry of names) {
      const buffer = await zip.files[entry].async('nodebuffer');
      if (buffer.length > 8 * 1024 * 1024) continue;
      const inner = { originalname: path.basename(entry), mimetype: '', buffer, size: buffer.length };
      const one = await ingest(userId, inner, model);
      saved.push(one);
    }
    return { name, type: 'zip', size: (file.size / (1024 * 1024)).toFixed(1) + ' MB', inside: saved.length };
  }
  if (file.mimetype.startsWith('image/')) {
    const result = await readImage(file, model);
    await storeBrain(userId, name, file.mimetype, file.size, 'image', result.reply);
    return { name, type: 'image', size: (file.size / (1024 * 1024)).toFixed(1) + ' MB', usage: result.usage };
  }
  const extracted = await textFromBuffer(name, file.mimetype, file.buffer);
  if (!extracted) throw new Error('Cannot read ' + name + '. Use PDF, image, DOCX, PPTX, XLSX, TXT, CSV, or ZIP.');
  if (!extracted.text.trim()) throw new Error(name + ' had no readable text.');
  await storeBrain(userId, name, file.mimetype, file.size, extracted.fileType, extracted.text);
  return { name, type: extracted.fileType, size: (file.size / (1024 * 1024)).toFixed(1) + ' MB' };
}

app.post('/api/signup', async (req, res) => {
  try {
    const { email, password, fullName } = req.body;
    const { data, error } = await supabase.auth.signUp({ email, password, options: { data: { full_name: fullName } } });
    if (error) return res.status(400).json({ error: error.message });
    if (data.user) {
      await supabaseAdmin.from('profiles').upsert({
        id: data.user.id, email: data.user.email, full_name: fullName, status: 'approved', role: 'user', credit_used: 0
      });
      req.session.user = { id: data.user.id, email: data.user.email, fullName, credit_used: 0 };
    }
    res.json({ success: true, user: req.session.user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) return res.status(400).json({ error: error.message });
    const { data: profile } = await supabaseAdmin.from('profiles').select('full_name, credit_used').eq('id', data.user.id).single();
    req.session.user = {
      id: data.user.id,
      email: data.user.email,
      fullName: profile?.full_name || '',
      credit_used: profile?.credit_used || 0
    };
    res.json({ success: true, user: req.session.user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/logout', (req, res) => {
  req.session.destroy(() => res.json({ success: true }));
});

app.get('/api/me', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  const { data: profile } = await supabaseAdmin.from('profiles').select('credit_used, full_name').eq('id', req.session.user.id).single();
  const credit_used = profile?.credit_used || 0;
  req.session.user.credit_used = credit_used;
  req.session.user.fullName = profile?.full_name || req.session.user.fullName;
  res.json({
    user: { ...req.session.user, credit_percent: Math.min(100, Math.round((credit_used / CREDIT_UNITS) * 100)) }
  });
});

app.post('/api/upload', (req, res) => {
  upload.fields([{ name: 'file', maxCount: 1 }, { name: 'files', maxCount: 15 }])(req, res, async (err) => {
    try {
      if (err) return res.status(400).json({ error: err.message });
      const user = requireUser(req, res);
      if (!user) return;
      const files = [...(req.files?.file || []), ...(req.files?.files || [])];
      if (!files.length) return res.status(400).json({ error: 'No file uploaded' });
      const model = modelOf(req.body.model);
      const saved = [];
      let usage = null;
      for (const file of files) {
        const extOk = /\.(pdf|png|jpe?g|webp|gif|txt|md|csv|docx|xlsx|xls|pptx|zip)$/i.test(file.originalname || '');
        if (!ALLOWED.has(file.mimetype) && !extOk && !file.mimetype.startsWith('image/')) {
          return res.status(400).json({ error: 'Unsupported file: ' + file.originalname });
        }
        const item = await ingest(user.id, file, model);
        if (item.usage) usage = item.usage;
        saved.push({ name: item.name, type: item.type, size: item.size });
      }
      const credit_percent = usage ? await charge(req, usage) : undefined;
      res.json({ success: true, files: saved, file: saved[0], credit_percent });
    } catch (error) {
      console.error('Upload error:', error);
      res.status(500).json({ error: error.message || 'Upload failed' });
    }
  });
});

app.post('/api/import-url', async (req, res) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;
    let url;
    try { url = new URL(String(req.body.url || '')); } catch { return res.status(400).json({ error: 'Enter a full http or https link.' }); }
    if (!['http:', 'https:'].includes(url.protocol)) return res.status(400).json({ error: 'Only http and https links.' });
    if (/^(localhost|127\.|10\.|192\.168\.|169\.254\.|0\.0\.0\.0)/.test(url.hostname) || url.hostname.endsWith('.local')) {
      return res.status(400).json({ error: 'That address is not allowed.' });
    }
    const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'SarahMamStudyBot' } });
    if (!response.ok) return res.status(400).json({ error: 'Page returned ' + response.status });
    const raw = await response.text();
    const text = raw.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 20000);
    if (text.length < 40) return res.status(400).json({ error: 'That page had almost no readable text.' });
    await storeBrain(user.id, url.hostname + url.pathname.slice(0, 80), 'text/html', text.length, 'url', text);
    res.json({ success: true, file: { name: url.hostname, type: 'url' } });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Could not import that link' });
  }
});

app.get('/api/brain', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  const { data, error } = await supabaseAdmin.from('brain_files').select('id, filename, file_type, size, created_at').eq('user_id', req.session.user.id).order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ files: data || [] });
});

app.delete('/api/brain/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  const { error } = await supabaseAdmin.from('brain_files').delete().eq('id', req.params.id).eq('user_id', req.session.user.id);
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ success: true });
});

app.get('/api/chats', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  const { data, error } = await supabaseAdmin.from('chats').select('id, title, updated_at').eq('user_id', req.session.user.id).order('updated_at', { ascending: false });
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ chats: data || [] });
});

app.get('/api/chats/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  const { data: chat, error } = await supabaseAdmin.from('chats').select('*').eq('id', req.params.id).eq('user_id', req.session.user.id).single();
  if (error || !chat) return res.status(404).json({ error: 'Chat not found' });
  const { data: msgs, error: msgError } = await supabaseAdmin.from('messages').select('role, content').eq('chat_id', req.params.id).order('created_at');
  if (msgError) return res.status(500).json({ error: dbError(msgError) });
  res.json({ chat, messages: msgs || [] });
});

const TOOLS = {
  notes: 'Turn the student materials into clean study notes with headings, key definitions, and a short recap.',
  quiz: 'Write 8 exam-style questions from the materials. After the questions, add an Answer key. Mark the source file when you use one.',
  flashcards: 'Write 12 flashcards as "Q:" and "A:" pairs from the materials. Keep answers short.',
  plan: 'Make a 7-day study plan from the materials. Each day needs a task, a time estimate, and what to revise.',
  revise: 'Make a revision sheet: must-remember points, likely mistakes, and a 10-minute drill.',
  math: 'Solve the student problem step by step. Show the working. If the problem is in the notes, use that.'
};

app.post('/api/study', async (req, res) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;
    const mode = TOOLS[req.body.mode] ? req.body.mode : '';
    if (!mode) return res.status(400).json({ error: 'Unknown study tool' });
    const topic = String(req.body.topic || '').slice(0, 2000);
    const brain = await brainContext(user.id);
    const label = { notes: 'Notes', quiz: 'Quiz', flashcards: 'Flashcards', plan: 'Study plan', revise: 'Revision', math: 'Math' }[mode];
    const userText = topic ? `${label}: ${topic}` : `${label} from my Brain`;
    const system = `You are Sarah Mam, a study tutor.\n${TOOLS[mode]}\n\n${brain.text ? 'Student Brain:\n' + brain.text : 'No files in the Brain yet. Say that clearly, then help with the topic if one was given.'}\nWhen you use a file, mention its name.`;
    const result = await askClaude(modelOf(req.body.model), system, [{ role: 'user', content: userText }], 2500);
    const saved = await saveExchange(user.id, req.body.chatId || null, userText, userText, result.reply);
    const credit_percent = await charge(req, result.usage);
    res.json({ reply: result.reply, chatId: saved.id, historyError: saved.warning || brain.warning || '', credit_percent });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Something went wrong' });
  }
});

app.post('/api/chat', async (req, res) => {
  try {
    const user = requireUser(req, res);
    if (!user) return;
    const message = String(req.body.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Message required' });
    const brain = req.body.useBrain === false ? { text: '', warning: '' } : await brainContext(user.id);
    let previous = [];
    if (req.body.chatId) {
      const { data } = await supabaseAdmin.from('messages').select('role, content').eq('chat_id', req.body.chatId).order('created_at');
      previous = (data || []).slice(-12).map((m) => ({ role: m.role, content: m.content }));
    }
    const system = `You are Sarah Mam, a personal study tutor. Be clear and structured. Use Hinglish when the user does.\n${brain.text ? 'Prefer the student Brain and name the file you use:\n\n' + brain.text : 'No study files uploaded yet.'}`;
    const result = await askClaude(modelOf(req.body.model), system, [...previous, { role: 'user', content: message }], 2500);
    const saved = await saveExchange(user.id, req.body.chatId || null, message, message, result.reply);
    const credit_percent = await charge(req, result.usage);
    res.json({
      reply: result.reply,
      chatId: saved.id,
      historyError: saved.warning || brain.warning || '',
      credit_percent
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Something went wrong' });
  }
});

app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/signup', (req, res) => res.sendFile(path.join(__dirname, 'public', 'signup.html')));
app.get('/chat', (req, res) => res.sendFile(path.join(__dirname, 'public', 'chat.html')));

app.listen(PORT, () => {
  console.log(`Sarah Mam running at http://localhost:${PORT}`);
});
