// LIVE Games cloud server: serves the games and links each phone to a TikTok LIVE.
// Phone opens  https://<your-app>.onrender.com  -> types username -> picks a game.
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
const WebSocket = require('ws');
// TikTok LIVE events come from Euler Stream's cloud WebSocket (free Community plan, needs SIGN_API_KEY)
const EULER_WS = process.env.EULER_WS || 'wss://ws.eulerstream.com';

const PORT = process.env.PORT || 8787;
const PAGES = { '/': 'index.html', '/arena': 'arena.html', '/printer': 'arena.html', '/brawl': 'arena.html', '/gift-printer': 'printer.html' };
const VERSION = process.env.RENDER_GIT_COMMIT || String(Date.now());
// pages check /version and reload themselves after a new deploy
const AUTO_RELOAD = `<script>(()=>{let v=null;setInterval(async()=>{try{const r=await fetch('/version',{cache:'no-store'});if(!r.ok)return;const t=(await r.text()).trim();if(v&&t&&t!==v)location.reload();if(t)v=t;}catch(e){}},20000);})();</script>`;
const rooms = new Map();   // username -> { clients:Set, conn, retry, live, closeTimer }

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') { res.writeHead(200); return res.end('ok'); }
  if (url.pathname === '/version') { res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }); return res.end(VERSION); }
  if (url.pathname === '/test') {            // /test?user=name&type=chat|gift&name=Bob&coins=30
    const user = clean(url.searchParams.get('user'));
    const name = url.searchParams.get('name') || 'TestViewer';
    const type = url.searchParams.get('type') || 'chat';
    const coins = +url.searchParams.get('coins') || 1;
    broadcast(user, type === 'like' ? { type: 'like', uniqueId: name, nickname: name, likeCount: +url.searchParams.get('count') || 15 } : type === 'gift'
      ? { type: 'gift', uniqueId: name, nickname: name, giftName: url.searchParams.get('gift') || 'Rose', diamondCount: coins, repeatCount: 1 }
      : { type, uniqueId: name, nickname: name, comment: 'hi', likeCount: 5 });
    res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end(`sent ${type} to ${user}`);
  }
  const file = PAGES[url.pathname];
  if (!file) { res.writeHead(404); return res.end('not found'); }
  fs.readFile(path.join(__dirname, file), (err, data) => {
    if (err) { res.writeHead(500); return res.end('missing ' + file); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(String(data).replace('</body>', AUTO_RELOAD + '</body>'));
  });
});

const clean = u => String(u || '').trim().replace(/^@/, '').toLowerCase();
function broadcast(user, obj) {
  const room = rooms.get(user); if (!room) return;
  const s = JSON.stringify(obj);
  for (const c of room.clients) if (c.readyState === 1) c.send(s);
}
const status = (user, text) => { const r = rooms.get(user); if (r) r.statusText = text; broadcast(user, { type: 'status', text }); console.log(`[${user}] ${text}`); };

const pick = (...v) => v.find(x => x !== undefined && x !== null && x !== '');
const who = d => {
  const u = d.user || {};
  const pic = u.profilePicture || {};
  return { uniqueId: String(pick(u.uniqueId, u.displayId, u.userId, u.id, d.uniqueId, 'viewer')), nickname: pick(u.nickname, u.uniqueId, d.nickname, 'viewer'),
    profilePictureUrl: pick((pic.url || pic.urls || pic.urlList || [])[0], u.profilePictureUrl, d.profilePictureUrl, '') };
};
const sampled = {};
function handleEuler(user, m) {
  const t = String(m.type || m.method || m.name || m.event || '').toLowerCase();
  const d = m.data || m.payload || m.message || m;
  if (/gift|like|social|chat|roomuserseq/.test(t) && (sampled[t] = (sampled[t] || 0) + 1) <= 2) {
    const { common, user: u0, ...rest } = d || {}; console.log(`[${user}] sample`, t, 'user:', u0 && (u0.uniqueId || u0.nickname), JSON.stringify(rest).slice(0, 1800)); }
  if (t.includes('gift')) {
    const g = d.giftDetails || d.gift || {}, x = d.extendedGiftInfo || {};
    const giftType = pick(g.giftType, g.type, d.giftType, 0);
    let count = +pick(d.repeatCount, d.comboCount, 1);
    if (+giftType === 1) {                                   // combo gift: print NOW, then add only the new ones
      const u = d.user || {}, key = `${user}|${pick(u.userId, u.uniqueId, '')}|${pick(d.groupId, '')}|${pick(d.giftId, g.id, '')}`;
      const sent = streaks.get(key); const before = sent ? sent.n : 0;
      if (d.repeatEnd) streaks.delete(key); else streaks.set(key, { n: Math.max(before, count), t: Date.now() });
      count = count - before; if (count <= 0) return;
    }
    broadcast(user, { type: 'gift', ...who(d), giftName: pick(g.giftName, g.name, x.name, d.giftName, 'Gift'),
      diamondCount: +pick(g.diamondCount, g.diamond_count, x.diamond_count, d.diamondCount, 1), repeatCount: count });
  } else if (t.includes('chat')) broadcast(user, { type: 'chat', ...who(d), comment: pick(d.comment, d.content, '') });
  else if (t.includes('like')) broadcast(user, { type: 'like', ...who(d), likeCount: +pick(d.likeCount, d.count, 1), totalLikeCount: +pick(d.totalLikeCount, d.total, 0) });
  else if (t.includes('roomuserseq') || t.includes('viewer')) broadcast(user, { type: 'viewers', viewerCount: +pick(d.viewerCount, d.total, d.totalUser, d.onlineUserCount, 0) });
  else if (t.includes('social') || t.includes('follow')) broadcast(user, { type: 'follow', ...who(d) });
  else if (t.includes('control') && /end|3/.test(String(pick(d.action, '')))) status(user, 'LIVE ended');
}
const streaks = new Map();
setInterval(() => { const old = Date.now() - 120000; for (const [k, v] of streaks) if (v.t < old) streaks.delete(k); }, 60000);
function startTikTok(user) {
  const room = rooms.get(user);
  if (!room || room.started || !user) return;
  room.started = true;
  const key = process.env.SIGN_API_KEY;
  if (!key) { status(user, 'test mode (no API key set)'); return; }
  const attempt = () => {
    if (!rooms.has(user)) return;
    const old = room.conn; room.conn = null;
    if (old) { try { old.removeAllListeners(); old.terminate(); } catch (e) {} }
    status(user, `waiting for @${user} to go LIVE…`);
    const ws = new WebSocket(`${EULER_WS}?uniqueId=${encodeURIComponent(user)}&apiKey=${encodeURIComponent(key)}`);
    room.conn = ws;
    let got = false;
    ws.on('message', raw => {
      let data; try { data = JSON.parse(String(raw)); } catch (e) { return; }
      const list = Array.isArray(data.messages) ? data.messages : Array.isArray(data) ? data : [data];
      const real = list.filter(m => !/workerinfo/i.test(String(m.type || m.method || m.name || '')));
      if (!got && real.length) { got = true; status(user, `✅ connected to @${user}'s LIVE`); }
      for (const m of list) { try { handleEuler(user, m); } catch (e) { console.log(`[${user}] parse error`, e.message); } }
    });
    ws.on('close', (code, reason) => {
      if (room.conn !== ws) return;
      console.log(`[${user}] euler closed`, code, String(reason || '').slice(0, 200));
      status(user, got ? 'LIVE ended — waiting…' : `waiting for @${user} to go LIVE…`);
      retry(user, got ? 10000 : 45000);   // not live yet: check every 45s (free plan has a daily request limit)
    });
    ws.on('error', e => console.log(`[${user}] euler error`, String(e.message).slice(0, 200)));
  };
  room.attempt = attempt; attempt();
}
function retry(user, ms) {
  const room = rooms.get(user); if (!room || room.retry) return;
  room.retry = setTimeout(() => { room.retry = null; if (room.attempt) room.attempt(); }, ms);
}
function closeRoom(user) {
  const room = rooms.get(user); if (!room) return;
  clearTimeout(room.retry); try { room.conn && (room.conn.removeAllListeners(), room.conn.terminate()); } catch (e) {}
  rooms.delete(user); console.log(`[${user}] closed`);
}

const wss = new WebSocketServer({ server });
wss.on('connection', (ws, req) => {
  const user = clean(new URL(req.url, 'http://x').searchParams.get('user'));
  if (!user) { ws.send(JSON.stringify({ type: 'status', text: 'add your username: ?user=yourname' })); return; }
  let room = rooms.get(user);
  if (!room) { room = { clients: new Set() }; rooms.set(user, room); }
  clearTimeout(room.closeTimer);
  room.clients.add(ws);
  ws.isAlive = true; ws.on('pong', () => ws.isAlive = true);
  if (room.statusText) ws.send(JSON.stringify({ type: 'status', text: room.statusText }));
  startTikTok(user);
  ws.on('close', () => {
    room.clients.delete(ws);
    if (!room.clients.size) room.closeTimer = setTimeout(() => closeRoom(user), 60000);
  });
});
// keep connections (and the free server) awake
setInterval(() => wss.clients.forEach(ws => { if (!ws.isAlive) return ws.terminate(); ws.isAlive = false; ws.ping(); }), 25000);

server.listen(PORT, () => console.log(`LIVE games server on port ${PORT}`));
