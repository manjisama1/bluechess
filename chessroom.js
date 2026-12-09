const { Command } = require('../lib');   // <- change to match your other plugins

const URL  = process.env.CHESS_URL || 'http://localhost:3000';
const KEY  = process.env.CHESS_KEY || 'change-me';
const call = async (method, path, body) => {
  const res = await fetch(URL + path, { method, headers: { 'x-api-key': KEY, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  return res.json();
};
const mins = m => m ? `${m} min` : 'unlimited';
const card = r => `♟️ *Chess room ${r.id}*\n⏱ ${mins(r.mins)}${r.inc ? ` + ${r.inc}s` : ''}\n\n▶️ *Play (2 players):*\n${r.join}\n\n👁 *Watch live:*\n${r.watch}`;

Command({ pattern: 'chess ?(.*)', desc: 'Create / manage chess rooms (.chess 10 0 random | list | info <id> | close <id>)', type: 'game' }, async (message, match) => {
  const [a, b, c] = (match || '').trim().split(/\s+/).filter(Boolean);

  if (a === 'list') {
    const rooms = await call('GET', '/api/rooms');
    if (!rooms.length) return message.reply('No chess rooms right now.');
    return message.reply(rooms.map(r => `• ${r.id} — ${r.status} — ${r.players.white || '?'} vs ${r.players.black || '?'} — ${r.moves} moves — 👁 ${r.spectators}`).join('\n'));
  }
  if (a === 'info' && b) {
    const r = await call('GET', `/api/rooms/${b}`);
    if (r.error) return message.reply(`❌ ${r.error}`);
    return message.reply(`${card(r)}\n\n*Status:* ${r.status}${r.result ? ` (${r.result.score})` : ''}\n*Players:* ${r.players.white || '?'} vs ${r.players.black || '?'}${r.pgn ? `\n\n${r.pgn}` : ''}`);
  }
  if (a === 'close' && b) {
    const r = await call('DELETE', `/api/rooms/${b}`);
    return message.reply(r.error ? `❌ ${r.error}` : `✅ Room ${b} closed`);
  }

  // .chess [minutes] [increment] [white|black|random]   (any order, all optional)
  const args  = [a, b, c].filter(Boolean);
  const color = args.find(x => ['white', 'black', 'random'].includes(x)) || 'random';
  const nums  = args.filter(x => /^\d+$/.test(x)).map(Number);
  const room  = await call('POST', '/api/rooms', { mins: nums[0] ?? 10, inc: nums[1] ?? 0, color });
  if (room.error) return message.reply(`❌ ${room.error}`);
  await message.reply(card(room));
});
