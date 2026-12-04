// CarryForge front-end (vanilla JS single-page app)
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const app = $('#app');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
let currency = 'usd', payments = 'disabled';
const money = n => new Intl.NumberFormat('en-US', { style: 'currency', currency: currency.toUpperCase(), minimumFractionDigits: Number(n) % 1 ? 2 : 0 }).format(Number(n || 0));
const STATUS = { pending_payment: 'Awaiting payment', paid: 'Waiting for pro', in_progress: 'In progress', completed: 'Completed', cancelled: 'Cancelled', refunded: 'Refunded' };
const statusPill = s => `<span class="status s-${s}">${STATUS[s] || s}</span>`;
const time = t => new Date(t.replace(' ', 'T') + 'Z').toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });

let me = null;
let currentOrderId = null;
const socket = io();

async function api(url, opts = {}) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Something went wrong');
  return data;
}
function toast(html, onClick) {
  const t = document.createElement('div');
  t.className = 'toast'; t.innerHTML = html;
  t.onclick = () => { onClick && onClick(); t.remove(); };
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), 6000);
}

// ---------- router ----------
const routes = [
  [/^\/$/, home], [/^\/game\/([\w-]+)$/, gamePage], [/^\/service\/(\d+)$/, servicePage],
  [/^\/login$/, () => authPage('login')], [/^\/register$/, () => authPage('register')],
  [/^\/checkout\/(\d+)$/, checkoutPage], [/^\/orders$/, ordersPage], [/^\/orders\/(\d+)$/, orderPage],
  [/^\/pro$/, proPage], [/^\/admin$/, adminPage],
  [/^\/lobbies$/, lobbiesPage], [/^\/lobbies\/(\d+)$/, lobbyPage], [/^\/wallet$/, walletPage],
  [/^\/pro\/lobby$/, proLobbyPage], [/^\/pro\/earnings$/, proEarningsPage], [/^\/pro\/reviews$/, proReviewsPage],
];
function go(path) { history.pushState({}, '', path); render(); }
window.addEventListener('popstate', render);
document.addEventListener('click', e => {
  const a = e.target.closest('a[data-link]');
  if (a && !e.ctrlKey && !e.metaKey) { e.preventDefault(); go(a.getAttribute('href')); }
});
async function render() {
  const path = location.pathname;
  currentOrderId = null;
  renderNav();
  for (const [re, fn] of routes) {
    const m = path.match(re);
    if (m) { window.scrollTo(0, 0); try { await fn(...m.slice(1)); } catch (e) { app.innerHTML = `<div class="wrap section"><h2>Oops</h2><p class="muted">${esc(e.message)}</p></div>`; } return; }
  }
  app.innerHTML = `<div class="wrap section"><h2>Page not found</h2><a class="btn" href="/" data-link>Go home</a></div>`;
}
function renderNav() {
  const n = $('#nav');
  const lob = `<a href="/lobbies" data-link>🎮 Warzone lobbies</a>`;
  if (!me) { n.innerHTML = `${lob}<a href="/login" data-link>Log in</a><a class="btn sm" href="/register" data-link>Sign up</a>`; return; }
  n.innerHTML = `
    ${me.role !== 'pro' ? lob : ''}
    ${me.role === 'customer' ? `<a href="/orders" data-link>My orders</a><a href="/wallet" data-link>💳 <b id="nav-credit">${money(me.credit || 0)}</b></a>` : ''}
    ${me.role === 'pro' ? `<a href="/pro" data-link>Pro panel</a>` : ''}
    ${me.role === 'admin' ? `<a href="/admin" data-link>Admin</a><a href="/pro" data-link>Order board</a>` : ''}
    <span class="muted small">${esc(me.name)}</span>
    <a href="#" id="logout">Log out</a>`;
  $('#logout').onclick = async e => { e.preventDefault(); await api('/api/logout', { method: 'POST' }); me = null; socket.disconnect().connect(); go('/'); };
}
function requireLogin(...roles) {
  if (!me) { go('/login?next=' + encodeURIComponent(location.pathname)); return false; }
  if (roles.length && !roles.includes(me.role)) { app.innerHTML = `<div class="wrap section"><h2>No access</h2></div>`; return false; }
  return true;
}

// ---------- public pages ----------
async function loadStats() {
  const s = await api('/api/stats');
  $('#stat-rating').textContent = s.rating; $('#stat-pros').textContent = s.prosOnline;
  return s;
}
async function home() {
  const [games, popular, reviews, stats] = await Promise.all([api('/api/games'), api('/api/popular'), api('/api/reviews'), loadStats()]);
  app.innerHTML = `
  <section class="hero"><div class="wrap">
    <h1>Win more with <span>vetted pro players</span></h1>
    <p>Warzone wins, ranked boosts, Valorant rank boosting and coaching. Pick a service, pay securely and chat live with your pro – or join a pro's Warzone lobby and pay by the hour.</p>
    <div class="hero-stats">
      <div><b>★ ${stats.rating}</b><span class="muted">average rating</span></div>
      <div><b>${stats.prosOnline}</b><span class="muted">pros online now</span></div>
      <div><b>24/7</b><span class="muted">live chat support</span></div>
    </div>
    <div class="grid g-games">
      ${games.map(g => `<a class="game-tile" style="--c:${esc(g.color)}" href="/game/${esc(g.slug)}" data-link>
        ${g.badge ? `<span class="badge">${esc(g.badge)}</span>` : ''}
        <b>${esc(g.name)}</b><span class="tag">${g.services} services${g.from_price ? ' · from ' + money(g.from_price) : ''}</span></a>`).join('')}
    </div>
  </div></section>

  <section class="section"><div class="wrap">
    <h2>Popular boosts</h2>
    <div class="grid g-3">${popular.map(svcCard).join('')}</div>
  </div></section>

  <section class="section" style="background:var(--bg2)"><div class="wrap">
    <h2>How it works</h2>
    <div class="grid g-3 steps">
      <div class="card"><h3>Choose & configure</h3><p class="muted">Pick your game and service, choose your options and see the price instantly.</p></div>
      <div class="card"><h3>Pay & get matched</h3><p class="muted">After checkout a vetted pro picks up your order and a private chat opens.</p></div>
      <div class="card"><h3>Track in live chat</h3><p class="muted">Agree on a schedule, follow the progress bar and talk to your pro any time.</p></div>
    </div>
  </div></section>

  <section class="section"><div class="wrap">
    <h2>Why players choose us</h2>
    <div class="grid g-3">
      <div class="card"><h3>🔒 Safe & private</h3><p class="muted">Self-play options, no account sharing needed. Pilots use secure connections.</p></div>
      <div class="card"><h3>⚡ Fast start</h3><p class="muted">Most orders start within 15 minutes of payment.</p></div>
      <div class="card"><h3>💬 Always online</h3><p class="muted">Every order has its own live chat with the pro. Support answers in minutes.</p></div>
    </div>
  </div></section>

  <section class="section" style="background:var(--bg2)"><div class="wrap">
    <h2>What customers say</h2>
    <div class="grid g-3">${reviews.map(r => `<div class="card"><div class="stars">${'★'.repeat(r.rating)}${'☆'.repeat(5 - r.rating)}</div>
      <p>${esc(r.body)}</p><span class="muted small">${esc(r.name || 'Customer')}</span></div>`).join('') || '<p class="muted">No reviews yet.</p>'}</div>
  </div></section>

  <section class="section" id="faq"><div class="wrap" style="max-width:820px">
    <h2>FAQ</h2>
    <details><summary>Is boosting safe?</summary><p>Pros play by hand, never with bots or cheats. Choose self-play if you prefer to never share your account.</p></details>
    <details><summary>What is self-play vs piloted?</summary><p>Self-play: you play your own character together with the pro. Piloted: the pro logs into your account and completes the order for you.</p></details>
    <details><summary>When does my order start?</summary><p>Usually shortly after payment. You can also agree on a later time with your pro in the order chat.</p></details>
    <details><summary>Can I get a refund?</summary><p>Yes. Full refund before the pro starts, partial refund for unfinished work. Contact support in your order chat.</p></details>
  </div></section>`;
  if (location.hash === '#faq') $('#faq').scrollIntoView();
}
const svcCard = s => `<a class="card svc-card" href="/service/${s.id}" data-link>
  <span class="tag" style="color:${esc(s.color || '')}">${esc(s.game_name || '')}</span>
  <h3>${esc(s.title)}</h3><p class="muted small">${esc(s.description)}</p>
  <div class="price"><span class="tag">⏱ ${esc(s.eta)}</span><span>from <b>${money(s.base_price)}</b></span></div></a>`;

async function gamePage(slug) {
  const g = await api('/api/games/' + slug);
  loadStats();
  app.innerHTML = `
  <section class="banner" style="--c:${esc(g.color)}"><div class="wrap">
    <div class="crumbs"><a href="/" data-link>Home</a> / ${esc(g.name)}</div>
    <h1>${esc(g.name)} boosting</h1><p class="muted">${esc(g.tagline)}</p>
  </div></section>
  <section class="section"><div class="wrap">
    <div class="grid g-3">${g.services.map(s => svcCard({ ...s, game_name: g.name, color: g.color })).join('') || '<p class="muted">No services yet.</p>'}</div>
  </div></section>`;
}

async function servicePage(id) {
  const s = await api('/api/services/' + id);
  const opts = JSON.parse(s.options_json || '[]');
  const chosen = {};
  app.innerHTML = `
  <section class="banner" style="--c:${esc(s.color)}"><div class="wrap">
    <div class="crumbs"><a href="/" data-link>Home</a> / <a href="/game/${esc(s.game_slug)}" data-link>${esc(s.game_name)}</a> / ${esc(s.title)}</div>
    <h1>${esc(s.title)}</h1><p class="muted">${esc(s.description)}</p>
  </div></section>
  <section class="section"><div class="wrap cfg">
    <div class="card">
      <h3>Configure your order</h3>
      ${opts.map(o => `<label>${esc(o.label)}</label><div class="choices" data-key="${esc(o.key)}">
        ${o.choices.map((c, i) => `<div class="choice ${i === 0 ? 'on' : ''}" data-i="${i}">${esc(c.label)}${c.add ? ` <span class="muted">+${money(c.add)}</span>` : ''}</div>`).join('')}</div>`).join('')}
      <label>Notes for your pro (character name, server, preferred time…)</label>
      <textarea id="notes" rows="3" placeholder="Optional"></textarea>
      <div class="perks"><div>Hand-played by vetted pros</div><div>Private live order chat</div><div>Progress tracking</div><div>Refund guarantee</div></div>
    </div>
    <aside class="card summary">
      <span class="muted">Total</span>
      <div class="total" id="total">${money(s.base_price)}</div>
      <ul id="picked"></ul>
      <div class="muted small" style="margin-bottom:14px">⏱ Estimated time: ${esc(s.eta)}</div>
      <button class="btn orange" style="width:100%" id="buy">Order now</button>
      <div class="err" id="err"></div>
    </aside>
  </div></section>`;
  const update = async () => {
    const q = await api('/api/quote', { method: 'POST', body: { service_id: s.id, options: chosen } });
    $('#total').textContent = money(q.total);
    $('#picked').innerHTML = Object.entries(q.picked).map(([k, v]) => `<li><span>${esc(k)}</span><span>${esc(v)}</span></li>`).join('');
  };
  $$('.choices').forEach(box => box.addEventListener('click', e => {
    const c = e.target.closest('.choice'); if (!c) return;
    $$('.choice', box).forEach(x => x.classList.remove('on')); c.classList.add('on');
    chosen[box.dataset.key] = Number(c.dataset.i); update();
  }));
  update();
  $('#buy').onclick = async () => {
    if (!me) return go('/login?next=' + encodeURIComponent(location.pathname));
    try {
      const { id: oid } = await api('/api/orders', { method: 'POST', body: { service_id: s.id, options: chosen, notes: $('#notes').value } });
      go('/checkout/' + oid);
    } catch (e) { $('#err').textContent = e.message; }
  };
}

function authPage(mode) {
  const next = new URLSearchParams(location.search).get('next') || null;
  app.innerHTML = `<div class="auth card">
    <h2>${mode === 'login' ? 'Log in' : 'Create account'}</h2>
    <form id="f">
      ${mode === 'register' ? '<label>Name</label><input name="name" required>' : ''}
      <label>Email</label><input name="email" type="email" required autocomplete="email">
      <label>Password</label><input name="password" type="password" required minlength="6" autocomplete="${mode === 'login' ? 'current-password' : 'new-password'}">
      <div class="err" id="err"></div>
      <button class="btn" style="width:100%;margin-top:8px">${mode === 'login' ? 'Log in' : 'Sign up'}</button>
    </form>
    <p class="muted small" style="margin-top:16px">${mode === 'login'
      ? `No account? <a href="/register${next ? '?next=' + encodeURIComponent(next) : ''}" data-link style="color:var(--accent)">Sign up</a>`
      : `Already have an account? <a href="/login" data-link style="color:var(--accent)">Log in</a>`}</p>
  </div>`;
  $('#f').onsubmit = async e => {
    e.preventDefault();
    try {
      const r = await api('/api/' + mode, { method: 'POST', body: Object.fromEntries(new FormData(e.target)) });
      me = r.user; socket.disconnect().connect();
      go(next || (me.role === 'admin' ? '/admin' : me.role === 'pro' ? '/pro' : '/orders'));
    } catch (err) { $('#err').textContent = err.message; }
  };
}

async function checkoutPage(id) {
  if (!requireLogin()) return;
  const { order: o } = await api('/api/orders/' + id);
  if (o.status !== 'pending_payment') return go('/orders/' + id);
  const opts = JSON.parse(o.options_json || '{}');
  app.innerHTML = `<div class="auth card" style="max-width:520px">
    <h2>Checkout</h2>
    <div class="kv"><span>Game</span><span>${esc(o.game_name)}</span></div>
    <div class="kv"><span>Service</span><span>${esc(o.service_title)}</span></div>
    ${Object.entries(opts).map(([k, v]) => `<div class="kv"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('')}
    <div class="kv"><span>Total</span><b>${money(o.total)}</b></div>
    <p class="muted small" style="margin:16px 0">${payments === 'stripe'
      ? '🔒 You will be sent to Stripe’s secure checkout to pay by card, Apple Pay or Google Pay. Your order chat opens as soon as the payment is confirmed.'
      : 'Payments are temporarily unavailable.'}</p>
    <button class="btn orange" style="width:100%" id="pay" ${payments !== 'stripe' ? 'disabled' : ''}>Pay ${money(o.total)} with Stripe</button>
    <div class="err" id="err"></div>
  </div>`;
  $('#pay').onclick = async () => {
    const btn = $('#pay'); btn.disabled = true; btn.textContent = 'Redirecting…';
    try {
      const r = await api(`/api/orders/${id}/pay`, { method: 'POST' });
      if (r.url) location.href = r.url; else go('/orders/' + id);
    } catch (e) { $('#err').textContent = e.message; btn.disabled = false; btn.textContent = `Pay ${money(o.total)}`; }
  };
}

// ---------- customer dashboard ----------
async function ordersPage() {
  if (!requireLogin()) return;
  const orders = await api('/api/orders');
  app.innerHTML = `<div class="wrap">
    <div class="page-head"><h1>My orders</h1><a class="btn" href="/" data-link>New order</a></div>
    ${orders.length ? orders.map(o => `<a class="inbox-item" href="${o.status === 'pending_payment' ? '/checkout/' : '/orders/'}${o.id}" data-link>
      <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
        <b>#${o.id} · ${esc(o.game_name)} – ${esc(o.service_title)}</b>${statusPill(o.status)}</div>
      <div class="muted small">${money(o.total)} · ${o.pro_name ? 'Pro: ' + esc(o.pro_name) : 'No pro yet'} · ${time(o.created_at)}</div>
      ${o.last_message ? `<div class="small" style="margin-top:6px">💬 ${esc(o.last_message.slice(0, 100))}</div>` : ''}
      <div class="bar"><i style="width:${o.progress}%"></i></div></a>`).join('')
      : '<div class="card"><p class="muted">You have no orders yet.</p><a class="btn" href="/" data-link>Browse games</a></div>'}
  </div>`;
}

// ---------- order page with live chat ----------
async function orderPage(id) {
  if (!requireLogin()) return;
  const data = await api('/api/orders/' + id);
  const { order, messages } = data;
  let review = data.review;
  currentOrderId = order.id;
  // Back from Stripe: confirm the payment right away in case the webhook is slower
  if (new URLSearchParams(location.search).has('paid')) {
    history.replaceState({}, '', '/orders/' + order.id);
    if (order.status === 'pending_payment') {
      toast('⏳ Confirming your payment…');
      api(`/api/orders/${order.id}/verify-payment`, { method: 'POST' }).then(r => {
        if (r.status === 'pending_payment') toast('Payment is still processing. This page updates automatically when it is confirmed.');
      }).catch(() => {});
    } else toast('✅ Payment confirmed – thank you!');
  }
  const isStaff = me.role === 'pro' || me.role === 'admin';
  const pros = me.role === 'admin' ? (await api('/api/admin/users')).filter(u => u.role === 'pro') : [];
  const other = me.id === order.user_id ? (order.pro_name || 'Waiting for a pro…') : order.customer_name;

  app.innerHTML = `<div class="wrap order-layout">
    <aside class="card" id="info"></aside>
    <section class="card chat">
      <div class="chat-head"><div class="avatar">${esc((other || '?')[0])}</div>
        <div><b>${esc(other)}</b><div class="muted small">Order #${order.id} · private chat</div></div></div>
      <div class="chat-msgs" id="msgs"></div>
      <div class="typing" id="typing"></div>
      <form class="chat-form" id="send">
        <textarea id="body" placeholder="Write a message…  (Enter to send, Shift+Enter for new line)"></textarea>
        <button class="btn">Send</button>
      </form>
    </section>
  </div>`;

  const drawInfo = o => {
    const opts = JSON.parse(o.options_json || '{}');
    $('#info').innerHTML = `
      <div class="crumbs"><a href="${me.role === 'customer' ? '/orders' : me.role === 'pro' ? '/pro' : '/admin'}" data-link>← Back</a></div>
      <h3>#${o.id} ${esc(o.service_title)}</h3>
      <div class="muted small" style="margin-bottom:10px">${esc(o.game_name)}</div>
      ${statusPill(o.status)}
      <div class="bar"><i style="width:${o.progress}%"></i></div><div class="muted small">${o.progress}% done</div>
      <div style="margin-top:14px">
        <div class="kv"><span>Total</span><b>${money(o.total)}</b></div>
        <div class="kv"><span>Customer</span><span>${esc(o.customer_name)}</span></div>
        <div class="kv"><span>Pro</span><span>${esc(o.pro_name || '—')}</span></div>
        ${Object.entries(opts).map(([k, v]) => `<div class="kv"><span>${esc(k)}</span><span>${esc(v)}</span></div>`).join('')}
        <div class="kv"><span>Created</span><span>${time(o.created_at)}</span></div>
      </div>
      ${o.notes ? `<p class="small"><span class="muted">Notes:</span> ${esc(o.notes)}</p>` : ''}
      ${o.status === 'pending_payment' && me.id === o.user_id ? `<a class="btn orange" style="width:100%;margin-top:12px" href="/checkout/${o.id}" data-link>Pay now</a>` : ''}
      ${isStaff && (me.role === 'admin' || o.pro_id === me.id) ? `
        <hr style="border-color:var(--line);margin:18px 0">
        <b>Manage order</b>
        <label>Progress: <span id="pv">${o.progress}</span>%</label>
        <input type="range" id="prog" min="0" max="100" step="5" value="${o.progress}">
        <label>Status</label>
        <select id="st">${Object.entries(STATUS).filter(([k]) => me.role === 'admin' || ['in_progress', 'completed'].includes(k))
          .map(([k, v]) => `<option value="${k}" ${k === o.status ? 'selected' : ''}>${v}</option>`).join('')}</select>
        ${me.role === 'admin' ? `<label>Assigned pro</label><select id="assign"><option value="">— none —</option>
          ${pros.map(p => `<option value="${p.id}" ${p.id === o.pro_id ? 'selected' : ''}>${esc(p.name)}${p.online ? ' 🟢' : ''}</option>`).join('')}</select>` : ''}
        <button class="btn" style="width:100%;margin-top:14px" id="save">Save</button>` : ''}
      ${me.role === 'pro' && o.status === 'paid' && !o.pro_id ? `<button class="btn orange" style="width:100%;margin-top:14px" id="claim">Take this order</button>` : ''}
      ${o.status === 'completed' && me.id === o.user_id ? `
        <hr style="border-color:var(--line);margin:18px 0"><b>${review ? 'Your review of ' : 'Rate your pro, '}${esc(o.pro_name || 'the pro')}</b>
        ${starPicker(review ? review.rating : 0)}
        <textarea id="rtext" rows="3" style="margin-top:8px" placeholder="How was your experience?">${esc(review ? review.body : '')}</textarea>
        <button class="btn" style="width:100%;margin-top:10px" id="rsave">${review ? 'Update review' : 'Send review'}</button>` : ''}`;
    bindStarPickers($('#info'));
    if ($('#prog')) $('#prog').oninput = e => $('#pv').textContent = e.target.value;
    if ($('#save')) $('#save').onclick = async () => {
      try {
        if ($('#assign') && Number($('#assign').value || 0) !== (o.pro_id || 0)) await api(`/api/orders/${o.id}/assign`, { method: 'POST', body: { pro_id: Number($('#assign').value) || null } });
        await api(`/api/orders/${o.id}/status`, { method: 'POST', body: { status: $('#st').value, progress: Number($('#prog').value) } });
        toast('Order saved');
      } catch (e) { toast('⚠ ' + esc(e.message)); }
    };
    if ($('#claim')) $('#claim').onclick = async () => { try { await api(`/api/orders/${o.id}/claim`, { method: 'POST' }); } catch (e) { toast('⚠ ' + esc(e.message)); } };
    if ($('#rsave')) $('#rsave').onclick = async () => {
      const rating = Number($('#info .star-pick').dataset.value);
      if (!rating) return toast('Pick 1 to 5 stars first');
      await api(`/api/orders/${o.id}/review`, { method: 'POST', body: { rating, body: $('#rtext').value } });
      review = { rating, body: $('#rtext').value };
      toast('⭐ Thanks for your review!'); $('#rsave').textContent = 'Update review';
    };
  };
  drawInfo(order);

  const box = $('#msgs');
  const drawMsg = m => {
    const div = document.createElement('div');
    if (m.system) { div.className = 'msg sys'; div.textContent = m.body; }
    else {
      div.className = 'msg' + (m.user_id === me.id ? ' me' : '');
      const role = m.user_role === 'pro' ? ' <span class="role-pro">PRO</span>' : m.user_role === 'admin' ? ' <span class="role-admin">SUPPORT</span>' : '';
      div.innerHTML = `<div class="meta">${esc(m.user_name)}${role} · ${time(m.created_at)}</div>${esc(m.body)}`;
    }
    box.appendChild(div); box.scrollTop = box.scrollHeight;
  };
  messages.forEach(drawMsg);

  socket.emit('join', order.id);
  orderHandlers.message = m => { if (m.order_id === currentOrderId) { drawMsg(m); $('#typing').textContent = ''; } };
  orderHandlers.update = o => { if (o.id === currentOrderId) drawInfo(o); };
  let typingTimer;
  orderHandlers.typing = t => {
    if (t.orderId !== currentOrderId) return;
    $('#typing').textContent = `${t.name} is typing…`;
    clearTimeout(typingTimer); typingTimer = setTimeout(() => $('#typing') && ($('#typing').textContent = ''), 2500);
  };

  const input = $('#body');
  let lastTyping = 0;
  input.addEventListener('input', () => { if (Date.now() - lastTyping > 1500) { lastTyping = Date.now(); socket.emit('typing', order.id); } });
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#send').requestSubmit(); } });
  $('#send').onsubmit = e => {
    e.preventDefault();
    const body = input.value.trim(); if (!body) return;
    socket.emit('message', { orderId: order.id, body }, r => { if (r && r.error) toast('⚠ ' + esc(r.error)); });
    input.value = ''; input.focus();
  };
  input.focus();
}
const orderHandlers = {};
socket.on('message', m => orderHandlers.message && orderHandlers.message(m));
socket.on('order-update', o => {
  orderHandlers.update && orderHandlers.update(o);
  if (['/orders', '/pro', '/admin', '/pro/earnings'].includes(location.pathname)) refreshListSoon();
});
socket.on('wallet', w => {
  if (me) me.credit = w.credit;
  if ($('#nav-credit')) $('#nav-credit').textContent = money(w.credit);
  if (location.pathname === '/wallet' || location.pathname.startsWith('/lobbies')) refreshListSoon();
});
socket.on('lobbies-changed', () => { if (location.pathname.startsWith('/lobbies') || location.pathname === '/pro/lobby') refreshListSoon(); });
socket.on('earnings', () => { if (location.pathname === '/pro/earnings' || (location.pathname === '/admin' && adminTab === 'payouts')) refreshListSoon(); });
socket.on('notify-lobby', n => toast(esc(n.text)));
// ---------- star rating widget ----------
const stars = (n, size = '') => `<span class="stars" style="${size}">${'★'.repeat(Math.round(n || 0))}${'☆'.repeat(5 - Math.round(n || 0))}</span>`;
const ratingBadge = (avg, count) => count ? `<span class="rating-badge">★ ${avg} <span class="muted">(${count})</span></span>` : '<span class="muted small">New pro</span>';
const starPicker = (value = 0) => `<div class="star-pick" data-value="${value}">${[1, 2, 3, 4, 5].map(i => `<span data-s="${i}" class="${i <= value ? 'on' : ''}">★</span>`).join('')}</div>`;
function bindStarPickers(root = document) {
  $$('.star-pick', root).forEach(p => p.onclick = e => {
    const s = e.target.closest('[data-s]'); if (!s) return;
    p.dataset.value = s.dataset.s;
    $$('[data-s]', p).forEach(x => x.classList.toggle('on', Number(x.dataset.s) <= Number(s.dataset.s)));
  });
}
// Review form for a finished lobby session; onDone runs after saving
function lobbyReviewForm(chargeId, proName, existing) {
  return `<div class="review-form" data-charge="${chargeId}">
    <b>Rate ${esc(proName)}</b>
    ${starPicker(existing ? existing.rating : 0)}
    <textarea rows="2" placeholder="How was playing with ${esc(proName)}? (optional)">${esc(existing ? existing.body : '')}</textarea>
    <button class="btn sm" style="margin-top:8px">${existing ? 'Update review' : 'Send review'}</button></div>`;
}
function bindLobbyReviewForms(root, onDone) {
  bindStarPickers(root);
  $$('.review-form', root).forEach(f => $('button', f).onclick = async () => {
    const rating = Number($('.star-pick', f).dataset.value);
    if (!rating) return toast('Pick 1 to 5 stars first');
    try {
      await api(`/api/lobby-charges/${f.dataset.charge}/review`, { method: 'POST', body: { rating, body: $('textarea', f).value } });
      toast('⭐ Thanks for your review!'); onDone && onDone(f);
    } catch (e) { toast('⚠ ' + esc(e.message)); }
  });
}

// The pro charged us: we've been removed from the lobby – show a thank-you
socket.on('lobby-thanks', n => {
  const box = document.createElement('div');
  box.className = 'thanks-overlay';
  box.innerHTML = `<div class="card thanks">
    <div style="font-size:44px">🎉</div>
    <h2>Thanks for playing!</h2>
    <p>${esc(n.pro)} has ended your session in <b>${esc(n.title)}</b>.</p>
    <div class="kv"><span>Time played</span><b>${n.mins} min</b></div>
    <div class="kv"><span>Charged from your credit</span><b>${money(n.amount)}</b></div>
    <p class="muted small">You have been removed from the lobby. Hope to see you again soon!</p>
    ${lobbyReviewForm(n.chargeId, n.pro)}
    <div style="display:flex;gap:10px;margin-top:14px">
      <a class="btn" href="/lobbies" data-link style="flex:1">Find another lobby</a>
      <a class="btn ghost" href="/wallet" data-link style="flex:1">View wallet</a>
    </div></div>`;
  box.onclick = e => { if (e.target === box || e.target.closest('a')) box.remove(); };
  document.body.appendChild(box);
  bindLobbyReviewForms(box, f => { f.innerHTML = '<p style="color:var(--ok)">⭐ Thanks – your review was sent!</p>'; });
  if (location.pathname.startsWith('/lobbies') || location.pathname === '/wallet') refreshListSoon();
});
socket.on('typing', t => orderHandlers.typing && orderHandlers.typing(t));
socket.on('notify', n => {
  if (n.orderId === currentOrderId) return;
  toast(`<b>💬 ${esc(n.from)}</b> · order #${n.orderId}<div class="small muted">${esc(n.body)}</div>`, () => go('/orders/' + n.orderId));
});
socket.on('new-order', o => {
  toast(`<b>🆕 New order #${o.id}</b><div class="small muted">${esc(o.game_name)} – ${esc(o.service_title)} · ${money(o.total)}</div>`, () => go('/pro'));
  if (location.pathname === '/pro') refreshListSoon();
});
socket.on('order-taken', () => { if (location.pathname === '/pro') refreshListSoon(); });
socket.on('activity', () => { if (location.pathname === '/admin') refreshListSoon(); });
socket.on('pros-online', n => { $('#stat-pros').textContent = n; });
socket.on('connect', () => { if (currentOrderId) socket.emit('join', currentOrderId); });
let refreshT;
function refreshListSoon() {
  clearTimeout(refreshT);
  refreshT = setTimeout(() => {
    if (currentOrderId) return;
    // don't wipe a form the user is typing in – try again shortly
    const a = document.activeElement;
    if (a && app.contains(a) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName)) return refreshListSoon();
    render();
  }, 400);
}

// ---------- pro panel ----------
async function proPage() {
  if (!requireLogin('pro', 'admin')) return;
  const [avail, mine, access] = await Promise.all([api('/api/orders/available'), me.role === 'pro' ? api('/api/orders') : Promise.resolve([]),
    me.role === 'pro' ? api('/api/pro/access') : Promise.resolve(null)]);
  const row = (o, claim) => `<tr class="click" data-id="${o.id}">
    <td>#${o.id}</td><td>${esc(o.game_name)}<div class="muted small">${esc(o.service_title)}</div></td>
    <td>${esc(o.customer_name)}</td><td>${money(o.total)}</td><td>${statusPill(o.status)}</td>
    <td>${claim ? `<button class="btn sm orange" data-claim="${o.id}">Take order</button>` : `<div class="bar" style="width:100px"><i style="width:${o.progress}%"></i></div>`}</td></tr>`;
  app.innerHTML = `<div class="wrap">
    <div class="page-head"><h1>${me.role === 'admin' ? 'Order board' : 'Pro panel'}</h1><span class="muted">New paid orders appear here instantly</span></div>
    ${me.role === 'pro' ? proTabs('/pro') : ''}
    ${access ? `<p class="muted small" style="margin-top:-6px">You get orders for: <b>${access.all ? 'all services' : access.services.map(s => esc(s.game_name + ' – ' + s.title)).join(', ') || 'no services yet – ask an admin for access'}</b></p>` : ''}
    <div class="card" style="margin-bottom:20px"><h3>Available orders (${avail.length})</h3>
      ${avail.length ? `<table class="table"><tr><th>ID</th><th>Service</th><th>Customer</th><th>Total</th><th>Status</th><th></th></tr>
        ${avail.map(o => row(o, me.role === 'pro')).join('')}</table>` : '<p class="muted">No open orders right now. You will get a notification when one comes in.</p>'}</div>
    ${me.role === 'pro' ? `<div class="card"><h3>My orders (${mine.length})</h3>
      ${mine.length ? `<table class="table"><tr><th>ID</th><th>Service</th><th>Customer</th><th>Total</th><th>Status</th><th>Progress</th></tr>
        ${mine.map(o => row(o, false)).join('')}</table>` : '<p class="muted">You have not taken any orders yet.</p>'}</div>` : ''}
  </div>`;
  $$('[data-claim]').forEach(b => b.onclick = async e => {
    e.stopPropagation();
    try { await api(`/api/orders/${b.dataset.claim}/claim`, { method: 'POST' }); go('/orders/' + b.dataset.claim); }
    catch (err) { toast('⚠ ' + esc(err.message)); render(); }
  });
  $$('tr.click').forEach(tr => tr.onclick = () => go('/orders/' + tr.dataset.id));
}

// ---------- admin panel ----------
let adminTab = 'overview';
async function adminPage() {
  if (!requireLogin('admin')) return;
  app.innerHTML = `<div class="wrap">
    <div class="page-head"><h1>Admin panel</h1></div>
    <div class="tabs">${[['overview', 'Overview'], ['orders', 'Orders'], ['users', 'Users & pros'], ['payouts', '💸 Payouts'], ['catalog', 'Games & services']]
      .map(([k, v]) => `<button data-tab="${k}" class="${adminTab === k ? 'on' : ''}">${v}</button>`).join('')}</div>
    <div id="tab"></div></div>`;
  $$('[data-tab]').forEach(b => b.onclick = () => { adminTab = b.dataset.tab; adminPage(); });
  await ({ overview: adminOverview, orders: adminOrders, users: adminUsers, payouts: adminPayouts, catalog: adminCatalog })[adminTab]($('#tab'));
}
async function adminOverview(el) {
  const [s, ls, po] = await Promise.all([api('/api/admin/stats'), api('/api/admin/lobby-stats'), api('/api/admin/payouts')]);
  el.innerHTML = `<div class="kpis">
    ${[['Platform revenue (' + po.feePct + '%)', money(po.platformRevenue)], ['Lobby charges', money(ls.revenue)], ['Open lobbies', ls.openLobbies],
       ['Players in lobbies', ls.playersInLobbies], ['Credit topped up', money(ls.topups)], ['Customer credit held', money(ls.creditOutstanding)],
       ['Payouts waiting', money(po.pendingTotal)], ['Paid to pros', money(po.paidTotal)]]
      .map(([k, v]) => `<div class="card kpi"><span class="muted small">${k}</span><b>${v}</b></div>`).join('')}</div>
    <div class="kpis">
    ${[['Revenue (all time)', money(s.revenue)], ['Revenue (30 days)', money(s.revenue30)], ['Orders', s.orders], ['Waiting for pro', s.waiting],
       ['In progress', s.active], ['Completed', s.completed], ['Customers', s.customers], ['Pros online', `${s.prosOnline} / ${s.pros}`]]
      .map(([k, v]) => `<div class="card kpi"><span class="muted small">${k}</span><b>${v}</b></div>`).join('')}</div>
    <div class="grid g-3">
      <div class="card"><h3>Orders by status</h3>${s.byStatus.map(b => `<div class="kv"><span>${statusPill(b.status)}</span><b>${b.n}</b></div>`).join('') || '<p class="muted">No orders</p>'}</div>
      <div class="card"><h3>Top pros (completed)</h3>${s.topPros.map(p => `<div class="kv"><span>${esc(p.name)}</span><span>${p.n} · ${money(p.v)}</span></div>`).join('')}</div>
    </div>`;
}
async function adminOrders(el) {
  const [orders, users] = await Promise.all([api('/api/orders'), api('/api/admin/users')]);
  const pros = users.filter(u => u.role === 'pro');
  const filter = sessionStorage.getItem('of') || '';
  el.innerHTML = `<div class="card">
    <div style="display:flex;gap:10px;margin-bottom:12px;flex-wrap:wrap">
      <select id="f" style="width:220px"><option value="">All statuses</option>${Object.entries(STATUS).map(([k, v]) => `<option value="${k}" ${k === filter ? 'selected' : ''}>${v}</option>`).join('')}</select>
      <input id="search" placeholder="Search customer, service, #id" style="max-width:300px">
    </div>
    <table class="table"><thead><tr><th>ID</th><th>Service</th><th>Customer</th><th>Total</th><th>Status</th><th>Pro</th><th>Last message</th><th></th></tr></thead>
    <tbody>${orders.map(o => `<tr data-s="${o.status}" data-q="${esc(('#' + o.id + ' ' + o.customer_name + ' ' + o.service_title + ' ' + o.game_name).toLowerCase())}">
      <td>#${o.id}</td><td>${esc(o.game_name)}<div class="muted small">${esc(o.service_title)}</div></td><td>${esc(o.customer_name)}</td>
      <td>${money(o.total)}</td><td>${statusPill(o.status)}</td>
      <td><select data-assign="${o.id}"><option value="">—</option>${pros.map(p => `<option value="${p.id}" ${p.id === o.pro_id ? 'selected' : ''}>${esc(p.name)}${p.online ? ' 🟢' : ''}</option>`).join('')}</select></td>
      <td class="small muted">${esc((o.last_message || '').slice(0, 50))}</td>
      <td><a class="btn sm ghost" href="/orders/${o.id}" data-link>Open chat</a></td></tr>`).join('')}</tbody></table></div>`;
  const apply = () => {
    const f = $('#f').value, s = $('#search').value.toLowerCase();
    sessionStorage.setItem('of', f);
    $$('tbody tr', el).forEach(tr => tr.style.display = (!f || tr.dataset.s === f) && tr.dataset.q.includes(s) ? '' : 'none');
  };
  $('#f').onchange = apply; $('#search').oninput = apply; apply();
  $$('[data-assign]').forEach(sel => sel.onchange = async () => {
    try { await api(`/api/orders/${sel.dataset.assign}/assign`, { method: 'POST', body: { pro_id: Number(sel.value) || null } }); toast('Pro assigned'); }
    catch (e) { toast('⚠ ' + esc(e.message)); }
  });
}
async function adminUsers(el) {
  const users = await api('/api/admin/users');
  el.innerHTML = `<div class="card" style="margin-bottom:20px"><h3>Add user / pro</h3>
    <form id="nu" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;align-items:end">
      <input name="name" placeholder="Name" required><input name="email" type="email" placeholder="Email" required>
      <input name="password" placeholder="Password" required minlength="6">
      <select name="role"><option value="pro">Pro</option><option value="customer">Customer</option><option value="admin">Admin</option></select>
      <button class="btn">Create</button></form><div class="err" id="err"></div></div>
  <div id="access"></div>
  <div class="card"><table class="table"><tr><th>ID</th><th>Name</th><th>Email</th><th>Role</th><th>Pro access</th><th>Credit</th><th>Pro balance</th><th>Orders</th><th>Jobs</th><th>Online</th><th>Joined</th></tr>
    ${users.map(u => {
      const list = u.allowed_services == null ? null : JSON.parse(u.allowed_services);
      return `<tr><td>${u.id}</td><td>${esc(u.name)}</td><td>${esc(u.email)}</td>
      <td><select data-role="${u.id}" ${u.id === me.id ? 'disabled' : ''}>${['customer', 'pro', 'admin'].map(r => `<option ${r === u.role ? 'selected' : ''}>${r}</option>`).join('')}</select></td>
      <td>${u.role === 'pro' ? `<div class="small">${list === null ? 'All services' : `${list.length} service${list.length === 1 ? '' : 's'}`} · Lobbies ${u.lobby_allowed ? '✅' : '❌'}</div>
        <button class="btn sm ghost" data-access="${u.id}">Edit access</button>` : '—'}</td>
      <td>${money(u.credit)}</td>
      <td>${u.role === 'pro' ? money(u.earnings) : '—'}</td>
      <td>${u.orders}</td><td>${u.jobs}</td><td>${u.online ? '🟢' : '⚪'}</td><td class="small muted">${time(u.created_at)}</td></tr>`;
    }).join('')}</table></div>`;
  $$('[data-access]').forEach(b => b.onclick = () => editProAccess(Number(b.dataset.access)));
  $('#nu').onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/admin/users', { method: 'POST', body: Object.fromEntries(new FormData(e.target)) }); toast('User created'); adminPage(); }
    catch (err) { $('#err').textContent = err.message; }
  };
  $$('[data-role]').forEach(s => s.onchange = async () => {
    try { await api(`/api/admin/users/${s.dataset.role}/role`, { method: 'POST', body: { role: s.value } }); toast('Role updated'); }
    catch (e) { toast('⚠ ' + esc(e.message)); }
  });
}
// Admin ticks which services a pro may get orders for, and whether they may open Warzone lobbies
async function editProAccess(proId) {
  const a = await api(`/api/admin/pros/${proId}/access`);
  const byGame = {};
  a.services.forEach(s => (byGame[s.game_name] ||= []).push(s));
  const box = $('#access');
  box.innerHTML = `<div class="card" style="margin-bottom:20px;border-color:var(--accent)">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
      <h3 style="margin:0">Access for ${esc(a.name)}</h3><button class="btn sm ghost" id="acc-close">Close</button></div>
    <p class="muted small">Ticked services are the only orders this pro sees on the order board, gets notified about and can take.</p>
    <label class="check"><input type="checkbox" id="acc-lobby" ${a.lobby ? 'checked' : ''}> <b>🎮 Can open Warzone lobbies</b></label>
    <label class="check"><input type="checkbox" id="acc-all" ${a.all ? 'checked' : ''}> <b>All boosting services</b> <span class="muted small">(also new services added later)</span></label>
    <div id="acc-list" style="${a.all ? 'opacity:.45;pointer-events:none' : ''}">
      <div style="margin:8px 0"><button class="btn sm ghost" id="acc-none">Untick all</button></div>
      <div class="grid g-3">${Object.entries(byGame).map(([g, list]) => `<div class="card" style="padding:14px${list[0].game_active ? '' : ';opacity:.55'}">
        <label class="check"><input type="checkbox" data-game="${esc(g)}"> <b>${esc(g)}</b>${list[0].game_active ? "" : " <span class=\"muted small\">(game hidden on site)</span>"}</label>
        ${list.map(s => `<label class="check" style="margin-left:22px"><input type="checkbox" data-svc="${s.id}" data-g="${esc(g)}" ${a.all || a.service_ids.includes(s.id) ? 'checked' : ''}>
          ${esc(s.title)}${s.active ? '' : ' <span class="muted small">(hidden)</span>'}</label>`).join('')}
      </div>`).join('')}</div>
    </div>
    <button class="btn" style="margin-top:14px" id="acc-save">Save access</button>
  </div>`;
  box.scrollIntoView({ behavior: 'smooth' });
  const syncGames = () => $$('[data-game]', box).forEach(g => {
    const items = $$(`[data-svc][data-g="${CSS.escape(g.dataset.game)}"]`, box);
    g.checked = items.every(i => i.checked); g.indeterminate = !g.checked && items.some(i => i.checked);
  });
  syncGames();
  $$('[data-game]', box).forEach(g => g.onchange = () => { $$(`[data-svc][data-g="${CSS.escape(g.dataset.game)}"]`, box).forEach(i => i.checked = g.checked); });
  $$('[data-svc]', box).forEach(i => i.onchange = syncGames);
  $('#acc-all').onchange = e => { const l = $('#acc-list'); l.style.opacity = e.target.checked ? .45 : 1; l.style.pointerEvents = e.target.checked ? 'none' : ''; };
  $('#acc-none').onclick = () => { $$('[data-svc]', box).forEach(i => i.checked = false); syncGames(); };
  $('#acc-close').onclick = () => { box.innerHTML = ''; };
  $('#acc-save').onclick = async () => {
    const body = { all: $('#acc-all').checked, lobby: $('#acc-lobby').checked, service_ids: $$('[data-svc]', box).filter(i => i.checked).map(i => Number(i.dataset.svc)) };
    try { await api(`/api/admin/pros/${proId}/access`, { method: 'POST', body }); toast(`Access saved for ${esc(a.name)}`); adminPage(); }
    catch (e) { toast('⚠ ' + esc(e.message)); }
  };
}

async function adminCatalog(el) {
  const [games, services] = await Promise.all([api('/api/admin/games'), api('/api/admin/services')]);
  const optExample = '[{"key":"region","label":"Region","choices":[{"label":"EU","add":0},{"label":"NA","add":5}]},{"key":"express","label":"Express","choices":[{"label":"No"},{"label":"Yes (+25%)","mult":1.25}]}]';
  el.innerHTML = `
  <div class="card" style="margin-bottom:20px"><h3>Games</h3>
    <p class="muted small" style="margin-top:-4px">Only games with <b>Shown on site</b> ticked appear for customers. Hidden games keep their services and can be shown again at any time. Add a new game in the last row, then add its services below.</p>
    <table class="table"><tr><th>Shown on site</th><th>Name</th><th>Slug</th><th>Tagline</th><th>Color</th><th>Badge</th><th>Sort</th><th></th></tr>
    ${games.map(g => `<tr data-g="${g.id}" style="${g.active ? '' : 'opacity:.55'}"><td><label class="check"><input type="checkbox" name="active" ${g.active ? 'checked' : ''}> ${g.active ? 'Shown' : 'Hidden'}</label><div class="muted small">${g.services} services</div></td><td><input name="name" value="${esc(g.name)}"></td><td><input name="slug" value="${esc(g.slug)}"></td>
      <td><input name="tagline" value="${esc(g.tagline)}"></td><td><input name="color" type="color" value="${esc(g.color)}"></td>
      <td><input name="badge" value="${esc(g.badge)}" style="width:80px"></td><td><input name="sort" type="number" value="${g.sort}" style="width:60px"></td>
      <td><button class="btn sm" data-gs>Save</button> <button class="btn sm danger" data-gd>✕</button></td></tr>`).join('')}
    <tr data-g=""><td><label class="check"><input type="checkbox" name="active" checked> Shown</label></td><td><input name="name" placeholder="New game"></td><td><input name="slug" placeholder="slug"></td><td><input name="tagline"></td>
      <td><input name="color" type="color" value="#7c5cff"></td><td><input name="badge" style="width:80px"></td><td><input name="sort" type="number" value="99" style="width:60px"></td>
      <td><button class="btn sm" data-gs>Add</button></td></tr></table></div>
  <div class="card"><div style="display:flex;justify-content:space-between;align-items:center"><h3>Services</h3><button class="btn sm" id="newsvc">+ New service</button></div>
    <table class="table"><tr><th>Game</th><th>Title</th><th>From</th><th>ETA</th><th>Popular</th><th>Active</th><th></th></tr>
    ${services.map(s => `<tr><td>${esc(s.game_name)}</td><td>${esc(s.title)}</td><td>${money(s.base_price)}</td><td>${esc(s.eta)}</td>
      <td>${s.popular ? '⭐' : ''}</td><td>${s.active ? '✓' : '—'}</td><td><button class="btn sm ghost" data-se="${s.id}">Edit</button> <button class="btn sm danger" data-sd="${s.id}">✕</button></td></tr>`).join('')}</table>
    <form id="sf" style="display:none;margin-top:20px;border-top:1px solid var(--line);padding-top:10px">
      <input type="hidden" name="id">
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 12px">
        <div><label>Game</label><select name="game_id">${games.map(g => `<option value="${g.id}">${esc(g.name)}${g.active ? '' : ' (hidden)'}</option>`).join('')}</select></div>
        <div><label>Title</label><input name="title" required></div>
        <div><label>Base price ($)</label><input name="base_price" type="number" step="0.01" required></div>
        <div><label>ETA</label><input name="eta"></div>
      </div>
      <label>Description</label><textarea name="description" rows="2"></textarea>
      <label>Options (JSON) – each choice can have "add" (+$) or "mult" (×price)</label><textarea name="options_json" rows="6" style="font-family:monospace;font-size:13px"></textarea>
      <label><input type="checkbox" name="popular" style="width:auto"> Show in "Popular boosts"</label>
      <label><input type="checkbox" name="active" style="width:auto" checked> Active</label>
      <button class="btn" style="margin-top:10px">Save service</button> <span class="err" id="serr"></span>
    </form></div>`;
  $$('[data-gs]').forEach(b => b.onclick = async () => {
    const tr = b.closest('tr'); const body = { id: Number(tr.dataset.g) || undefined };
    $$('input', tr).forEach(i => body[i.name] = i.type === 'checkbox' ? i.checked : i.type === 'number' ? Number(i.value) : i.value);
    try { await api('/api/admin/games', { method: 'POST', body }); toast('Game saved'); adminPage(); } catch (e) { toast('⚠ ' + esc(e.message)); }
  });
  $$('[data-gd]').forEach(b => b.onclick = async () => {
    if (!confirm('Delete this game and all its services?')) return;
    await api('/api/admin/games/' + b.closest('tr').dataset.g, { method: 'DELETE' }); adminPage();
  });
  const f = $('#sf');
  const openForm = s => {
    f.style.display = 'block';
    f.id.value = s.id || ''; f.game_id.value = s.game_id || games[0]?.id; f.title.value = s.title || ''; f.base_price.value = s.base_price ?? '';
    f.eta.value = s.eta || ''; f.description.value = s.description || ''; f.options_json.value = s.options_json || optExample;
    f.popular.checked = !!s.popular; f.active.checked = s.active === undefined ? true : !!s.active;
    f.scrollIntoView({ behavior: 'smooth' });
  };
  $('#newsvc').onclick = () => openForm({});
  $$('[data-se]').forEach(b => b.onclick = () => openForm(services.find(s => s.id === Number(b.dataset.se))));
  $$('[data-sd]').forEach(b => b.onclick = async () => { if (confirm('Delete service?')) { await api('/api/admin/services/' + b.dataset.sd, { method: 'DELETE' }); adminPage(); } });
  f.onsubmit = async e => {
    e.preventDefault();
    const body = { id: Number(f.id.value) || undefined, game_id: Number(f.game_id.value), title: f.title.value, base_price: Number(f.base_price.value),
      eta: f.eta.value, description: f.description.value, options_json: f.options_json.value, popular: f.popular.checked, active: f.active.checked };
    try { JSON.parse(body.options_json); await api('/api/admin/services', { method: 'POST', body }); toast('Service saved'); adminPage(); }
    catch (err) { $('#serr').textContent = err.message; }
  };
}

// ---------- live timers (lobby time & running cost) ----------
let serverOffset = 0; // server clock minus client clock, in seconds
const nowS = () => Date.now() / 1000 + serverOffset;
const dur = s => { s = Math.max(0, Math.floor(s)); return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const mins = s => `${Math.round(s / 60)} min`;
const unix = t => new Date(t * 1000).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
// <span data-tick-time data-base="closed secs" data-since="joined_at">  <span data-tick-cost data-base="closed amount" data-since data-rate>
function tick() {
  const t = nowS();
  $$('[data-tick-time]').forEach(el => {
    const since = Number(el.dataset.since || 0);
    el.textContent = dur(Number(el.dataset.base || 0) + (since ? t - since : 0));
  });
  $$('[data-tick-cost]').forEach(el => {
    const since = Number(el.dataset.since || 0);
    el.textContent = money(Number(el.dataset.base || 0) + (since ? (t - since) / 3600 * Number(el.dataset.rate) : 0));
  });
}
setInterval(tick, 1000);
const PSHORT = { pending: 'Waiting for approval', approved: 'Approved', paid: 'Paid', rejected: 'Rejected' };
const PLABEL = { pending: '⏳ Waiting for admin approval', approved: '👍 Approved – being sent', paid: '✅ Paid', rejected: '❌ Rejected' };
const proTabs = active => `<div class="tabs">${[['/pro', 'Orders'], ['/pro/lobby', '🎮 Warzone lobby'], ['/pro/earnings', '💰 Earnings & payouts'], ['/pro/reviews', '⭐ Reviews']]
  .map(([h, l]) => `<a href="${h}" data-link><button class="${h === active ? 'on' : ''}">${l}</button></a>`).join('')}</div>`;
const slots = (n, max) => '<span class="slots">' + Array.from({ length: max }, (_, i) => `<i class="${i < n ? 'on' : ''}"></i>`).join('') + '</span>';

// ---------- Warzone lobbies (customers) ----------
async function lobbiesPage() {
  const { lobbies, myLobbyId } = await api('/api/lobbies');
  app.innerHTML = `
  <section class="banner" style="--c:#5be37d"><div class="wrap">
    <div class="crumbs"><a href="/" data-link>Home</a> / Warzone lobbies</div>
    <h1>Warzone pro lobbies</h1>
    <p class="muted" style="max-width:680px">Join a pro's lobby and play together – up to 3 players per lobby. You pay per hour from your account credit,
      only for the time you are in the lobby. You need credit for at least 1 hour to join.</p>
    ${me && me.role === 'customer' ? `<a class="btn ghost sm" href="/wallet" data-link>💳 Your credit: ${money(me.credit)} · Top up</a>` : ''}
    ${myLobbyId ? `<a class="btn orange sm" href="/lobbies/${myLobbyId}" data-link style="margin-left:8px">▶ Back to your lobby</a>` : ''}
  </div></section>
  <section class="section"><div class="wrap">
    <div class="grid g-3">${lobbies.map(l => `<a class="card svc-card" href="/lobbies/${l.id}" data-link>
      <span class="tag">${esc(l.mode)} · by <b>${esc(l.pro_name)}</b> ${ratingBadge(l.pro_rating, l.pro_reviews)}</span>
      <h3>${esc(l.title)}</h3><p class="muted small">${esc(l.description)}</p>
      <div class="price"><span>${slots(l.players, l.max_players)} <span class="tag">${l.players}/${l.max_players} players</span></span>
        <span><b>${money(l.hourly_rate)}</b><span class="tag"> / hour</span></span></div></a>`).join('')
      || '<div class="card"><p class="muted">No lobbies are open right now. Check back soon – pros open lobbies throughout the day.</p></div>'}</div>
  </div></section>`;
}

async function lobbyPage(id) {
  const d = await api('/api/lobbies/' + id);
  serverOffset = d.now - Date.now() / 1000;
  const l = d.lobby, full = d.members.length >= l.max_players;
  const m = d.mine;
  app.innerHTML = `<div class="wrap" style="margin:32px auto 56px">
    <div class="crumbs"><a href="/lobbies" data-link>← All lobbies</a></div>
    <div class="cfg">
      <div class="card">
        <span class="tag">Warzone · ${esc(l.mode)} · pro <b>${esc(l.pro_name)}</b> ${ratingBadge(d.proRating.avg, d.proRating.count)}</span>
        <h1 style="margin-top:6px">${esc(l.title)}</h1>
        <p class="muted">${esc(l.description)}</p>
        ${l.status !== 'open' ? '<p class="err">This lobby is closed.</p>' : ''}
        <h3 style="margin-top:20px">Players ${slots(d.members.length, l.max_players)} ${d.members.length}/${l.max_players}</h3>
        ${d.members.map(x => `<div class="kv"><span>${esc(x.name)}${x.me ? ' (you)' : ''}${x.gamer_tag ? ` · <span class="muted">${esc(x.gamer_tag)}</span>` : ''}</span>
          <span>in lobby <b data-tick-time data-since="${x.joined_at}"></b></span></div>`).join('') || '<p class="muted">Nobody here yet – be the first!</p>'}
        ${d.isMember && l.join_info ? `<div class="card" style="margin-top:18px;border-color:var(--ok)"><b>How to join the pro in game</b><p style="white-space:pre-wrap;margin:6px 0 0">${esc(l.join_info)}</p></div>` : ''}
        <h3 style="margin-top:24px">What players say about ${esc(l.pro_name)}</h3>
        ${d.proReviews.map(r => `<div class="kv" style="display:block"><div>${stars(r.rating)} <span class="muted small">${esc(r.name || 'Customer')} · ${time(r.created_at)}</span></div>
          ${r.body ? `<div class="small" style="margin-top:4px">${esc(r.body)}</div>` : ''}</div>`).join('') || '<p class="muted small">No reviews yet.</p>'}
      </div>
      <aside class="card summary">
        <span class="muted">Price</span>
        <div class="total">${money(l.hourly_rate)} <span class="muted" style="font-size:16px">/ hour</span></div>
        ${d.isMember ? `
          <div class="kv"><span>Your time (not yet charged)</span><b data-tick-time data-base="${m.closedSeconds}" data-since="${m.active ? m.active.joined_at : ''}"></b></div>
          <div class="kv"><span>Running cost</span><b data-tick-cost data-base="${m.closedAmount}" data-since="${m.active ? m.active.joined_at : ''}" data-rate="${m.active ? m.active.rate : 0}"></b></div>
          <div class="kv"><span>Your credit</span><span>${money(d.credit)}</span></div>
          <p class="muted small">When the pro charges your logged time from your credit, your session ends and you leave the lobby. Every session is listed in your wallet.</p>
          <button class="btn danger" style="width:100%" id="leave">Leave lobby</button>`
        : !me ? `<a class="btn orange" style="width:100%" href="/login?next=/lobbies/${l.id}" data-link>Log in to join</a>`
        : me.role !== 'customer' ? `<p class="muted small">Only customer accounts can join lobbies.</p>`
        : l.status !== 'open' ? '' : full ? `<button class="btn" style="width:100%" disabled>Lobby is full</button>`
        : d.credit < l.hourly_rate ? `<p class="small">You need at least <b>${money(l.hourly_rate)}</b> in credit (1 hour) to join. You have ${money(d.credit)}.</p>
            <a class="btn orange" style="width:100%" href="/wallet" data-link>Top up credit</a>`
        : `<label>Your Activision ID (so the pro can invite you)</label><input id="tag" placeholder="Name#1234567">
           <button class="btn orange" style="width:100%;margin-top:12px" id="join">Join lobby</button>
           <p class="muted small">Credit: ${money(d.credit)} ≈ ${Math.floor(d.credit / l.hourly_rate * 60)} min of play.</p>`}
        ${m && !d.isMember && m.seconds > 0 ? `<p class="small muted">You have ${mins(m.seconds)} (${money(m.amount)}) of earlier time in this lobby that the pro has not charged yet.</p>` : ''}
        <div class="err" id="err"></div>
      </aside>
    </div></div>`;
  tick();
  if ($('#join')) $('#join').onclick = async () => {
    try { await api(`/api/lobbies/${l.id}/join`, { method: 'POST', body: { gamer_tag: $('#tag').value } }); render(); }
    catch (e) { $('#err').textContent = e.message; }
  };
  if ($('#leave')) $('#leave').onclick = async () => {
    if (!confirm('Leave the lobby? Your timer stops now.')) return;
    await api(`/api/lobbies/${l.id}/leave`, { method: 'POST' }); render();
  };
}

// ---------- wallet (customers) ----------
async function walletPage() {
  if (!requireLogin()) return;
  const params = new URLSearchParams(location.search);
  if (params.get('topup')) {
    history.replaceState({}, '', '/wallet');
    toast('⏳ Confirming your top-up…');
    api(`/api/wallet/topup/${params.get('topup')}/verify`, { method: 'POST' })
      .then(r => toast(r.status === 'paid' ? '✅ Credit added to your account' : 'Payment is still processing – your credit appears as soon as it is confirmed.')).catch(() => {});
  }
  const w = await api('/api/wallet');
  serverOffset = w.now - Date.now() / 1000;
  me.credit = w.credit; renderNav();
  const TYPE = { topup: 'Top-up', lobby: 'Lobby time', order: 'Order payment', admin: 'Adjustment' };
  app.innerHTML = `<div class="wrap">
    <div class="page-head"><h1>Wallet</h1><a class="btn ghost" href="/lobbies" data-link>🎮 Warzone lobbies</a></div>
    <div class="cfg">
      <div>
        ${w.lobbyVisits.length ? `<div class="card" style="margin-bottom:20px"><h3>Rate your lobby sessions</h3>
          ${w.lobbyVisits.map(v => `<div class="visit">
            <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
              <span><b>${esc(v.title)}</b> <span class="muted small">with ${esc(v.pro_name)} · ${unix(v.created_at)} · ${mins(v.seconds)} · ${v.waived ? 'free' : money(v.amount)}</span></span>
              ${v.rating ? `<span>${stars(v.rating)} <button class="btn sm ghost" data-edit-review>Edit</button></span>` : ''}
            </div>
            <div ${v.rating ? 'style="display:none"' : ''}>${lobbyReviewForm(v.id, v.pro_name, v.rating ? { rating: v.rating, body: v.review } : null)}</div>
          </div>`).join('')}</div>` : ''}
        <div class="card" style="margin-bottom:20px"><h3>Transactions</h3>
          ${w.transactions.length ? `<table class="table"><tr><th>Date</th><th>Type</th><th>Details</th><th>Amount</th><th>Balance</th></tr>
          ${w.transactions.map(t => `<tr><td class="small muted">${time(t.created_at)}</td><td>${TYPE[t.type] || t.type}</td><td class="small">${esc(t.note)}</td>
            <td style="color:${t.amount > 0 ? 'var(--ok)' : 'var(--text)'}">${t.amount > 0 ? '+' : ''}${money(t.amount)}</td><td>${money(t.balance_after)}</td></tr>`).join('')}</table>`
          : '<p class="muted">No transactions yet.</p>'}</div>
        <div class="card"><h3>Lobby time log</h3>
          ${w.sessions.length ? `<table class="table"><tr><th>Lobby</th><th>Joined</th><th>Left</th><th>Time</th><th>Rate</th><th>Status</th></tr>
          ${w.sessions.map(s => `<tr><td>${esc(s.title)}<div class="muted small">${esc(s.pro_name)}</div></td><td class="small">${unix(s.joined_at)}</td>
            <td class="small">${s.left_at ? unix(s.left_at) : '<b style="color:var(--ok)">in lobby</b>'}</td>
            <td>${s.left_at ? dur(s.left_at - s.joined_at) : `<span data-tick-time data-since="${s.joined_at}"></span>`}</td><td>${money(s.rate)}/h</td>
            <td>${s.charge_id ? (s.waived ? '<span class="status s-completed">Waived</span>' : '<span class="status s-in_progress">Charged</span>') : '<span class="status s-pending_payment">Not charged yet</span>'}</td></tr>`).join('')}</table>`
          : '<p class="muted">You have not joined any lobbies yet.</p>'}</div>
      </div>
      <aside class="card summary">
        <span class="muted">Your credit</span>
        <div class="total">${money(w.credit)}</div>
        <b>Top up</b>
        <div class="choices" style="margin:10px 0">${[10, 25, 50, 100].map(a => `<div class="choice" data-amt="${a}">${money(a)}</div>`).join('')}</div>
        <label>Or enter an amount (5–1000)</label><input id="amt" type="number" min="5" max="1000" step="1" value="25">
        <button class="btn orange" style="width:100%;margin-top:12px" id="topup" ${payments !== 'stripe' ? 'disabled' : ''}>Buy credit with Stripe</button>
        <p class="muted small">${payments === 'stripe' ? '🔒 Paid securely with Stripe (card, Apple Pay, Google Pay).' : 'Payments are unavailable right now.'}
          Credit is used to pay for time in Warzone lobbies.</p>
        <div class="err" id="err"></div>
      </aside>
    </div></div>`;
  tick();
  bindLobbyReviewForms(app, () => render());
  $$('[data-edit-review]').forEach(b => b.onclick = () => { b.closest('.visit').children[1].style.display = ''; b.remove(); });
  $$('[data-amt]').forEach(c => c.onclick = () => { $$('[data-amt]').forEach(x => x.classList.remove('on')); c.classList.add('on'); $('#amt').value = c.dataset.amt; });
  $('#topup').onclick = async () => {
    const btn = $('#topup'); btn.disabled = true;
    try {
      const r = await api('/api/wallet/topup', { method: 'POST', body: { amount: Number($('#amt').value) } });
      if (r.url) location.href = r.url; else { toast('✅ Credit added'); render(); }
    } catch (e) { $('#err').textContent = e.message; btn.disabled = false; }
  };
}

// ---------- pro: lobby management ----------
async function proLobbyPage() {
  if (!requireLogin('pro')) return;
  const d = await api('/api/pro/lobby-dashboard');
  serverOffset = d.now - Date.now() / 1000;
  const l = d.lobby;
  const lobbyForm = (v = {}) => `
    <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:0 12px">
      <div><label>Lobby title</label><input name="title" value="${esc(v.title || '')}" placeholder="e.g. Chill Resurgence wins" required></div>
      <div><label>Mode</label><select name="mode">${d.modes.map(m => `<option ${m === v.mode ? 'selected' : ''}>${m}</option>`).join('')}</select></div>
      <div><label>Your hourly price (${currency.toUpperCase()})</label><input name="hourly_rate" type="number" min="1" max="1000" step="0.5" value="${v.hourly_rate || 15}" required></div>
    </div>
    <label>Description (shown to everyone)</label><textarea name="description" rows="2" placeholder="What you play, mic required, skill level…">${esc(v.description || '')}</textarea>
    <label>Join info (only shown to players inside your lobby)</label><textarea name="join_info" rows="2" placeholder="My Activision ID: Name#123456 – add me and I'll invite you. Discord: …">${esc(v.join_info || '')}</textarea>`;

  app.innerHTML = `<div class="wrap">
    <div class="page-head"><h1>Warzone lobby</h1></div>
    ${proTabs('/pro/lobby')}
    <div class="kpis">
      <div class="card kpi"><span class="muted small">Not charged yet</span><b>${money(d.earnings.unbilled)}</b></div>
      <div class="card kpi"><span class="muted small">Charged today</span><b>${money(d.earnings.today)}</b></div>
      <div class="card kpi"><span class="muted small">Charged all time</span><b>${money(d.earnings.total)}</b></div>
    </div>
    ${l ? `<div class="card" style="margin-bottom:20px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
          <div><span class="status s-completed">● OPEN</span> <b style="font-size:18px;margin-left:6px">${esc(l.title)}</b>
            <span class="muted"> · ${esc(l.mode)} · ${money(l.hourly_rate)}/h</span></div>
          <div><a class="btn sm ghost" href="/lobbies/${l.id}" data-link>View public page</a> <button class="btn sm ghost" id="edit">Edit</button> <button class="btn sm danger" id="close">Close lobby</button></div>
        </div>
        <form id="lf" style="display:none">${lobbyForm(l)}
          <p class="muted small">A new price applies to players who join after the change. Players already in the lobby keep the price they joined at.</p>
          <button class="btn" style="margin-top:10px">Save</button></form>
      </div>`
    : !d.lobbyAllowed ? `<div class="card" style="margin-bottom:20px"><h3>Warzone lobbies are not enabled for you</h3>
        <p class="muted">An admin has to give you access before you can open a lobby. You can still charge any earlier lobby time below.</p></div>`
    : `<div class="card" style="margin-bottom:20px"><h3>Open a new lobby</h3><p class="muted small">Up to 3 customers can join. They pay your hourly price from their account credit, and you charge their logged time from this page.</p>
        <form id="lf">${lobbyForm()}<button class="btn orange" style="margin-top:14px">Open lobby</button></form></div>`}
    <div class="err" id="err"></div>

    <div class="card" style="margin-bottom:20px"><h3>Players to charge</h3>
      <p class="muted small" style="margin-top:-4px">Everyone with logged time you have not charged yet – also players who left or lobbies you closed. <b>Charge</b> takes the logged time from the player's credit and ends their session – they are removed from the lobby and get a thank-you message. <b>Waive</b> clears the time without charging and keeps them in.</p>
      ${d.players.length ? `<table class="table"><tr><th>Player</th><th>Status</th><th>Unbilled time</th><th>Amount</th><th>Player credit</th><th></th></tr>
      ${d.players.map(p => {
        const since = p.active ? p.active.joined_at : '', rate = p.active ? p.active.rate : 0;
        return `<tr data-low="${p.credit}">
          <td><b>${esc(p.name)}</b><div class="muted small">${esc(p.gamer_tag)}${p.lobby_id !== (l && l.id) ? ' · ' + esc(p.lobby_title) : ''}</div></td>
          <td>${p.active ? `<span class="status s-completed">In lobby</span><div class="muted small">since ${unix(p.active.joined_at)}</div>` : '<span class="status s-cancelled">Left</span>'}</td>
          <td><b data-tick-time data-base="${p.closedSeconds}" data-since="${since}"></b></td>
          <td><b data-tick-cost data-base="${p.closedAmount}" data-since="${since}" data-rate="${rate}"></b></td>
          <td>${money(p.credit)}${p.active ? `<div class="muted small">covers ≈ ${Math.max(0, Math.floor((p.credit - p.amount) / rate * 60))} more min</div>` : ''}</td>
          <td style="white-space:nowrap"><button class="btn sm orange" data-charge="${p.user_id}" data-lobby="${p.lobby_id}" data-name="${esc(p.name)}" data-active="${p.active ? 1 : ''}">${p.active ? 'Charge & end' : 'Charge'}</button>
            <button class="btn sm ghost" data-waive="${p.user_id}" data-lobby="${p.lobby_id}" title="Remove the time without charging">Waive</button>
            ${p.active ? `<button class="btn sm danger" data-kick="${p.user_id}" data-lobby="${p.lobby_id}">Remove</button>` : ''}</td></tr>`;
      }).join('')}</table>` : '<p class="muted">No unbilled time right now.</p>'}</div>

    <div class="card" style="margin-bottom:20px"><h3>Session log</h3>
      <p class="muted small" style="margin-top:-4px">Every join and leave. Charging ends the player's session.</p>
      ${d.log.length ? `<table class="table"><tr><th>Player</th><th>Lobby</th><th>Joined</th><th>Left</th><th>Duration</th><th>Rate</th><th>Cost</th><th>Status</th></tr>
      ${d.log.map(s => `<tr><td>${esc(s.name)}<div class="muted small">${esc(s.gamer_tag)}</div></td><td class="small">${esc(s.lobby_title)}</td>
        <td class="small">${unix(s.joined_at)}</td><td class="small">${s.left_at ? unix(s.left_at) + (s.left_reason ? `<div class="muted">${esc(s.left_reason)}</div>` : '') : '<b style="color:var(--ok)">in lobby</b>'}</td>
        <td>${s.left_at ? dur(s.left_at - s.joined_at) : `<span data-tick-time data-since="${s.joined_at}"></span>`}</td>
        <td>${money(s.rate)}/h</td>
        <td>${s.left_at ? money((s.left_at - s.joined_at) / 3600 * s.rate) : `<span data-tick-cost data-since="${s.joined_at}" data-rate="${s.rate}"></span>`}</td>
        <td>${s.charge_id ? (s.waived ? '<span class="status s-completed">Waived</span>' : '<span class="status s-in_progress">Charged</span>') : '<span class="status s-pending_payment">Unbilled</span>'}</td></tr>`).join('')}</table>`
      : '<p class="muted">No sessions yet.</p>'}</div>

    <div class="card" style="margin-bottom:56px"><h3>Charge history</h3>
      ${d.charges.length ? `<table class="table"><tr><th>Date</th><th>Player</th><th>Lobby</th><th>Time</th><th>Amount</th></tr>
      ${d.charges.map(c => `<tr><td class="small">${unix(c.created_at)}</td><td>${esc(c.name)}</td><td class="small">${esc(c.lobby_title)}</td><td>${mins(c.seconds)}</td>
        <td>${c.waived ? '<span class="muted">waived</span>' : money(c.amount)}</td></tr>`).join('')}</table>` : '<p class="muted">No charges yet.</p>'}</div>
  </div>`;
  tick();

  const form = $('#lf');
  if (form) form.onsubmit = async e => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(form)); body.hourly_rate = Number(body.hourly_rate);
    try {
      if (l) await api('/api/lobbies/' + l.id, { method: 'PUT', body }); else await api('/api/lobbies', { method: 'POST', body });
      toast(l ? 'Lobby updated' : '🎮 Lobby is open!'); document.activeElement.blur(); render();
    } catch (err) { $('#err').textContent = err.message; }
  };
  if ($('#edit')) $('#edit').onclick = () => { form.style.display = form.style.display === 'none' ? 'block' : 'none'; };
  if ($('#close')) $('#close').onclick = async () => {
    if (!confirm('Close the lobby? Everyone is removed and their timers stop. You can still charge their logged time afterwards.')) return;
    await api(`/api/lobbies/${l.id}/close`, { method: 'POST' }); render();
  };
  const act = (sel, fn) => $$(sel).forEach(b => b.onclick = async () => { b.disabled = true; try { await fn(b); render(); } catch (e) { toast('⚠ ' + esc(e.message)); b.disabled = false; } });
  act('[data-charge]', async b => {
    if (b.dataset.active && !confirm(`Charge ${b.dataset.name} and end their session? They will be removed from the lobby.`)) throw new Error('Cancelled');
    const r = await api(`/api/lobbies/${b.dataset.lobby}/charge`, { method: 'POST', body: { user_id: Number(b.dataset.charge) } });
    toast(`Charged ${money(r.amount)} for ${r.mins} min${b.dataset.active ? ` – ${esc(b.dataset.name)} has left the lobby` : ''}`);
  });
  act('[data-waive]', async b => {
    if (!confirm('Waive this time? The player will not be charged for it.')) throw new Error('Cancelled');
    await api(`/api/lobbies/${b.dataset.lobby}/charge`, { method: 'POST', body: { user_id: Number(b.dataset.waive), waive: true } });
  });
  act('[data-kick]', async b => {
    if (!confirm('Remove this player from the lobby? Their timer stops; you can still charge the logged time.')) throw new Error('Cancelled');
    await api(`/api/lobbies/${b.dataset.lobby}/kick`, { method: 'POST', body: { user_id: Number(b.dataset.kick) } });
  });
}

// ---------- pro: earnings & payouts ----------
async function proEarningsPage() {
  if (!requireLogin('pro')) return;
  const e = await api('/api/pro/earnings');
  const pct = Math.min(100, e.balance / e.payoutMin * 100);
  const TYPE = { order: 'Order', lobby: 'Lobby time', reversal: 'Refund/cancel', payout: 'Payout', payout_returned: 'Payout returned', admin: 'Adjustment' };
  const PST = { pending: 's-pending_payment', approved: 's-paid', paid: 's-completed', rejected: 's-cancelled' };
  app.innerHTML = `<div class="wrap">
    <div class="page-head"><h1>Earnings & payouts</h1></div>
    ${proTabs('/pro/earnings')}
    <div class="kpis">
      <div class="card kpi"><span class="muted small">Available balance</span><b>${money(e.balance)}</b></div>
      <div class="card kpi"><span class="muted small">Withdrawal in progress</span><b>${money(e.pending)}</b></div>
      <div class="card kpi"><span class="muted small">Paid out total</span><b>${money(e.paidOut)}</b></div>
      <div class="card kpi"><span class="muted small">Earned from orders</span><b>${money(e.fromOrders)}</b></div>
      <div class="card kpi"><span class="muted small">Earned from lobbies</span><b>${money(e.fromLobbies)}</b></div>
    </div>
    <div class="cfg" style="margin-bottom:56px">
      <div class="card"><h3>Earnings history</h3>
        <p class="muted small" style="margin-top:-4px">You keep ${100 - e.feePct}% of every completed order and every lobby charge. The platform fee is ${e.feePct}%.</p>
        ${e.transactions.length ? `<table class="table"><tr><th>Date</th><th>Type</th><th>Details</th><th>Customer paid</th><th>Fee</th><th>You get</th><th>Balance</th></tr>
        ${e.transactions.map(t => `<tr><td class="small muted">${time(t.created_at)}</td><td>${TYPE[t.type] || t.type}</td><td class="small">${esc(t.note)}</td>
          <td>${t.gross ? money(t.gross) : ''}</td><td class="muted">${t.fee ? money(-t.fee) : ''}</td>
          <td style="color:${t.amount > 0 ? 'var(--ok)' : 'var(--text)'}">${t.amount > 0 ? '+' : ''}${money(t.amount)}</td><td>${money(t.balance_after)}</td></tr>`).join('')}</table>`
        : '<p class="muted">Nothing yet. Complete orders or charge lobby time to start earning.</p>'}
      </div>
      <aside>
        <div class="card" style="margin-bottom:16px">
          <b>Withdraw</b>
          ${e.openPayout ? `
            <div class="kv" style="margin-top:10px"><span>Withdrawal #${e.openPayout.id}</span><b>${money(e.openPayout.amount)}</b></div>
            <p class="small">${PLABEL[e.openPayout.status]}</p>
            <p class="muted small">${e.openPayout.status === 'pending' ? 'An admin has to approve your withdrawal before it is sent.' : 'Approved – the money is on its way to you.'}</p>`
          : `<div class="bar" style="height:14px;margin-top:12px"><i style="width:${pct}%"></i></div>
            <div class="muted small">${money(e.balance)} of ${money(e.payoutMin)} minimum${e.balance < e.payoutMin ? ` – ${money(e.payoutMin - e.balance)} to go` : ''}</div>
            <button class="btn orange" style="width:100%;margin-top:12px" id="withdraw" ${e.balance < e.payoutMin ? 'disabled' : ''}>Request withdrawal of ${money(e.balance)}</button>
            <p class="muted small">You can withdraw your whole balance once it reaches ${money(e.payoutMin)}. An admin approves every withdrawal before it is sent.</p>`}
        </div>
        <div class="card" style="margin-bottom:16px">
          <b>How you get paid</b>
          ${e.connect.available ? (e.connect.status === 'active'
            ? `<p class="small" style="color:var(--ok)">✅ Automatic payouts are on. Your money is sent to your Stripe account and on to your bank automatically.</p>
               <button class="btn ghost" style="width:100%" id="dash">Open Stripe dashboard</button>`
            : `<p class="small muted">${e.connect.status === 'incomplete' ? 'Your Stripe setup is not finished yet.' : 'Connect your bank account through Stripe to get paid automatically.'}</p>
               <button class="btn orange" style="width:100%" id="connect">${e.connect.status === 'incomplete' ? 'Finish Stripe setup' : 'Set up automatic payouts'}</button>`)
          : `<textarea id="pm" rows="3" style="margin-top:10px" placeholder="e.g. PayPal: you@example.com">${esc(e.payout_method)}</textarea>
             <button class="btn" style="width:100%;margin-top:10px" id="pmsave">Save payout method</button>
             ${!e.payout_method ? '<p class="err small">Add a payout method so we can pay you.</p>' : ''}`}
        </div>
        <div class="card"><b>Payouts</b>
          ${e.payouts.map(p => `<div class="kv" style="display:block"><div style="display:flex;justify-content:space-between;gap:8px"><span>#${p.id} · ${time(p.created_at)}</span>
            <span><b>${money(p.amount)}</b> <span class="status ${PST[p.status]}">${PSHORT[p.status]}</span></span></div>
            ${p.status === 'rejected' && p.reference ? `<div class="small muted">Reason: ${esc(p.reference)}</div>` : ''}</div>`).join('') || '<p class="muted small">No withdrawals yet.</p>'}
        </div>
      </aside>
    </div></div>`;
  if (new URLSearchParams(location.search).get('connect')) history.replaceState({}, '', '/pro/earnings');
  if ($('#withdraw')) $('#withdraw').onclick = async () => {
    if (!confirm(`Request a withdrawal of ${money(e.balance)}? An admin will review it.`)) return;
    try { await api('/api/pro/payouts/request', { method: 'POST' }); toast('💸 Withdrawal requested – waiting for admin approval'); render(); }
    catch (err) { toast('⚠ ' + esc(err.message)); }
  };
  if ($('#pmsave')) $('#pmsave').onclick = async () => {
    try { await api('/api/pro/payout-method', { method: 'POST', body: { payout_method: $('#pm').value } }); toast('Payout method saved'); }
    catch (err) { toast('⚠ ' + esc(err.message)); }
  };
  const redirect = (btn, url) => btn && (btn.onclick = async () => {
    btn.disabled = true;
    try { location.href = (await api(url, { method: 'POST' })).url; } catch (err) { toast('⚠ ' + esc(err.message)); btn.disabled = false; }
  });
  redirect($('#connect'), '/api/pro/stripe-connect');
  redirect($('#dash'), '/api/pro/stripe-dashboard');
}

// ---------- pro: reviews ----------
async function proReviewsPage() {
  if (!requireLogin('pro')) return;
  const d = await api('/api/pro/reviews');
  const by = Object.fromEntries(d.breakdown.map(b => [b.rating, b.n]));
  app.innerHTML = `<div class="wrap">
    <div class="page-head"><h1>Reviews</h1></div>
    ${proTabs('/pro/reviews')}
    <div class="cfg" style="margin-bottom:56px">
      <div class="card"><h3>What customers say</h3>
        ${d.reviews.map(r => `<div class="kv" style="display:block;padding:12px 0">
          <div style="display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap">
            <span>${stars(r.rating)} <b>${esc(r.name || 'Customer')}</b></span>
            <span class="muted small">${r.lobby_title ? '🎮 Lobby: ' + esc(r.lobby_title) : '📦 Order #' + r.order_id + ': ' + esc(r.service_title || '')} · ${time(r.created_at)}</span>
          </div>
          ${r.body ? `<div style="margin-top:6px">${esc(r.body)}</div>` : ''}</div>`).join('') || '<p class="muted">No reviews yet. Customers can rate you after every finished order and lobby session.</p>'}
      </div>
      <aside class="card summary">
        <span class="muted">Your rating</span>
        <div class="total">${d.count ? '★ ' + d.avg : '—'}</div>
        <div class="muted small" style="margin-bottom:12px">${d.count} review${d.count === 1 ? '' : 's'}</div>
        ${[5, 4, 3, 2, 1].map(s => `<div style="display:flex;align-items:center;gap:8px;font-size:13px;margin:4px 0">
          <span style="width:22px">${s}★</span><div class="bar" style="flex:1;margin:0"><i style="width:${d.count ? (by[s] || 0) / d.count * 100 : 0}%"></i></div><span style="width:24px;text-align:right">${by[s] || 0}</span></div>`).join('')}
        <p class="muted small" style="margin-top:12px">Your rating is shown to customers on your lobby.</p>
      </aside>
    </div></div>`;
}

// ---------- admin: payouts ----------
async function adminPayouts(el) {
  const d = await api('/api/admin/payouts');
  const PST = { pending: 's-pending_payment', approved: 's-paid', paid: 's-completed', rejected: 's-cancelled' };
  el.innerHTML = `<div class="kpis">
      <div class="card kpi"><span class="muted small">Platform revenue (${d.feePct}% fee)</span><b>${money(d.platformRevenue)}</b></div>
      <div class="card kpi"><span class="muted small">Waiting for your approval</span><b>${d.waitingApproval}</b></div>
      <div class="card kpi"><span class="muted small">Open withdrawals</span><b>${money(d.pendingTotal)}</b></div>
      <div class="card kpi"><span class="muted small">Paid to pros</span><b>${money(d.paidTotal)}</b></div>
      <div class="card kpi"><span class="muted small">Pro balances</span><b>${money(d.owedToPros)}</b></div>
    </div>
    <div class="card" style="margin-bottom:20px"><h3>Withdrawal requests</h3>
      <p class="muted small" style="margin-top:-4px">Pros can request a withdrawal once their balance reaches ${money(d.payoutMin)}. Nothing is sent until you approve it.
        Pros with Stripe connected are paid automatically on approval; for others, send the money yourself and click <b>Mark paid</b>.</p>
      ${d.payouts.length ? `<table class="table"><tr><th>#</th><th>Pro</th><th>Amount</th><th>Send to</th><th>Requested</th><th>Status</th><th></th></tr>
      ${d.payouts.map(p => `<tr><td>${p.id}</td><td>${esc(p.name)}<div class="muted small">${esc(p.email)}</div></td><td><b>${money(p.amount)}</b></td>
        <td class="small" style="white-space:pre-wrap">${p.connected ? 'Stripe (automatic)' : esc(p.method) || '<span class="err">no payout method yet</span>'}</td><td class="small">${time(p.created_at)}</td>
        <td><span class="status ${PST[p.status]}">${PSHORT[p.status]}</span>${p.reference ? `<div class="muted small">${esc(p.reference)}</div>` : ''}
          ${p.status === 'approved' && p.error ? `<div class="err small">${esc(p.error)} – retried hourly</div>` : ''}
          ${p.status === 'approved' && !p.connected ? '<div class="small muted">Send manually, then mark paid</div>' : ''}</td>
        <td style="white-space:nowrap">${p.status === 'pending'
          ? `<button class="btn sm orange" data-approve="${p.id}">Approve</button> <button class="btn sm ghost" data-rej="${p.id}">Reject</button>`
          : p.status === 'approved' ? `<button class="btn sm" data-paid="${p.id}">Mark paid</button> <button class="btn sm ghost" data-rej="${p.id}">Reject</button>` : ''}</td></tr>`).join('')}</table>`
      : '<p class="muted">No withdrawal requests yet.</p>'}</div>
    <div class="card"><h3>Pro balances</h3>
      <table class="table"><tr><th>Pro</th><th>Balance</th><th>Payout method</th><th></th></tr>
      ${d.pros.map(p => `<tr><td>${esc(p.name)}<div class="muted small">${esc(p.email)}</div></td><td>${money(p.earnings)}</td><td class="small">${p.connected ? '✅ Stripe (automatic)' : esc(p.payout_method) || '—'}</td>
        <td><button class="btn sm ghost" data-adj="${p.id}">Adjust</button></td></tr>`).join('')}</table></div>`;
  $$('[data-approve]').forEach(b => b.onclick = async () => {
    const p = d.payouts.find(x => x.id === Number(b.dataset.approve));
    if (!confirm(`Approve withdrawal #${p.id} of ${money(p.amount)} to ${p.name}?${p.connected ? ' It will be sent through Stripe right away.' : ''}`)) return;
    b.disabled = true;
    try {
      const r = await api(`/api/admin/payouts/${p.id}/approve`, { method: 'POST' });
      toast(r.sent ? '✅ Approved and sent via Stripe' : r.manual ? '👍 Approved – send the money and mark it paid' : `👍 Approved – Stripe transfer not done yet${r.error ? ': ' + esc(r.error) : ''} (retried hourly)`);
      adminPage();
    } catch (e) { toast('⚠ ' + esc(e.message)); b.disabled = false; }
  });
  $$('[data-paid]').forEach(b => b.onclick = async () => {
    const ref = prompt('Payment reference (e.g. PayPal transaction ID) – optional:');
    if (ref === null) return;
    try { await api(`/api/admin/payouts/${b.dataset.paid}/paid`, { method: 'POST', body: { reference: ref } }); toast('Payout marked as paid'); adminPage(); }
    catch (e) { toast('⚠ ' + esc(e.message)); }
  });
  $$('[data-rej]').forEach(b => b.onclick = async () => {
    const why = prompt('Why is the withdrawal rejected? (shown to the pro) The amount goes back to their balance.');
    if (why === null) return;
    try { await api(`/api/admin/payouts/${b.dataset.rej}/reject`, { method: 'POST', body: { reference: why } }); toast('Withdrawal rejected'); adminPage(); }
    catch (e) { toast('⚠ ' + esc(e.message)); }
  });
  $$('[data-adj]').forEach(b => b.onclick = async () => {
    const amt = prompt('Add to (positive) or remove from (negative) this pro\'s balance:');
    if (!amt) return;
    try { await api(`/api/admin/users/${b.dataset.adj}/earnings`, { method: 'POST', body: { amount: Number(amt), note: prompt('Note:') || '' } }); adminPage(); }
    catch (e) { toast('⚠ ' + esc(e.message)); }
  });
}

// ---------- boot ----------
(async () => {
  const info = await api('/api/me');
  me = info.user; payments = info.payments; currency = info.currency || 'usd';
  render();
})();
