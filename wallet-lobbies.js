// Account credit (wallet) + Warzone pro lobbies with hourly billing
// Customers top up credit, join a pro's lobby (max 3), time is logged per session,
// and the pro charges the logged time manually from the customer's credit.

module.exports = function setup(ctx) {
  const { app, db, q, io, need, wrap, stripe, CURRENCY } = ctx;

  // ---------- schema ----------
  try { db.exec(`ALTER TABLE users ADD COLUMN credit REAL NOT NULL DEFAULT 0`); } catch { /* exists */ }
  db.exec(`
  CREATE TABLE IF NOT EXISTS credit_transactions(
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
    amount REAL NOT NULL, balance_after REAL NOT NULL, type TEXT NOT NULL, note TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS credit_topups(
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount REAL NOT NULL,
    stripe_session_id TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS lobbies(
    id INTEGER PRIMARY KEY, pro_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL, mode TEXT DEFAULT '', description TEXT DEFAULT '', join_info TEXT DEFAULT '',
    hourly_rate REAL NOT NULL, max_players INTEGER NOT NULL DEFAULT 3, status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL, closed_at INTEGER);
  CREATE TABLE IF NOT EXISTS lobby_charges(
    id INTEGER PRIMARY KEY, lobby_id INTEGER NOT NULL REFERENCES lobbies(id), pro_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL, seconds INTEGER NOT NULL, amount REAL NOT NULL, waived INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS lobby_sessions(
    id INTEGER PRIMARY KEY, lobby_id INTEGER NOT NULL REFERENCES lobbies(id), user_id INTEGER NOT NULL REFERENCES users(id),
    gamer_tag TEXT DEFAULT '', rate REAL NOT NULL, joined_at INTEGER NOT NULL, left_at INTEGER,
    left_reason TEXT, charge_id INTEGER REFERENCES lobby_charges(id));
  CREATE INDEX IF NOT EXISTS ls_open ON lobby_sessions(lobby_id, user_id, charge_id);
  `);

  // pro earnings (80/20 split) and payouts
  for (const col of ['earnings REAL NOT NULL DEFAULT 0', `payout_method TEXT DEFAULT ''`, 'stripe_account_id TEXT']) {
    try { db.exec(`ALTER TABLE users ADD COLUMN ${col}`); } catch { /* exists */ }
  }
  try { db.exec(`ALTER TABLE payouts ADD COLUMN error TEXT`); } catch { /* exists or table not created yet */ }
  try { db.exec(`ALTER TABLE orders ADD COLUMN pro_earning_id INTEGER`); } catch { /* exists */ }
  db.exec(`
  CREATE TABLE IF NOT EXISTS earnings_transactions(
    id INTEGER PRIMARY KEY, pro_id INTEGER NOT NULL REFERENCES users(id), amount REAL NOT NULL, balance_after REAL NOT NULL,
    gross REAL DEFAULT 0, fee REAL DEFAULT 0, type TEXT NOT NULL, note TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  CREATE TABLE IF NOT EXISTS payouts(
    id INTEGER PRIMARY KEY, pro_id INTEGER NOT NULL REFERENCES users(id), amount REAL NOT NULL, method TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', reference TEXT DEFAULT '', error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, done_at TEXT);
  `);
  const FEE_PCT = Number(process.env.PLATFORM_FEE_PERCENT ?? 20);   // site owner's share
  const PAYOUT_MIN = Number(process.env.PAYOUT_MINIMUM ?? 250);     // pro is paid out when balance reaches this

  // reviews of pros: one per completed order (order_id) or per finished lobby session (lobby_charge_id)
  for (const col of ['pro_id INTEGER', 'lobby_charge_id INTEGER']) {
    try { db.exec(`ALTER TABLE reviews ADD COLUMN ${col}`); } catch { /* exists */ }
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS reviews_lobby_charge ON reviews(lobby_charge_id);
           UPDATE reviews SET pro_id = (SELECT pro_id FROM orders WHERE orders.id = reviews.order_id) WHERE pro_id IS NULL AND order_id IS NOT NULL;`);
  const proRating = proId => q(`SELECT ROUND(AVG(rating),1) AS avg, COUNT(*) AS count FROM reviews WHERE pro_id = ?`).get(proId);

  const MODES = ['Battle Royale', 'Resurgence', 'Ranked', 'Plunder', 'DMZ / Other'];
  const now = () => Math.floor(Date.now() / 1000);
  const r2 = n => Math.round(n * 100) / 100;
  function tx(fn) {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  // Changes a user's credit and writes a ledger row. Must be called inside tx().
  function changeCredit(userId, amount, type, note) {
    const u = q(`SELECT credit FROM users WHERE id = ?`).get(userId);
    if (!u) throw new Error('User not found');
    const after = r2(u.credit + amount);
    if (after < 0) throw new Error('Not enough credit');
    q(`UPDATE users SET credit = ? WHERE id = ?`).run(after, userId);
    q(`INSERT INTO credit_transactions(user_id, amount, balance_after, type, note) VALUES (?,?,?,?,?)`).run(userId, r2(amount), after, type, note);
    io.to('user:' + userId).emit('wallet', { credit: after });
    return after;
  }
  const lobbiesChanged = () => io.emit('lobbies-changed');

  // Changes a pro's earned balance. Must be called inside tx().
  function changeEarnings(proId, amount, type, note, gross = 0, fee = 0) {
    const u = q(`SELECT earnings FROM users WHERE id = ?`).get(proId);
    const after = r2(u.earnings + amount);
    q(`UPDATE users SET earnings = ? WHERE id = ?`).run(after, proId);
    return q(`INSERT INTO earnings_transactions(pro_id, amount, balance_after, gross, fee, type, note) VALUES (?,?,?,?,?,?,?)`)
      .run(proId, r2(amount), after, r2(gross), r2(fee), type, note).lastInsertRowid;
  }
  // Splits a customer payment: pro gets (100 - FEE_PCT)%, the site keeps FEE_PCT%. Must be called inside tx().
  function creditPro(proId, gross, type, note) {
    const fee = r2(gross * FEE_PCT / 100);
    const id = changeEarnings(proId, gross - fee, type, note, gross, fee);
    io.to('user:' + proId).emit('earnings');
    return id;
  }
  // Payout flow:  pro requests withdrawal ('pending' = waiting for admin)  ->  admin approves ('approved')
  //               -> money is sent (Stripe Connect automatically, or admin marks it paid) ('paid')
  //               or admin rejects ('rejected', amount goes back to the pro's balance)
  const OPEN_PAYOUT = `status IN ('pending','approved')`;
  // Tells the pro when their balance is high enough to request a withdrawal
  function notifyIfEligible(proId) {
    const u = q(`SELECT earnings FROM users WHERE id = ?`).get(proId);
    if (u.earnings < PAYOUT_MIN || q(`SELECT 1 FROM payouts WHERE pro_id = ? AND ${OPEN_PAYOUT}`).get(proId)) return;
    io.to('user:' + proId).emit('notify-lobby', { text: `💰 Your balance is ${u.earnings} – you can now request a withdrawal` });
  }

  // After admin approval: transfers the money to the pro's connected Stripe account (Stripe Connect Express).
  // Stripe then pays it out to the pro's bank automatically. If the pro has not connected Stripe,
  // or the transfer fails (e.g. platform balance not yet available), it stays 'approved' and is retried hourly.
  const transferring = new Set();
  async function tryAutoTransfer(payoutId) {
    if (!stripe || transferring.has(payoutId)) return false;
    const p = q(`SELECT p.*, u.stripe_account_id FROM payouts p JOIN users u ON u.id = p.pro_id WHERE p.id = ? AND p.status = 'approved'`).get(payoutId);
    if (!p || !p.stripe_account_id) return false;
    transferring.add(payoutId);
    try {
      const acct = await stripe.accounts.retrieve(p.stripe_account_id);
      if (acct.capabilities?.transfers !== 'active') {
        q(`UPDATE payouts SET error = ? WHERE id = ?`).run('Stripe account setup not finished', p.id);
        return false;
      }
      const t = await stripe.transfers.create({
        amount: Math.round(p.amount * 100), currency: CURRENCY, destination: p.stripe_account_id,
        description: `Payout #${p.id}`, metadata: { payout_id: String(p.id), pro_id: String(p.pro_id) },
      }, { idempotencyKey: 'payout-' + p.id });
      q(`UPDATE payouts SET status = 'paid', method = 'Stripe (automatic)', reference = ?, error = NULL, done_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'approved'`).run(t.id, p.id);
      io.to('user:' + p.pro_id).emit('notify-lobby', { text: `✅ Withdrawal of ${p.amount} sent to your Stripe account` });
      io.to('user:' + p.pro_id).emit('earnings');
      io.to('admins').emit('earnings');
      return true;
    } catch (e) {
      console.error(`Auto payout #${payoutId} failed:`, e.message);
      q(`UPDATE payouts SET error = ? WHERE id = ?`).run(String(e.message).slice(0, 300), payoutId);
      return false;
    } finally { transferring.delete(payoutId); }
  }
  function retryPendingPayouts(proId) {
    const rows = proId
      ? q(`SELECT p.id FROM payouts p JOIN users u ON u.id = p.pro_id WHERE p.status = 'approved' AND u.stripe_account_id IS NOT NULL AND p.pro_id = ?`).all(proId)
      : q(`SELECT p.id FROM payouts p JOIN users u ON u.id = p.pro_id WHERE p.status = 'pending' AND u.stripe_account_id IS NOT NULL`).all();
    rows.forEach(r => tryAutoTransfer(r.id));
  }
  if (stripe) setInterval(() => retryPendingPayouts(), 60 * 60 * 1000).unref(); // hourly retry
  // Called by server.js when an order changes status
  function onOrderStatus(order, newStatus) {
    if (newStatus === 'completed' && order.pro_id && !order.pro_earning_id) {
      tx(() => {
        const eid = creditPro(order.pro_id, order.total, 'order', `Order #${order.id} completed`);
        q(`UPDATE orders SET pro_earning_id = ? WHERE id = ?`).run(eid, order.id);
      });
      notifyIfEligible(order.pro_id);
    }
    if (['refunded', 'cancelled'].includes(newStatus) && order.pro_earning_id) {
      const e = q(`SELECT * FROM earnings_transactions WHERE id = ?`).get(order.pro_earning_id);
      tx(() => {
        changeEarnings(e.pro_id, -e.amount, 'reversal', `Order #${order.id} ${newStatus}`, -e.gross, -e.fee);
        q(`UPDATE orders SET pro_earning_id = NULL WHERE id = ?`).run(order.id);
      });
    }
  }

  // Uncharged time for one customer in one lobby (closed segments + running segment)
  function unbilled(lobbyId, userId, t = now()) {
    const rows = q(`SELECT * FROM lobby_sessions WHERE lobby_id = ? AND user_id = ? AND charge_id IS NULL`).all(lobbyId, userId);
    let seconds = 0, amount = 0, closedSeconds = 0, closedAmount = 0, active = null;
    for (const s of rows) {
      const d = Math.max(0, (s.left_at ?? t) - s.joined_at);
      seconds += d; amount += d / 3600 * s.rate;
      if (s.left_at == null) active = s; else { closedSeconds += d; closedAmount += d / 3600 * s.rate; }
    }
    return { rows, seconds, amount: r2(amount), closedSeconds, closedAmount, active };
  }
  function activeSession(userId) {
    return q(`SELECT s.*, l.title, l.pro_id FROM lobby_sessions s JOIN lobbies l ON l.id = s.lobby_id WHERE s.user_id = ? AND s.left_at IS NULL`).get(userId);
  }
  // zero-length leftovers (e.g. leaving the same second a charge split the session) have nothing to bill
  const dropEmpty = () => q(`DELETE FROM lobby_sessions WHERE left_at IS NOT NULL AND left_at <= joined_at AND charge_id IS NULL`).run();
  function leave(sessionId, reason) {
    q(`UPDATE lobby_sessions SET left_at = ?, left_reason = ? WHERE id = ? AND left_at IS NULL`).run(now(), reason, sessionId);
    dropEmpty();
  }
  function ownLobby(req, res) {
    const l = q(`SELECT * FROM lobbies WHERE id = ?`).get(req.params.id);
    if (!l || (l.pro_id !== req.user.id && req.user.role !== 'admin')) { res.status(404).json({ error: 'Lobby not found' }); return null; }
    return l;
  }

  // ---------- wallet ----------
  app.get('/api/wallet', need(), (req, res) => {
    const u = q(`SELECT credit FROM users WHERE id = ?`).get(req.user.id);
    const sessions = q(`SELECT s.*, l.title, l.mode, p.name AS pro_name, c.waived, c.amount AS charged_amount
      FROM lobby_sessions s JOIN lobbies l ON l.id = s.lobby_id JOIN users p ON p.id = l.pro_id
      LEFT JOIN lobby_charges c ON c.id = s.charge_id WHERE s.user_id = ? ORDER BY s.id DESC LIMIT 100`).all(req.user.id);
    const lobbyVisits = q(`SELECT c.id, c.amount, c.seconds, c.waived, c.created_at, l.title, p.name AS pro_name, r.rating, r.body AS review
      FROM lobby_charges c JOIN lobbies l ON l.id = c.lobby_id JOIN users p ON p.id = c.pro_id LEFT JOIN reviews r ON r.lobby_charge_id = c.id
      WHERE c.user_id = ? ORDER BY c.id DESC LIMIT 50`).all(req.user.id);
    res.json({
      credit: u.credit, now: now(), lobbyVisits,
      transactions: q(`SELECT * FROM credit_transactions WHERE user_id = ? ORDER BY id DESC LIMIT 100`).all(req.user.id),
      sessions,
    });
  });

  app.post('/api/wallet/topup', need(), async (req, res) => {
    try {
      const amount = r2(Number(req.body.amount));
      if (!(amount >= 5 && amount <= 1000)) return res.status(400).json({ error: 'Top-up must be between 5 and 1000' });
      // Credit can only be bought through Stripe Checkout
      if (!stripe) return res.status(503).json({ error: 'Payments are not available right now' });
      const id = q(`INSERT INTO credit_topups(user_id, amount) VALUES (?,?)`).run(req.user.id, amount).lastInsertRowid;
      const base = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
      const session = await stripe.checkout.sessions.create({
        mode: 'payment',
        customer_email: req.user.email,
        metadata: { type: 'topup', topup_id: String(id) },
        line_items: [{ quantity: 1, price_data: { currency: CURRENCY, unit_amount: Math.round(amount * 100), product_data: { name: 'Account credit' } } }],
        success_url: `${base}/wallet?topup=${id}`,
        cancel_url: `${base}/wallet`,
      });
      q(`UPDATE credit_topups SET stripe_session_id=? WHERE id=?`).run(session.id, id);
      res.json({ url: session.url });
    } catch (e) {
      console.error('Top-up error:', e.message);
      res.status(500).json({ error: 'Could not start payment' });
    }
  });

  // Called from the Stripe webhook / return check for sessions with metadata.type = 'topup'
  function handleTopupSession(session) {
    const t = q(`SELECT * FROM credit_topups WHERE id = ?`).get(Number(session.metadata?.topup_id));
    if (!t || t.status !== 'pending' || t.stripe_session_id !== session.id || session.payment_status !== 'paid') return false;
    if (Math.round(t.amount * 100) !== session.amount_total || session.currency !== CURRENCY) {
      console.error(`Top-up ${t.id} amount mismatch`); return false;
    }
    return tx(() => {
      const r = q(`UPDATE credit_topups SET status='paid' WHERE id=? AND status='pending'`).run(t.id);
      if (!r.changes) return false;
      changeCredit(t.user_id, t.amount, 'topup', `Top-up #${t.id}`);
      return true;
    });
  }
  app.post('/api/wallet/topup/:id/verify', need(), async (req, res) => {
    try {
      const t = q(`SELECT * FROM credit_topups WHERE id = ? AND user_id = ?`).get(req.params.id, req.user.id);
      if (!t) return res.status(404).json({ error: 'Not found' });
      if (t.status === 'pending' && stripe && t.stripe_session_id) handleTopupSession(await stripe.checkout.sessions.retrieve(t.stripe_session_id));
      res.json({ status: q(`SELECT status FROM credit_topups WHERE id = ?`).get(t.id).status });
    } catch (e) { console.error(e.message); res.status(500).json({ error: 'Could not check payment' }); }
  });

  app.get('/api/admin/lobby-stats', need('admin'), (req, res) => {
    const one = sql => q(sql).get().v;
    res.json({
      revenue: one(`SELECT COALESCE(SUM(amount),0) v FROM lobby_charges WHERE waived = 0`),
      openLobbies: one(`SELECT COUNT(*) v FROM lobbies WHERE status = 'open'`),
      playersInLobbies: one(`SELECT COUNT(*) v FROM lobby_sessions WHERE left_at IS NULL`),
      creditOutstanding: one(`SELECT COALESCE(SUM(credit),0) v FROM users`),
      topups: one(`SELECT COALESCE(SUM(amount),0) v FROM credit_topups WHERE status = 'paid'`),
    });
  });

  // ---------- lobbies (public / customer) ----------
  app.get('/api/lobbies', (req, res) => {
    const lobbies = q(`SELECT l.id, l.title, l.mode, l.description, l.hourly_rate, l.max_players, l.created_at, p.name AS pro_name,
        (SELECT ROUND(AVG(rating),1) FROM reviews r WHERE r.pro_id = l.pro_id) AS pro_rating,
        (SELECT COUNT(*) FROM reviews r WHERE r.pro_id = l.pro_id) AS pro_reviews,
        (SELECT COUNT(*) FROM lobby_sessions s WHERE s.lobby_id = l.id AND s.left_at IS NULL) AS players
      FROM lobbies l JOIN users p ON p.id = l.pro_id WHERE l.status = 'open' ORDER BY l.id DESC`).all();
    const mine = req.user ? activeSession(req.user.id) : null;
    res.json({ lobbies, myLobbyId: mine ? mine.lobby_id : null, modes: MODES });
  });

  app.get('/api/lobbies/:id', (req, res) => {
    const l = q(`SELECT l.*, p.name AS pro_name FROM lobbies l JOIN users p ON p.id = l.pro_id WHERE l.id = ?`).get(req.params.id);
    if (!l) return res.status(404).json({ error: 'Lobby not found' });
    const members = q(`SELECT u.name, s.gamer_tag, s.joined_at, s.user_id FROM lobby_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.lobby_id = ? AND s.left_at IS NULL ORDER BY s.joined_at`).all(l.id);
    const u = req.user;
    const isMember = u && members.some(m => m.user_id === u.id);
    const isOwner = u && (u.id === l.pro_id || u.role === 'admin');
    const mine = u ? unbilled(l.id, u.id) : null;
    res.json({
      lobby: { ...l, join_info: isMember || isOwner ? l.join_info : undefined },
      members: members.map(m => ({ name: m.name, joined_at: m.joined_at, gamer_tag: isOwner || (u && m.user_id === u.id) ? m.gamer_tag : undefined, me: u && m.user_id === u.id })),
      isMember, isOwner, now: now(),
      proRating: proRating(l.pro_id),
      proReviews: q(`SELECT r.rating, r.body, r.created_at, u.name FROM reviews r LEFT JOIN users u ON u.id = r.user_id
        WHERE r.pro_id = ? ORDER BY r.id DESC LIMIT 5`).all(l.pro_id),
      mine: mine && { seconds: mine.seconds, amount: mine.amount, closedSeconds: mine.closedSeconds, closedAmount: r2(mine.closedAmount),
        active: mine.active && { joined_at: mine.active.joined_at, rate: mine.active.rate } },
      credit: u ? q(`SELECT credit FROM users WHERE id = ?`).get(u.id).credit : null,
    });
  });

  app.post('/api/lobbies/:id/join', need('customer'), wrap((req, res) => {
    const l = q(`SELECT * FROM lobbies WHERE id = ?`).get(req.params.id);
    if (!l || l.status !== 'open') return res.status(400).json({ error: 'This lobby is closed' });
    const gamerTag = String(req.body.gamer_tag || '').trim().slice(0, 60);
    if (!gamerTag) return res.status(400).json({ error: 'Enter your Activision ID so the pro can invite you' });
    tx(() => {
      const cur = activeSession(req.user.id);
      if (cur) throw new Error(cur.lobby_id === l.id ? 'You are already in this lobby' : 'Leave your current lobby first');
      const players = q(`SELECT COUNT(*) n FROM lobby_sessions WHERE lobby_id = ? AND left_at IS NULL`).get(l.id).n;
      if (players >= l.max_players) throw new Error('The lobby is full');
      const credit = q(`SELECT credit FROM users WHERE id = ?`).get(req.user.id).credit;
      if (credit < l.hourly_rate) throw new Error(`You need at least ${l.hourly_rate} in credit (1 hour) to join. Top up your wallet first.`);
      q(`INSERT INTO lobby_sessions(lobby_id, user_id, gamer_tag, rate, joined_at) VALUES (?,?,?,?,?)`).run(l.id, req.user.id, gamerTag, l.hourly_rate, now());
    });
    io.to('user:' + l.pro_id).emit('notify-lobby', { text: `${req.user.name} joined your lobby (${gamerTag})` });
    lobbiesChanged();
    res.json({ ok: true });
  }));

  app.post('/api/lobbies/:id/leave', need(), wrap((req, res) => {
    const s = q(`SELECT * FROM lobby_sessions WHERE lobby_id = ? AND user_id = ? AND left_at IS NULL`).get(req.params.id, req.user.id);
    if (!s) return res.status(400).json({ error: 'You are not in this lobby' });
    leave(s.id, 'left');
    const l = q(`SELECT pro_id FROM lobbies WHERE id = ?`).get(s.lobby_id);
    io.to('user:' + l.pro_id).emit('notify-lobby', { text: `${req.user.name} left your lobby` });
    lobbiesChanged();
    res.json({ ok: true });
  }));

  // ---------- lobbies (pro) ----------
  function cleanLobbyInput(b) {
    const rate = r2(Number(b.hourly_rate));
    if (!(rate >= 1 && rate <= 1000)) throw new Error('Hourly price must be between 1 and 1000');
    const title = String(b.title || '').trim().slice(0, 80);
    if (!title) throw new Error('Give the lobby a title');
    return { title, rate, mode: MODES.includes(b.mode) ? b.mode : MODES[0],
      description: String(b.description || '').slice(0, 500), join_info: String(b.join_info || '').slice(0, 300) };
  }
  app.post('/api/lobbies', need('pro'), wrap((req, res) => {
    if (!req.user.lobby_allowed) return res.status(403).json({ error: 'An admin has not given you access to Warzone lobbies' });
    if (q(`SELECT 1 FROM lobbies WHERE pro_id = ? AND status = 'open'`).get(req.user.id)) return res.status(400).json({ error: 'You already have an open lobby' });
    const v = cleanLobbyInput(req.body);
    const id = q(`INSERT INTO lobbies(pro_id, title, mode, description, join_info, hourly_rate, created_at) VALUES (?,?,?,?,?,?,?)`)
      .run(req.user.id, v.title, v.mode, v.description, v.join_info, v.rate, now()).lastInsertRowid;
    lobbiesChanged();
    res.json({ id });
  }));
  app.put('/api/lobbies/:id', need('pro', 'admin'), wrap((req, res) => {
    const l = ownLobby(req, res); if (!l) return;
    const v = cleanLobbyInput(req.body);
    // New price applies to players who join after the change; players already in keep the rate they joined at
    q(`UPDATE lobbies SET title=?, mode=?, description=?, join_info=?, hourly_rate=? WHERE id=?`).run(v.title, v.mode, v.description, v.join_info, v.rate, l.id);
    lobbiesChanged();
    res.json({ ok: true });
  }));
  app.post('/api/lobbies/:id/close', need('pro', 'admin'), wrap((req, res) => {
    const l = ownLobby(req, res); if (!l) return;
    tx(() => {
      q(`UPDATE lobby_sessions SET left_at = ?, left_reason = 'lobby closed' WHERE lobby_id = ? AND left_at IS NULL`).run(now(), l.id);
      q(`UPDATE lobbies SET status = 'closed', closed_at = ? WHERE id = ?`).run(now(), l.id);
      dropEmpty();
    });
    lobbiesChanged();
    res.json({ ok: true });
  }));
  app.post('/api/lobbies/:id/kick', need('pro', 'admin'), wrap((req, res) => {
    const l = ownLobby(req, res); if (!l) return;
    const s = q(`SELECT * FROM lobby_sessions WHERE lobby_id = ? AND user_id = ? AND left_at IS NULL`).get(l.id, req.body.user_id);
    if (!s) return res.status(400).json({ error: 'Player is not in the lobby' });
    leave(s.id, 'removed by pro');
    io.to('user:' + s.user_id).emit('notify-lobby', { text: 'You were removed from the lobby by the pro' });
    lobbiesChanged();
    res.json({ ok: true });
  }));

  // Manual charge of all logged, unbilled time for one customer (or waive it)
  app.post('/api/lobbies/:id/charge', need('pro', 'admin'), wrap((req, res) => {
    const l = ownLobby(req, res); if (!l) return;
    const userId = Number(req.body.user_id), waive = !!req.body.waive;
    const t = now();
    const result = tx(() => {
      const b = unbilled(l.id, userId, t);
      if (b.seconds < 1) throw new Error('No unbilled time for this player');
      const amount = waive ? 0 : b.amount;
      const credit = q(`SELECT credit FROM users WHERE id = ?`).get(userId).credit;
      if (amount > credit) throw new Error(`The player only has ${credit} in credit (needs ${amount}). Remove them from the lobby or waive the time.`);
      const cid = q(`INSERT INTO lobby_charges(lobby_id, pro_id, user_id, seconds, amount, waived, created_at) VALUES (?,?,?,?,?,?,?)`)
        .run(l.id, l.pro_id, userId, b.seconds, amount, waive ? 1 : 0, t).lastInsertRowid;
      for (const s of b.rows) {
        if (s.left_at == null && !waive) {
          // charging ends the player's stay: they are removed from the lobby right away
          q(`UPDATE lobby_sessions SET left_at = ?, left_reason = 'charged – session ended', charge_id = ? WHERE id = ?`).run(t, cid, s.id);
        } else if (s.left_at == null) {
          // waiving keeps the player in the lobby; their time continues in a new segment
          q(`UPDATE lobby_sessions SET left_at = ?, left_reason = 'waived', charge_id = ? WHERE id = ?`).run(t, cid, s.id);
          q(`INSERT INTO lobby_sessions(lobby_id, user_id, gamer_tag, rate, joined_at) VALUES (?,?,?,?,?)`).run(l.id, userId, s.gamer_tag, s.rate, t);
        } else q(`UPDATE lobby_sessions SET charge_id = ? WHERE id = ?`).run(cid, s.id);
      }
      const mins = Math.round(b.seconds / 60);
      if (amount > 0) {
        changeCredit(userId, -amount, 'lobby', `Warzone lobby "${l.title}" – ${mins} min`);
        const who = q(`SELECT name FROM users WHERE id = ?`).get(userId).name;
        creditPro(l.pro_id, amount, 'lobby', `Lobby "${l.title}" – ${who}, ${mins} min`);
      }
      return { amount, seconds: b.seconds, mins, chargeId: cid };
    });
    if (result.amount > 0) notifyIfEligible(l.pro_id);
    if (waive) io.to('user:' + userId).emit('notify-lobby', { text: `The pro waived ${result.mins} min of lobby time – no charge` });
    else {
      const pro = q(`SELECT name FROM users WHERE id = ?`).get(l.pro_id).name;
      io.to('user:' + userId).emit('lobby-thanks', { lobbyId: l.id, chargeId: result.chargeId, pro, title: l.title, amount: result.amount, mins: result.mins });
    }
    lobbiesChanged();
    res.json(result);
  }));

  // Everything the pro's lobby page needs
  app.get('/api/pro/lobby-dashboard', need('pro'), (req, res) => {
    const pid = req.user.id, t = now();
    const lobby = q(`SELECT * FROM lobbies WHERE pro_id = ? AND status = 'open'`).get(pid) || null;
    // every (lobby, customer) pair with unbilled time, including players who already left or closed lobbies
    const pairs = q(`SELECT DISTINCT s.lobby_id, s.user_id FROM lobby_sessions s JOIN lobbies l ON l.id = s.lobby_id
      WHERE l.pro_id = ? AND s.charge_id IS NULL`).all(pid);
    const players = pairs.map(p => {
      const b = unbilled(p.lobby_id, p.user_id, t);
      const u = q(`SELECT name, credit FROM users WHERE id = ?`).get(p.user_id);
      const l = q(`SELECT title, status FROM lobbies WHERE id = ?`).get(p.lobby_id);
      const firstJoin = Math.min(...b.rows.map(r => r.joined_at));
      return { lobby_id: p.lobby_id, lobby_title: l.title, lobby_status: l.status, user_id: p.user_id, name: u.name, credit: u.credit,
        gamer_tag: b.rows[b.rows.length - 1].gamer_tag, first_join: firstJoin, seconds: b.seconds, amount: b.amount,
        closedSeconds: b.closedSeconds, closedAmount: r2(b.closedAmount), active: b.active && { joined_at: b.active.joined_at, rate: b.active.rate } };
    }).sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0));
    const log = q(`SELECT s.*, u.name, l.title AS lobby_title, c.waived, c.created_at AS charged_at
      FROM lobby_sessions s JOIN users u ON u.id = s.user_id JOIN lobbies l ON l.id = s.lobby_id LEFT JOIN lobby_charges c ON c.id = s.charge_id
      WHERE l.pro_id = ? ORDER BY s.id DESC LIMIT 300`).all(pid);
    const charges = q(`SELECT c.*, u.name, l.title AS lobby_title FROM lobby_charges c JOIN users u ON u.id = c.user_id JOIN lobbies l ON l.id = c.lobby_id
      WHERE c.pro_id = ? ORDER BY c.id DESC LIMIT 100`).all(pid);
    const dayStart = Math.floor(new Date().setHours(0, 0, 0, 0) / 1000);
    res.json({
      now: t, lobby, players, log, charges, modes: MODES, lobbyAllowed: !!req.user.lobby_allowed,
      earnings: {
        total: q(`SELECT COALESCE(SUM(amount),0) v FROM lobby_charges WHERE pro_id = ? AND waived = 0`).get(pid).v,
        today: q(`SELECT COALESCE(SUM(amount),0) v FROM lobby_charges WHERE pro_id = ? AND waived = 0 AND created_at >= ?`).get(pid, dayStart).v,
        unbilled: r2(players.reduce((s, p) => s + p.amount, 0)),
      },
    });
  });

  // ---------- reviews of pros ----------
  // Customer reviews the pro after a finished lobby session (a charge closes the session)
  app.post('/api/lobby-charges/:id/review', need(), wrap((req, res) => {
    const c = q(`SELECT * FROM lobby_charges WHERE id = ?`).get(req.params.id);
    if (!c || c.user_id !== req.user.id) return res.status(404).json({ error: 'Session not found' });
    const rating = Math.round(Number(req.body.rating));
    if (!(rating >= 1 && rating <= 5)) return res.status(400).json({ error: 'Pick 1 to 5 stars' });
    q(`INSERT INTO reviews(lobby_charge_id, user_id, pro_id, rating, body) VALUES (?,?,?,?,?)
       ON CONFLICT(lobby_charge_id) DO UPDATE SET rating = excluded.rating, body = excluded.body`)
      .run(c.id, req.user.id, c.pro_id, rating, String(req.body.body || '').slice(0, 500));
    io.to('user:' + c.pro_id).emit('notify-lobby', { text: `⭐ ${req.user.name} rated your lobby ${rating}/5` });
    res.json({ ok: true });
  }));
  // The pro's own reviews (orders + lobbies)
  app.get('/api/pro/reviews', need('pro'), (req, res) => {
    res.json({
      ...proRating(req.user.id),
      breakdown: q(`SELECT rating, COUNT(*) n FROM reviews WHERE pro_id = ? GROUP BY rating`).all(req.user.id),
      reviews: q(`SELECT r.rating, r.body, r.created_at, u.name, o.service_title, o.game_name, l.title AS lobby_title, r.order_id, r.lobby_charge_id
        FROM reviews r LEFT JOIN users u ON u.id = r.user_id LEFT JOIN orders o ON o.id = r.order_id
        LEFT JOIN lobby_charges c ON c.id = r.lobby_charge_id LEFT JOIN lobbies l ON l.id = c.lobby_id
        WHERE r.pro_id = ? ORDER BY r.id DESC LIMIT 200`).all(req.user.id),
    });
  });

  // ---------- pro earnings & payouts ----------
  // Stripe Connect onboarding for automatic payouts
  app.post('/api/pro/stripe-connect', need('pro'), async (req, res) => {
    if (!stripe) return res.status(400).json({ error: 'Automatic payouts are not set up on this site yet' });
    try {
      let acctId = q(`SELECT stripe_account_id FROM users WHERE id = ?`).get(req.user.id).stripe_account_id;
      if (!acctId) {
        const acct = await stripe.accounts.create({
          type: 'express', email: req.user.email,
          ...(process.env.CONNECT_COUNTRY ? { country: process.env.CONNECT_COUNTRY } : {}),
          capabilities: { transfers: { requested: true } },
          metadata: { user_id: String(req.user.id) },
        });
        acctId = acct.id;
        q(`UPDATE users SET stripe_account_id = ? WHERE id = ?`).run(acctId, req.user.id);
      }
      const base = process.env.BASE_URL || `${req.protocol}://${req.get('host')}`;
      const link = await stripe.accountLinks.create({
        account: acctId, type: 'account_onboarding',
        refresh_url: `${base}/pro/earnings?connect=retry`, return_url: `${base}/pro/earnings?connect=done`,
      });
      res.json({ url: link.url });
    } catch (e) { console.error('Connect error:', e.message); res.status(500).json({ error: 'Could not start Stripe setup: ' + e.message }); }
  });
  app.post('/api/pro/stripe-dashboard', need('pro'), async (req, res) => {
    try {
      const acctId = q(`SELECT stripe_account_id FROM users WHERE id = ?`).get(req.user.id).stripe_account_id;
      if (!stripe || !acctId) return res.status(400).json({ error: 'Stripe is not connected' });
      res.json({ url: (await stripe.accounts.createLoginLink(acctId)).url });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/pro/earnings', need('pro'), async (req, res) => {
    const u = q(`SELECT earnings, payout_method, stripe_account_id FROM users WHERE id = ?`).get(req.user.id);
    let connect = { available: !!stripe, status: 'none' };
    if (stripe && u.stripe_account_id) {
      try {
        const acct = await stripe.accounts.retrieve(u.stripe_account_id);
        connect.status = acct.capabilities?.transfers === 'active' ? 'active' : 'incomplete';
        if (connect.status === 'active') retryPendingPayouts(req.user.id);
      } catch (e) { connect.status = 'error'; }
    }
    const sum = sql => q(sql).get(req.user.id).v;
    res.json({
      connect,
      balance: u.earnings, payout_method: u.payout_method, feePct: FEE_PCT, payoutMin: PAYOUT_MIN,
      pending: sum(`SELECT COALESCE(SUM(amount),0) v FROM payouts WHERE pro_id = ? AND ${OPEN_PAYOUT}`),
      openPayout: q(`SELECT * FROM payouts WHERE pro_id = ? AND ${OPEN_PAYOUT}`).get(req.user.id) || null,
      paidOut: sum(`SELECT COALESCE(SUM(amount),0) v FROM payouts WHERE pro_id = ? AND status = 'paid'`),
      lifetime: sum(`SELECT COALESCE(SUM(amount),0) v FROM earnings_transactions WHERE pro_id = ? AND type IN ('order','lobby','reversal')`),
      fromOrders: sum(`SELECT COALESCE(SUM(amount),0) v FROM earnings_transactions WHERE pro_id = ? AND type IN ('order','reversal')`),
      fromLobbies: sum(`SELECT COALESCE(SUM(amount),0) v FROM earnings_transactions WHERE pro_id = ? AND type = 'lobby'`),
      transactions: q(`SELECT * FROM earnings_transactions WHERE pro_id = ? ORDER BY id DESC LIMIT 200`).all(req.user.id),
      payouts: q(`SELECT * FROM payouts WHERE pro_id = ? ORDER BY id DESC`).all(req.user.id),
    });
  });
  app.post('/api/pro/payout-method', need('pro'), wrap((req, res) => {
    const m = String(req.body.payout_method || '').trim().slice(0, 300);
    if (!m) return res.status(400).json({ error: 'Enter how you want to be paid (e.g. PayPal email)' });
    q(`UPDATE users SET payout_method = ? WHERE id = ?`).run(m, req.user.id);
    q(`UPDATE payouts SET method = ? WHERE pro_id = ? AND ${OPEN_PAYOUT}`).run(m, req.user.id);
    res.json({ ok: true });
  }));
  // Pro asks to withdraw their whole balance; it waits for admin approval
  app.post('/api/pro/payouts/request', need('pro'), wrap((req, res) => {
    const u = q(`SELECT earnings, payout_method, stripe_account_id FROM users WHERE id = ?`).get(req.user.id);
    if (u.earnings < PAYOUT_MIN) return res.status(400).json({ error: `You can withdraw when your balance is at least ${PAYOUT_MIN}` });
    if (q(`SELECT 1 FROM payouts WHERE pro_id = ? AND ${OPEN_PAYOUT}`).get(req.user.id)) return res.status(400).json({ error: 'You already have a withdrawal waiting' });
    if (!u.stripe_account_id && !u.payout_method) return res.status(400).json({ error: 'Set up how you want to be paid first' });
    const amount = u.earnings;
    const id = tx(() => {
      const pid = q(`INSERT INTO payouts(pro_id, amount, method) VALUES (?,?,?)`)
        .run(req.user.id, amount, u.stripe_account_id ? 'Stripe (automatic)' : u.payout_method).lastInsertRowid;
      changeEarnings(req.user.id, -amount, 'payout', `Withdrawal #${pid} requested`);
      return pid;
    });
    io.to('admins').emit('notify-lobby', { text: `💸 ${req.user.name} requested a withdrawal of ${amount} – waiting for your approval` });
    io.to('admins').emit('earnings');
    res.json({ id, amount });
  }));

  app.get('/api/admin/payouts', need('admin'), (req, res) => {
    const one = sql => q(sql).get().v;
    res.json({
      feePct: FEE_PCT, payoutMin: PAYOUT_MIN,
      platformRevenue: one(`SELECT COALESCE(SUM(fee),0) v FROM earnings_transactions`),
      owedToPros: one(`SELECT COALESCE(SUM(earnings),0) v FROM users WHERE role = 'pro'`),
      pendingTotal: one(`SELECT COALESCE(SUM(amount),0) v FROM payouts WHERE ${OPEN_PAYOUT}`),
      waitingApproval: one(`SELECT COUNT(*) v FROM payouts WHERE status = 'pending'`),
      paidTotal: one(`SELECT COALESCE(SUM(amount),0) v FROM payouts WHERE status = 'paid'`),
      payouts: q(`SELECT p.*, u.name, u.email, u.stripe_account_id IS NOT NULL AS connected FROM payouts p JOIN users u ON u.id = p.pro_id
        ORDER BY CASE p.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, p.id DESC LIMIT 200`).all(),
      pros: q(`SELECT id, name, email, earnings, payout_method, stripe_account_id IS NOT NULL AS connected FROM users WHERE role = 'pro' ORDER BY earnings DESC`).all(),
    });
  });
  // Admin approves a withdrawal: sent automatically through Stripe if the pro is connected, otherwise admin pays and marks it paid
  app.post('/api/admin/payouts/:id/approve', need('admin'), async (req, res) => {
    const r = q(`UPDATE payouts SET status = 'approved', error = NULL WHERE id = ? AND status = 'pending'`).run(req.params.id);
    if (!r.changes) return res.status(400).json({ error: 'This withdrawal is not waiting for approval' });
    const p = q(`SELECT p.*, u.stripe_account_id FROM payouts p JOIN users u ON u.id = p.pro_id WHERE p.id = ?`).get(req.params.id);
    io.to('user:' + p.pro_id).emit('notify-lobby', { text: `👍 Your withdrawal of ${p.amount} was approved${p.stripe_account_id ? ' and is being sent' : ''}` });
    const sent = p.stripe_account_id ? await tryAutoTransfer(p.id) : false;
    io.to('user:' + p.pro_id).emit('earnings');
    const after = q(`SELECT status, error FROM payouts WHERE id = ?`).get(p.id);
    res.json({ ok: true, sent, status: after.status, error: after.error, manual: !p.stripe_account_id });
  });
  app.post('/api/admin/payouts/:id/paid', need('admin'), wrap((req, res) => {
    if (transferring.has(Number(req.params.id))) return res.status(409).json({ error: 'A Stripe transfer is running for this payout right now' });
    const r = q(`UPDATE payouts SET status = 'paid', reference = ?, error = NULL, done_at = CURRENT_TIMESTAMP WHERE id = ? AND status = 'approved'`)
      .run(String(req.body.reference || '').slice(0, 200), req.params.id);
    if (!r.changes) return res.status(400).json({ error: 'Approve the withdrawal before marking it paid' });
    const p = q(`SELECT * FROM payouts WHERE id = ?`).get(req.params.id);
    io.to('user:' + p.pro_id).emit('notify-lobby', { text: `✅ Your withdrawal of ${p.amount} has been sent` });
    io.to('user:' + p.pro_id).emit('earnings');
    res.json({ ok: true });
  }));
  app.post('/api/admin/payouts/:id/reject', need('admin'), wrap((req, res) => {
    if (transferring.has(Number(req.params.id))) return res.status(409).json({ error: 'A Stripe transfer is running for this payout right now' });
    const p = q(`SELECT * FROM payouts WHERE id = ? AND ${OPEN_PAYOUT}`).get(req.params.id);
    if (!p) return res.status(400).json({ error: 'Payout is not open' });
    const why = String(req.body.reference || '').slice(0, 200);
    tx(() => {
      q(`UPDATE payouts SET status = 'rejected', reference = ?, done_at = CURRENT_TIMESTAMP WHERE id = ?`).run(why, p.id);
      changeEarnings(p.pro_id, p.amount, 'payout_returned', `Withdrawal #${p.id} rejected – amount returned to balance`);
    });
    io.to('user:' + p.pro_id).emit('notify-lobby', { text: `❌ Your withdrawal of ${p.amount} was rejected${why ? ': ' + why : ''}. The amount is back in your balance.` });
    io.to('user:' + p.pro_id).emit('earnings');
    res.json({ ok: true });
  }));
  app.post('/api/admin/users/:id/earnings', need('admin'), wrap((req, res) => {
    const amount = r2(Number(req.body.amount));
    if (!amount) return res.status(400).json({ error: 'Enter an amount' });
    tx(() => changeEarnings(Number(req.params.id), amount, 'admin', String(req.body.note || 'Adjusted by admin').slice(0, 200)));
    notifyIfEligible(Number(req.params.id));
    res.json({ ok: true });
  }));

  dropEmpty();
  return { handleTopupSession, onOrderStatus };
};
