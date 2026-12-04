// Creates an admin account, or makes an existing account admin and sets its password.
// Usage:  node create-admin.js <email> <password> [name]
// Uses the same database as the server (DATA_DIR, or the project folder).
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const [email, password, ...nameParts] = process.argv.slice(2);
if (!email || !password) {
  console.log('Usage: node create-admin.js <email> <password> [name]');
  process.exit(1);
}
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { console.error('That does not look like an email address.'); process.exit(1); }
if (password.length < 10) { console.error('Use a password with at least 10 characters.'); process.exit(1); }

const db = new DatabaseSync(path.join(process.env.DATA_DIR || __dirname, 'data.db'));
const exists = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='users'`).get();
if (!exists) { console.error('No database found here yet. Start the server once first (node server.js).'); process.exit(1); }

const salt = crypto.randomBytes(16).toString('hex');
const hash = salt + ':' + crypto.scryptSync(password, salt, 64).toString('hex');
const name = nameParts.join(' ').trim() || 'Admin';
const mail = email.toLowerCase();

const user = db.prepare(`SELECT id, role FROM users WHERE email = ?`).get(mail);
if (user) {
  db.prepare(`UPDATE users SET role = 'admin', password_hash = ? WHERE id = ?`).run(hash, user.id);
  db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(user.id); // log out old sessions after password change
  console.log(`Updated ${mail}: role is now admin (was ${user.role}) and the password was changed.`);
} else {
  db.prepare(`INSERT INTO users(email, name, password_hash, role) VALUES (?,?,?, 'admin')`).run(mail, name, hash);
  console.log(`Created admin account ${mail}. Log in at /login and open "Admin" in the menu.`);
}
