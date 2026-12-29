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
  limits: { fileSize: 25 * 1024 * 1024 }, // 25MB safer for free tier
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
const userFiles = new Map();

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
  if (req.session.user) userFiles.delete(req.session.user.id);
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

// ========== FILE UPLOAD ==========
app.post('/api/upload', upload.single('file'), async (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Please login' });
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const userId = req.session.user.id;
    let fileData = {
      name: req.file.originalname,
      mimetype: req.file.mimetype,
      size: req.file.size
    };

    if (req.file.mimetype === 'application/pdf') {
      try {
        const pdfData = await pdfParse(req.file.buffer);
        fileData.text = (pdfData.text || '').slice(0, 20000);
        fileData.type = 'pdf';
      } catch (pdfErr) {
        console.error('PDF parse error:', pdfErr);
        return res.status(400).json({ error: 'Could not read this PDF. Try a smaller or text-based PDF.' });
      }
    } else {
      fileData.base64 = req.file.buffer.toString('base64');
      fileData.type = 'image';
    }

    userFiles.set(userId, fileData);

    res.json({
      success: true,
      file: {
        name: fileData.name,
        type: fileData.type,
        size: (fileData.size / (1024 * 1024)).toFixed(1) + ' MB'
      }
    });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: err.message || 'Upload failed. Try a smaller file.' });
  }
});

app.delete('/api/upload', (req, res) => {
  if (req.session.user) userFiles.delete(req.session.user.id);
  res.json({ success: true });
});

// ========== CHAT ==========
app.post('/api/chat', async (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Please login' });

    const { message, history = [], model = 'claude-sonnet-5-6' } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    if ((req.session.user.credit_used || 0) >= CREDIT_UNITS) {
      return res.status(403).json({ error: 'Credit limit reached' });
    }

    const userId = req.session.user.id;
    const file = userFiles.get(userId);

    let content = [];
    let textMessage = message;

    if (file) {
      if (file.type === 'pdf') {
        textMessage = `User uploaded a PDF named "${file.name}".\n\nExtracted text (first part):\n${file.text}\n\n---\n\nUser question: ${message}`;
      } else if (file.type === 'image') {
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: file.mimetype,
            data: file.base64
          }
        });
      }
    }

    content.push({ type: 'text', text: textMessage });

    const messages = [
      ...history.slice(-20).map(h => ({ role: h.role, content: typeof h.content === 'string' ? h.content : h.content })),
      { role: 'user', content }
    ];

    const response = await anthropic.messages.create({
      model,
      max_tokens: 8192,
      system: `You are Sarah Mam, a premium personal study tutor and mentor for Constant Abrar.
You help students understand concepts deeply, explain step-by-step, create notes, solve problems, and prepare for exams.
When a file (PDF or image) is provided, carefully analyze it and answer based on its content.
Be clear, patient, structured and encouraging. Use simple language when needed. Reply in the user's language style (Hinglish is fine).`,
      messages
    });

    const reply = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n');

    const used = Math.ceil(((response.usage?.input_tokens || 0) + (response.usage?.output_tokens || 0)) / 500);
    const newUsed = Math.min(CREDIT_UNITS, (req.session.user.credit_used || 0) + used);

    await supabaseAdmin.from('profiles')
      .update({ credit_used: newUsed })
      .eq('id', req.session.user.id);

    req.session.user.credit_used = newUsed;

    res.json({
      reply,
      credit_percent: Math.min(100, Math.round((newUsed / CREDIT_UNITS) * 100)),
      hasFile: !!file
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
