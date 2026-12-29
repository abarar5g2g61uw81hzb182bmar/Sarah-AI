require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const session = require('express-session');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const { createClient } = require('@supabase/supabase-js');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
const PORT = process.env.PORT || 3001;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
const supabaseAdmin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error('Only PDF and images allowed'));
  }
});

app.set('trust proxy', 1);
app.use(cors({ origin: true, credentials: true }));
app.use(express.json({ limit: '30mb' }));
app.use(express.urlencoded({ extended: true, limit: '30mb' }));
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
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax'
  }
}));

const CREDIT_UNITS = 100;

// ========== AUTH ==========
app.post('/api/signup', async (req, res) => {
  try {
    const { email, password, fullName } = req.body;
    const { data, error } = await supabase.auth.signUp({
      email, password,
      options: { data: { full_name: fullName } }
    });
    if (error) return res.status(400).json({ error: error.message });

    if (data.user) {
      await supabaseAdmin.from('profiles').upsert({
        id: data.user.id,
        email: data.user.email,
        full_name: fullName,
        status: 'approved',
        role: 'user',
        credit_used: 0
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

    const { data: profile } = await supabaseAdmin.from('profiles')
      .select('full_name, credit_used')
      .eq('id', data.user.id).single();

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
  req.session.destroy();
  res.json({ success: true });
});

app.get('/api/me', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });

  const { data: profile } = await supabaseAdmin.from('profiles')
    .select('credit_used, full_name')
    .eq('id', req.session.user.id).single();

  const credit_used = profile?.credit_used || 0;
  req.session.user.credit_used = credit_used;
  req.session.user.fullName = profile?.full_name || req.session.user.fullName;

  res.json({
    user: {
      ...req.session.user,
      credit_percent: Math.min(100, Math.round((credit_used / CREDIT_UNITS) * 100))
    }
  });
});

// ========== BRAIN / FILES ==========
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Please login' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const userId = req.session.user.id;
    let extracted = '';
    let fileType = 'other';

    if (req.file.mimetype === 'application/pdf') {
      try {
        const pdfData = await pdfParse(req.file.buffer);
        extracted = (pdfData.text || '').slice(0, 30000);
        fileType = 'pdf';
      } catch (e) {
        return res.status(400).json({ error: 'Could not read this PDF. Try a smaller or text-based file.' });
      }
    } else if (req.file.mimetype.startsWith('image/')) {
      fileType = 'image';
      extracted = '[Image uploaded: ' + req.file.originalname + ']';
    }

    const { error } = await supabaseAdmin.from('brain_files').insert({
      user_id: userId,
      filename: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size,
      extracted_text: extracted,
      file_type: fileType
    });

    if (error) throw error;

    res.json({
      success: true,
      file: {
        name: req.file.originalname,
        type: fileType,
        size: (req.file.size / (1024 * 1024)).toFixed(1) + ' MB'
      }
    });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: err.message || 'Upload failed' });
  }
});

app.get('/api/brain', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  const { data, error } = await supabaseAdmin
    .from('brain_files')
    .select('id, filename, file_type, size, created_at')
    .eq('user_id', req.session.user.id)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ files: data || [] });
});

// ========== CHAT HISTORY ==========
app.get('/api/chats', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  const { data, error } = await supabaseAdmin
    .from('chats')
    .select('id, title, updated_at')
    .eq('user_id', req.session.user.id)
    .order('updated_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json({ chats: data || [] });
});

app.get('/api/chats/:id', async (req, res) => {
  if (!req.session.user) return res.status(401).json({ error: 'Not logged in' });
  const { data: chat } = await supabaseAdmin.from('chats').select('*').eq('id', req.params.id).eq('user_id', req.session.user.id).single();
  if (!chat) return res.status(404).json({ error: 'Chat not found' });
  const { data: msgs } = await supabaseAdmin.from('messages').select('role, content').eq('chat_id', req.params.id).order('created_at');
  res.json({ chat, messages: msgs || [] });
});

// ========== CHAT ==========
app.post('/api/chat', async (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Please login' });

    const { message, chatId, model = 'claude-sonnet-5-6', useBrain = true } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    if ((req.session.user.credit_used || 0) >= CREDIT_UNITS) {
      return res.status(403).json({ error: 'Credit limit reached' });
    }

    const userId = req.session.user.id;

    // Get brain context
    let brainContext = '';
    if (useBrain) {
      const { data: files } = await supabaseAdmin
        .from('brain_files')
        .select('filename, extracted_text')
        .eq('user_id', userId)
        .not('extracted_text', 'is', null)
        .order('created_at', { ascending: false })
        .limit(5);

      if (files && files.length) {
        brainContext = files.map(f => `--- File: ${f.filename} ---\n${(f.extracted_text || '').slice(0, 4000)}`).join('\n\n');
      }
    }

    // Load previous messages if chatId
    let previous = [];
    let currentChatId = chatId;
    if (chatId) {
      const { data: msgs } = await supabaseAdmin.from('messages').select('role, content').eq('chat_id', chatId).order('created_at');
      previous = (msgs || []).map(m => ({ role: m.role, content: m.content }));
    }

    const system = `You are Sarah Mam, a premium personal study tutor.\n\n${brainContext ? 'The student has uploaded the following materials in their Brain. Prefer answering from this content when relevant, and mention the source file name when you use it:\n\n' + brainContext : 'No specific study materials uploaded yet. Answer generally.'}\n\nBe clear, structured, and encouraging. Use Hinglish when the user does.`;

    const messages = [
      ...previous.slice(-12),
      { role: 'user', content: message }
    ];

    const response = await anthropic.messages.create({
      model,
      max_tokens: 8192,
      system,
      messages
    });

    const reply = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n');

    // Save chat + messages
    if (!currentChatId) {
      const title = message.slice(0, 60);
      const { data: newChat } = await supabaseAdmin.from('chats').insert({
        user_id: userId,
        title
      }).select().single();
      currentChatId = newChat?.id;
    } else {
      await supabaseAdmin.from('chats').update({ updated_at: new Date().toISOString() }).eq('id', currentChatId);
    }

    if (currentChatId) {
      await supabaseAdmin.from('messages').insert([
        { chat_id: currentChatId, user_id: userId, role: 'user', content: message },
        { chat_id: currentChatId, user_id: userId, role: 'assistant', content: reply }
      ]);
    }

    // Credit
    const used = Math.ceil(((response.usage?.input_tokens || 0) + (response.usage?.output_tokens || 0)) / 500);
    const newUsed = Math.min(CREDIT_UNITS, (req.session.user.credit_used || 0) + used);
    await supabaseAdmin.from('profiles').update({ credit_used: newUsed }).eq('id', userId);
    req.session.user.credit_used = newUsed;

    res.json({
      reply,
      chatId: currentChatId,
      credit_percent: Math.min(100, Math.round((newUsed / CREDIT_UNITS) * 100))
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message || 'Something went wrong' });
  }
});

// Pages
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/signup', (req, res) => res.sendFile(path.join(__dirname, 'public', 'signup.html')));
app.get('/chat', (req, res) => res.sendFile(path.join(__dirname, 'public', 'chat.html')));

app.listen(PORT, () => {
  console.log(`\n  Sarah Mam running at http://localhost:${PORT}\n`);
});
