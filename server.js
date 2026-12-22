import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import Anthropic from '@anthropic-ai/sdk';

const app = express();
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null; // key stays on the server
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: { directives: {
  defaultSrc: ["'self'"],
  scriptSrc: ["'self'", "'unsafe-inline'", 'https://cdnjs.cloudflare.com'],
  workerSrc: ["'self'", 'blob:'],
  styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
  fontSrc: ['https://fonts.gstatic.com'],
  imgSrc: ["'self'", 'data:'], connectSrc: ["'self'"] } } }));
app.use(express.json({ limit: '1mb' }));
app.use(express.static('public'));
app.use('/api', rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a minute.' } }));

const bad = (res, msg) => res.status(400).json({ error: msg });

app.post('/api/chat', async (req, res) => {
  const { messages, webSearch } = req.body ?? {};
  if (!Array.isArray(messages) || !messages.length || messages.length > 20) return bad(res, 'Invalid messages.');
  let total = 0;
  for (const m of messages) {
    if (!['user', 'assistant'].includes(m?.role) || typeof m.content !== 'string' || !m.content.trim()) return bad(res, 'Invalid message.');
    total += m.content.length;
  }
  if (total > 120_000 || messages.at(-1).role !== 'user') return bad(res, 'Message too long or malformed.');
  if (!client) return res.status(503).json({ error: 'AI is not configured: set ANTHROPIC_API_KEY on the server.' });
  try {
    const r = await client.messages.create({
      model: MODEL, max_tokens: 2000,
      system: 'You are Deen Explorer, an Islamic knowledge assistant. Never invent Quran verses, hadith, references, gradings or scholar quotes. Say when you are unsure. You are not a mufti.',
      messages: messages.map(({ role, content }) => ({ role, content })),
      ...(webSearch === true ? { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 4 }] } : {}),
    });
    const text = r.content.filter(b => b.type === 'text').map(b => b.text).join('');
    const seen = new Map();
    for (const b of r.content) {
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content))
        for (const s of b.content) if (s.url) seen.set(s.url, s.title || s.url);
      if (b.type === 'text') for (const c of b.citations ?? []) if (c.url) seen.set(c.url, c.title || c.url);
    }
    res.json({ text, sources: [...seen].map(([url, title]) => ({ url, title })), truncated: r.stop_reason === 'max_tokens' });
  } catch (e) {
    console.error('chat failed:', e?.status, e?.message);   // never log message bodies
    res.status(e?.status === 429 ? 429 : 502).json({ error: 'The AI service is unavailable. Try again shortly.' });
  }
});

// Primary text from AlQuran.cloud: Arabic (Uthmani) plus Sahih International. Verify against a printed mushaf.
app.get('/api/quran/:surah/:ayah', async (req, res) => {
  const s = +req.params.surah, a = +req.params.ayah;
  if (!(s >= 1 && s <= 114) || !(a >= 1 && a <= 286)) return bad(res, 'Invalid surah or ayah.');
  try {
    const r = await fetch(`https://api.alquran.cloud/v1/ayah/${s}:${a}/editions/quran-uthmani,en.sahih`, { signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    if (!r.ok || !Array.isArray(d.data)) return res.status(404).json({ error: 'Ayah not found.' });
    res.json({ ref: `${s}:${a}`, source: 'api.alquran.cloud', arabic: d.data[0].text, translation: { name: 'Sahih International', text: d.data[1].text } });
  } catch { res.status(502).json({ error: 'Quran source unavailable.' }); }
});

// Hadith from the open fawazahmed0/hadith-api dataset. Grades are shown only if the dataset provides them.
const EDITIONS = { bukhari: 'eng-bukhari', muslim: 'eng-muslim', abudawud: 'eng-abudawud', tirmidhi: 'eng-tirmidhi', nasai: 'eng-nasai', ibnmajah: 'eng-ibnmajah' };
app.get('/api/hadith/:collection/:number', async (req, res) => {
  const ed = EDITIONS[req.params.collection], n = +req.params.number;
  if (!ed || !Number.isInteger(n) || n < 1 || n > 50000) return bad(res, 'Invalid collection or number.');
  try {
    const r = await fetch(`https://cdn.jsdelivr.net/gh/fawazahmed0/hadith-api@1/editions/${ed}/${n}.json`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return res.status(404).json({ error: 'Hadith not found.' });
    const d = (await r.json()).hadiths?.[0];
    if (!d) return res.status(404).json({ error: 'Hadith not found.' });
    res.json({ collection: req.params.collection, number: n, text: d.text, grades: d.grades ?? [], reference: d.reference ?? null, source: 'fawazahmed0/hadith-api' });
  } catch { res.status(502).json({ error: 'Hadith source unavailable.' }); }
});

app.listen(process.env.PORT || 3000, () => console.log('Deen Explorer on http://localhost:' + (process.env.PORT || 3000)));
