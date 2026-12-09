// chess-server.js
// npm i ws chess.js
// API_KEY=mysecret BASE_URL=https://your.domain PORT=3000 node chess-server.js
const http = require('http'), fs = require('fs'), path = require('path');
const { WebSocketServer } = require('ws'), { Chess } = require('chess.js');

const PORT = +process.env.PORT || 3000, KEY = process.env.API_KEY || 'change-me', BASE = process.env.BASE_URL || '';
const rooms = new Map(), other = s => s === 'w' ? 'b' : 'w';
const rid   = () => Array.from({ length: 6 }, () => 'abcdefghjkmnpqrstuvwxyz23456789'[Math.random() * 31 | 0]).join('');
const clamp = (v, lo, hi, d) => v === null || v === '' || !Number.isFinite(+v) ? d : Math.min(Math.max(+v, lo), hi);
const json  = (res, code, o) => (res.writeHead(code, { 'content-type': 'application/json' }), res.end(JSON.stringify(o)));
const send  = (ws, o) => ws.readyState === 1 && ws.send(JSON.stringify(o));
const conns = r => [r.seats.w?.ws, r.seats.b?.ws, ...r.specs].filter(Boolean);
const you   = (r, ws) => r.seats.w?.ws === ws ? 'w' : r.seats.b?.ws === ws ? 'b' : null;
const lone  = (c, s) => { const p = c.board().flat().filter(x => x && x.color === s && x.type !== 'k'); return !p.length || (p.length === 1 && 'nb'.includes(p[0].type)); };
const legal = c => c.moves({ verbose: true }).reduce((o, m) => ((o[m.from] ||= []).push(m.to), o), {});

const mkRoom = (o = {}) => {
  let id; do id = rid(); while (rooms.has(id));
  const c = ['white', 'black'].includes(o.color) ? o.color : 'random';
  const r = {
    id, mins: clamp(o.mins, 0, 180, 10), inc: clamp(o.inc, 0, 60, 0), first: c === 'random' ? 'wb'[Math.random() * 2 | 0] : c[0],
    seats: { w: null, b: null }, specs: new Set(), status: 'waiting', game: null, rematch: null, at: Date.now()
  };
  rooms.set(id, r); return r;
};

const clocks = r => {
  const g = r.game, o = { w: g.w, b: g.b }, t = g.chess.turn();
  if (!g.result && g.moves.length > 1 && r.mins) o[t] -= Date.now() - g.turnAt;
  return { w: Math.max(0, o.w), b: Math.max(0, o.b) };
};

const gameView = r => r.game && {
  moves: r.game.moves, clocks: clocks(r), turn: r.game.chess.turn(), result: r.game.result, draw: r.game.draw,
  legal: r.game.result ? {} : legal(r.game.chess)
};

const sync = r => {
  r.at = Date.now();
  const base = {
    t: 'room', id: r.id, mins: r.mins, inc: r.inc, status: r.status, rematch: r.rematch, specs: r.specs.size,
    names: { w: r.seats.w?.name, b: r.seats.b?.name }, online: { w: !!r.seats.w?.ws, b: !!r.seats.b?.ws }, game: gameView(r)
  };
  conns(r).forEach(ws => send(ws, { ...base, you: you(r, ws) }));
};

const end = (r, why, winner) => {
  const g = r.game; if (!g || g.result) return;
  g.result = { w: winner || null, why, score: winner === 'w' ? '1-0' : winner === 'b' ? '0-1' : why === 'aborted' ? '*' : '1/2-1/2' };
  r.status = 'over'; clearTimeout(g.timer); sync(r);
};

const arm = r => {
  const g = r.game; clearTimeout(g.timer); if (g.result) return;
  if (g.moves.length < 2) return void (g.timer = setTimeout(() => end(r, 'aborted'), 30000));   // first-move abort timer
  if (!r.mins) return;
  const t = g.chess.turn();
  g.timer = setTimeout(() => lone(g.chess, other(t)) ? end(r, 'timeout') : end(r, 'timeout', other(t)), clocks(r)[t] + 30);
};

const watchdog = (r, s) => {
  const seat = r.seats[s]; if (!seat || seat.ws) return;
  clearTimeout(seat.fo);
  seat.fo = setTimeout(() => !seat.ws && r.status === 'playing' && end(r, 'abandoned', other(s)), 60000);
};

const startGame = r => {
  clearTimeout(r.game?.timer);
  r.game = { chess: new Chess(), moves: [], w: r.mins * 60000, b: r.mins * 60000, turnAt: Date.now(), result: null, draw: null, timer: null };
  r.status = 'playing'; r.rematch = null; arm(r); sync(r); 'wb'.split('').forEach(s => watchdog(r, s));
};

const play = (r, s, m) => {
  const g = r.game, c = g.chess; if (!g || g.result || c.turn() !== s) return;
  const run = g.moves.length > 1 && r.mins;
  if (run && clocks(r)[s] <= 0) return end(r, 'timeout', other(s));
  let mv; try { mv = c.move({ from: m.from, to: m.to, promotion: m.promotion }); } catch { return sync(r); }
  if (run) g[s] = Math.max(0, g[s] - (Date.now() - g.turnAt)) + r.inc * 1000;
  g.turnAt = Date.now(); g.draw = null;
  const mo = { san: mv.san, from: mv.from, to: mv.to, fen: c.fen(), cap: !!mv.captured };
  g.moves.push(mo); arm(r);
  conns(r).forEach(ws => send(ws, { t: 'mv', m: mo, clocks: clocks(r), turn: c.turn(), legal: legal(c), draw: null }));
  if (c.isCheckmate()) end(r, 'checkmate', s);
  else if (c.isStalemate()) end(r, 'stalemate');
  else if (c.isInsufficientMaterial()) end(r, 'insufficient');
  else if (c.isThreefoldRepetition()) end(r, 'repetition');
  else if (c.isDrawByFiftyMoves()) end(r, 'fifty');
};

const join = (ws, r, m) => {
  const name = String(m.name || 'Guest').replace(/[<>]/g, '').trim().slice(0, 20) || 'Guest';
  ws.r = r;
  let s = ['w', 'b'].find(k => m.token && r.seats[k]?.token === m.token);
  if (s) { const old = r.seats[s].ws; if (old && old !== ws) old.r = null; clearTimeout(r.seats[s].fo); r.seats[s].ws = ws; }
  else if (m.watch || (r.seats.w && r.seats.b)) r.specs.add(ws);
  else {
    s = !r.seats.w && !r.seats.b ? r.first : r.seats.w ? 'b' : 'w';
    r.seats[s] = { name, token: rid() + rid(), ws };
    send(ws, { t: 'tok', id: r.id, token: r.seats[s].token });
  }
  if (r.seats.w && r.seats.b && !r.game) startGame(r); else sync(r);
};

const leave = ws => {
  const r = ws.r; if (!r) return; ws.r = null; r.specs.delete(ws);
  const s = ['w', 'b'].find(k => r.seats[k]?.ws === ws);
  if (s) { r.seats[s].ws = null; if (r.status === 'playing') watchdog(r, s); }
  sync(r);
};

const handle = (ws, m) => {
  if (m.t === 'create') { const r = mkRoom(m); return join(ws, r, m); }
  if (m.t === 'join' || m.t === 'watch') {
    const r = rooms.get(String(m.id || '').toLowerCase());
    if (!r) return send(ws, { t: 'err', msg: 'Room not found', fatal: true });
    if (ws.r) leave(ws);
    return join(ws, r, { ...m, watch: m.t === 'watch' });
  }
  const r = ws.r, s = r && you(r, ws), g = r?.game; if (!r) return;
  if (m.t === 'chat' && m.text) return conns(r).forEach(w => send(w, { t: 'chat', from: s ? r.seats[s].name : 'Spectator', side: s, text: String(m.text).slice(0, 200) }));
  if (!s || !g) return;
  if (m.t === 'move' && r.status === 'playing') play(r, s, m);
  else if (m.t === 'resign' && r.status === 'playing') end(r, 'resignation', other(s));
  else if (m.t === 'abort' && r.status === 'playing' && g.moves.length < 2) end(r, 'aborted');
  else if (m.t === 'draw' && r.status === 'playing') {
    if (m.a === 'offer' && g.moves.length > 1) g.draw = s;
    else if (m.a === 'accept' && g.draw === other(s)) return end(r, 'agreement');
    else if (m.a === 'decline') g.draw = null;
    sync(r);
  } else if (m.t === 'rematch' && r.status === 'over') {
    if (m.a === 'offer') r.rematch = s;
    else if (m.a === 'decline') r.rematch = null;
    else if (m.a === 'accept' && r.rematch === other(s)) { [r.seats.w, r.seats.b] = [r.seats.b, r.seats.w]; return startGame(r); }
    sync(r);
  }
};

// ---------- HTTP (site + bot API) ----------
const pgnOf = r => { const c = r.game?.chess; if (!c) return ''; c.setHeader('White', r.seats.w?.name || '?'); c.setHeader('Black', r.seats.b?.name || '?'); c.setHeader('Event', 'BlueChess'); c.setHeader('TimeControl', r.mins ? `${r.mins * 60}+${r.inc}` : '-'); if (r.game.result) c.setHeader('Result', r.game.result.score); return c.pgn(); };
const info = (r, base) => ({
  id: r.id, status: r.status, mins: r.mins, inc: r.inc, spectators: r.specs.size, moves: r.game?.moves.length || 0,
  players: { white: r.seats.w?.name || null, black: r.seats.b?.name || null }, result: r.game?.result || null,
  pgn: pgnOf(r), join: `${base}/?r=${r.id}`, watch: `${base}/?w=${r.id}`
});

const api = (req, res, u, body) => {
  if ((req.headers['x-api-key'] || u.searchParams.get('key')) !== KEY) return json(res, 401, { error: 'bad api key' });
  const base = BASE || `http://${req.headers.host}`, id = u.pathname.split('/')[3], r = id && rooms.get(id);
  if (req.method === 'POST' && u.pathname === '/api/rooms') return json(res, 200, info(mkRoom(body), base));
  if (req.method === 'GET'  && u.pathname === '/api/rooms') return json(res, 200, [...rooms.values()].map(x => info(x, base)));
  if (!r) return json(res, 404, { error: 'room not found' });
  if (req.method === 'GET') return json(res, 200, info(r, base));
  if (req.method === 'DELETE') { conns(r).forEach(w => (send(w, { t: 'err', msg: 'Room closed', fatal: true }), w.close())); clearTimeout(r.game?.timer); rooms.delete(id); return json(res, 200, { ok: true }); }
  json(res, 405, { error: 'method not allowed' });
};

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) {
    let b = ''; req.on('data', d => (b += d, b.length > 1e4 && req.destroy()));
    return req.on('end', () => { let body = {}; try { body = JSON.parse(b || '{}'); } catch {} api(req, res, u, body); });
  }
  if (u.pathname === '/health') return json(res, 200, { ok: true, rooms: rooms.size });
  fs.readFile(path.join(__dirname, 'index.html'), (e, d) => e ? (res.writeHead(500), res.end('index.html missing')) : (res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }), res.end(d)));
});

const wss = new WebSocketServer({ server });
wss.on('connection', ws => {
  ws.alive = true; ws.on('pong', () => ws.alive = true);
  ws.on('message', raw => { let m; try { m = JSON.parse(raw); } catch { return; } try { handle(ws, m); } catch (e) { console.error(e); } });
  ws.on('close', () => leave(ws));
});
setInterval(() => wss.clients.forEach(ws => ws.alive ? (ws.alive = false, ws.ping()) : ws.terminate()), 25000);
setInterval(() => rooms.forEach((r, id) => !conns(r).length && Date.now() - r.at > (r.status === 'waiting' ? 7200e3 : 1800e3) && rooms.delete(id)), 60000);

server.listen(PORT, () => console.log(`chess server on :${PORT}  (api key: ${KEY})`));
