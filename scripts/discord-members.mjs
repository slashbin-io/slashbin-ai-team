#!/usr/bin/env node
// Read-only: list the human members of every Discord server this bot is in.
// Prints server, user id, username and display name, tab-separated. Writes nothing.
// Used to fill registry people's Discord identities (EM#5422).
//   doppler run --project slashbin-io --config prd -- node scripts/discord-members.mjs
// Reads DISCORD_TOKEN, or EM_DISCORD_TOKEN when run outside pm2.
//
// The member list needs the bot's Server Members privileged intent. Without it
// (HTTP 403), the script falls back to the authors of the last 100 messages in
// each text channel the bot can read: everyone who has spoken, not everyone who
// has joined. The source column says which path produced the row.
const token = process.env.DISCORD_TOKEN || process.env.EM_DISCORD_TOKEN;
if (!token) { console.error('DISCORD_TOKEN (or EM_DISCORD_TOKEN) is not set'); process.exit(2); }

const api = async (path) => {
  const res = await fetch(`https://discord.com/api/v10${path}`, { headers: { Authorization: `Bot ${token}` } });
  if (!res.ok) { const e = new Error(`GET ${path}: HTTP ${res.status}`); e.status = res.status; throw e; }
  return res.json();
};

const print = (g, u, nick, source) =>
  console.log([g.name, u.id, u.username, nick || u.global_name || '', source].join('\t'));

async function members(g) {
  let after = '0';
  for (;;) {
    const page = await api(`/guilds/${g.id}/members?limit=1000&after=${after}`);
    for (const m of page) if (!m.user.bot) print(g, m.user, m.nick, 'member-list');
    if (page.length < 1000) return;
    after = page[page.length - 1].user.id;
  }
}

async function authors(g) {
  const seen = new Map();
  const channels = await api(`/guilds/${g.id}/channels`);
  for (const c of channels.filter((c) => c.type === 0 || c.type === 5)) {
    let msgs;
    try { msgs = await api(`/channels/${c.id}/messages?limit=100`); } catch (e) { if (e.status === 403) continue; throw e; }
    for (const m of msgs) if (!m.author.bot && !seen.has(m.author.id)) seen.set(m.author.id, m.author);
  }
  for (const u of seen.values()) print(g, u, null, 'message-author');
}

const guilds = await api('/users/@me/guilds');
for (const g of guilds) {
  try { await members(g); } catch (e) { if (e.status !== 403) throw e; await authors(g); }
}
