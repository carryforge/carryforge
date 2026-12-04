-- CarryForge database structure (SQLite)
-- You do NOT need to run this: server.js creates the database automatically on first start
-- (file: $DATA_DIR/data.db, on Railway /data/data.db). This file is for reference / backup tooling.

CREATE TABLE credit_topups(
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), amount REAL NOT NULL,
    stripe_session_id TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE credit_transactions(
    id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
    amount REAL NOT NULL, balance_after REAL NOT NULL, type TEXT NOT NULL, note TEXT DEFAULT '',
    created_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE earnings_transactions(
    id INTEGER PRIMARY KEY, pro_id INTEGER NOT NULL REFERENCES users(id), amount REAL NOT NULL, balance_after REAL NOT NULL,
    gross REAL DEFAULT 0, fee REAL DEFAULT 0, type TEXT NOT NULL, note TEXT DEFAULT '', created_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE games(
  id INTEGER PRIMARY KEY, slug TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  tagline TEXT DEFAULT '', color TEXT DEFAULT '#7c5cff', badge TEXT DEFAULT '', sort INTEGER DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);

CREATE TABLE lobbies(
    id INTEGER PRIMARY KEY, pro_id INTEGER NOT NULL REFERENCES users(id),
    title TEXT NOT NULL, mode TEXT DEFAULT '', description TEXT DEFAULT '', join_info TEXT DEFAULT '',
    hourly_rate REAL NOT NULL, max_players INTEGER NOT NULL DEFAULT 3, status TEXT NOT NULL DEFAULT 'open',
    created_at INTEGER NOT NULL, closed_at INTEGER);

CREATE TABLE lobby_charges(
    id INTEGER PRIMARY KEY, lobby_id INTEGER NOT NULL REFERENCES lobbies(id), pro_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL, seconds INTEGER NOT NULL, amount REAL NOT NULL, waived INTEGER DEFAULT 0,
    created_at INTEGER NOT NULL);

CREATE TABLE lobby_sessions(
    id INTEGER PRIMARY KEY, lobby_id INTEGER NOT NULL REFERENCES lobbies(id), user_id INTEGER NOT NULL REFERENCES users(id),
    gamer_tag TEXT DEFAULT '', rate REAL NOT NULL, joined_at INTEGER NOT NULL, left_at INTEGER,
    left_reason TEXT, charge_id INTEGER REFERENCES lobby_charges(id));

CREATE TABLE messages(
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id INTEGER, body TEXT NOT NULL, system INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE migrations(name TEXT PRIMARY KEY, done_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE orders(
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  service_id INTEGER REFERENCES services(id) ON DELETE SET NULL,
  service_title TEXT, game_name TEXT,
  pro_id INTEGER REFERENCES users(id), options_json TEXT DEFAULT '{}', notes TEXT DEFAULT '',
  total REAL NOT NULL, status TEXT NOT NULL DEFAULT 'pending_payment', progress INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, stripe_session_id TEXT, stripe_payment_intent TEXT, pro_earning_id INTEGER);

CREATE TABLE payouts(
    id INTEGER PRIMARY KEY, pro_id INTEGER NOT NULL REFERENCES users(id), amount REAL NOT NULL, method TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', reference TEXT DEFAULT '', error TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP, done_at TEXT);

CREATE TABLE reviews(
  id INTEGER PRIMARY KEY, order_id INTEGER UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
  user_id INTEGER, rating INTEGER NOT NULL, body TEXT DEFAULT '',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, pro_id INTEGER, lobby_charge_id INTEGER);

CREATE TABLE services(
  id INTEGER PRIMARY KEY, game_id INTEGER NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  title TEXT NOT NULL, description TEXT DEFAULT '', base_price REAL NOT NULL, eta TEXT DEFAULT '',
  options_json TEXT DEFAULT '[]', popular INTEGER DEFAULT 0, active INTEGER DEFAULT 1);

CREATE TABLE sessions(
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP);

CREATE TABLE users(
  id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, allowed_services TEXT, lobby_allowed INTEGER NOT NULL DEFAULT 1, credit REAL NOT NULL DEFAULT 0, earnings REAL NOT NULL DEFAULT 0, payout_method TEXT DEFAULT '', stripe_account_id TEXT);

CREATE INDEX ls_open ON lobby_sessions(lobby_id, user_id, charge_id);

CREATE UNIQUE INDEX reviews_lobby_charge ON reviews(lobby_charge_id);

-- Starter catalog after first start: Call of Duty, Valorant
