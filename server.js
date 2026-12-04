// CarryForge – boosting marketplace with per-order live chat, pro panel and admin panel
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const { Server } = require('socket.io');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const PROD = process.env.NODE_ENV === 'production';
const DATA_DIR = process.env.DATA_DIR || __dirname; // on Railway: the mounted Volume, e.g. /data
require('fs').mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'data.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS games(
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  tagline TEXT DEFAULT '', color TEXT DEFAULT '#7c5cff', badge TEXT DEFAULT '', sort INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS services(
  id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  title TEXT NOT NULL, description TEXT DEFAULT '', base_price REAL NOT NULL, eta TEXT DEFAULT '',
  options_json TEXT DEFAULT '[]', popular INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS orders(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  service_id INTEGER REFERENCES services(id) ON DELETE SET NULL,
  service_title TEXT, game_name TEXT,
  pro_id INTEGER REFERENCES users(id), options_json TEXT DEFAULT '{}', notes TEXT DEFAULT '',
  total REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending_payment', progress INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id INTEGER, body TEXT NOT NULL, system INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS reviews(
  id INTEGER PRIMARY KEY, order_id INTEGER UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  user_id INTEGER, rating INTEGER NOT NULL, body TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);
`);

// migrations for existing databases
for (const col of ['stripe_session_id TEXT', 'stripe_payment_intent TEXT']) {
  try { db.exec(`ALTER TABLE orders ADD COLUMN ${col}`); } catch { /* column already exists */ }
}

// ---------- payments (Stripe) ----------
const StripeLib = require('stripe');
const stripe = process.env.STRIPE_SECRET_KEY ? (StripeLib.default || StripeLib)(process.env.STRIPE_SECRET_KEY) : null;
const CURRENCY = (process.env.STRIPE_CURRENCY || 'usd').toLowerCase();
// Stripe is the only payment method. Without a key nobody can pay (use Stripe test keys for local testing).
const PAYMENTS = stripe ? 'stripe' : 'disabled';
if (!stripe) console.warn('WARNING: STRIPE_SECRET_KEY is not set – customers cannot pay.');
if (stripe && !process.env.STRIPE_WEBHOOK_SECRET) console.warn('WARNING: STRIPE_WEBHOOK_SECRET is not set – payments will only be confirmed when the customer returns to the site.');

// ---------- helpers ----------
const q = (sql) => db.prepare(sql);
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(pw, salt, 64);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}
function publicUser(u) { return u && { id: u.id, email: u.email, name: u.name, role: u.role, credit: u.credit ?? 0 }; }
function userFromToken(token) {
  if (!token) return null;
  return q(`SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`).get(token) || null;
}
function parseCookies(str = '') {
  return Object.fromEntries(str.split(';').map(p => p.trim().split('=')).filter(p => p[0]).map(([k, ...v]) => [k, decodeURIComponent(v.join('='))]));
}
const STATUSES = ['pending_payment', 'paid', 'in_progress', 'completed', 'cancelled', 'refunded'];
const STATUS_LABEL = { pending_payment: 'Awaiting payment', paid: 'Paid – waiting for a pro', in_progress: 'In progress', completed: 'Completed', cancelled: 'Cancelled', refunded: 'Refunded' };

function priceFor(service, chosen = {}) {
  const opts = JSON.parse(service.options_json || '[]');
  let add = 0, mult = 1; const picked = {};
  for (const o of opts) {
    const idx = Number(chosen[o.key] ?? 0);
    const c = o.choices[idx] || o.choices[0];
    if (!c) continue;
    add += Number(c.add || 0); mult *= Number(c.mult || 1);
    picked[o.label] = c.label;
  }
  return { total: Math.round((service.base_price + add) * mult * 100) / 100, picked };
}
function orderFull(id) {
  return q(`SELECT o.*, c.name AS customer_name, c.email AS customer_email, p.name AS pro_name
            FROM orders o JOIN users c ON c.id = o.user_id LEFT JOIN users p ON p.id = o.pro_id WHERE o.id = ?`).get(id);
}
function canAccess(user, order) {
  if (!user || !order) return false;
  return user.role === 'admin' || order.user_id === user.id || (user.role === 'pro' && order.pro_id === user.id);
}
function addMessage(orderId, userId, body, system = 0) {
  const r = q(`INSERT INTO messages(order_id, user_id, body, system) VALUES (?,?,?,?)`).run(orderId, userId, body, system);
  const msg = q(`SELECT m.*, u.name AS user_name, u.role AS user_role FROM messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.id = ?`).get(r.lastInsertRowid);
  const order = orderFull(orderId);
  io.to('order:' + orderId).emit('message', msg);
  // notify participants who are not inside the chat room
  const notice = { orderId, from: msg.user_name || 'System', body: body.slice(0, 120) };
  [order.user_id, order.pro_id].filter(Boolean).forEach(uid => { if (uid !== userId) io.to('user:' + uid).emit('notify', notice); });
  io.to('admins').emit('activity', notice);
  return msg;
}
function broadcastOrder(id) {
  const o = orderFull(id);
  io.to('order:' + id).to('user:' + o.user_id).to('admins').emit('order-update', o);
  if (o.pro_id) io.to('user:' + o.pro_id).emit('order-update', o);
  // only pros that are allowed to take this service hear about the new order
  if (o.status === 'paid' && !o.pro_id) {
    q(`SELECT id, allowed_services FROM users WHERE role = 'pro'`).all()
      .filter(p => proCanTake(p, o.service_id)).forEach(p => io.to('user:' + p.id).emit('new-order', o));
  }
  return o;
}

// ---------- which services each pro may get (set by admin) ----------
// users.allowed_services: NULL = every service, otherwise a JSON array of service ids
for (const col of ['allowed_services TEXT', 'lobby_allowed INTEGER NOT NULL DEFAULT 1']) {
  try { db.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch { /* exists */ }
}
function allowedList(pro) { try { return pro.allowed_services == null ? null : JSON.parse(pro.allowed_services); } catch { return []; } }
function proCanTake(pro, serviceId) {
  if (typeof pro === 'number') pro = q(`SELECT id, allowed_services FROM users WHERE id = ?`).get(pro);
  const list = allowedList(pro);
  return list === null || list.includes(Number(serviceId));
}

// ---------- seed ----------
if (!q(`SELECT COUNT(*) n FROM users`).get().n) {
  const addUser = q(`INSERT INTO users(email,name,password_hash,role) VALUES (?,?,?,?)`);
  let pro1, cust;
  if (PROD) {
    const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
    if (!ADMIN_EMAIL || !ADMIN_PASSWORD || ADMIN_PASSWORD.length < 10) {
      console.error('Set ADMIN_EMAIL and ADMIN_PASSWORD (min 10 characters) before the first start.');
      process.exit(1);
    }
    addUser.run(ADMIN_EMAIL.toLowerCase(), 'Admin', hashPassword(ADMIN_PASSWORD), 'admin');
  } else {
    addUser.run('admin@demo.test', 'Admin', hashPassword('admin123'), 'admin');
    pro1 = addUser.run('pro@demo.test', 'Nyx (PRO)', hashPassword('pro123'), 'pro').lastInsertRowid;
    addUser.run('pro2@demo.test', 'Kade (PRO)', hashPassword('pro123'), 'pro');
    cust = addUser.run('kunde@demo.test', 'Demo Kunde', hashPassword('kunde123'), 'customer').lastInsertRowid;
  }

  const addGame = q(`INSERT INTO games(slug,name,tagline,color,badge,sort) VALUES (?,?,?,?,?,?)`);
  const addSvc = q(`INSERT INTO services(game_id,title,description,base_price,eta,options_json,popular) VALUES (?,?,?,?,?,?,?)`);
  const region = { key: 'region', label: 'Region', choices: [{ label: 'EU', add: 0 }, { label: 'NA', add: 0 }] };
  const mode = { key: 'mode', label: 'Play mode', choices: [{ label: 'Self-play (you play with the pro)', add: 0 }, { label: 'Piloted (pro plays your account)', mult: 0.9 }] };
  const express_ = { key: 'express', label: 'Express priority', choices: [{ label: 'No', add: 0 }, { label: 'Yes (+25%)', mult: 1.25 }] };
  const stream = { key: 'stream', label: 'Live stream of the session', choices: [{ label: 'No', add: 0 }, { label: 'Yes', add: 9 }] };
  const O = (...o) => JSON.stringify(o);

  const platform = { key: 'platform', label: 'Platform', choices: [{ label: 'PC', add: 0 }, { label: 'PlayStation', add: 0 }, { label: 'Xbox', add: 0 }] };
  const cod = addGame.run('call-of-duty', 'Call of Duty', 'Warzone wins, ranked, camo grinds', '#5be37d', 'Hot', 1).lastInsertRowid;
  const s1 = seedWarzone(cod, addSvc, { platform, mode, express_, stream, O });
  addSvc.run(cod, 'Camo Grind', 'Unlock camos on any weapon class.', 15, '1–3 days',
    O(platform, { key: 'tier', label: 'Camo tier', choices: [{ label: 'Gold (1 weapon)', add: 0 }, { label: 'Diamond (class)', add: 55 }, { label: 'Dark Matter (all)', add: 260 }] }, mode, express_), 0);
  addSvc.run(cod, 'Multiplayer Ranked Play Boost', 'Climb to your target rank in multiplayer Ranked Play.', 35, '2–6 days',
    O(platform, { key: 'rank', label: 'Target rank', choices: [{ label: 'Gold', add: 0 }, { label: 'Platinum', add: 30 }, { label: 'Diamond', add: 75 }, { label: 'Crimson', add: 160 }] }, mode, express_), 0);

  const val = addGame.run('valorant', 'Valorant', 'Rank boosting and coaching', '#ff4d6d', '', 2).lastInsertRowid;
  addSvc.run(val, 'Rank Boost', 'Division by division to your goal rank.', 12, '1–4 days',
    O({ key: 'from', label: 'Divisions', choices: [{ label: '1 division', mult: 1 }, { label: '3 divisions', mult: 2.8 }, { label: '6 divisions', mult: 5.4 }] }, mode, express_, stream), 1);
  addSvc.run(val, '1-on-1 Coaching', 'VOD review and live coaching with an Immortal+ coach.', 25, '1 hour',
    O({ key: 'hours', label: 'Hours', choices: [{ label: '1 hour', mult: 1 }, { label: '3 hours', mult: 2.7 }, { label: '5 hours', mult: 4.2 }] }), 0);
  // demo order with chat history (local development only)
  if (!PROD) {
  const svc = q(`SELECT * FROM services WHERE id = ?`).get(s1);
  const { total, picked } = priceFor(svc, {});
  const oid = q(`INSERT INTO orders(user_id,service_id,service_title,game_name,pro_id,options_json,notes,total,status,progress) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(cust, s1, svc.title, 'Call of Duty', pro1, JSON.stringify(picked), 'Activision ID: DemoKunde#1234567', total, 'in_progress', 35).lastInsertRowid;
  const m = q(`INSERT INTO messages(order_id,user_id,body,system) VALUES (?,?,?,?)`);
  m.run(oid, null, 'Payment received. Your order is confirmed.', 1);
  m.run(oid, null, 'Nyx (PRO) has been assigned to your order.', 1);
  m.run(oid, pro1, 'Hey! I’m Nyx and I’ll carry you to those wins. When is a good time to start?', 0);
  m.run(oid, cust, 'Tonight around 20:00 works great!', 0);
  m.run(oid, pro1, 'Perfect, starting at 20:00. I’ll post progress updates here.', 0);
  q(`INSERT INTO reviews(order_id,user_id,rating,body) VALUES (NULL,?,?,?)`).run(cust, 5, 'Super fast and the pro kept me updated in the chat the whole time.');
  }
  console.log(PROD ? 'Created admin user and starter catalog.' : 'Seeded demo data.');
}

// Warzone boosting services under Call of Duty; returns the id of the first one
function seedWarzone(codId, addSvc, { platform, mode, express_, stream, O }) {
  const brMode = { key: 'wzmode', label: 'Warzone mode', choices: [{ label: 'Battle Royale', add: 0 }, { label: 'Resurgence', add: 0 }] };
  const first = addSvc.run(codId, 'Warzone Wins Carry', 'Squad up with pro players and get guaranteed Warzone wins. Play on your own account with the pros.', 19, '1–3 hours',
    O(platform, brMode, { key: 'wins', label: 'Wins', choices: [{ label: '1 win', mult: 1 }, { label: '3 wins (−10%)', mult: 2.7 }, { label: '5 wins (−15%)', mult: 4.25 }, { label: '10 wins (−20%)', mult: 8 }] }, express_, stream), 1).lastInsertRowid;
  addSvc.run(codId, 'Warzone Ranked Play Boost', 'Climb the Warzone Ranked ladder to your target rank with a pro squad.', 39, '2–5 days',
    O(platform, { key: 'rank', label: 'Target rank', choices: [{ label: 'Gold', add: 0 }, { label: 'Platinum', add: 35 }, { label: 'Diamond', add: 85 }, { label: 'Crimson', add: 180 }, { label: 'Iridescent', add: 390 }] }, mode, express_), 1);
  addSvc.run(codId, 'Warzone Kills / K/D Boost', 'Raise your kill count and K/D with high-kill games together with a pro.', 15, '1–2 hours',
    O(platform, brMode, { key: 'games', label: 'Games', choices: [{ label: '3 games', mult: 1 }, { label: '6 games', mult: 1.85 }, { label: '10 games', mult: 2.9 }] }, express_, stream), 0);
  addSvc.run(codId, 'Warzone Coaching', 'Live 1-on-1 coaching: rotations, loadouts, movement and end-game decisions.', 25, '1 hour',
    O(platform, { key: 'hours', label: 'Hours', choices: [{ label: '1 hour', mult: 1 }, { label: '3 hours', mult: 2.7 }, { label: '5 hours', mult: 4.2 }] }), 0);
  return first;
}

// games can be hidden from the site by admin (and shown again later)
try { db.exec(`ALTER TABLE games ADD COLUMN active INTEGER NOT NULL DEFAULT 1`); } catch { /* exists */ }
// one-time catalog change for databases created before: keep only Call of Duty (with Warzone) and Valorant visible
db.exec(`CREATE TABLE IF NOT EXISTS migrations(name TEXT PRIMARY KEY, done_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
if (!q(`SELECT 1 FROM migrations WHERE name = 'catalog-cod-valorant'`).get()) {
  db.exec(`UPDATE games SET active = 0 WHERE slug NOT IN ('call-of-duty','valorant')`);
  const cod = q(`SELECT id FROM games WHERE slug = 'call-of-duty'`).get();
  if (cod && !q(`SELECT 1 FROM services WHERE game_id = ? AND title LIKE 'Warzone%'`).get(cod.id)) {
    const O = (...o) => JSON.stringify(o);
    seedWarzone(cod.id, q(`INSERT INTO services(game_id,title,description,base_price,eta,options_json,popular) VALUES (?,?,?,?,?,?,?)`), {
      O, platform: { key: 'platform', label: 'Platform', choices: [{ label: 'PC', add: 0 }, { label: 'PlayStation', add: 0 }, { label: 'Xbox', add: 0 }] },
      mode: { key: 'mode', label: 'Play mode', choices: [{ label: 'Self-play (you play with the pro)', add: 0 }, { label: 'Piloted (pro plays your account)', mult: 0.9 }] },
      express_: { key: 'express', label: 'Express priority', choices: [{ label: 'No', add: 0 }, { label: 'Yes (+25%)', mult: 1.25 }] },
      stream: { key: 'stream', label: 'Live stream of the session', choices: [{ label: 'No', add: 0 }, { label: 'Yes', add: 9 }] },
    });
    q(`UPDATE games SET tagline = 'Warzone wins, ranked, camo grinds', sort = 1, badge = 'Hot' WHERE id = ?`).run(cod.id);
    q(`UPDATE services SET title = 'Multiplayer Ranked Play Boost' WHERE game_id = ? AND title = 'Ranked Play Boost'`).run(cod.id);
  }
  q(`INSERT INTO migrations(name) VALUES ('catalog-cod-valorant')`).run();
  console.log('Catalog updated: only Call of Duty (incl. Warzone) and Valorant are shown. Hidden games can be shown again in Admin → Games & services.');
}

// ---------- app ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.set('trust proxy', 1); // Railway sits behind a proxy that terminates HTTPS

// Marks an order paid exactly once (called from the webhook and from the return-page check)
function markPaid(orderId, session) {
  const r = q(`UPDATE orders SET status='paid', stripe_payment_intent=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='pending_payment'`)
    .run(session?.payment_intent ? String(session.payment_intent) : null, orderId);
  if (!r.changes) return false;
  addMessage(orderId, null, 'Payment received. Your order is confirmed – a pro will be assigned shortly and will say hi right here.', 1);
  broadcastOrder(orderId);
  return true;
}
function handlePaidSession(session) {
  const orderId = Number(session.metadata?.order_id);
  const o = orderId && q(`SELECT * FROM orders WHERE id = ?`).get(orderId);
  if (!o || o.stripe_session_id !== session.id || session.payment_status !== 'paid') return false;
  if (Math.round(o.total * 100) !== session.amount_total || session.currency !== CURRENCY) {
    console.error(`Amount mismatch on order ${orderId}: expected ${o.total} ${CURRENCY}, got ${session.amount_total} ${session.currency}`);
    return false;
  }
  return markPaid(orderId, session);
}

// Stripe webhook – must read the raw body, so it is registered before express.json()
app.post('/api/stripe/webhook', express.raw({ type: 'application/json' }), (req, res) => {
  if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return res.status(400).send('Webhook not configured');
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (e) {
    console.error('Stripe webhook signature failed:', e.message);
    return res.status(400).send('Bad signature');
  }
  if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
    const s = event.data.object;
    if (s.metadata?.type === 'topup') wallet.handleTopupSession(s); else handlePaidSession(s);
  }
  res.json({ received: true });
});

app.use(express.json({ limit: '200kb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));
app.use((req, _res, next) => { req.user = userFromToken(req.cookies.sid); next(); });

const need = (...roles) => (req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Please log in' });
  if (roles.length && !roles.includes(req.user.role)) return res.status(403).json({ error: 'Not allowed' });
  next();
};
const wrap = fn => (req, res) => { try { fn(req, res); } catch (e) { console.error(e); res.status(400).json({ error: e.message }); } };

function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  q(`INSERT INTO sessions(token,user_id) VALUES (?,?)`).run(token, userId);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', secure: PROD, maxAge: 30 * 864e5 });
}

// auth
app.get('/api/me', (req, res) => res.json({ user: publicUser(req.user), payments: PAYMENTS, currency: CURRENCY }));
app.post('/api/register', wrap((req, res) => {
  const { name, email, password } = req.body || {};
  if (!name || !email || !password || password.length < 6) return res.status(400).json({ error: 'Name, email and a password of at least 6 characters are required' });
  if (q(`SELECT id FROM users WHERE email = ?`).get(email.toLowerCase())) return res.status(400).json({ error: 'Email already registered' });
  const id = q(`INSERT INTO users(email,name,password_hash) VALUES (?,?,?)`).run(email.toLowerCase(), name.trim(), hashPassword(password)).lastInsertRowid;
  startSession(res, id);
  res.json({ user: publicUser(q(`SELECT * FROM users WHERE id = ?`).get(id)) });
}));
app.post('/api/login', wrap((req, res) => {
  const { email, password } = req.body || {};
  const u = q(`SELECT * FROM users WHERE email = ?`).get(String(email || '').toLowerCase());
  if (!u || !verifyPassword(String(password || ''), u.password_hash)) return res.status(401).json({ error: 'Wrong email or password' });
  startSession(res, u.id);
  res.json({ user: publicUser(u) });
}));
app.post('/api/logout', (req, res) => {
  if (req.cookies.sid) q(`DELETE FROM sessions WHERE token = ?`).run(req.cookies.sid);
  res.clearCookie('sid'); res.json({ ok: true });
});

// catalog
app.get('/api/games', (req, res) => res.json(q(`
  SELECT g.*, COUNT(s.id) AS services, MIN(s.base_price) AS from_price
  FROM games g LEFT JOIN services s ON s.game_id = g.id AND s.active = 1 WHERE g.active = 1 GROUP BY g.id ORDER BY g.sort, g.name`).all()));
// admin: every game, also hidden ones
app.get('/api/admin/games', need('admin'), (req, res) => res.json(q(`SELECT g.*, (SELECT COUNT(*) FROM services s WHERE s.game_id = g.id) AS services FROM games g ORDER BY g.active DESC, g.sort, g.name`).all()));
app.get('/api/games/:slug', (req, res) => {
  const g = q(`SELECT * FROM games WHERE slug = ? AND active = 1`).get(req.params.slug);
  if (!g) return res.status(404).json({ error: 'Not found' });
  res.json({ ...g, services: q(`SELECT * FROM services WHERE game_id = ? AND active = 1 ORDER BY popular DESC, base_price`).all(g.id) });
});
app.get('/api/popular', (req, res) => res.json(q(`
  SELECT s.*, g.name AS game_name, g.slug AS game_slug, g.color FROM services s JOIN games g ON g.id = s.game_id
  WHERE s.popular = 1 AND s.active = 1 AND g.active = 1 LIMIT 8`).all()));
app.get('/api/services/:id', (req, res) => {
  const s = q(`SELECT s.*, g.name AS game_name, g.slug AS game_slug, g.color FROM services s JOIN games g ON g.id = s.game_id WHERE s.id = ? AND s.active = 1 AND g.active = 1`).get(req.params.id);
  s ? res.json(s) : res.status(404).json({ error: 'Not found' });
});
app.get('/api/stats', (req, res) => {
  const r = q(`SELECT ROUND(AVG(rating),1) avg, COUNT(*) n FROM reviews`).get();
  res.json({
    prosOnline: onlinePros.size,
    completed: q(`SELECT COUNT(*) n FROM orders WHERE status = 'completed'`).get().n,
    rating: r.avg || 5, reviews: r.n,
  });
});
app.get('/api/reviews', (req, res) => res.json(q(`
  SELECT r.rating, r.body, r.created_at, u.name FROM reviews r LEFT JOIN users u ON u.id = r.user_id ORDER BY r.id DESC LIMIT 6`).all()));

// orders
app.post('/api/quote', wrap((req, res) => {
  const s = q(`SELECT * FROM services WHERE id = ?`).get(req.body.service_id);
  if (!s) return res.status(404).json({ error: 'Service not found' });
  res.json(priceFor(s, req.body.options));
}));
app.post('/api/orders', need(), wrap((req, res) => {
  const s = q(`SELECT s.*, g.name AS game_name FROM services s JOIN games g ON g.id = s.game_id WHERE s.id = ? AND s.active = 1 AND g.active = 1`).get(req.body.service_id);
  if (!s) return res.status(404).json({ error: 'Service not found' });
  const { total, picked } = priceFor(s, req.body.options);
  const id = q(`INSERT INTO orders(user_id,service_id,service_title,game_name,options_json,notes,total) VALUES (?,?,?,?,?,?,?)`)
    .run(req.user.id, s.id, s.title, s.game_name, JSON.stringify(picked), String(req.body.notes || '').slice(0, 1000), total).lastInsertRowid;
  res.json({ id });
}));
// Payment: Stripe Checkout is the only way to pay
app.post('/api/orders/:id/pay', need(), async (req, res) => {
  try {
    const o = orderFull(req.params.id);
    if (!o || o.user_id !== req.user.id) return res.status(404).json({ error: 'Not found' });
    if (o.status !== 'pending_payment') return res.status(400).json({ error: 'Order is already paid' });
    if (!stripe) return res.status(503).json({ error: 'Payments are not available right now. Please contact support.' });
    const base = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: req.user.email,
      client_reference_id: String(o.id),
      metadata: { order_id: String(o.id) },
      payment_intent_data: { metadata: { order_id: String(o.id) } },
      line_items: [{
        quantity: 1,
        price_data: {
          currency: CURRENCY,
          unit_amount: Math.round(o.total * 100),
          product_data: { name: `${o.game_name} – ${o.service_title}`, description: `Order #${o.id}` },
        },
      }],
      success_url: `${base}/orders/${o.id}?paid=1`,
      cancel_url: `${base}/checkout/${o.id}`,
    });
    q(`UPDATE orders SET stripe_session_id=? WHERE id=?`).run(session.id, o.id);
    res.json({ url: session.url });
  } catch (e) {
    console.error('Stripe checkout error:', e.message);
    res.status(500).json({ error: 'Could not start payment. Please try again.' });
  }
});
// Called when the customer returns from Stripe, in case the webhook has not arrived yet
app.post('/api/orders/:id/verify-payment', need(), async (req, res) => {
  try {
    const o = q(`SELECT * FROM orders WHERE id = ?`).get(req.params.id);
    if (!o || o.user_id !== req.user.id) return res.status(404).json({ error: 'Not found' });
    if (o.status !== 'pending_payment' || !stripe || !o.stripe_session_id) return res.json({ status: o.status });
    const session = await stripe.checkout.sessions.retrieve(o.stripe_session_id);
    handlePaidSession(session);
    res.json({ status: q(`SELECT status FROM orders WHERE id = ?`).get(o.id).status });
  } catch (e) {
    console.error('Stripe verify error:', e.message);
    res.status(500).json({ error: 'Could not check payment' });
  }
});
app.get('/api/orders', need(), (req, res) => {
  const u = req.user;
  const base = `SELECT o.*, c.name AS customer_name, p.name AS pro_name,
    (SELECT body FROM messages m WHERE m.order_id = o.id ORDER BY m.id DESC LIMIT 1) AS last_message
    FROM orders o JOIN users c ON c.id = o.user_id LEFT JOIN users p ON p.id = o.pro_id`;
  if (u.role === 'admin') return res.json(q(base + ` ORDER BY o.id DESC`).all());
  if (u.role === 'pro') return res.json(q(base + ` WHERE o.pro_id = ? ORDER BY o.id DESC`).all(u.id));
  res.json(q(base + ` WHERE o.user_id = ? ORDER BY o.id DESC`).all(u.id));
});
app.get('/api/orders/available', need('pro', 'admin'), (req, res) => {
  const rows = q(`SELECT o.*, c.name AS customer_name FROM orders o JOIN users c ON c.id = o.user_id WHERE o.status = 'paid' AND o.pro_id IS NULL ORDER BY o.id`).all();
  res.json(req.user.role === 'pro' ? rows.filter(o => proCanTake(req.user, o.service_id)) : rows);
});
// The pro's own access, shown in the pro panel
app.get('/api/pro/access', need('pro'), (req, res) => {
  const list = allowedList(req.user);
  const services = q(`SELECT s.id, s.title, g.name AS game_name FROM services s JOIN games g ON g.id = s.game_id ORDER BY g.sort, s.id`).all();
  res.json({ all: list === null, lobby: !!req.user.lobby_allowed, services: list === null ? services : services.filter(s => list.includes(s.id)) });
});
// Admin: read / set which services a pro may get, and whether they may open Warzone lobbies
app.get('/api/admin/pros/:id/access', need('admin'), (req, res) => {
  const p = q(`SELECT id, name, role, allowed_services, lobby_allowed FROM users WHERE id = ?`).get(req.params.id);
  if (!p || p.role !== 'pro') return res.status(404).json({ error: 'Pro not found' });
  res.json({ id: p.id, name: p.name, all: allowedList(p) === null, service_ids: allowedList(p) || [], lobby: !!p.lobby_allowed,
    services: q(`SELECT s.id, s.title, s.active, g.name AS game_name, g.active AS game_active FROM services s JOIN games g ON g.id = s.game_id ORDER BY g.active DESC, g.sort, s.id`).all() });
});
app.post('/api/admin/pros/:id/access', need('admin'), wrap((req, res) => {
  const p = q(`SELECT id, role FROM users WHERE id = ?`).get(req.params.id);
  if (!p || p.role !== 'pro') return res.status(404).json({ error: 'Pro not found' });
  const ids = (req.body.service_ids || []).map(Number).filter(Number.isInteger);
  q(`UPDATE users SET allowed_services = ?, lobby_allowed = ? WHERE id = ?`).run(req.body.all ? null : JSON.stringify(ids), req.body.lobby ? 1 : 0, p.id);
  io.to('user:' + p.id).emit('notify-lobby', { text: '🔧 An admin updated which services you can take' });
  res.json({ ok: true });
}));
app.get('/api/orders/:id', need(), (req, res) => {
  const o = orderFull(req.params.id);
  if (!canAccess(req.user, o)) return res.status(404).json({ error: 'Not found' });
  const messages = q(`SELECT m.*, u.name AS user_name, u.role AS user_role FROM messages m LEFT JOIN users u ON u.id = m.user_id WHERE m.order_id = ? ORDER BY m.id`).all(o.id);
  const review = q(`SELECT * FROM reviews WHERE order_id = ?`).get(o.id);
  res.json({ order: o, messages, review });
});
app.post('/api/orders/:id/claim', need('pro'), wrap((req, res) => {
  const ord = q(`SELECT service_id FROM orders WHERE id = ?`).get(req.params.id);
  if (!ord) return res.status(404).json({ error: 'Order not found' });
  if (!proCanTake(req.user, ord.service_id)) return res.status(403).json({ error: 'You are not allowed to take orders for this service' });
  const r = q(`UPDATE orders SET pro_id=?, status='in_progress', updated_at=CURRENT_TIMESTAMP WHERE id=? AND status='paid' AND pro_id IS NULL`).run(req.user.id, req.params.id);
  if (!r.changes) return res.status(400).json({ error: 'Order was already taken' });
  addMessage(Number(req.params.id), null, `${req.user.name} has been assigned to your order.`, 1);
  io.to('pros').emit('order-taken', Number(req.params.id));
  res.json(broadcastOrder(req.params.id));
}));
app.post('/api/orders/:id/assign', need('admin'), wrap((req, res) => {
  const pro = q(`SELECT * FROM users WHERE id = ? AND role = 'pro'`).get(req.body.pro_id);
  const o = orderFull(req.params.id);
  if (!o) return res.status(404).json({ error: 'Not found' });
  if (!pro) {
    q(`UPDATE orders SET pro_id=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(o.id);
    addMessage(o.id, null, 'The pro was unassigned from this order.', 1);
  } else {
    const status = o.status === 'paid' ? 'in_progress' : o.status;
    q(`UPDATE orders SET pro_id=?, status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(pro.id, status, o.id);
    addMessage(o.id, null, `${pro.name} has been assigned to your order.`, 1);
    io.to('pros').emit('order-taken', o.id);
  }
  res.json(broadcastOrder(o.id));
}));
app.post('/api/orders/:id/status', need('pro', 'admin'), async (req, res) => {
  try {
  const o = orderFull(req.params.id);
  if (!canAccess(req.user, o)) return res.status(404).json({ error: 'Not found' });
  let { status, progress } = req.body;
  if (status && !STATUSES.includes(status)) return res.status(400).json({ error: 'Bad status' });
  if (status && req.user.role === 'pro' && !['in_progress', 'completed'].includes(status)) return res.status(403).json({ error: 'Pros can only set in progress / completed' });
  // Admin marking a Stripe-paid order as refunded sends the money back through Stripe
  if (status === 'refunded' && o.status !== 'refunded' && o.stripe_payment_intent) {
    if (!stripe) return res.status(400).json({ error: 'Stripe is not configured, cannot refund' });
    try {
      await stripe.refunds.create({ payment_intent: o.stripe_payment_intent, metadata: { order_id: String(o.id) } });
    } catch (e) {
      return res.status(400).json({ error: 'Stripe refund failed: ' + e.message });
    }
  }
  status = status || o.status;
  progress = Math.max(0, Math.min(100, progress === undefined ? o.progress : Number(progress)));
  if (status === 'completed') progress = 100;
  q(`UPDATE orders SET status=?, progress=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`).run(status, progress, o.id);
  if (status !== o.status) wallet.onOrderStatus(o, status); // pro earnings (80%) on completion, reversed on refund
  if (status !== o.status) addMessage(o.id, null, status === 'completed'
    ? `Order completed! 🎉 Thank you for your order. Please rate ${o.pro_name || 'your pro'} – the review form is on the left side of this page.`
    : `Order status changed: ${STATUS_LABEL[status]}.`, 1);
  else if (progress !== o.progress) addMessage(o.id, null, `Progress updated to ${progress}%.`, 1);
  res.json(broadcastOrder(o.id));
  } catch (e) { console.error(e); res.status(400).json({ error: e.message }); }
});
app.post('/api/orders/:id/review', need(), wrap((req, res) => {
  const o = orderFull(req.params.id);
  if (!o || o.user_id !== req.user.id || o.status !== 'completed') return res.status(400).json({ error: 'You can review completed orders only' });
  const rating = Math.max(1, Math.min(5, Number(req.body.rating) || 5));
  q(`INSERT INTO reviews(order_id,user_id,pro_id,rating,body) VALUES (?,?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET rating=excluded.rating, body=excluded.body, pro_id=excluded.pro_id`)
    .run(o.id, req.user.id, o.pro_id, rating, String(req.body.body || '').slice(0, 500));
  if (o.pro_id) io.to('user:' + o.pro_id).emit('notify-lobby', { text: `⭐ ${req.user.name} rated order #${o.id} ${rating}/5` });
  res.json({ ok: true });
}));

// admin
app.get('/api/admin/stats', need('admin'), (req, res) => {
  const one = sql => q(sql).get();
  res.json({
    revenue: one(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE status IN ('paid','in_progress','completed')`).v,
    revenue30: one(`SELECT COALESCE(SUM(total),0) v FROM orders WHERE status IN ('paid','in_progress','completed') AND created_at >= datetime('now','-30 days')`).v,
    orders: one(`SELECT COUNT(*) v FROM orders`).v,
    waiting: one(`SELECT COUNT(*) v FROM orders WHERE status='paid' AND pro_id IS NULL`).v,
    active: one(`SELECT COUNT(*) v FROM orders WHERE status='in_progress'`).v,
    completed: one(`SELECT COUNT(*) v FROM orders WHERE status='completed'`).v,
    customers: one(`SELECT COUNT(*) v FROM users WHERE role='customer'`).v,
    pros: one(`SELECT COUNT(*) v FROM users WHERE role='pro'`).v,
    prosOnline: onlinePros.size,
    byStatus: q(`SELECT status, COUNT(*) n FROM orders GROUP BY status`).all(),
    topPros: q(`SELECT u.name, COUNT(o.id) n, COALESCE(SUM(o.total),0) v FROM users u LEFT JOIN orders o ON o.pro_id = u.id AND o.status='completed' WHERE u.role='pro' GROUP BY u.id ORDER BY n DESC LIMIT 5`).all(),
  });
});
app.get('/api/admin/users', need('admin'), (req, res) => res.json(q(`
  SELECT u.id, u.email, u.name, u.role, u.created_at, u.credit, u.earnings, u.allowed_services, u.lobby_allowed,
    (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS orders,
    (SELECT COUNT(*) FROM orders o WHERE o.pro_id = u.id) AS jobs
  FROM users u ORDER BY u.id DESC`).all().map(u => ({ ...u, online: onlinePros.has(u.id) || onlineUsers.has(u.id) }))));
app.post('/api/admin/users', need('admin'), wrap((req, res) => {
  const { name, email, password, role = 'pro' } = req.body;
  if (!name || !email || !password) return res.status(400).json({ error: 'Name, email and password are required' });
  if (!['customer', 'pro', 'admin'].includes(role)) return res.status(400).json({ error: 'Bad role' });
  const id = q(`INSERT INTO users(email,name,password_hash,role) VALUES (?,?,?,?)`).run(email.toLowerCase(), name, hashPassword(password), role).lastInsertRowid;
  res.json({ id });
}));
app.post('/api/admin/users/:id/role', need('admin'), wrap((req, res) => {
  if (!['customer', 'pro', 'admin'].includes(req.body.role)) return res.status(400).json({ error: 'Bad role' });
  if (Number(req.params.id) === req.user.id) return res.status(400).json({ error: 'You cannot change your own role' });
  q(`UPDATE users SET role=? WHERE id=?`).run(req.body.role, req.params.id);
  res.json({ ok: true });
}));
app.get('/api/admin/services', need('admin'), (req, res) => res.json(q(`SELECT s.*, g.name AS game_name FROM services s JOIN games g ON g.id = s.game_id ORDER BY g.sort, s.id`).all()));
app.post('/api/admin/games', need('admin'), wrap((req, res) => {
  const { id, slug, name, tagline = '', color = '#7c5cff', badge = '', sort = 0, active = 1 } = req.body;
  if (!slug || !name) return res.status(400).json({ error: 'Slug and name are required' });
  if (id) q(`UPDATE games SET slug=?,name=?,tagline=?,color=?,badge=?,sort=?,active=? WHERE id=?`).run(slug, name, tagline, color, badge, sort, active ? 1 : 0, id);
  else q(`INSERT INTO games(slug,name,tagline,color,badge,sort,active) VALUES (?,?,?,?,?,?,?)`).run(slug, name, tagline, color, badge, sort, active ? 1 : 0);
  res.json({ ok: true });
}));
app.delete('/api/admin/games/:id', need('admin'), wrap((req, res) => { q(`DELETE FROM games WHERE id=?`).run(req.params.id); res.json({ ok: true }); }));
app.post('/api/admin/services', need('admin'), wrap((req, res) => {
  const { id, game_id, title, description = '', base_price, eta = '', options_json = '[]', popular = 0, active = 1 } = req.body;
  JSON.parse(options_json); // validate
  if (!game_id || !title || base_price === undefined) return res.status(400).json({ error: 'Game, title and price are required' });
  if (id) q(`UPDATE services SET game_id=?,title=?,description=?,base_price=?,eta=?,options_json=?,popular=?,active=? WHERE id=?`).run(game_id, title, description, Number(base_price), eta, options_json, popular ? 1 : 0, active ? 1 : 0, id);
  else q(`INSERT INTO services(game_id,title,description,base_price,eta,options_json,popular,active) VALUES (?,?,?,?,?,?,?,?)`).run(game_id, title, description, Number(base_price), eta, options_json, popular ? 1 : 0, active ? 1 : 0);
  res.json({ ok: true });
}));
app.delete('/api/admin/services/:id', need('admin'), wrap((req, res) => { q(`DELETE FROM services WHERE id=?`).run(req.params.id); res.json({ ok: true }); }));

// account credit, Warzone lobbies, pro earnings and payouts
const wallet = require('./wallet-lobbies')({ app, db, q, io, need, wrap, stripe, CURRENCY });

app.get(/^\/(?!api|socket\.io).*/, (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ---------- realtime chat ----------
const onlinePros = new Map();   // userId -> socket count
const onlineUsers = new Map();
const inc = (m, id, d) => { const n = (m.get(id) || 0) + d; n > 0 ? m.set(id, n) : m.delete(id); };

io.use((socket, next) => {
  socket.user = userFromToken(parseCookies(socket.handshake.headers.cookie).sid);
  next();
});
io.on('connection', socket => {
  const u = socket.user;
  if (u) {
    socket.join('user:' + u.id);
    if (u.role === 'pro') { socket.join('pros'); inc(onlinePros, u.id, 1); }
    else inc(onlineUsers, u.id, 1);
    if (u.role === 'admin') socket.join('admins');
    io.emit('pros-online', onlinePros.size);
  }
  socket.on('join', (orderId, ack) => {
    const o = orderFull(orderId);
    if (!canAccess(u, o)) return ack && ack({ error: 'No access' });
    [...socket.rooms].filter(r => r.startsWith('order:')).forEach(r => socket.leave(r));
    socket.join('order:' + o.id);
    ack && ack({ ok: true });
  });
  socket.on('message', ({ orderId, body }, ack) => {
    const o = orderFull(orderId);
    body = String(body || '').trim().slice(0, 2000);
    if (!body || !canAccess(u, o)) return ack && ack({ error: 'Cannot send' });
    addMessage(o.id, u.id, body);
    ack && ack({ ok: true });
  });
  socket.on('typing', orderId => {
    if (u) socket.to('order:' + orderId).emit('typing', { orderId, name: u.name });
  });
  socket.on('disconnect', () => {
    if (!u) return;
    if (u.role === 'pro') inc(onlinePros, u.id, -1); else inc(onlineUsers, u.id, -1);
    io.emit('pros-online', onlinePros.size);
  });
});

server.listen(PORT, () => console.log(`CarryForge running on http://localhost:${PORT}`));
