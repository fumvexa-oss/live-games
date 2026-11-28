// LIVE Games cloud server: serves the games and links each phone to a TikTok LIVE.
// Phone opens  https://<your-app>.onrender.com  -> types username -> picks a game.
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws');
let TTLC = null;   // tiktok-live-connector v2 (loaded with import(), works for ESM and CJS builds)
import('tiktok-live-connector').then(m => { TTLC = m.TikTokLiveConnection ? m : (m.default || m); console.log('TikTok reader loaded'); })
  .catch(e => console.log('tiktok-live-connector not loaded - test events only:', e.message));

const PORT = process.env.PORT || 8787;
const PAGES = { '/': 'index.html', '/arena': 'arena.html', '/printer': 'printer.html' };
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
  return { uniqueId: pick(u.uniqueId, u.displayId, d.uniqueId, 'viewer'), nickname: pick(u.nickname, u.uniqueId, d.nickname, 'viewer'),
    profilePictureUrl: pick((pic.url || pic.urls || pic.urlList || [])[0], u.profilePictureUrl, d.profilePictureUrl, '') };
};
function startTikTok(user) {
  const room = rooms.get(user);
  if (!room || room.started || !user) return;
  if (!TTLC) { status(user, 'starting TikTok reader…'); return setTimeout(() => startTikTok(user), 3000); }
  room.started = true;
  const attempt = () => {
    if (!rooms.has(user)) return;
    const old = room.conn; room.conn = null;
    if (old) { try { old.removeAllListeners && old.removeAllListeners(); old.disconnect(); } catch (e) {} }
    const opts = { enableExtendedGiftInfo: true };
    if (process.env.SIGN_API_KEY) opts.signApiKey = process.env.SIGN_API_KEY;
    const conn = new TTLC.TikTokLiveConnection(user, opts);
    room.conn = conn;
    conn.on('chat', d => broadcast(user, { type: 'chat', ...who(d), comment: d.comment }));
    conn.on('like', d => broadcast(user, { type: 'like', ...who(d), likeCount: d.likeCount }));
    conn.on('follow', d => broadcast(user, { type: 'follow', ...who(d) }));
    conn.on('gift', d => {
      const g = d.giftDetails || {}, x = d.extendedGiftInfo || {};
      const giftType = pick(g.giftType, d.giftType, 0);
      if (giftType === 1 && !d.repeatEnd) return;   // streak still running
      broadcast(user, { type: 'gift', ...who(d), giftName: pick(g.giftName, x.name, d.giftName, 'Gift'),
        diamondCount: +pick(g.diamondCount, x.diamond_count, d.diamondCount, 1), repeatCount: +pick(d.repeatCount, 1) });
    });
    const live = () => room.conn === conn;
    conn.on('streamEnd', () => { if (!live()) return; status(user, 'LIVE ended'); retry(user, 15000); });
    conn.on('disconnected', () => { if (live() && rooms.has(user)) { status(user, 'reconnecting…'); retry(user, 10000); } });
    conn.on('error', e => console.log(`[${user}] error`, String((e && (e.info || e.message)) || e).slice(0, 200)));
    status(user, `waiting for @${user} to go LIVE…`);
    conn.connect()
      .then(st => status(user, `✅ connected to @${user}'s LIVE`))
      .catch(e => { status(user, `waiting for @${user} to go LIVE…`); console.log(`[${user}]`, String((e && e.message) || e).slice(0, 200)); retry(user, 15000); });
  };
  room.attempt = attempt; attempt();
}
function retry(user, ms) {
  const room = rooms.get(user); if (!room || room.retry) return;
  room.retry = setTimeout(() => { room.retry = null; if (room.attempt) room.attempt(); }, ms);
}
function closeRoom(user) {
  const room = rooms.get(user); if (!room) return;
  clearTimeout(room.retry); try { room.conn && room.conn.disconnect(); } catch (e) {}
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
