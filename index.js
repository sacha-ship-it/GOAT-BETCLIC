'use strict';
const { randomUUID } = require('node:crypto');
const ZONE = 'Europe/Paris';
const id = () => randomUUID().replaceAll('-', '').slice(0, 16);
class UserError extends Error {}
const need = (condition, text) => { if (!condition) throw new UserError(text); };
const parisParts = ms => Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
  timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
}).formatToParts(new Date(ms)).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
function parisDate(ms) { const p = parisParts(ms); return `${p.year}-${p.month}-${p.day}`; }
function parisInput(ms) { const p = parisParts(ms); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`; }
function formatTime(ms) { const p = parisParts(ms); return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`; }
function dateKey(value) {
  need(/^\d{4}-\d{2}-\d{2}$/.test(value || ''), 'Date attendue : AAAA-MM-JJ.');
  const ms = Date.parse(`${value}T12:00:00Z`);
  need(Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value, 'Date invalide.');
  return value;
}
function shiftDate(value, days) {
  const ms = Date.parse(`${dateKey(value)}T12:00:00Z`) + days * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}
function weekKey(value) {
  const date = dateKey(value), weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return shiftDate(date, -(weekday === 0 ? 6 : weekday - 1));
}
function parseTime(value) {
  let text = value.trim();
  if (/^\d{2}:\d{2} \d{4}-\d{2}-\d{2}$/.test(text)) text = text.slice(6) + ' ' + text.slice(0, 5);
  if (/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(text)) {
    dateKey(text.slice(0, 10));
    const ms = Date.parse(text);
    need(Number.isFinite(ms), 'Date/heure ISO invalide.');
    return ms;
  }
  need(/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d$/.test(text), 'Date/heure attendue : AAAA-MM-JJ HH:mm, heure de Paris.');
  dateKey(text.slice(0, 10));
  const utc = Date.parse(text.replace(' ', 'T') + ':00Z');
  const candidates = [];
  for (let offset = -180; offset <= 180; offset += 30) {
    const ms = utc + offset * 60000;
    if (parisInput(ms) === text) candidates.push(ms);
  }
  need(candidates.length > 0, 'Cette heure n’existe pas au changement d’heure.');
  need(candidates.length === 1, 'Heure ambiguë. Utilise le format ISO avec décalage, par exemple 2026-10-25T02:30:00+02:00.');
  return candidates[0];
}
function nowParis(ms = Date.now()) {
  return { toISODate: () => parisDate(ms), toFormat: () => { const p = parisParts(ms); return `${p.hour}:${p.minute}`; },
    minus: ({ days }) => nowParis(parseTime(`${shiftDate(parisDate(ms), -days)} 12:00`)) };
}
function imageURL(value) {
  const url = value?.trim() || '';
  if (!url) return '';
  let parsed;
  try { parsed = new URL(url); } catch { throw new UserError('Lien image invalide.'); }
  need(parsed.protocol === 'https:' && !parsed.username && !parsed.password, 'Utilise un lien image HTTPS public.');
  need(url.length <= 1000, 'Lien image trop long.');
  return url;
}
function odd(value) {
  const n = Number(String(value).replace(',', '.'));
  need(Number.isFinite(n) && n >= 1 && n <= 10000 && Math.abs(n * 100 - Math.round(n * 100)) < 0.000001, 'La cote doit être entre 1 et 10 000, avec deux décimales maximum.');
  return n;
}
function clean(value, max, name) {
  const s = String(value || '').trim().replace(/[—–]/g, '-');
  need(s.length > 0 && s.length <= max, `${name} : entre 1 et ${max} caractères.`);
  return s;
}

const fs = require('node:fs/promises');
const path = require('node:path');
class Store {
  constructor(directory) { this.directory = directory; this.filename = path.join(directory, 'goat-data.json'); this.queue = Promise.resolve(); this.state = null; }
  async init(config) {
    await fs.mkdir(this.directory, { recursive: true });
    try {
      const data = JSON.parse(await fs.readFile(this.filename, 'utf8'));
      this.state = migrate(data);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e; // Ne jamais remplacer une sauvegarde illisible par une base vide.
      this.state = initialState();
      await this.write(this.state);
    }
  }
  async write(data) {
    const temp = this.filename + '.tmp';
    const handle = await fs.open(temp, 'w', 0o600);
    try { await handle.writeFile(JSON.stringify(data)); await handle.sync(); } finally { await handle.close(); }
    try { await fs.copyFile(this.filename, this.filename + '.bak'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    await fs.rename(temp, this.filename);
    const directory = await fs.open(this.directory, 'r');
    try { await directory.sync(); } catch (e) { if (!['EINVAL', 'ENOTSUP'].includes(e.code)) throw e; } finally { await directory.close(); }
  }
  async read() { await this.queue; return structuredClone(this.state); }
  change(fn) {
    const operation = this.queue.then(async () => {
      const next = structuredClone(this.state);
      const result = await fn(next);
      await this.write(next);
      this.state = next;
      return structuredClone(result);
    });
    this.queue = operation.catch(() => {});
    return operation;
  }
  async close() { await this.queue; }
}
function createStore(env = process.env) {
  const directory = env.DATA_DIR || env.RAILWAY_VOLUME_MOUNT_PATH || './data';
  if (env.RAILWAY_ENVIRONMENT_ID && !env.RAILWAY_VOLUME_MOUNT_PATH) throw new Error('Attache un volume Railway au service avant de démarrer.');
  if (env.RAILWAY_VOLUME_MOUNT_PATH && path.resolve(directory) !== path.resolve(env.RAILWAY_VOLUME_MOUNT_PATH)) throw new Error('DATA_DIR doit correspondre au chemin du volume Railway.');
  return new Store(directory);
}

const {
  Client, GatewayIntentBits, Events, MessageFlags, PermissionFlagsBits,
  SlashCommandBuilder, ChannelType, EmbedBuilder, ButtonBuilder, ButtonStyle,
  ActionRowBuilder, AttachmentBuilder, escapeMarkdown,
} = require('discord.js');
const { createHash } = require('node:crypto');
const RED = /^#[a-f\d]{6}$/i.test(process.env.GOAT_COLOR || '') ? process.env.GOAT_COLOR : '#E31B23';
const safe = text => escapeMarkdown(String(text)).replaceAll('@', '@\u200b');
const row = (...items) => new ActionRowBuilder().addComponents(items);
const btn = (key, label, style = ButtonStyle.Secondary, disabled = false) => new ButtonBuilder()
  .setCustomId(key).setLabel(label.slice(0, 80)).setStyle(style).setDisabled(disabled);
const fmtOdd = value => value.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const available = (m, now = Date.now()) => m.status === 'published' && !m.closedAt && m.result === null && now < m.closeAt;
const match = (s, mid) => { const m = s.matches[mid]; need(m && m.status !== 'deleted', 'Match introuvable. Utilise /goat list pour retrouver son ID.'); return m; };
const EVENTS = Object.freeze({
  regular: 'GOAT Betclic',
  christmas_nba_2026: 'Christmas Day NBA 2026',
  boxing_pl_2026: 'Boxing Day PL 2026',
  boxing_top14_2026: 'Boxing Day Top 14 2026'
});
const EVENT_DATES = { christmas_nba_2026: '2026-12-25', boxing_pl_2026: '2026-12-26', boxing_top14_2026: '2026-12-27' };
const EVENT_TEXTS = { boxing_pl_2026: 'Boxing Day Premier League : victoire ou match nul, à toi de choisir !', boxing_top14_2026: 'Boxing Day Top 14 : fais ton pronostic et vise le podium !' };
function eventOf(m) { return m.event || 'regular'; }
function eventName(m) { return EVENTS[eventOf(m)] || 'Événement inconnu'; }
// Le GOAT historique garde exactement ses clés de boost et ses anciens votes.
function boostKey(m) { return eventOf(m) === 'regular' ? m.date : `${eventOf(m)}|${m.date}`; }
function sideName(m, side) { return side === 'draw' ? 'Match nul' : side === 'home' ? m.home : m.away; }
function validSide(m, side) { return ['home', 'away'].includes(side) || (side === 'draw' && m.drawOdds != null); }
function inRange(m, range) {
  return m.status !== 'deleted' && eventOf(m) === (range.event || 'regular') &&
    (!range.start || m.date >= range.start) && (!range.end || m.date <= range.end);
}
function addEventOption(builder) {
  return builder.addStringOption(o => o.setName('evenement').setDescription('Compétition : classements et boosts séparés')
    .addChoices(...Object.entries(EVENTS).map(([value, name]) => ({ name, value }))));
}
function initialState() { return { schema: 2, programs: {}, matches: {}, votes: {}, drafts: {}, boosts: {}, pending: {}, archives: [], audit: [] }; }
function migrate(old) {
  if (old.schema === 2 && old.matches && old.votes && old.boosts) { old.programs ||= {}; return old; }
  need(old.schema === 1 && old.days, 'Sauvegarde illisible : ne la supprime pas.');
  const s = initialState();
  s.archives.push({ action: 'migration', at: Date.now(), data: old });
  s.legacyDays = {};
  for (const d of Object.values(old.days)) {
    s.legacyDays[d.id] = [];
    for (const [index, x] of d.matches.entries()) {
      s.matches[x.id] = { id: x.id, title: `${x.home} / ${x.away}`, home: x.home, away: x.away,
        homeOdds: x.homeOdds, awayOdds: x.awayOdds, date: d.date, publishAt: d.publishAt,
        closeAt: x.lockAt, channelId: d.post?.channelId || old.config.channelId,
        description: d.description || '', image: x.image || d.image || '', imageFile: '',
        roleId: null, status: d.status === 'draft' ? 'draft' : d.status,
        result: x.result, revision: x.revision, version: 1, dirty: false,
        post: index === 0 ? d.post : null, createdAt: d.createdAt };
      s.legacyDays[d.id].push(x.id);
      s.votes[x.id] = {};
      for (const [uid, v] of Object.entries(d.votes)) {
        if (v.picks[x.id]) s.votes[x.id][uid] = { ...v.picks[x.id], name: v.name || uid };
        if (v.boost === x.id) { s.boosts[d.date] ||= {}; s.boosts[d.date][uid] = x.id; }
      }
    }
  }
  return s;
}
function audit(s, uid, action, mid) {
  s.audit.push({ at: Date.now(), uid, action, mid });
  if (s.audit.length > 2000) s.audit.splice(0, s.audit.length - 2000);
}
function validate(m) {
  m.title = clean(m.title, 200, 'Titre');
  m.home = clean(m.home, 70, 'Équipe A'); m.away = clean(m.away, 70, 'Équipe B');
  need(m.home.toLowerCase() !== m.away.toLowerCase(), 'Les deux équipes doivent être différentes.');
  m.homeOdds = odd(m.homeOdds); m.awayOdds = odd(m.awayOdds);
  m.event = eventOf(m); need(Object.hasOwn(EVENTS, m.event), 'Événement invalide.');
  if (m.drawOdds != null) m.drawOdds = odd(m.drawOdds);
  m.date = dateKey(m.date); m.image = imageURL(m.image);
  m.description = String(m.description || '').replace(/[\u2013\u2014]/g, '-').slice(0, 1500);
  need(m.publishAt < m.closeAt, 'La publication doit avoir lieu avant la fermeture.');
  need(/^\d{17,20}$/.test(m.channelId || ''), 'Salon invalide.');
}
function clearChoices(s, m) {
  s.archives.push({ action: 'invalidation', at: Date.now(), match: structuredClone(m), votes: structuredClone(s.votes[m.id] || {}) });
  s.votes[m.id] = {}; s.drafts[m.id] = {};
  for (const perDay of Object.values(s.boosts)) for (const [uid, mid] of Object.entries(perDay)) if (mid === m.id) delete perDay[uid];
  m.revision++; m.result = null;
}
function confirmPick(s, mid, uid, side, boosted, revision, name, now = Date.now()) {
  const m = match(s, mid);
  need(!s.votes[mid]?.[uid], 'Ton pronostic est déjà validé et ne peut plus être modifié.');
  need(available(m, now), 'Ce match est fermé.');
  need(revision === m.revision, 'Le match a été modifié. Reprends ton choix sur le message publié.');
  need(validSide(m, side), 'Choix invalide.');
  s.boosts[boostKey(m)] ||= {};
  const old = s.boosts[boostKey(m)][uid];
  need(!boosted || !old || old === mid, 'Ton boost de cette journée est déjà utilisé sur un autre match.');
  s.votes[mid] ||= {};
  s.votes[mid][uid] = { side, revision, name, odds: chosenOdds(m, side), at: now };
  if (boosted) s.boosts[boostKey(m)][uid] = mid;
  else if (old === mid) delete s.boosts[boostKey(m)][uid];
  delete s.drafts[mid]?.[uid];
}
function chosenOdds(m, side) {
  return odd(m.lockedOdds?.[side] ?? (side === 'draw' ? m.drawOdds : side === 'home' ? m.homeOdds : m.awayOdds));
}
function pointsCents(s, m, uid, v) {
  if (v.revision !== m.revision || m.result !== v.side) return 0;
  return Math.round(odd(v.odds ?? chosenOdds(m, v.side)) * 100) * (s.boosts[boostKey(m)]?.[uid] === m.id ? 2 : 1);
}
function rankings(s, range) {
  const users = new Map();
  for (const m of Object.values(s.matches)) {
    if (!inRange(m, range)) continue;
    for (const [uid, v] of Object.entries(s.votes[m.id] || {})) {
      if (v.revision !== m.revision) continue;
      const r = users.get(uid) || { uid, name: v.name || uid, pointsCents: 0, wins: 0, boostedWins: 0, picks: 0 };
      r.picks++; r.name = v.name || r.name;
      r.pointsCents += pointsCents(s, m, uid, v);
      if (m.result === v.side) { r.wins++; if (s.boosts[boostKey(m)]?.[uid] === m.id) r.boostedWins++; }
      users.set(uid, r);
    }
  }
  const result = [...users.values()].sort((a, b) => b.pointsCents - a.pointsCents || b.wins - a.wins || b.boostedWins - a.boostedWins || a.uid.localeCompare(b.uid));
  result.forEach((r, n) => {
    r.points = r.pointsCents / 100;
    const prev = result[n - 1];
    r.rank = prev && r.pointsCents === prev.pointsCents && r.wins === prev.wins && r.boostedWins === prev.boostedWins ? prev.rank : n + 1;
  });
  return result;
}
function rangeOptions(options) {
  const period = options.getString('periode') || 'semaine';
  const event = options.getString('evenement') || 'regular';
  need(Object.hasOwn(EVENTS, event), 'Événement invalide.');
  const start = options.getString('debut'), end = options.getString('fin');
  if (start || end) {
    need(start && end, 'Pour une période personnalisée, renseigne debut ET fin.');
    dateKey(start); dateKey(end); need(start <= end, 'La date de début doit précéder la date de fin.');
    return { event, start, end, label: `${EVENTS[event]} du ${start} au ${end}` };
  }
  if (period === 'general') return { event, label: `${EVENTS[event]} - général` };
  const monday = weekKey(parisDate(Date.now()));
  return { event, start: monday, end: shiftDate(monday, 6), label: `${EVENTS[event]} du ${monday} au ${shiftDate(monday, 6)}` };
}
function baseEmbed(title) { return new EmbedBuilder().setColor(RED).setTitle(title).setFooter({ text: 'GOAT Betclic' }); }
function media(m, e) {
  if (m.imageFile) { const name = `goat-${m.id}${path.extname(m.imageFile)}`; e.setImage(`attachment://${name}`); return { files: [new AttachmentBuilder(m.imageFile, { name })] }; }
  if (m.image) e.setImage(m.image);
  return {};
}
function publicCard(m) {
  const active = !m.closedAt && m.result === null && Date.now() < m.closeAt;
  const e = baseEmbed(m.title).setDescription([
    ...(eventOf(m) === 'regular' ? [] : [`**${safe(eventName(m))}**`]),
    ...(m.description ? [safe(m.description)] : eventOf(m) === 'christmas_nba_2026' ? [] : [EVENT_TEXTS[eventOf(m)] || 'Quel sera le résultat de ce match ?']),
    '',
    `⚡ **${safe(m.home)}**  ·  *${fmtOdd(chosenOdds(m, 'home'))}*`,
    '',
    '**VS**',
    '',
    `🔥 **${safe(m.away)}**  ·  *${fmtOdd(chosenOdds(m, 'away'))}*`,
    ...(m.drawOdds != null ? ['', '**OU**', '', `🤝 **Match nul**  ·  *${fmtOdd(chosenOdds(m, 'draw'))}*`] : []),
    '',
    ...(m.drawOdds == null ? ['Choisis ton pronostic, puis confirme-le.', ''] : []),
    `🕒 **Fin des mises :** ${formatTime(m.closeAt)} (heure de Paris)`,
    '',
    'Bon pronostic : **tu gagnes les points de la cote affichée**. Avec le boost, ils sont **doublés**.',
    'Un seul boost par journée et par événement. Une fois validé, ton choix est définitif.',
    m.result === 'void' ? '\nMatch annulé : aucun point.' : validSide(m, m.result) ? `\n✅ Victoire : **${safe(sideName(m, m.result))}**` : '',
  ].join('\n')).setFooter({ text: 'GOAT Betclic' });
  return { embeds: [e], components: [row(
    btn(`pick:${m.id}:home:${m.revision}`, `⚡ ${m.home}`, ButtonStyle.Success, !active),
    btn(`pick:${m.id}:away:${m.revision}`, `🔥 ${m.away}`, ButtonStyle.Danger, !active),
    ...(m.drawOdds != null ? [btn(`pick:${m.id}:draw:${m.revision}`, '🤝 Match nul', ButtonStyle.Primary, !active)] : []),
    btn(`my:${m.id}`, '📋 Mon choix', ButtonStyle.Secondary)
  )], allowedMentions: { parse: [] } };
}
function pickPreview(s, m, uid) {
  const d = s.drafts[m.id]?.[uid]; need(d, 'Reprends ton choix sur le message du match.');
  const old = s.boosts[boostKey(m)]?.[uid], boostUsed = Boolean(old && old !== m.id);
  const e = baseEmbed('Confirme ton pronostic').setDescription([
    `**${safe(m.home)} VS ${safe(m.away)}**`, '',
    `${d.side === 'draw' ? '🤝' : d.side === 'home' ? '⚡' : '🔥'} Ton choix : **${safe(sideName(m, d.side))}**`, '',
    `🎯 **${fmtOdd(chosenOdds(m, d.side) * (d.boost ? 2 : 1))} points** si tu as juste.${d.boost ? ' ⚡ Boost x2' : ''}`, '',
    boostUsed ? 'Ton boost de cette journée est déjà utilisé sur un autre match.\n' : '',
    '**Tu confirmes ?** Une fois validé, tu ne pourras plus modifier ton pronostic.',
  ].filter(x => x !== undefined).join('\n')).setFooter({ text: 'GOAT Betclic' });
  return { content: '', embeds: [e], components: [row(
    btn(`validate:${m.id}:${d.revision}:${d.version}`, '✅ Valider mon choix', ButtonStyle.Success),
    btn(`boost:${m.id}`, d.boost ? 'Retirer le boost' : '⚡ Boost x2', ButtonStyle.Primary, boostUsed),
    btn(`cancel:${m.id}`, 'Annuler', ButtonStyle.Secondary)
  )], allowedMentions: { parse: [] } };
}
function myChoice(s, m, uid) {
  const v = s.votes[m.id]?.[uid];
  if (!v) return { content: 'Tu n’as pas encore validé de pronostic pour ce match. Choisis une équipe sur le message du match.', embeds: [], components: [] };
  const boost = s.boosts[boostKey(m)]?.[uid] === m.id;
  const e = baseEmbed('✅ Ton pronostic est enregistré').setColor(0x2ECC71).setDescription([
    `**${safe(m.home)} VS ${safe(m.away)}**`, '',
    `${v.side === 'draw' ? '🤝' : v.side === 'home' ? '⚡' : '🔥'} Ton choix : **${safe(sideName(m, v.side))}**`, '',
    `🎯 **${fmtOdd((v.odds ?? chosenOdds(m, v.side)) * (boost ? 2 : 1))} points** si tu as juste.${boost ? ' ⚡ Boost x2 enregistré.' : ''}`, '',
    'Ton choix est définitif. Tu peux le retrouver avec **Mon choix**.',
  ].join('\n')).setFooter({ text: 'GOAT Betclic' });
  return { content: '', embeds: [e], components: [], allowedMentions: { parse: [] } };
}
function staffCard(m) {
  const labels = { scheduled: 'Programmé', published: 'Publié', deleted: 'Supprimé', draft: 'Brouillon' };
  const e = baseEmbed(`📋 ${m.title}`).setDescription(`**ID :** \`${m.id}\`\n**Statut :** ${m.closedAt && m.status !== 'deleted' ? 'Participations fermées manuellement' : labels[m.status] || m.status}`)
    .addFields(
      { name: 'Match', value: `${safe(m.home)} VS ${safe(m.away)}` },
      { name: 'Événement', value: eventName(m) },
      { name: 'Cotes', value: `${safe(m.home)} : *${fmtOdd(m.homeOdds)}*\n${safe(m.away)} : *${fmtOdd(m.awayOdds)}*${m.drawOdds != null ? `\nMatch nul : *${fmtOdd(m.drawOdds)}*` : ''}` },
      { name: 'Publication - Paris', value: formatTime(m.publishAt), inline: true },
      { name: 'Fermeture - Paris', value: formatTime(m.closeAt), inline: true },
      { name: 'Journée du boost', value: m.date, inline: true },
      { name: 'Salon', value: `<#${m.channelId}>`, inline: true },
      { name: 'Notification', value: m.roleId ? `<@&${m.roleId}>` : 'Aucune', inline: true },
      { name: 'Résultat', value: m.result === 'void' ? 'Annulé' : m.result === 'home' ? safe(m.home) : m.result === 'away' ? safe(m.away) : m.result === 'draw' ? 'Match nul' : 'En attente', inline: true },
      { name: 'Image', value: m.image ? `[Ouvrir l’image](${m.image})` : 'Aucune' },
      { name: 'Texte', value: m.description ? safe(m.description).slice(0, 1000) : 'Texte par défaut' }
    ).setFooter({ text: `GOAT Betclic | Fiche ${m.id}` });
  if (m.publicationError) e.addFields({ name: 'Erreur de publication', value: safe(m.publicationError).slice(0, 1000) });
  if (m.status === 'scheduled' && m.closeAt <= Date.now()) e.addFields({ name: 'Publication', value: 'Échéance passée : aucun nouveau message public ne sera créé.' });
  if (m.post?.id && m.status !== 'deleted') e.addFields({ name: 'Message public', value: `[Ouvrir le message](https://discord.com/channels/${process.env.DISCORD_GUILD_ID}/${m.post.channelId}/${m.post.id})` });
  return { embeds: [e], components: m.status === 'deleted' ? [] : [row(
    btn(`staff-result:${m.id}:home:${m.version}`, m.home, ButtonStyle.Success),
    ...(m.drawOdds != null ? [btn(`staff-result:${m.id}:draw:${m.version}`, 'Match nul', ButtonStyle.Primary)] : []),
    btn(`staff-result:${m.id}:away:${m.version}`, m.away, ButtonStyle.Danger),
    btn(`staff-result:${m.id}:void:${m.version}`, 'Annulé', ButtonStyle.Secondary),
    btn(`staff-result:${m.id}:pending:${m.version}`, 'Résultat en attente', ButtonStyle.Secondary)
  )], allowedMentions: { parse: [] } };
}
function rankCard(s, range, page = 0) {
  const values = rankings(s, range), pages = Math.max(1, Math.ceil(values.length / 15));
  page = Math.max(0, Math.min(Number(page) || 0, pages - 1));
  const pending = Object.values(s.matches).filter(m => inRange(m, range) && m.result === null).length;
  const e = baseEmbed(`🏆 GOAT Betclic | Classement ${range.label}`).setDescription(
    values.slice(page * 15, page * 15 + 15).map(r => `**${r.rank}.** <@${r.uid}> | **${fmtOdd(r.points)} pts** | ${r.wins} bons choix`).join('\n') || 'Aucun pronostic validé sur cette période.'
  ).addFields({ name: pending ? '⏳ Provisoire' : '✅ Résultats saisis', value: pending ? `${pending} résultat(s) encore à saisir.` : 'Tous les résultats enregistrés sont saisis.' },
    { name: 'Égalités', value: 'Points, puis bons choix, puis boosts gagnants. Si tout est identique, les membres restent ex æquo.' });
  e.setFooter({ text: `GOAT Betclic | Page ${page + 1}/${pages}` });
  return { content: '', embeds: [e], components: [row(
    btn(`rank:${range.start || 'all'}:${range.end || 'all'}:${range.event || 'regular'}:${page - 1}`, '←', ButtonStyle.Secondary, page === 0),
    btn(`rank:${range.start || 'all'}:${range.end || 'all'}:${range.event || 'regular'}:${page + 1}`, '→', ButtonStyle.Secondary, page === pages - 1)
  )], allowedMentions: { parse: [] } };
}
function listCard(s, date, page = 0) {
  const values = Object.values(s.matches).filter(m => m.status !== 'deleted' && (!date || m.date === date)).sort((a, b) => b.date.localeCompare(a.date) || a.publishAt - b.publishAt);
  const pages = Math.max(1, Math.ceil(values.length / 8)); page = Math.max(0, Math.min(Number(page) || 0, pages - 1));
  const e = baseEmbed(date ? `📅 Matchs du ${date}` : '📅 GOAT Betclic | Matchs').setDescription(values.slice(page * 8, page * 8 + 8).map(m =>
    `**${safe(m.home)} / ${safe(m.away)}**\n${safe(eventName(m))} | ID : \`${m.id}\` | ${m.status}\nPublication : ${formatTime(m.publishAt)}\nFermeture : ${formatTime(m.closeAt)} | <#${m.channelId}>`
  ).join('\n\n') || 'Aucun match. Utilise /goat create-match.').setFooter({ text: `GOAT Betclic | Page ${page + 1}/${pages}` });
  return { embeds: [e], components: [row(btn(`list:${date || 'all'}:${page - 1}`, '←', 2, page === 0), btn(`list:${date || 'all'}:${page + 1}`, '→', 2, page === pages - 1))], allowedMentions: { parse: [] } };
}
function addMatchOptions(s, edit = false) {
  if (edit) s.addStringOption(o => o.setName('id').setDescription('ID du match dans /goat list').setRequired(true));
  s.addStringOption(o => o.setName('equipe-a').setDescription('Première équipe').setMaxLength(70).setRequired(!edit))
    .addStringOption(o => o.setName('equipe-b').setDescription('Deuxième équipe').setMaxLength(70).setRequired(!edit))
    .addNumberOption(o => o.setName('cote-a').setDescription('Cote Betclic de la première équipe').setMinValue(1).setMaxValue(10000).setRequired(!edit))
    .addNumberOption(o => o.setName('cote-b').setDescription('Cote Betclic de la deuxième équipe').setMinValue(1).setMaxValue(10000).setRequired(!edit))
    .addStringOption(o => o.setName('publication').setDescription('Heure Paris : HH:mm AAAA-MM-JJ, exemple 07:00 2026-10-20').setRequired(!edit))
    .addStringOption(o => o.setName('fermeture').setDescription('Début du match, Paris : HH:mm AAAA-MM-JJ').setRequired(!edit))
    .addChannelOption(o => o.setName('salon').setDescription('Salon de publication').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(!edit))
    .addStringOption(o => o.setName('titre').setDescription('Titre libre, facultatif : sinon Équipe A VS Équipe B').setMaxLength(200))
    .addStringOption(o => o.setName('journee').setDescription('Date sportive AAAA-MM-JJ, sinon date de publication'))
    .addStringOption(o => o.setName('texte').setDescription('Présentation facultative').setMaxLength(1500))
    .addRoleOption(o => o.setName('notification').setDescription('Rôle à notifier, facultatif'));
  if (edit) s.addBooleanOption(o => o.setName('retirer-notification').setDescription('Retirer le rôle de notification'))
    .addBooleanOption(o => o.setName('effacer-choix').setDescription('Autoriser le remplacement des équipes en effaçant les choix, avec confirmation'));
  s.addNumberOption(o => o.setName('cote-nul').setDescription('Facultatif : ajoute le choix Match nul').setMinValue(1).setMaxValue(10000));
  if (edit) s.addBooleanOption(o => o.setName('retirer-nul').setDescription('Retirer le match nul avant publication uniquement'));
  return addEventOption(s);
}
function addRangeOptions(s) {
  return addEventOption(s).addStringOption(o => o.setName('periode').setDescription('Semaine actuelle ou classement général').addChoices({ name: 'Semaine actuelle', value: 'semaine' }, { name: 'Général', value: 'general' }))
    .addStringOption(o => o.setName('debut').setDescription('Début personnalisé : AAAA-MM-JJ'))
    .addStringOption(o => o.setName('fin').setDescription('Fin personnalisée : AAAA-MM-JJ'));
}
const DAYS = ['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
function addProgramOptions(c, edit = false) {
  if (edit) {
    c.addStringOption(o =>
      o.setName('id')
        .setDescription('ID du programme dans le salon staff')
        .setRequired(true)
    );
  }

  c.addStringOption(o =>
    o.setName('debut')
      .setDescription('Une date de la semaine : AAAA-MM-JJ')
      .setRequired(!edit)
  )
    .addStringOption(o =>
      o.setName('publication')
        .setDescription('Publication Paris : HH:mm AAAA-MM-JJ')
        .setRequired(!edit)
    )
    .addChannelOption(o =>
      o.setName('salon')
        .setDescription('Salon de publication du programme')
        .addChannelTypes(
          ChannelType.GuildText,
          ChannelType.GuildAnnouncement
        )
        .setRequired(!edit)
    )
    .addStringOption(o =>
      o.setName('fin')
        .setDescription('Dimanche de cette semaine, sinon calculé automatiquement')
    )
    .addStringOption(o =>
      o.setName('titre')
        .setDescription('Titre libre de ton annonce')
        .setMaxLength(200)
    )
    .addStringOption(o =>
      o.setName('texte')
        .setDescription('Ton texte exact, Markdown et emojis autorisés. Remplace tout le texte par défaut.')
        .setMaxLength(5000)
    )
    .addStringOption(o =>
      o.setName('image')
        .setDescription('URL du visuel de la semaine')
        .setMaxLength(1000)
    )
    .addRoleOption(o =>
      o.setName('notification')
        .setDescription('Rôle à notifier à la publication, facultatif')
    )
    .addChannelOption(o =>
      o.setName('reglement')
        .setDescription('Salon du règlement, utilisé seulement pour le texte par défaut')
        .addChannelTypes(
          ChannelType.GuildText,
          ChannelType.GuildAnnouncement
        )
    );

  for (const day of DAYS) {
    c.addStringOption(o =>
      o.setName(day)
        .setDescription(`Affiches du ${day}, une par ligne. Sans cotes. Facultatif.`)
        .setMaxLength(1000)
    );
  }

  if (!edit) {
    c.addStringOption(o =>
      o.setName('id')
        .setDescription('Facultatif : ID d’un programme existant à modifier')
    );
  }

  c.addBooleanOption(o =>
    o.setName('retirer-image')
      .setDescription('Enlever le visuel')
  )
    .addBooleanOption(o =>
      o.setName('retirer-notification')
        .setDescription('Enlever le rôle à notifier')
    )
    .addBooleanOption(o =>
      o.setName('texte-par-defaut')
        .setDescription('Effacer ton texte et réutiliser la présentation par défaut')
    );

  return c.addStringOption(o => o.setName('evenement').setDescription('Événement du programme').addChoices(...Object.entries(EVENTS).map(([value, name]) => ({ name, value }))));
}

function programMatches(s, p) {
  const start = weekKey(p.start), end = shiftDate(start, 6);
  return Object.values(s.matches).filter(m => m.status !== 'deleted' && m.channelId === p.channelId && eventOf(m) === eventOf(p) && m.date >= start && m.date <= end)
    .sort((a, b) => a.date.localeCompare(b.date) || a.closeAt - b.closeAt);
}
function dayLabel(date) {
  return new Intl.DateTimeFormat('fr-FR', {
    timeZone: ZONE,
    day: '2-digit',
    month: '2-digit',
  }).format(new Date(date + 'T12:00:00Z'));
}

function programCard(s, p) {
  const start = weekKey(p.start);
  const end = shiftDate(start, 6);

  let body = String(p.description || '');
  const blocks = p.blocks || Object.fromEntries(DAYS.map((day, n) => [day, programMatches(s, p).filter(m => m.date === shiftDate(start, n)).map(m => `• ${safe(m.home)} - ${safe(m.away)}`).join('\n')]));

  if (!body.trim() && eventOf(p) !== 'regular') {
    body = [`**${eventName(p)}**`, '', ...DAYS.flatMap((day, n) => [ `**${day.toUpperCase()} ${dayLabel(shiftDate(start, n))}**`, blocks[day]?.trim() || 'Affiches à venir.', '' ])].join('\n').trim();
  }
  if (!body.trim()) {
    body = [
      'Chaque semaine, pronostique **TOUS les matchs du Basket US** pour tenter de devenir le **GOAT** et remporter ta part des **100 € de Freebets*** 👑',
      '',
      '🏆 **Le TOP 5 de la semaine est récompensé !**',
      '',
      `🗓️ **Du lundi ${dayLabel(start)} au dimanche ${dayLabel(end)}**`,
      '',
      `🏀 Rendez-vous dans <#${p.channelId}> pour faire tes pronostics.`,
      '',
      '⏰ **Reviens CHAQUE JOUR à MIDI** pour retrouver les nouveaux matchs et faire tes choix avant le coup d’envoi.',
      '',
      '🎯 Un bon pronostic rapporte **les points de la cote affichée**. Cumule un maximum de points tout au long de la semaine pour grimper au classement.',
      '',
      '⚡ **Un boost x2 par journée** pour doubler les points d’un match. Une fois validé, ton choix est définitif.',
      '',
      ...DAYS.flatMap((day, n) => [
        `${n > 4 ? '🔥' : '🏀'} **${day.toUpperCase()} ${dayLabel(shiftDate(start, n))}**`,
        blocks[day]?.trim() || 'Affiches à venir.',
        '',
      ]),
      '*\\*Freebets = crédits de jeu non retirables*',
      ...(p.rulesChannelId
        ? [`*Règlement disponible dans <#${p.rulesChannelId}>*`]
        : []),
    ].join('\n');
  }

  need(
    body.length <= 5900,
    'Programme trop long. Raccourcis le texte ou les affiches pour rester sous 5 900 caractères.'
  );

  // Les textes longs sont répartis entre le message et l’embed.
  let content = '';
  let rest = body;

  if (body.length > 4096) {
    const required = body.length - 4096;
    let cut = body.lastIndexOf('\n', 1900);

    if (cut < required) cut = 1900;

    if (/^[\uDC00-\uDFFF]$/.test(body[cut] || '')) cut--;
    if (body[cut - 1] === '\\') cut--;

    content = body.slice(0, cut);
    rest = body.slice(cut);
  }

  need(
    rest.length <= 4096 && content.length <= 1900,
    'Programme trop long. Raccourcis les affiches.'
  );

  const e = baseEmbed(p.title)
    .setDescription(rest)
    .setFooter({
      text: `GOAT Betclic | Programme ${p.id} | Semaine ${start}`,
    });

  return {
    content,
    embeds: [e],
    ...media(p, e),
    components: [],
    allowedMentions: { parse: [] },
  };
}

function programStaffCard(p) {
  return { embeds: [baseEmbed(`📅 ${p.title}`).setDescription(`**ID du programme :** \`${p.id}\`\n**Statut :** ${p.status}\n\n**Période :** ${p.start} au ${p.end}\n**Publication Paris :** ${formatTime(p.publishAt)}\n**Salon :** <#${p.channelId}>\n\nModifier : /goat edit-week avec cet ID.\nSupprimer : /goat delete-program avec cet ID.`)
    .setFooter({ text: `GOAT Betclic | Fiche ${p.id}` })], allowedMentions: { parse: [] } };
}
const command = new SlashCommandBuilder().setName('goat').setDescription('GOAT Betclic : matchs, résultats et classements').setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
  .addSubcommand(s => addProgramOptions(s.setName('schedule-week').setDescription('Programmer ou modifier l’annonce de la semaine avec son visuel')))
  .addSubcommand(s => addProgramOptions(s.setName('edit-week').setDescription('Modifier le programme de la semaine'), true))
  .addSubcommand(s => s.setName('delete-program').setDescription('Supprimer un programme avec confirmation').addStringOption(o => o.setName('id').setDescription('ID du programme dans le salon staff').setRequired(true)))
  .addSubcommand(s => addMatchOptions(s.setName('create-match').setDescription('Créer et programmer un match en une seule commande')))
  .addSubcommand(s => addMatchOptions(s.setName('edit-match').setDescription('Modifier un match programmé ou publié'), true))
  .addSubcommand(s => s.setName('delete-match').setDescription('Supprimer un match avec confirmation').addStringOption(o => o.setName('id').setDescription('ID du match').setRequired(true)))
  .addSubcommand(s => s.setName('close-match').setDescription('Fermer immédiatement les participations, sans supprimer les choix').addStringOption(o => o.setName('id').setDescription('ID du match dans la fiche staff').setRequired(true)))
  .addSubcommand(s => s.setName('set-result').setDescription('Saisir ou corriger un résultat').addStringOption(o => o.setName('id').setDescription('ID du match').setRequired(true))
    .addStringOption(o => o.setName('gagnant').setDescription('Résultat').setRequired(true).addChoices({ name: 'Équipe A', value: 'home' }, { name: 'Équipe B', value: 'away' }, { name: 'Match nul', value: 'draw' }, { name: 'Annulé', value: 'void' }, { name: 'En attente', value: 'pending' })))
  .addSubcommand(s => addRangeOptions(s.setName('leaderboard').setDescription('Afficher le classement uniquement sur demande')))
  .addSubcommand(s => addRangeOptions(s.setName('export').setDescription('Exporter les points et les pronostics en CSV')))
  .addSubcommand(s => s.setName('list').setDescription('Voir les matchs et leurs identifiants'))
  .addSubcommand(s => s.setName('day').setDescription('Voir les matchs d’une journée').addStringOption(o => o.setName('date').setDescription('AAAA-MM-JJ').setRequired(true)))
  .addSubcommand(s => s.setName('refresh-staff').setDescription('Renvoyer la fiche d’un match enregistré').addStringOption(o => o.setName('id').setDescription('ID dans /goat list').setRequired(true)))
  .addSubcommand(s => s.setName('diagnostic').setDescription('Vérifier la sauvegarde et les programmations'));

async function cacheImage(m, directory) {
  m.imageFile = '';
  if (!m.image) return;
  const url = new URL(m.image);
  // Les liens Discord expirent : conserver l’image sur le volume.
  if (!['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname)) return;
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
  need(response.ok, 'Impossible de récupérer cette image Discord. Recopie un lien récent.');
  const type = response.headers.get('content-type')?.split(';')[0];
  const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }[type];
  need(ext, 'Utilise une image PNG, JPG, WEBP ou GIF.');
  need(Number(response.headers.get('content-length') || 0) <= 8 * 1024 * 1024, 'Image trop lourde : maximum 8 Mo.');
  const chunks = []; let size = 0;
  for await (const chunk of response.body) { size += chunk.length; need(size <= 8 * 1024 * 1024, 'Image trop lourde : maximum 8 Mo.'); chunks.push(chunk); }
  const folder = path.join(directory, 'images'); await fs.mkdir(folder, { recursive: true });
  const imagePath = path.join(folder, `${m.id}-${createHash('sha256').update(Buffer.concat(chunks)).digest('hex').slice(0, 16)}${ext}`);
  await fs.writeFile(imagePath, Buffer.concat(chunks), { mode: 0o600 }); m.imageFile = imagePath;
}

function errorSummary(e) {
  if (e instanceof UserError) return e.message;
  if (e?.code === 50013 || e?.code === 50001) return 'Le bot ne peut pas écrire dans le salon staff ou y accéder.';
  if (e?.code === 10003) return 'Le salon staff configuré est introuvable.';
  if (e?.code === 50035) return 'Discord a refusé la fiche (format invalide).';
  return `Envoi Discord échoué (${String(e?.code || e?.name || 'erreur').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60)}).`;
}
function createStaffPublisher({ client, channel, staffId, store }) {
  const queues = new Map();
  return function syncStaff(input, { force = false } = {}) {
    const key = `${input.type === 'program' ? 'programs' : 'matches'}:${input.id}`;
    const previousOperation = queues.get(key) || Promise.resolve();
    const operation = previousOperation.catch(() => {}).then(async () => {
      const table = input.type === 'program' ? 'programs' : 'matches';
      const m = (await store.read())[table][input.id];
      need(m, 'Fiche introuvable dans la sauvegarde.');
      const c = await channel(staffId);
      const payload = m.type === 'program' ? programStaffCard(m) : staffCard(m);
      const digest = createHash('sha256').update(JSON.stringify({
        embeds: payload.embeds.map(e => e.toJSON()),
        components: (payload.components || []).map(c => c.toJSON())
      })).digest('hex');
      let previous;
      if (m.staffPost?.channelId === staffId) {
        try { previous = await c.messages.fetch(m.staffPost.id); }
        catch (e) { if (e.code !== 10008) throw e; }
      }
      // Vérifier l'existence avant de se fier au digest : une fiche supprimée doit être recréée.
      if (previous && !force && m.staffDigest === digest && m.staffVersion === m.version) return m.staffPost;
      if (!previous && m.staffSendAt) {
        let before;
        for (let n = 0; n < 100; n++) {
          const items = await c.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
          if (!items.size) break;
          previous = items.find(x => x.author.id === client.user.id && x.embeds.some(e => e.footer?.text === `GOAT Betclic | Fiche ${m.id}`));
          if (previous || items.last().createdTimestamp < m.staffSendAt - 10000) break;
          before = items.last().id;
          if (n === 99) throw new UserError('Historique staff trop long : impossible de vérifier la fiche sans risquer un doublon.');
        }
      }
      if (!m.staffSendAt || (m.staffPost && !previous)) {
        m.staffSendAt = Date.now();
        await store.change(s => { s[table][m.id].staffSendAt = m.staffSendAt; });
      }
      const nonce = BigInt('0x' + createHash('sha256').update(`staff:${m.id}:${m.staffSendAt}`).digest('hex').slice(0, 16)).toString();
      const message = previous ? await previous.edit(payload) : await c.send({ ...payload, nonce, enforceNonce: true });
      const post = { id: message.id, channelId: staffId };
      await store.change(s => {
        const current = s[table][m.id]; current.staffPost = post;
        // Une modification pendant l'envoi sera resynchronisée au prochain passage.
        if (current.version === m.version && current.status === m.status && current.post?.id === m.post?.id && current.publicationError === m.publicationError) { current.staffDigest = digest; current.staffVersion = m.version; }
      });
      return post;
    });
    queues.set(key, operation);
    const cleanup = () => { if (queues.get(key) === operation) queues.delete(key); };
    operation.then(cleanup, cleanup);
    return operation;
  };
}
async function creationFeedback({ store, syncStaff, mid, staffId, editing = false }) {
  try {
    const m = match(await store.read(), mid);
    const post = await syncStaff(m);
    return { content: `✅ Match ${editing ? 'modifié' : 'enregistré et programmé'}. ID : \`${mid}\`\nFiche staff envoyée dans <#${staffId}> : https://discord.com/channels/${process.env.DISCORD_GUILD_ID}/${post.channelId}/${post.id}\nPublication publique prévue le ${formatTime(m.publishAt)} (Paris).`, allowedMentions: { parse: [] } };
  } catch (e) {
    return { content: `⚠️ Match enregistré (ID : \`${mid}\`), mais la fiche staff n'a pas pu être envoyée. ${errorSummary(e)}\nNe recrée pas le match : utilise /goat refresh-staff avec cet ID.`, allowedMentions: { parse: [] } };
  }
}

async function run() {
  const env = process.env, guildId = env.DISCORD_GUILD_ID?.trim();
  need(env.DISCORD_TOKEN && /^\d{17,20}$/.test(guildId || ''), 'Renseigne DISCORD_TOKEN et DISCORD_GUILD_ID.');
  const staffId = env.STAFF_CHANNEL_ID?.trim();
  need(/^\d{17,20}$/.test(staffId || ''), 'Renseigne STAFF_CHANNEL_ID avec l’ID du salon staff GOAT Betclic.');
  const admins = new Set((env.ADMIN_USER_IDS || '').split(',').map(x => x.trim()).filter(Boolean));
  need(admins.size && [...admins].every(x => /^\d{17,20}$/.test(x)), 'Renseigne ADMIN_USER_IDS avec vos IDs Discord.');
  const store = createStore(env); await store.init();
  await store.change(s => { for (const m of Object.values(s.matches)) if (m.status === 'published') { if (m.post?.id && m.closeAt > Date.now()) m.dirty = true; m.lockedOdds ||= { home: m.homeOdds, away: m.awayOdds, ...(m.drawOdds != null ? { draw: m.drawOdds } : {}) }; } });
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const quiet = { parse: [] }, privateFlag = MessageFlags.Ephemeral;
  let ticking = false, stopping = false, timer;
  let maintenanceRunning = false, programsRunning = false, staffRunning = false;
  const publicBusy = new Map(), retryAfter = new Map();
  const log = (label, e) => console.error(`${label}: ${e?.code || e?.name || 'Erreur'}${e instanceof UserError ? ` - ${e.message}` : ''}${e?.status ? ` HTTP ${e.status}` : ''}`);
  const admin = i => { need(i.guildId === guildId && admins.has(i.user.id), 'Cette action est réservée à l’équipe autorisée.'); };
  async function channel(cid) {
    const c = await client.channels.fetch(cid);
    need(c && c.guildId === guildId && [ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(c.type), 'Salon inaccessible.');
    need(c.permissionsFor(client.user)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ReadMessageHistory]), 'Le bot doit pouvoir voir le salon, lire l’historique, envoyer des messages, des liens et des fichiers.');
    return c;
  }
  async function recover(c, m) {
    if (m.post?.id) {
      try { return await c.messages.fetch(m.post.id); } catch (e) { if (e.code !== 10008) throw e; return null; }
    }
    if (!m.sendStartedAt) return null;
    let before;
    for (let n = 0; n < 100; n++) {
      const messages = await c.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
      if (!messages.size) return null;
      const found = messages.find(x => x.author.id === client.user.id && (x.embeds.some(e => e.footer?.text === `GOAT Betclic | Match ${m.id}`) || x.components.some(r => r.components.some(b => b.customId?.startsWith(`pick:${m.id}:`) || b.customId === `my:${m.id}`))));
      if (found) return found;
      const last = messages.last(); if (last.createdTimestamp < m.sendStartedAt - 10000) return null; before = last.id;
    }
    throw new Error('Impossible de vérifier l’historique avant publication.');
  }
  const syncStaff = createStaffPublisher({ client, channel, staffId, store });
  async function tickPrograms(snapshot) {
    for (const p of Object.values(snapshot.programs || {})) {
      try {
        await syncStaff(p);
        if (p.status === 'deleted') {
          if (p.post?.id) {
            const c = await channel(p.post.channelId);
            try { await (await c.messages.fetch(p.post.id)).delete(); } catch (e) { if (e.code !== 10008) throw e; }
            await store.change(s => { s.programs[p.id].post = null; });
          }
          continue;
        }
        if (p.status === 'scheduled' && p.publishAt > Date.now()) continue;
        if (p.status === 'published' && p.post?.id && p.digest && p.end < parisDate(Date.now())) continue;
        const payload = programCard(snapshot, p);
        const digest = createHash('sha256').update(JSON.stringify(payload.embeds.map(e => e.toJSON()))).update(payload.content || '').update(p.imageFile || p.image || '').digest('hex');
        if (p.post?.channelId === p.channelId && p.digest === digest && p.status === 'published') continue;
        if (p.post && p.post.channelId !== p.channelId) {
          const old = await channel(p.post.channelId);
          try { await (await old.messages.fetch(p.post.id)).delete(); } catch (e) { if (e.code !== 10008) throw e; }
          await store.change(s => { s.programs[p.id].post = null; s.programs[p.id].sendStartedAt = null; });
          p.post = null; p.sendStartedAt = null;
        }
        const c = await channel(p.channelId); let previous;
        if (p.post?.id) {
          try { previous = await c.messages.fetch(p.post.id); } catch (e) { if (e.code !== 10008) throw e; }
        } else if (p.sendStartedAt) {
          let before;
          for (let n = 0; n < 100; n++) {
            const messages = await c.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
            if (!messages.size) break;
            previous = messages.find(m => m.author.id === client.user.id && m.embeds.some(e => e.footer?.text?.startsWith(`GOAT Betclic | Programme ${p.id} |`)));
            if (previous || messages.last().createdTimestamp < p.sendStartedAt - 10000) break;
            before = messages.last().id;
            if (n === 99) throw new Error('Historique trop long pour vérifier le programme.');
          }
        }
        let message;
        if (previous) message = await previous.edit({ ...payload, attachments: [], content: payload.content || '', allowedMentions: quiet });
        else {
          if (!p.sendStartedAt) { p.sendStartedAt = Date.now(); await store.change(s => { s.programs[p.id].sendStartedAt = p.sendStartedAt; }); }
          const nonce = BigInt('0x' + createHash('sha256').update(`program:${p.id}:${p.sendStartedAt}`).digest('hex').slice(0, 16)).toString();
          message = await c.send({ ...payload, nonce, enforceNonce: true, content: [p.status === 'scheduled' && p.roleId ? `<@&${p.roleId}>` : '', payload.content || ''].filter(Boolean).join('\n'), allowedMentions: p.status === 'scheduled' && p.roleId ? { parse: [], roles: [p.roleId] } : quiet });
        }
        const deleted = await store.change(s => {
          const latest = s.programs[p.id]; latest.post = { id: message.id, channelId: p.channelId };
          if (latest.status === 'deleted') return true;
          latest.status = 'published';
          if (latest.version === p.version) latest.digest = digest;
          return false;
        });
        if (deleted) { await message.delete(); await store.change(s => { s.programs[p.id].post = null; }); }
      } catch (e) { log(`Programme ${p.id}`, e); }
    }
  }
  // Publication et maintenance sont indépendantes : le staff et les programmes
  // ne peuvent plus bloquer les prochains matchs pendant une requête Discord.
  function dueForPublic(m, now = Date.now()) {
    if (m.status === 'scheduled') return m.publishAt <= now && m.closeAt > now && !m.closedAt && m.result === null;
    return false;
  }
  function needsPublicMaintenance(m, now = Date.now()) {
    if (m.status === 'deleted') return Boolean(m.post?.id);
    // Ne jamais republier d'anciens matchs migrés sans message public.
    if (m.status !== 'published' || (!m.post?.id && (!m.sendStartedAt || m.closeAt <= now))) return false;
    const active = !m.closedAt && m.result === null && now < m.closeAt;
    return m.dirty || m.lastOpen !== active;
  }
  async function publishMatch(mid, mode) {
    if (publicBusy.has(mid)) return;
    publicBusy.set(mid, mode);
    try {
      const m = (await store.read()).matches[mid];
      if (!m) return;
      if (mode === 'due' ? !dueForPublic(m) : !needsPublicMaintenance(m)) return;
      if (m.status === 'deleted') {
        const c = await channel(m.post.channelId); const msg = await recover(c, m);
        if (msg) await msg.delete();
        await store.change(x => { x.matches[m.id].post = null; });
        return;
      }
      const active = !m.closedAt && m.result === null && Date.now() < m.closeAt;
      if (mode === 'due') console.log(`GOAT public tentative id=${m.id} salon=${m.channelId} publication=${formatTime(m.publishAt)} Paris`);
          let target = m;
          if (m.post && m.post.channelId !== m.channelId) {
            const oldChannel = await channel(m.post.channelId); const old = await recover(oldChannel, m); if (old) await old.delete();
            await store.change(x => { x.matches[m.id].post = null; x.matches[m.id].sendStartedAt = null; });
            target = { ...m, post: null, sendStartedAt: null };
          }
          if (!m.lockedOdds) {
            const locked = await store.change(x => {
              const current = x.matches[m.id]; current.lockedOdds ||= { home: current.homeOdds, away: current.awayOdds, ...(current.drawOdds != null ? { draw: current.drawOdds } : {}) };
              return structuredClone(current.lockedOdds);
            });
            m.lockedOdds = locked;
          }
          const c = await channel(m.channelId), old = await recover(c, target), payload = publicCard(m);
          let sent;
          if (old) sent = await old.edit({ ...payload, attachments: [], content: '', allowedMentions: quiet });
          else {
            if (!target.sendStartedAt) {
              target.sendStartedAt = Date.now();
              await store.change(x => { x.matches[m.id].sendStartedAt = target.sendStartedAt; });
            }
            const nonce = BigInt('0x' + createHash('sha256').update(`${m.id}:${target.sendStartedAt}`).digest('hex').slice(0, 16)).toString();
            sent = await c.send({ ...payload, nonce, enforceNonce: true,
              content: m.status === 'scheduled' && m.roleId ? `<@&${m.roleId}>` : '',
              allowedMentions: m.status === 'scheduled' && m.roleId ? { parse: [], roles: [m.roleId] } : quiet });
          }
          const deleted = await store.change(x => {
            const latest = x.matches[m.id]; latest.post = { id: sent.id, channelId: m.channelId };
            if (latest.status === 'deleted') return true;
            latest.status = 'published'; latest.lastOpen = active; latest.staffVersion = null;
             latest.publicationError = null;
            if (latest.version === m.version) latest.dirty = false;
            return false;
          });
          if (deleted) { await sent.delete(); await store.change(x => { x.matches[m.id].post = null; }); }
          else console.log(`GOAT public OK id=${m.id} salon=${m.channelId} message=${sent.id}`);

      retryAfter.delete(mid);
    } catch (e) {
      log(`Publication ${mid}`, e);
      retryAfter.set(mid, Date.now() + 15000);
      try {
        await store.change(s => {
          const m = s.matches[mid];
          if (m) {
            m.publicationError = e instanceof UserError ? e.message : `Discord ${e?.code || e?.name || 'Erreur'}`;
            m.staffVersion = null;
          }
        });
      } catch (persistError) { log('Sauvegarde diagnostic publication', persistError); }
    } finally { publicBusy.delete(mid); }
  }
  async function maintainPublicMatches() {
    if (maintenanceRunning || stopping || !client.isReady()) return;
    maintenanceRunning = true;
    try {
      const s = await store.read();
      const m = Object.values(s.matches).filter(m => needsPublicMaintenance(m) && !publicBusy.has(m.id) && (retryAfter.get(m.id) || 0) <= Date.now())
        .sort((a,b) => (b.closeAt || 0) - (a.closeAt || 0))[0];
      if (m) await publishMatch(m.id, 'maintenance');
    } catch (e) { log('Maintenance publique', e); }
    finally { maintenanceRunning = false; }
  }
  async function maintainPrograms() {
    if (programsRunning || stopping || !client.isReady()) return;
    programsRunning = true;
    try { await tickPrograms(await store.read()); }
    catch (e) { log('Programmes', e); }
    finally { programsRunning = false; }
  }
  async function maintainStaff() {
    if (staffRunning || stopping || !client.isReady()) return;
    staffRunning = true;
    try {
      const latest = await store.read();
      const staffPending = Object.values(latest.matches)
        .filter(m => m.status !== 'deleted' && (m.staffPost || m.status === 'scheduled' || m.closeAt > Date.now()) && (!m.staffPost || m.staffVersion !== m.version) && (!m.staffRetryAt || m.staffRetryAt <= Date.now()))
        .sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 10);
      for (const m of staffPending) {
        try { await syncStaff(m); }
        catch (e) {
          log(`Fiche staff ${m.id}`, e);
          await store.change(x => { x.matches[m.id].staffRetryAt = Date.now() + 60000; });
        }
      }
    } catch (e) { log('Fiches staff', e); }
    finally { staffRunning = false; }
  }
  async function tick() {
    if (ticking || stopping || !client.isReady()) return;
    ticking = true;
    try {
      const s = await store.read();
      const now = Date.now();
      const slots = Math.max(0, 4 - [...publicBusy.values()].filter(mode => mode === 'due').length);
      const due = Object.values(s.matches).filter(m => dueForPublic(m, now) && !publicBusy.has(m.id) && (retryAfter.get(m.id) || 0) <= now)
        .sort((a,b) => a.publishAt - b.publishAt).slice(0, slots);
      for (const m of due) void publishMatch(m.id, 'due');
      void maintainPublicMatches();
      void maintainPrograms();
      void maintainStaff();
    } catch (e) { log('Programmation', e); }
    finally { ticking = false; }
  }
  async function pending(i, action) {
    const token = id(); await store.change(s => { s.pending[token] = { ...action, uid: i.user.id, expires: Date.now() + 15 * 60000 }; });
    return i.editReply({ content: ['delete', 'program-delete'].includes(action.kind)
      ? action.kind === 'program-delete' ? '⚠️ Supprimer ce programme et son annonce ? Les matchs et les pronostics seront conservés.' : '⚠️ Supprimer ce match et son message ? Ses points seront retirés du classement. Une copie sera archivée.'
      : action.kind === 'result' ? `Confirmer le résultat : ${action.result === 'pending' ? 'En attente' : action.result === 'void' ? 'Annulé' : sideName((await store.read()).matches[action.mid], action.result)} ? Les points seront recalculés.` : '⚠️ Remplacer ces équipes ou cette journée effacera les choix et le boost sur ce match. Confirmer ?',
      embeds: [], components: [row(btn(`admin-confirm:${token}`, 'Confirmer', ButtonStyle.Danger), btn(`admin-cancel:${token}`, 'Annuler'))], allowedMentions: quiet });
  }
  async function slash(i) {
    need(i.guildId === guildId, 'Utilise cette commande sur le serveur configuré.');
    const sub = i.options.getSubcommand(); admin(i);
    await i.deferReply({ flags: privateFlag });
    if (sub === 'schedule-week' || sub === 'edit-week') {
      const o = i.options, existingId = o.getString('id');
      const state = await store.read(), before = existingId ? state.programs[existingId] : null;
      need(!existingId || before && before.status !== 'deleted', 'Programme introuvable. Son ID figure dans le salon staff.');
      const p = before ? structuredClone(before) : { id: id(), type: 'program', status: 'scheduled', version: 1, post: null, createdAt: Date.now() };
      if (o.getString('debut')) p.start = weekKey(dateKey(o.getString('debut')));
      need(p.start, 'Renseigne debut.'); p.end = shiftDate(p.start, 6);
      if (o.getString('fin')) need(dateKey(o.getString('fin')) === p.end, 'Le programme couvre une semaine entière : du lundi au dimanche. Laisse fin vide pour calculer le dimanche automatiquement.');
      if (o.getString('publication')) p.publishAt = parseTime(o.getString('publication'));
      if (o.getChannel('salon')) p.channelId = o.getChannel('salon').id;
      p.event = o.getString('evenement') ?? before?.event ?? 'regular';
      p.title = clean(o.getString('titre') || before?.title || 'GOAT BETCLIC 🏀 👑', 200, 'Titre');
      p.description = o.getString('texte') ?? before?.description ?? '';
      if (o.getBoolean('texte-par-defaut')) p.description = '';
      if (DAYS.some(day => o.getString(day) !== null)) {
        p.blocks ||= Object.fromEntries(DAYS.map((day, n) => [day, before ? programMatches(state, p).filter(m => m.date === shiftDate(p.start, n)).map(m => `• ${safe(m.home)} - ${safe(m.away)}`).join('\n') : '']));
        for (const day of DAYS) if (o.getString(day) !== null) p.blocks[day] = o.getString(day);
      }
      p.rulesChannelId = o.getChannel('reglement')?.id ?? before?.rulesChannelId ?? null;
      p.image = imageURL(o.getString('image') ?? before?.image ?? '');
      p.roleId = o.getRole('notification')?.id ?? before?.roleId ?? null;
      if (o.getBoolean('retirer-image')) { p.image = ''; p.imageFile = ''; }
      if (o.getBoolean('retirer-notification')) p.roleId = null;
      need(p.status === 'published' || p.publishAt > Date.now(), 'Choisis une publication dans le futur.');
      await channel(p.channelId);
      programCard(state, p).embeds[0].toJSON();
      if (!before || p.image !== before.image) await cacheImage(p, store.directory);
      await store.change(s => {
        if (before) need(s.programs[p.id]?.version === before.version, 'Le programme a changé. Recommence.');
        p.version = (before?.version || 0) + 1; p.digest = null; s.programs[p.id] = p;
        audit(s, i.user.id, 'schedule-week', p.id);
      });
      void tick();
      return i.editReply(`✅ Programme ${before ? 'modifié' : 'programmé'}. La fiche avec son ID sera publiée dans <#${staffId}>. Les matchs du même salon, entre ${p.start} et ${p.end}, y apparaîtront automatiquement, sans cotes.`);
    }
    if (sub === 'delete-program') {
      const s = await store.read(), p = s.programs[i.options.getString('id')];
      need(p && p.status !== 'deleted', 'Programme introuvable.');
      return pending(i, { kind: 'program-delete', mid: p.id, version: p.version });
    }
    if (sub === 'create-match' || sub === 'edit-match') {
      const o = i.options, editing = sub === 'edit-match', before = editing ? match(await store.read(), o.getString('id')) : null;
      const m = before ? structuredClone(before) : { id: id(), status: 'scheduled', result: null, revision: 1, version: 1, post: null, dirty: true, createdAt: Date.now(), description: '', image: '', imageFile: '', roleId: null };
      const strings = { titre: 'title', 'equipe-a': 'home', 'equipe-b': 'away', texte: 'description', image: 'image', journee: 'date', evenement: 'event' };
      for (const [key, prop] of Object.entries(strings)) { const v = o.getString(key); if (v !== null) m[prop] = v; }
      for (const [key, prop] of [['cote-a', 'homeOdds'], ['cote-b', 'awayOdds'], ['cote-nul', 'drawOdds']]) { const v = o.getNumber(key); if (v !== null) m[prop] = v; }
      if (o.getString('publication')) m.publishAt = parseTime(o.getString('publication'));
      if (o.getString('fermeture')) m.closeAt = parseTime(o.getString('fermeture'));
      if (o.getChannel('salon')) m.channelId = o.getChannel('salon').id;
      if (o.getRole('notification')) m.roleId = o.getRole('notification').id;
      if (editing && o.getBoolean('retirer-image')) { m.image = ''; m.imageFile = ''; }
      if (editing && o.getBoolean('retirer-notification')) m.roleId = null;
      if (editing && o.getBoolean('retirer-nul')) m.drawOdds = null;
      if (!m.date) m.date = EVENT_DATES[eventOf(m)] || parisDate(m.publishAt);
      if (!m.title) m.title = `${m.home} VS ${m.away}`;
      // Avant la clôture, l’horaire peut être changé. Après, on ne rouvre pas les votes.
      if (before?.status === 'published' && Date.now() >= before.closeAt) m.closeAt = Math.min(m.closeAt, before.closeAt);
      validate(m); await channel(m.channelId);
      if (before && Object.keys((await store.read()).votes[m.id] || {}).length) need(eventOf(before) === eventOf(m), 'Ce match a déjà des pronostics : son événement ne peut plus être changé.');
      if (before?.lockedOdds) need(m.homeOdds === before.homeOdds && m.awayOdds === before.awayOdds && m.drawOdds == before.drawOdds, 'Les cotes sont figées à la publication. Pour remplacer ce match, supprime-le puis crée un nouveau match.');
      if (!editing) need(m.publishAt > Date.now(), 'Choisis une publication dans le futur.');
      if (!before || before.status !== 'published') need(m.closeAt > Date.now(), 'La fermeture doit être dans le futur.');
      if (!before || before.image !== m.image) await cacheImage(m, store.directory);
      const sensitive = before && (before.home !== m.home || before.away !== m.away || before.date !== m.date || eventOf(before) !== eventOf(m));
      const state = await store.read(), hasChoices = Object.keys(state.votes[m.id] || {}).length > 0;
      if (sensitive && hasChoices) {
        need(o.getBoolean('effacer-choix'), 'Des choix existent. Ajoute effacer-choix:true pour remplacer les équipes ou la journée, avec confirmation.');
        return pending(i, { kind: 'edit', mid: m.id, version: before.version, data: m });
      }
      await store.change(s => {
        if (before) { const current = match(s, m.id); need(current.version === before.version, 'Le match a changé. Recommence la modification.');
          if (Object.keys(s.votes[m.id] || {}).length) need(eventOf(current) === eventOf(m), 'Ce match a déjà des pronostics : événement figé.');
          if (sensitive) clearChoices(s, current);
          need(!current.lockedOdds || (m.homeOdds === current.homeOdds && m.awayOdds === current.awayOdds && m.drawOdds == current.drawOdds), 'Les cotes sont déjà figées à la publication.');
          m.lockedOdds = current.lockedOdds;
          m.revision = current.revision; m.result = current.result;
          m.status = current.status; m.post = current.post; m.sendStartedAt = current.sendStartedAt;
          m.version = current.version + 1;
        }
        m.dirty = true; s.matches[m.id] = m; audit(s, i.user.id, sub, m.id);
      });
      const feedback = await creationFeedback({ store, syncStaff, mid: m.id, staffId, editing });
      void tick();
      return i.editReply(feedback);
    }
    const s = await store.read();
    if (sub === 'delete-match') { const m = match(s, i.options.getString('id')); return pending(i, { kind: 'delete', mid: m.id, version: m.version }); }
    if (sub === 'close-match') {
      const mid = i.options.getString('id');
      await store.change(x => {
        const m = match(x, mid);
        need(!m.closedAt, 'Les participations sont déjà fermées manuellement.');
        m.closedAt = Date.now(); m.dirty = true; m.version++;
        audit(x, i.user.id, 'close-match', mid);
      });
      void tick();
      return i.editReply('🔒 Participations fermées immédiatement. Les pronostics validés et les points sont conservés. La fiche staff sera actualisée.');
    }
    if (sub === 'set-result') {
      const mid = i.options.getString('id'), result = i.options.getString('gagnant');
      await store.change(x => { const m = match(x, mid); need(result !== 'draw' || validSide(m, result), 'Ce match ne propose pas le nul.'); need(result === 'pending' || result === 'void' || Date.now() >= m.closeAt, 'Le match n’a pas encore commencé.');
        m.result = result === 'pending' ? null : result; m.dirty = true; m.version++; audit(x, i.user.id, sub, mid); });
      void tick(); return i.editReply('✅ Résultat enregistré. Les points sont recalculés, sans publication automatique de classement.');
    }
    if (sub === 'refresh-staff') {
      const m = match(s, i.options.getString('id'));
      return i.editReply(await creationFeedback({ store, syncStaff: x => syncStaff(x, { force: true }), mid: m.id, staffId, editing: true }));
    }
    if (sub === 'leaderboard') return i.editReply(rankCard(s, rangeOptions(i.options)));
    if (sub === 'list' || sub === 'day') { const date = sub === 'day' ? dateKey(i.options.getString('date')) : null; return i.editReply(listCard(s, date)); }
    if (sub === 'diagnostic') {
      const all = Object.values(s.matches).filter(m => m.status !== 'deleted');
      return i.editReply(`✅ Sauvegarde : ${store.filename}\n📅 ${all.filter(m => m.status === 'scheduled').length} matchs programmés\n📣 ${all.filter(m => m.status === 'published').length} matchs publiés\n🚦 ${all.filter(m => dueForPublic(m)).length} publications dues\n⌛ ${all.filter(m => m.status === 'scheduled' && m.closeAt <= Date.now()).length} matchs non publiés dont la fermeture est passée\n⚠️ ${all.filter(m => m.publicationError).length} erreurs de publication\n⏳ ${all.filter(m => m.result === null && m.closeAt < Date.now()).length} résultats à saisir\n🏆 Classements uniquement sur commande\n🕰 Heure de Paris\n📦 ${s.archives.length} archives`);
    }
    if (sub === 'export') {
      const range = rangeOptions(i.options), values = rankings(s, range);
      const csv = v => `"${String(v ?? '').replaceAll('"', '""').replace(/^[=+\-@]/, "'$&")}"`;
      const rows = [['date', 'evenement', 'match_id', 'discord_id', 'pseudo', 'equipe_a', 'equipe_b', 'choix', 'boost', 'resultat', 'points']];
      for (const m of Object.values(s.matches)) {
        if (!inRange(m, range)) continue;
        for (const [uid, v] of Object.entries(s.votes[m.id] || {})) {
          if (v.revision !== m.revision) continue; const boost = s.boosts[boostKey(m)]?.[uid] === m.id;
          rows.push([m.date, eventName(m), m.id, uid, v.name, m.home, m.away, sideName(m, v.side), boost ? 'oui' : 'non', m.result || 'en attente', pointsCents(s, m, uid, v) / 100]);
        }
      }
      const standings = [['rang', 'discord_id', 'pseudo', 'points', 'bons_choix', 'boosts_gagnants'], ...values.map(v => [v.rank, v.uid, v.name, v.points, v.wins, v.boostedWins])];
      const file = (data, name) => new AttachmentBuilder(Buffer.from('\uFEFF' + data.map(r => r.map(csv).join(';')).join('\r\n')), { name });
      return i.editReply({ content: `📁 Export ${range.label}`, files: [file(rows, 'pronostics.csv'), file(standings, 'classement.csv')] });
    }
  }
  async function buttons(i) {
    need(i.guildId === guildId, 'Serveur invalide.');
    const [action, mid, side, rev] = i.customId.split(':');
    if (i.message.flags.has(privateFlag)) await i.deferUpdate(); else await i.deferReply({ flags: privateFlag });
    if (action === 'program-page') {
      const s = await store.read(), p = s.programs[mid];
      need(p && p.status === 'published', 'Programme indisponible.');
      return i.editReply(programCard(s, p, side));
    }
    if (action === 'staff-result') {
      admin(i); const m = match(await store.read(), mid);
      need(m.version === Number(rev), 'La fiche a changé. Utilise sa version actualisée.');
      need(['home', 'away', 'draw', 'void', 'pending'].includes(side), 'Résultat invalide.');
      need(side !== 'draw' || validSide(m, side), 'Ce match ne propose pas le nul.');
      need(['void', 'pending'].includes(side) || Date.now() >= m.closeAt, 'Le match n’a pas encore commencé.');
      return pending(i, { kind: 'result', mid, version: m.version, result: side });
    }
    if (action.startsWith('admin-')) {
      admin(i); const token = mid;
      await store.change(s => {
        const p = s.pending[token]; need(p && p.uid === i.user.id && p.expires > Date.now(), 'Confirmation expirée. Recommence la commande.');
        if (action === 'admin-confirm') {
          if (p.kind === 'program-delete') {
            const program = s.programs[p.mid]; need(program && program.version === p.version, 'Le programme a changé. Recommence.');
            s.archives.push({ action: 'suppression-programme', at: Date.now(), program: structuredClone(program) });
            program.status = 'deleted'; program.version++; audit(s, i.user.id, p.kind, p.mid); delete s.pending[token]; return;
          }
          const m = match(s, p.mid); need(m.version === p.version, 'Ce match a changé : recommence la commande.');
          if (p.kind === 'result') {
            need(p.result !== 'draw' || validSide(m, p.result), 'Ce match ne propose pas le nul.');
            need(['void', 'pending'].includes(p.result) || Date.now() >= m.closeAt, 'Le match n’a pas encore commencé.');
            m.result = p.result === 'pending' ? null : p.result; m.dirty = true; m.version++;
          } else if (p.kind === 'delete') {
            s.archives.push({ action: 'suppression', at: Date.now(), match: structuredClone(m), votes: structuredClone(s.votes[m.id] || {}) });
            clearChoices(s, m); m.status = 'deleted'; m.version++;
          } else {
            if (Object.keys(s.votes[m.id] || {}).length) need(eventOf(m) === eventOf(p.data), 'Ce match a déjà des pronostics : événement figé.');
            clearChoices(s, m);
            Object.assign(m, p.data, { revision: m.revision, version: m.version + 1, result: null, dirty: true });
          }
          audit(s, i.user.id, p.kind, p.mid);
        }
        delete s.pending[token];
      });
      void tick(); return i.editReply({ content: action === 'admin-confirm' ? '✅ Modification confirmée.' : 'Modification annulée.', embeds: [], components: [] });
    }
    if (action === 'rank') {
      admin(i);
      const parts = i.customId.split(':');
      const [, start, end] = parts;
      const event = parts.length === 5 ? parts[3] : 'regular';
      const page = parts.length === 5 ? parts[4] : parts[3];
      need(Object.hasOwn(EVENTS, event), 'Événement invalide.');
      return i.editReply(rankCard(await store.read(), start === 'all' ? { event, label: `${EVENTS[event]} - général` } : { event, start, end, label: `${EVENTS[event]} du ${start} au ${end}` }, page));
    }
    if (action === 'list') { admin(i); return i.editReply(listCard(await store.read(), mid === 'all' ? null : mid, side)); }
    // Compatibilité avec les anciens boutons de la version précédente.
    if (['play', 'summary'].includes(action)) {
      const s = await store.read(), legacy = s.legacyDays?.[mid]?.[0]; need(legacy, 'Utilise les boutons du nouveau message du match.');
      const m = match(s, legacy); return i.editReply({ ...publicCard(m), content: 'Choisis une équipe pour ce match.' });
    }
    if (action === 'my') {
      const s = await store.read(); return i.editReply(myChoice(s, match(s, mid), i.user.id));
    }
    if (['pick', 'boost', 'validate'].includes(action)) {
      const current = await store.read();
      if (current.votes[mid]?.[i.user.id]) {
        if (action === 'pick') return i.editReply({ content: 'Tu as déjà participé à ce match.\n\nPour retrouver ton pronostic, appuie sur **Mon choix**.', embeds: [], components: [], allowedMentions: quiet });
        return i.editReply(myChoice(current, match(current, mid), i.user.id));
      }
    }
    if (action === 'cancel') {
      await store.change(s => { delete s.drafts[mid]?.[i.user.id]; });
      return i.editReply({ content: 'Choix annulé. Tu peux choisir une équipe sur le message du match.', embeds: [], components: [] });
    }
    if (action === 'pick' || action === 'boost') {
      const s = await store.change(x => {
        const m = match(x, mid); need(available(m), 'Ce match est fermé.'); x.drafts[mid] ||= {};
        if (action === 'pick') {
          need(m.revision === Number(rev), 'Le match a changé. Utilise son message actualisé.'); need(validSide(m, side), 'Choix invalide.');
          x.drafts[mid][i.user.id] = { side, revision: m.revision, boost: x.drafts[mid][i.user.id]?.boost ?? (x.boosts[boostKey(m)]?.[i.user.id] === mid), version: (x.drafts[mid][i.user.id]?.version || 0) + 1 };
        } else {
          const d = x.drafts[mid][i.user.id]; need(d, 'Choisis une équipe avant de booster.');
          need(!x.boosts[boostKey(m)]?.[i.user.id] || x.boosts[boostKey(m)][i.user.id] === mid, 'Ton boost est déjà utilisé sur un autre match.');
          d.boost = !d.boost; d.version++;
        }
        return x;
      });
      return i.editReply(pickPreview(s, match(s, mid), i.user.id));
    }
    if (action === 'validate') {
      await store.change(s => {
        const m = match(s, mid), d = s.drafts[mid]?.[i.user.id];
        need(d && d.revision === Number(side) && d.version === Number(rev), 'Ton choix a changé. Reprends le récapitulatif avant de valider.');
        confirmPick(s, mid, i.user.id, d.side, d.boost, d.revision, i.member?.displayName || i.user.globalName || i.user.username);
      });
      const s = await store.read(); return i.editReply(myChoice(s, match(s, mid), i.user.id));
    }
  }
  client.on(Events.InteractionCreate, async i => {
    if (stopping) return;
    try {
      if (i.isChatInputCommand() && i.commandName === 'goat') await slash(i);
      else if (i.isButton() && /^(program-page|staff-result|pick|boost|validate|cancel|my|rank|list|admin-confirm|admin-cancel|play|summary):/.test(i.customId)) await buttons(i);
    } catch (e) {
      if (!(e instanceof UserError)) log('Interaction', e);
      const payload = { content: e instanceof UserError ? `⚠️ ${e.message}` : 'Une erreur est survenue. Les données déjà sauvegardées sont conservées.', flags: privateFlag, allowedMentions: quiet };
      try { if (i.deferred || i.replied) await i.followUp(payload); else await i.reply(payload); } catch (err) { log('Réponse erreur', err); }
    }
  });
  client.on(Events.Error, e => log('Discord', e));
  client.once(Events.ClientReady, async () => {
    try {
      const guild = await client.guilds.fetch(guildId);
      await channel(staffId);
      const previous = await guild.commands.fetch();
      for (const c of previous.values()) if (c.name === 'goat-admin') await guild.commands.delete(c.id);
      const globals = await client.application.commands.fetch();
      for (const c of globals.values()) if (['goat', 'goat-admin'].includes(c.name)) await client.application.commands.delete(c.id);
      await guild.commands.create(command.toJSON());
      console.log('GOAT Betclic prêt. Commandes simplifiées. Stockage sur volume.');
      timer = setInterval(() => void tick(), 5000); void tick();
    } catch (e) { log('Initialisation', e); void stop(1); }
  });
  async function stop(code = 0) {
    if (stopping) return; stopping = true; clearInterval(timer); client.destroy();
    await store.close().catch(() => {}); process.exit(code);
  }
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => void stop());
  process.once('uncaughtException', e => { log('Erreur fatale', e); void stop(1); });
  process.once('unhandledRejection', e => { log('Erreur fatale', e); void stop(1); });
  await client.login(env.DISCORD_TOKEN);
}
if (require.main === module) run().catch(e => { console.error(`Démarrage : ${e instanceof UserError ? e.message : e.code || e.name}`); process.exitCode = 1; });
else module.exports = { createStaffPublisher, creationFeedback, errorSummary, EVENTS, eventOf, boostKey, inRange, rangeOptions, initialState, migrate, validate, confirmPick, rankings, Store, parseTime, parisDate, weekKey, shiftDate, command, chosenOdds, pointsCents, programMatches, programCard, publicCard, pickPreview, myChoice, staffCard, rankCard, listCard };
