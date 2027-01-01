require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const session = require('express-session');
const crypto = require('crypto');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const mammoth = require('mammoth');
const JSZip = require('jszip');
const XLSX = require('xlsx');
const { createClient } = require('@supabase/supabase-js');
const Anthropic = require('@anthropic-ai/sdk');
const persona = require('./persona');

const app = express();
app.set('trust proxy', 1);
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
    maxAge: 30 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    secure: 'auto',
    sameSite: 'lax'
  }
}));

const TOKEN_SECRET = process.env.SESSION_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'sarah-mam-secret';

function sealUser(user) {
  const body = Buffer.from(JSON.stringify({
    id: user.id,
    email: user.email || '',
    fullName: user.fullName || '',
    iat: Date.now(),
    exp: Date.now() + 30 * 24 * 60 * 60 * 1000
  })).toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  return body + '.' + sig;
}

function openUser(token) {
  if (!token || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!data.id || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return '';
}

function userFromRequest(req) {
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    const fromHeader = openUser(header.slice(7).trim());
    if (fromHeader) return fromHeader;
  }
  return openUser(readCookie(req, 'sarah'));
}

function setUserCookie(req, res, user) {
  res.cookie('sarah', sealUser(user), {
    httpOnly: true,
    secure: req.secure === true,
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000,
    path: '/'
  });
}

app.use(async (req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html') || req.path.endsWith('.js')) res.set('Cache-Control', 'no-store');
  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ') && !openUser(header.slice(7).trim())) req.badToken = true;
  if (!req.badToken && !req.session.user) {
    const saved = userFromRequest(req);
    if (saved) {
      if (!saved.iat) req.badToken = true;
      else {
        const cut = await revokedBefore(saved.id);
        if (Number(saved.iat) < cut) req.badToken = true;
        else req.session.user = { id: saved.id, email: saved.email, fullName: saved.fullName, credit_used: 0, iat: saved.iat };
      }
    }
  }
  next();
});

const hits = new Map();
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.method === 'GET') return next();
  const key = String((req.session && req.session.user && req.session.user.id) || req.ip || 'guest') + req.path;
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((time) => now - time < 60000);
  if (recent.length >= 30) return res.status(429).json({ error: 'Too many requests. Wait a minute.' });
  recent.push(now);
  hits.set(key, recent);
  next();
});

const CREDIT_UNITS = 100;
const MODELS = new Set(['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-fable-5-2']);

function modelOf(value) {
  return MODELS.has(value) ? value : 'claude-sonnet-5-6';
}

function rejectModel(req, res) {
  if (req.body && req.body.model && !MODELS.has(req.body.model)) {
    res.status(400).json({ error: 'Unknown model' });
    return true;
  }
  return false;
}

function creditCap(user) {
  return String(user && user.email || '').endsWith('@guest.sarah.local') ? 8 : CREDIT_UNITS;
}

function publicError(error, fallback) {
  const message = (error && error.message) || '';
  if (/anthropic|claude|openai|gemini|api key|model:/i.test(message)) return fallback;
  return message || fallback;
}

function dbError(error) {
  const message = error?.message || 'Database error';
  console.error(message);
  if (/schema cache|column .* does not exist/i.test(message)) return 'That could not be saved.';
  if (/permission denied/i.test(message)) {
    return message + ' — run Study/schema.sql in the Supabase SQL editor, then redeploy.';
  }
  return message;
}

async function loadCredit(userId) {
  const { data, error } = await supabaseAdmin.from('study_records').select('id, payload').eq('user_id', userId).eq('kind', 'credit').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) return { used: 0, id: null, warning: dbError(error) };
  return { used: Number(data?.payload?.used) || 0, id: data?.id || null, warning: '' };
}

async function saveCredit(userId, used, id) {
  const payload = { used };
  if (id) {
    const { error } = await supabaseAdmin.from('study_records').update({ payload, title: 'usage' }).eq('id', id).eq('user_id', userId);
    return error ? dbError(error) : '';
  }
  const { error } = await supabaseAdmin.from('study_records').insert({ user_id: userId, kind: 'credit', title: 'usage', payload });
  return error ? dbError(error) : '';
}

async function charge(req, usage) {
  const cap = creditCap(req.session.user);
  const add = Math.max(1, Math.ceil(((usage?.input_tokens || 0) + (usage?.output_tokens || 0)) / 500));
  const current = await loadCredit(req.session.user.id);
  const next = Math.min(cap, current.used + add);
  await saveCredit(req.session.user.id, next, current.id);
  req.session.user.credit_used = next;
  return Math.min(100, Math.round((next / cap) * 100));
}

const revokeCache = new Map();
async function revokedBefore(userId) {
  const hit = revokeCache.get(userId);
  if (hit && Date.now() - hit.at < 3000) return hit.value;
  const { data, error } = await supabaseAdmin.from('study_records').select('payload').eq('user_id', userId).eq('kind', 'session').order('created_at', { ascending: false }).limit(1).maybeSingle();
  const value = error ? 0 : (Number(data?.payload?.revoked_before) || 0);
  revokeCache.set(userId, { at: Date.now(), value });
  return value;
}

async function revokeUser(userId) {
  if (!userId) return;
  const now = Date.now();
  revokeCache.set(userId, { at: now, value: now });
  const { data } = await supabaseAdmin.from('study_records').select('id').eq('user_id', userId).eq('kind', 'session').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (data && data.id) {
    await supabaseAdmin.from('study_records').update({ payload: { revoked_before: now }, title: 'session' }).eq('id', data.id).eq('user_id', userId);
  } else {
    await supabaseAdmin.from('study_records').insert({ user_id: userId, kind: 'session', title: 'session', payload: { revoked_before: now } });
  }
}

function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || String(req.ip || 'unknown');
}

const guestHits = new Map();
function allowGuest(req) {
  const ip = clientIp(req);
  const now = Date.now();
  const recent = (guestHits.get(ip) || []).filter((time) => now - time < 24 * 60 * 60 * 1000);
  if (recent.length >= 1) return false;
  recent.push(now);
  guestHits.set(ip, recent);
  return true;
}

async function ensureGuest(req, res) {
  if (req.session.user) return req.session.user;
  if (req.badToken) {
    const err = new Error('bad');
    err.status = 401;
    throw err;
  }
  if (!allowGuest(req)) {
    const err = new Error('rate');
    err.status = 429;
    throw err;
  }
  const email = 'guest-' + crypto.randomBytes(6).toString('hex') + '@guest.sarah.local';
  const password = crypto.randomBytes(18).toString('base64url');
  const { data, error } = await supabaseAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { full_name: 'Guest' }
  });
  if (error || !data.user) throw new Error('Could not start a guest session');
  await supabaseAdmin.from('profiles').upsert({
    id: data.user.id, email, full_name: 'Guest', status: 'approved', role: 'user'
  });
  req.session.user = { id: data.user.id, email, fullName: 'Guest', credit_used: 0 };
  setUserCookie(req, res, req.session.user);
  return req.session.user;
}

async function requireUser(req, res) {
  if (req.badToken) {
    res.status(401).json({ error: 'Please login' });
    return null;
  }
  if (!req.session.user) {
    res.status(401).json({ error: 'Please login' });
    return null;
  }
  const cap = creditCap(req.session.user);
  const { used } = await loadCredit(req.session.user.id);
  req.session.user.credit_used = used;
  if (used >= cap) {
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

async function brainContext(userId, query) {
  const words = String(query || '').toLowerCase().split(/[^a-z0-9\u0900-\u097f]+/).filter((w) => w.length > 3).slice(0, 8);
  if (words.length) {
    const { data, error } = await supabaseAdmin.from('brain_chunks').select('filename, content').eq('user_id', userId).order('created_at', { ascending: false }).limit(80);
    if (!error && data && data.length) {
      const ranked = data.map((chunk) => ({
        ...chunk,
        score: words.reduce((sum, word) => sum + (String(chunk.content || '').toLowerCase().includes(word) ? 1 : 0), 0)
      })).filter((chunk) => chunk.score > 0).sort((a, b) => b.score - a.score).slice(0, 6);
      if (ranked.length) {
        return { text: ranked.map((chunk) => '--- ' + chunk.filename + ' ---\n' + chunk.content).join('\n\n'), warning: '' };
      }
    }
  }
  const { data, error } = await supabaseAdmin
    .from('brain_files')
    .select('filename, extracted_text')
    .eq('user_id', userId)
    .not('extracted_text', 'is', null)
    .order('created_at', { ascending: false })
    .limit(6);
  if (error) return { text: '', warning: dbError(error) };
  const text = (data || []).map((f) => '--- File: ' + f.filename + ' ---\n' + (f.extracted_text || '').slice(0, 1800)).join('\n\n');
  return { text, warning: '' };
}

function splitChunks(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const chunks = [];
  for (let i = 0; i < clean.length && chunks.length < 24; i += 1100) chunks.push(clean.slice(i, i + 1200));
  return chunks.filter(Boolean);
}

async function saveMessages(userId, chatId, userText, reply) {
  const { error } = await supabaseAdmin.from('messages').insert([
    { chat_id: chatId, user_id: userId, role: 'user', content: userText },
    { chat_id: chatId, user_id: userId, role: 'assistant', content: reply }
  ]);
  if (!error) return '';
  console.error('messages insert', error.message);
  const backup = await supabaseAdmin.from('study_records').insert([
    { user_id: userId, kind: 'message', title: chatId, payload: { role: 'user', content: userText } },
    { user_id: userId, kind: 'message', title: chatId, payload: { role: 'assistant', content: reply } }
  ]);
  if (backup.error) {
    console.error('message backup', backup.error.message);
    return 'Chat save nahi ho payi.';
  }
  return '';
}

async function loadMessages(userId, chatId) {
  const primary = await supabaseAdmin.from('messages').select('role, content').eq('chat_id', chatId).order('created_at');
  if (!primary.error) return { messages: primary.data || [], warning: '' };
  console.error('messages read', primary.error.message);
  const backup = await supabaseAdmin.from('study_records').select('payload, created_at').eq('user_id', userId).eq('kind', 'message').eq('title', chatId).order('created_at');
  if (backup.error) return { messages: [], warning: 'Chat save nahi ho payi.' };
  return { messages: (backup.data || []).map((row) => ({ role: row.payload && row.payload.role, content: row.payload && row.payload.content })).filter((row) => row.role && row.content), warning: '' };
}

async function saveExchange(userId, chatId, title, userText, reply) {
  let id = chatId || null;
  if (id) {
    const { data, error } = await supabaseAdmin.from('chats').select('id').eq('id', id).eq('user_id', userId).maybeSingle();
    if (error || !data) return { id: null, missing: true, warning: '' };
    await supabaseAdmin.from('chats').update({ updated_at: new Date().toISOString() }).eq('id', id).eq('user_id', userId);
  } else {
    const { data, error } = await supabaseAdmin.from('chats').insert({ user_id: userId, title: String(title || 'Chat').slice(0, 80) }).select().single();
    if (error || !data) {
      console.error('chat insert', error && error.message);
      return { id: null, warning: 'Chat save nahi ho payi.' };
    }
    id = data.id;
  }
  const warning = await saveMessages(userId, id, userText, reply);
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
  const { data, error } = await supabaseAdmin.from('brain_files').insert({
    user_id: userId,
    filename,
    mimetype,
    size,
    extracted_text: text || '',
    file_type: fileType
  }).select('id').single();
  if (error) throw new Error(dbError(error));
  const chunks = splitChunks(text).map((content, chunk_index) => ({ user_id: userId, file_id: data.id, filename, chunk_index, content }));
  if (chunks.length) await supabaseAdmin.from('brain_chunks').insert(chunks);
  return data.id;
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
    const email = String(req.body.email || '').trim();
    const password = String(req.body.password || '');
    const fullName = String(req.body.fullName || '').trim();
    if (!email || !password) return res.status(400).json({ error: 'Email aur password daalo.' });
    if (password.length < 6) return res.status(400).json({ error: 'Password kam se kam 6 letters ka hona chahiye.' });
    const { data, error } = await supabase.auth.signUp({ email, password, options: { data: { full_name: fullName } } });
    if (error) return res.status(400).json({ error: error.message });
    if (data.user) {
      await supabaseAdmin.from('profiles').upsert({
        id: data.user.id, email: data.user.email, full_name: fullName, status: 'approved', role: 'user'
      });
      req.session.user = { id: data.user.id, email: data.user.email, fullName, credit_used: 0 };
      setUserCookie(req, res, req.session.user);
    }
    res.json({ success: true, user: req.session.user, token: req.session.user ? sealUser(req.session.user) : '' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const loginFails = new Map();
function loginBlocked(key) {
  const row = loginFails.get(key);
  if (!row) return false;
  if (Date.now() - row.start > 15 * 60 * 1000) { loginFails.delete(key); return false; }
  return row.count >= 5;
}
function loginFail(key) {
  const row = loginFails.get(key);
  if (!row || Date.now() - row.start > 15 * 60 * 1000) {
    loginFails.set(key, { count: 1, start: Date.now() });
    return;
  }
  row.count += 1;
}

app.post('/api/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim();
    const password = String(req.body.password || '');
    if (!email || !password) return res.status(400).json({ error: 'Email aur password daalo.' });
    const key = clientIp(req) + '|' + email.toLowerCase();
    if (loginBlocked(key)) return res.status(429).json({ error: 'Too many tries. Wait 15 minutes.' });
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) {
      loginFail(key);
      return res.status(401).json({ error: 'Invalid login credentials' });
    }
    loginFails.delete(key);
    const { data: profile } = await supabaseAdmin.from('profiles').select('full_name').eq('id', data.user.id).single();
    const credit = await loadCredit(data.user.id);
    req.session.user = {
      id: data.user.id,
      email: data.user.email,
      fullName: profile?.full_name || '',
      credit_used: credit.used
    };
    setUserCookie(req, res, req.session.user);
    res.json({ success: true, user: req.session.user, token: sealUser(req.session.user) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/logout', async (req, res) => {
  const saved = (!req.badToken && (req.session.user || userFromRequest(req))) || null;
  if (saved && saved.id) await revokeUser(saved.id);
  res.clearCookie('sarah', { path: '/' });
  res.clearCookie('sarah', { path: '/', secure: true, sameSite: 'lax' });
  if (req.session) req.session.destroy(() => res.json({ success: true }));
  else res.json({ success: true });
});

app.post('/api/guest', async (req, res) => {
  try {
    if (readCookie(req, 'sarah-gate') !== '1') return res.status(403).json({ error: 'Open the login page first.' });
    if (req.badToken) req.session.user = null;
    req.badToken = false;
    if (!req.session.user) await ensureGuest(req, res);
    const credit = await loadCredit(req.session.user.id);
    req.session.user.credit_used = credit.used;
    res.json({ success: true, user: req.session.user, token: sealUser(req.session.user) });
  } catch (err) {
    if (err.status === 429) return res.status(429).json({ error: 'Too many new sessions. Try again later.' });
    res.status(500).json({ error: 'Could not start a session' });
  }
});

app.get('/api/me', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { data: profile } = await supabaseAdmin.from('profiles').select('full_name').eq('id', req.session.user.id).single();
  const credit = await loadCredit(req.session.user.id);
  const credit_used = credit.used;
  req.session.user.credit_used = credit_used;
  req.session.user.fullName = profile?.full_name || req.session.user.fullName;
  setUserCookie(req, res, req.session.user);
  res.json({
    user: { ...req.session.user, credit_percent: Math.min(100, Math.round((credit_used / creditCap(req.session.user)) * 100)) },
    token: sealUser(req.session.user)
  });
});

app.post('/api/upload', (req, res) => {
  upload.fields([{ name: 'file', maxCount: 1 }, { name: 'files', maxCount: 15 }])(req, res, async (err) => {
    try {
      if (err) return res.status(400).json({ error: err.message });
      const user = await requireUser(req, res);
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
        const { data: dup } = await supabaseAdmin.from('brain_files').select('id').eq('user_id', user.id).eq('filename', file.originalname).eq('size', file.size).limit(1);
        if (dup && dup.length) {
          saved.push({ name: file.originalname, type: 'duplicate', size: 'already saved' });
          continue;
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
    const user = await requireUser(req, res);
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
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { data, error } = await supabaseAdmin.from('brain_files').select('id, filename, file_type, size, created_at').eq('user_id', req.session.user.id).order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ files: data || [] });
});

app.delete('/api/brain/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { error } = await supabaseAdmin.from('brain_files').delete().eq('id', req.params.id).eq('user_id', req.session.user.id);
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ success: true });
});

app.get('/api/chats', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { data, error } = await supabaseAdmin.from('chats').select('id, title, updated_at').eq('user_id', req.session.user.id).order('updated_at', { ascending: false });
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ chats: data || [] });
});

app.get('/api/chats/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { data: chat, error } = await supabaseAdmin.from('chats').select('*').eq('id', req.params.id).eq('user_id', req.session.user.id).single();
  if (error || !chat) return res.status(404).json({ error: 'Chat not found' });
  const loaded = await loadMessages(req.session.user.id, req.params.id);
  if (loaded.warning) return res.status(500).json({ error: loaded.warning });
  res.json({ chat, messages: loaded.messages });
});

function replyLanguage(body, message) {
  const selected = body && body.language;
  if (selected && selected !== 'hinglish') return selected;
  const text = String(message || '');
  if (/[\u0900-\u097F]/.test(text)) return 'hi';
  if (/[\u0B00-\u0B7F]/.test(text)) return 'odia';
  if (/\b(hai|hain|kya|nahi|nahin|mujhe|tumhe|aap|karo|kaise|kyun|mera|meri|bhai|sawaal|padhai|chahiye|batao|samjha|nahi)\b/i.test(text)) return 'hinglish';
  if (/[A-Za-z]/.test(text)) return 'en';
  return 'hinglish';
}

function tutorRules(body, message) {
  const lang = {
    en: 'Reply in English.',
    hi: 'Reply in Hindi using Devanagari.',
    odia: 'Reply in Odia.',
    hinglish: 'Reply in Hinglish using only Roman letters. Do not mix in Devanagari characters.'
  }[replyLanguage(body, message)] || 'Reply in the same language the student used.';
  const length = { short: 'Keep it short.', detail: 'Explain with the useful detail, not filler.', exam: 'Write a marks-oriented exam answer.', line: 'Answer in one sentence.' }[body.length] || '';
  const level = body.level === 'beginner' ? 'Start from the basics.' : body.level === 'advanced' ? 'Go beyond a summary and explain the hard parts.' : '';
  const style = { friendly: 'Tone: warm.', strict: 'Tone: strict examiner.', socratic: 'Ask one guiding question, then explain.', step: 'Use numbered steps when a method is needed.', motivate: 'Be encouraging and concrete.' }[body.style] || '';
  const today = new Date().toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  return [
    'Today is ' + today + ' in Asia/Kolkata. Use this when the student asks the date.',
    lang,
    length,
    level,
    style,
    'If the student asks for a specific length, number of questions, or format, follow that instead of the style setting.',
    'Use markdown for code, tables, and lists when it helps.',
    'Do not add a disclaimer about school knowledge or missing files unless the student asks where the answer came from.'
  ].filter(Boolean).join(' ');
}

function bodyTokens(length) {
  if (length === 'line') return 220;
  if (length === 'short') return 700;
  if (length === 'exam' || length === 'detail') return 2500;
  return 1600;
}

const TOOLS = {
  notes: 'Make clear study notes with headings, definitions, and a recap.',
  'short-notes': 'Make very short revision notes, only the points worth memorising.',
  'exam-notes': 'Make exam-oriented notes: definitions, scoring points, and one sample line.',
  'formula-sheet': 'Extract formulas and what each symbol means. If a formula is not in the materials, say so.',
  definitions: 'List important definitions from the materials.',
  'important-points': 'List the points most likely to be asked.',
  'mind-map': 'Write a text mind map using indentation. Do not claim it is a picture.',
  compare: 'Make a markdown comparison table of the concepts in the topic.',
  flashcards: 'Write 12 flashcards as Q: and A: pairs.',
  plan: 'Make a 7-day study plan with a task, minutes, and what to revise each day.',
  'plan-30': 'Make a 30-day study plan grouped by week.',
  revise: 'Make a revision sheet: must-remember points, likely mistakes, and a 10-minute drill.',
  math: 'Solve the problem step by step. Show the working.',
  physics: 'Solve the physics numerical with formula, substitution, units, and final answer.',
  chemistry: 'Balance or explain the chemical equation and name the reaction type.',
  grammar: 'Correct the grammar and list each change.',
  essay: 'Write an exam essay with introduction, body points, and conclusion.',
  letter: 'Write a formal letter for the topic.',
  translate: 'Translate the text. If no target language is given, translate between English and Hindi.',
  vocab: 'Give the meaning, two synonyms, two antonyms, and one example sentence.',
  comprehension: 'Write a short passage on the topic and 5 questions with answers.',
  pyq: 'Write 6 previous-year style questions and a model answer for the first one.',
  mock: 'Write a short mock: 5 MCQs and 2 short answers, then an answer key with reasons.',
  'answer-check': 'Mark the student answer out of 10. Say what is correct, missing, and how to improve it.',
  homework: 'Explain how to do the homework. Teach the method instead of only dumping a finished essay.',
  cite: 'Write a simple reference for the topic and name the citation style.',
  career: 'Give a practical next-6-months path for this goal.',
  weakness: 'From the materials, list likely weak spots and a fix for each.',
  checklist: 'Write an exam-day checklist for this subject.'
};

app.post('/api/study', async (req, res) => {
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (rejectModel(req, res)) return;
    const custom = req.body.mode === 'run' ? String(req.body.instruction || '').replace(/\s+/g, ' ').slice(0, 800) : '';
    const mode = TOOLS[req.body.mode] ? req.body.mode : (custom ? 'run' : '');
    if (!mode) return res.status(400).json({ error: 'Unknown study tool' });
    const topic = String(req.body.topic || '').slice(0, 4000);
    const brainOnly = req.body.knowledge === 'brain';
    const brain = req.body.knowledge === 'off' ? { text: '', warning: '' } : await brainContext(user.id, topic);
    const guide = mode === 'run' ? custom : TOOLS[mode];
    const userText = topic ? mode + ': ' + topic : mode + ' from my Brain';
    const system = [
      persona(),
      tutorRules(req.body, userText),
      guide,
      'Do not invent files, page numbers, marks, or ranks. If the Brain does not contain a fact, say so.',
      brain.text ? 'Student Brain:\n' + brain.text : 'No files are in the Brain.',
      brainOnly ? 'Use only the Brain. If it does not contain the answer, say that. Do not invent the missing facts.' : 'Prefer the Brain and name the file. You may add standard school knowledge when the Brain is silent, and say when you do that.',
      await webBlock(req.body, topic)
    ].filter(Boolean).join('\n\n');
    const result = await askClaude(modelOf(req.body.model), system, [{ role: 'user', content: userText }], bodyTokens(req.body.length));
    const saved = await saveExchange(user.id, req.body.chatId || null, userText, userText, result.reply);
    const credit_percent = await charge(req, result.usage);
    res.json({ reply: result.reply, chatId: saved.id, historyError: saved.warning || brain.warning || '', credit_percent });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: publicError(err, 'Something went wrong') });
  }
});

app.post('/api/quiz', async (req, res) => {
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    if (rejectModel(req, res)) return;
    const topic = String(req.body.topic || 'my uploaded notes').slice(0, 500);
    const count = Math.min(10, Math.max(3, Number(req.body.count) || 5));
    const brain = await brainContext(user.id, topic);
    const system = 'Return only JSON: {"questions":[{"q":"","options":["","","",""],"answer":0,"why":""}]}. Exactly ' + count + ' MCQs. answer is the index 0-3.\n\n' + persona() + '\n\n' + (brain.text || 'No Brain files.');
    const result = await askClaude(modelOf(req.body.model), system, [{ role: 'user', content: topic }], 2200);
    let quiz = null;
    try {
      const raw = result.reply.slice(result.reply.indexOf('{'), result.reply.lastIndexOf('}') + 1);
      quiz = JSON.parse(raw);
    } catch { quiz = null; }
    if (!quiz || !quiz.questions || !quiz.questions.length) return res.status(502).json({ error: 'Quiz could not be read. Try again.' });
    const credit_percent = await charge(req, result.usage);
    res.json({ quiz, credit_percent });
  } catch (err) {
    res.status(500).json({ error: publicError(err, 'Quiz failed') });
  }
});

app.get('/api/records', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  let query = supabaseAdmin.from('study_records').select('id, kind, title, payload, created_at').eq('user_id', req.session.user.id).not('kind', 'in', '("credit","message","session")').order('created_at', { ascending: false }).limit(100);
  if (req.query.kind) query = query.eq('kind', String(req.query.kind));
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ records: data || [] });
});

app.post('/api/records', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const kind = String(req.body.kind || '').slice(0, 40);
  if (!kind) return res.status(400).json({ error: 'Kind required' });
  const { data, error } = await supabaseAdmin.from('study_records').insert({
    user_id: req.session.user.id,
    kind,
    title: String(req.body.title || '').slice(0, 140),
    payload: req.body.payload && typeof req.body.payload === 'object' ? req.body.payload : {}
  }).select('id, kind, title, payload, created_at').single();
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ record: data });
});

app.delete('/api/records/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { error } = await supabaseAdmin.from('study_records').delete().eq('id', req.params.id).eq('user_id', req.session.user.id);
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ success: true });
});

app.get('/api/settings', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { data, error } = await supabaseAdmin.from('study_settings').select('data').eq('user_id', req.session.user.id).maybeSingle();
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ settings: (data && data.data) || {} });
});

app.post('/api/settings', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const data = req.body.settings && typeof req.body.settings === 'object' ? req.body.settings : {};
  const { error } = await supabaseAdmin.from('study_settings').upsert({ user_id: req.session.user.id, data });
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ success: true });
});

app.get('/api/brain/export', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { data, error } = await supabaseAdmin.from('brain_files').select('filename, file_type, extracted_text, created_at').eq('user_id', req.session.user.id);
  if (error) return res.status(500).json({ error: dbError(error) });
  res.setHeader('Content-Disposition', 'attachment; filename="sarah-brain.json"');
  res.json({ files: data || [] });
});

app.get('/api/brain/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { data, error } = await supabaseAdmin.from('brain_files').select('id, filename, file_type, extracted_text, created_at').eq('id', req.params.id).eq('user_id', req.session.user.id).single();
  if (error || !data) return res.status(404).json({ error: 'File not found' });
  res.json({ file: data });
});

app.patch('/api/brain/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const text = String(req.body.extracted_text ?? '');
  const patch = {};
  if (req.body.extracted_text != null) patch.extracted_text = text.slice(0, 40000);
  if (req.body.filename) patch.filename = String(req.body.filename).slice(0, 180);
  if (req.body.subject != null) patch.subject = String(req.body.subject).slice(0, 80);
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to update' });
  let { error } = await supabaseAdmin.from('brain_files').update(patch).eq('id', req.params.id).eq('user_id', req.session.user.id);
  if (error && patch.subject != null && /subject/i.test(error.message)) {
    delete patch.subject;
    ({ error } = await supabaseAdmin.from('brain_files').update(patch).eq('id', req.params.id).eq('user_id', req.session.user.id));
  }
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ success: true });
});

app.post('/api/youtube', async (req, res) => {
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const id = String(req.body.url || '').match(/(?:v=|youtu\.be\/|shorts\/)([a-zA-Z0-9_-]{11})/);
    if (!id) return res.status(400).json({ error: 'Paste a YouTube link.' });
    const watch = await fetch('https://www.youtube.com/watch?v=' + id[1], { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
    const html = await watch.text();
    const match = html.match(/"captionTracks":(\[.*?\])/);
    if (!match) return res.status(404).json({ error: 'This video has no captions Sarah can read.' });
    const tracks = JSON.parse(match[1].replace(/\\u0026/g, '&'));
    const track = tracks.find((t) => t.languageCode === 'en') || tracks[0];
    const xml = await (await fetch(track.baseUrl, { signal: AbortSignal.timeout(10000) })).text();
    const text = [...xml.matchAll(/<text[^>]*>([\s\S]*?)<\/text>/g)].map((m) => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"')).join(' ').replace(/\s+/g, ' ').trim().slice(0, 20000);
    if (text.length < 40) return res.status(404).json({ error: 'Captions were empty.' });
    await storeBrain(user.id, 'YouTube ' + id[1], 'text/plain', text.length, 'youtube', text);
    res.json({ success: true, file: { name: 'YouTube ' + id[1], type: 'youtube' } });
  } catch (error) {
    res.status(500).json({ error: error.message || 'YouTube import failed' });
  }
});

function cleanSnippet(value) {
  return String(value || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function wantedWords(query) {
  const skip = new Set(['who', 'what', 'when', 'where', 'why', 'how', 'is', 'are', 'was', 'were', 'the', 'and', 'for', 'hai', 'kaun', 'kya', 'ke', 'ki', 'won', 'winner', 'latest', 'news', 'today', 'headline', 'current', 'did', 'does', 'with', 'from', 'that', 'this', 'final']);
  return String(query || '').toLowerCase().replace(/[^a-z0-9\u0900-\u0b7f ]/g, ' ').split(/\s+/).filter((word) => word.length > 2 && !skip.has(word));
}

function searchText(query) {
  const words = wantedWords(query);
  return words.join(' ') || String(query || '').slice(0, 120);
}

function keepResult(line, words) {
  if (!words.length) return true;
  const hay = line.toLowerCase();
  const years = words.filter((word) => /^\d{4}$/.test(word));
  if (years.length && !years.every((year) => hay.includes(year))) return false;
  const rest = words.filter((word) => !/^\d{4}$/.test(word));
  const hits = rest.filter((word) => hay.includes(word)).length;
  return hits >= Math.max(1, Math.ceil(rest.length * 0.6));
}

async function webSnippets(query) {
  const q = searchText(query);
  const words = wantedWords(query);
  if (!q) return '';
  const bits = [];
  try {
    const url = 'https://en.wikipedia.org/w/api.php?action=query&list=search&srlimit=5&utf8=1&format=json&srsearch=' + encodeURIComponent(q);
    const res = await fetch(url, { headers: { 'User-Agent': 'SarahMamStudy/1.0 (educational)' } });
    if (res.ok) {
      const data = await res.json();
      const rows = ((data.query && data.query.search) || []).filter((row) => keepResult(row.title + ' ' + row.snippet, words));
      const best = rows[0];
      if (best) {
        const title = cleanSnippet(best.title);
        try {
          const summaryRes = await fetch('https://en.wikipedia.org/api/rest_v1/page/summary/' + encodeURIComponent(title.replace(/ /g, '_')), { headers: { 'User-Agent': 'SarahMamStudy/1.0 (educational)' } });
          if (summaryRes.ok) {
            const summary = await summaryRes.json();
            if (summary.extract) bits.push('Wikipedia: ' + title + ' — ' + cleanSnippet(summary.extract).slice(0, 700) + ' — ' + (summary.content_urls && summary.content_urls.desktop && summary.content_urls.desktop.page || ''));
          }
        } catch (err) { /* summary is optional */ }
        if (!bits.length) bits.push('Wikipedia: ' + title + ' — ' + cleanSnippet(best.snippet));
      }
    }
  } catch (err) { /* try the next source */ }
  try {
    const res = await fetch('https://news.google.com/rss/search?q=' + encodeURIComponent(q) + '&hl=en-IN&gl=IN&ceid=IN:en', { headers: { 'User-Agent': 'SarahMamStudy/1.0' } });
    if (res.ok) {
      const xml = await res.text();
      for (const item of [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 5)) {
        const title = cleanSnippet((item[1].match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1]);
        if (title && keepResult(title, words)) bits.push('News: ' + title);
      }
    }
  } catch (err) { /* news is optional */ }
  return bits.slice(0, 4).join('\n');
}

async function webBlock(body, query) {
  if (!body || body.web !== true) return '';
  const text = await webSnippets(query);
  if (!text) return 'Web search was on, but no page named this exact subject. Say that in one or two plain sentences. Do not guess a similar name. Do not use asterisks.';
  return 'Live web results. Use a result only when it answers the question, and name the source. If none of these lines answer it, say the search did not find it. Do not guess a different person.\n' + text;
}

async function previousTurns(userId, chatId) {
  if (!chatId) return { previous: [], missing: false };
  const { data, error } = await supabaseAdmin.from('chats').select('id').eq('id', chatId).eq('user_id', userId).maybeSingle();
  if (error || !data) return { previous: [], missing: true };
  const loaded = await loadMessages(userId, chatId);
  const previous = (loaded.messages || []).slice(-12).map((row) => ({
    role: row.role === 'assistant' ? 'assistant' : 'user',
    content: String(row.content || '')
  })).filter((row) => row.content);
  return { previous, missing: false };
}

function brainRule(brain, brainOnly) {
  if (brainOnly) return 'Use only the Brain. If it does not contain the answer, say that in one short sentence. Do not invent it.';
  if (brain.text) return 'Student Brain. Name the file when you use it:\n\n' + brain.text;
  return '';
}

app.post('/api/chat', async (req, res) => {
  try {
    const user = await requireUser(req, res);
    if (!user) return;
    const message = String(req.body.message || '').trim();
    if (!message) return res.status(400).json({ error: 'Message required' });
    if (rejectModel(req, res)) return;
    const earlier = await previousTurns(user.id, req.body.chatId || '');
    if (earlier.missing) return res.status(404).json({ error: 'Chat not found' });
    const brainOnly = req.body.knowledge === 'brain';
    const brain = req.body.knowledge === 'off' ? { text: '', warning: '' } : await brainContext(user.id, message);
    const guide = String(req.body.guide || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const system = [
      persona(),
      tutorRules(req.body, message),
      guide,
      brainRule(brain, brainOnly),
      await webBlock(req.body, message)
    ].filter(Boolean).join('\n\n');
    const result = await askClaude(modelOf(req.body.model), system, [...earlier.previous, { role: 'user', content: message }], bodyTokens(req.body.length));
    const saved = await saveExchange(user.id, req.body.chatId || null, message, message, result.reply);
    const credit_percent = await charge(req, result.usage);
    res.json({ reply: result.reply, chatId: saved.id, historyError: saved.warning || brain.warning || '', credit_percent });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: publicError(err, 'Something went wrong') });
  }
});

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'sarah-mam' }));

app.get('/api/home', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const userId = req.session.user.id;
  const [files, chats, records] = await Promise.all([
    supabaseAdmin.from('brain_files').select('id, filename, file_type, created_at').eq('user_id', userId).order('created_at', { ascending: false }).limit(6),
    supabaseAdmin.from('chats').select('id, title, updated_at').eq('user_id', userId).order('updated_at', { ascending: false }).limit(6),
    supabaseAdmin.from('study_records').select('kind, title, payload, created_at').eq('user_id', userId).not('kind', 'in', '("credit","message","session")').order('created_at', { ascending: false }).limit(80)
  ]);
  const rows = records.data || [];
  const quizzes = rows.filter((row) => row.kind === 'quiz' && row.payload && row.payload.total);
  const avg = quizzes.length ? Math.round(quizzes.reduce((sum, row) => sum + (100 * row.payload.right / row.payload.total), 0) / quizzes.length) : 0;
  res.json({
    name: req.session.user.fullName || req.session.user.email,
    files: files.data || [],
    chats: chats.data || [],
    tasks: rows.filter((row) => row.kind === 'task').slice(0, 5),
    quizAverage: avg,
    quizCount: quizzes.length,
    focusMinutes: rows.filter((row) => row.kind === 'focus').length * 25,
    warnings: [files.error, chats.error, records.error].filter(Boolean).map(dbError)
  });
});

app.delete('/api/chats/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Please login' });
  const { error } = await supabaseAdmin.from('chats').delete().eq('id', req.params.id).eq('user_id', req.session.user.id);
  if (error) return res.status(500).json({ error: dbError(error) });
  res.json({ success: true });
});

app.post('/api/chat/stream', async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const message = String(req.body.message || '').trim();
  if (!message) return res.status(400).json({ error: 'Message required' });
  if (rejectModel(req, res)) return;
  const earlier = await previousTurns(user.id, req.body.chatId || '');
  if (earlier.missing) return res.status(404).json({ error: 'Chat not found' });
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  const send = (payload) => res.write('data: ' + JSON.stringify(payload) + '\n\n');
  try {
    const brainOnly = req.body.knowledge === 'brain';
    const brain = req.body.knowledge === 'off' ? { text: '', warning: '' } : await brainContext(user.id, message);
    const guide = String(req.body.guide || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const system = [
      persona(),
      tutorRules(req.body, message),
      guide,
      brainRule(brain, brainOnly),
      await webBlock(req.body, message)
    ].filter(Boolean).join('\n\n');
    const stream = anthropic.messages.stream({
      model: modelOf(req.body.model),
      max_tokens: bodyTokens(req.body.length),
      system,
      messages: [...earlier.previous, { role: 'user', content: message }]
    });
    req.on('close', () => { try { stream.abort(); } catch (err) { /* client stopped */ } });
    stream.on('text', (text) => send({ text }));
    const finalMessage = await stream.finalMessage();
    const reply = finalMessage.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    const saved = await saveExchange(user.id, req.body.chatId || null, message, message, reply);
    const credit_percent = await charge(req, finalMessage.usage);
    send({ done: true, chatId: saved.id, historyError: saved.warning || brain.warning || '', credit_percent });
    res.end();
  } catch (err) {
    if (!res.headersSent) return res.status(500).json({ error: publicError(err, 'Something went wrong') });
    send({ error: publicError(err, 'Sarah stopped.') });
    res.end();
  }
});

app.get('/favicon.ico', (req, res) => {
  res.type('image/svg+xml');
  res.send('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#111"/><circle cx="16" cy="16" r="6" fill="#fff"/></svg>');
});

function isGuest(user) {
  return !user || String(user.email || '').endsWith('@guest.sarah.local');
}

function setGate(req, res) {
  res.cookie('sarah-gate', '1', {
    httpOnly: true,
    sameSite: 'lax',
    secure: req.secure === true,
    maxAge: 60 * 60 * 1000,
    path: '/'
  });
}

app.get('/', (req, res) => {
  setGate(req, res);
  if (req.session.user && !isGuest(req.session.user)) return res.redirect('/chat');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
app.get('/login', (req, res) => {
  setGate(req, res);
  if (req.session.user && !isGuest(req.session.user)) return res.redirect('/chat');
  res.sendFile(path.join(__dirname, 'public', 'login.html'));
});
app.get('/signup', (req, res) => {
  setGate(req, res);
  if (req.session.user && !isGuest(req.session.user)) return res.redirect('/chat');
  res.sendFile(path.join(__dirname, 'public', 'signup.html'));
});
app.get('/chat', (req, res) => res.sendFile(path.join(__dirname, 'public', 'chat.html')));

app.listen(PORT, () => {
  console.log(`Sarah Mam running at http://localhost:${PORT}`);
});
