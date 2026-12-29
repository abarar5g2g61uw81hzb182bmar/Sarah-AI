require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const session = require('express-session');
const multer = require('multer');
const { createClient } = require('@supabase/supabase-js');
const Anthropic = require('@anthropic-ai/sdk');

const app = express();
const PORT = process.env.PORT || 3001;

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
const supabaseAdmin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors({ origin: true, credentials: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.use(session({
  secret: process.env.SESSION_SECRET || 'sarah-mam-secret',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 7 * 24 * 60 * 60 * 1000 }
}));

// Credit: $1 = 100 units (we only show %)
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

  // Refresh credit
  const { data: profile } = await supabaseAdmin.from('profiles')
    .select('credit_used')
    .eq('id', req.session.user.id).single();

  const credit_used = profile?.credit_used || 0;
  req.session.user.credit_used = credit_used;

  res.json({
    user: {
      ...req.session.user,
      credit_percent: Math.min(100, Math.round((credit_used / CREDIT_UNITS) * 100))
    }
  });
});

// ========== CHAT ==========
app.post('/api/chat', async (req, res) => {
  try {
    if (!req.session.user) return res.status(401).json({ error: 'Please login' });

    const { message, history = [], model = 'claude-sonnet-5-6' } = req.body;
    if (!message) return res.status(400).json({ error: 'Message required' });

    // Simple credit check (approximate)
    if ((req.session.user.credit_used || 0) >= CREDIT_UNITS) {
      return res.status(403).json({ error: 'Credit limit reached' });
    }

    const messages = [
      ...history.map(h => ({ role: h.role, content: h.content })),
      { role: 'user', content: message }
    ];

    const response = await anthropic.messages.create({
      model,
      max_tokens: 4096,
      system: `You are Sarah Mam, a premium personal study tutor and mentor.
You help students understand concepts deeply, explain step-by-step, create notes, solve problems, and prepare for exams.
Be clear, patient, structured and encouraging. Use simple language when needed. Reply in the user's language style (Hinglish is fine).`,
      messages
    });

    const reply = response.content.filter(b => b.type === 'text').map(b => b.text).join('\n');

    // Rough credit usage (1 unit ≈ few thousand tokens for simplicity)
    const used = Math.ceil(((response.usage?.input_tokens || 0) + (response.usage?.output_tokens || 0)) / 800);
    const newUsed = (req.session.user.credit_used || 0) + used;

    await supabaseAdmin.from('profiles')
      .update({ credit_used: newUsed })
      .eq('id', req.session.user.id);

    req.session.user.credit_used = newUsed;

    res.json({
      reply,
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
