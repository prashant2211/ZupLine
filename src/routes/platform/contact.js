import { Router } from 'express';
import { SiteMessage } from '../../models/Platform.js';
import { limiter } from '../../services/platform/core.js';
import { newId } from '../../services/social/posts.js';

/** The contact form of the public website. Messages show up in the super admin site. */
const router = Router();
const few = limiter(5 / 3600, 5);
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

router.post('/contact', async (req, res) => {
  const b = req.body || {};
  const row = { name: str(b.name, 80), email: str(b.email, 120), topic: str(b.topic, 30), text: str(b.text, 4000) };
  if (b.web) return res.json({ ok: true }); // only programs fill in the hidden field
  if (!row.name || row.text.length < 10 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(row.email)) return res.status(400).json({ error: 'Fill in your name, a correct email address and a message' });
  if (!few(req.ip)) return res.status(429).json({ error: 'You sent several messages already. Try again later' });
  try {
    await SiteMessage.create({ _id: newId(), ...row });
    res.json({ ok: true });
  } catch (err) {
    console.error('[site]', err.message);
    res.status(500).json({ error: 'This did not work. Try again' });
  }
});
export default router;
