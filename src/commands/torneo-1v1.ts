import {
  AttachmentBuilder,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  VoiceChannel,
  type ChatInputCommandInteraction,
  type Guild,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { Tournament, TournamentMatch } from '../types/app.js';
import {
  createGuildScheduledEvent,
  deleteGuildScheduledEvent,
} from '../services/discordEventService.js';
import { getOrCreateEventBanner } from '../services/eventBannerService.js';
import { truncate } from '../utils/format.js';
import { messageLink } from '../utils/discord.js';
import { logger } from '../utils/logger.js';
import { formatBogotaDateTime, parseBogotaDateTime } from '../utils/time.js';
import { escapeMarkdown } from '../utils/text.js';

/** Categoría fija donde el torneo crea los canales de voz temporales. */
export const TOURNAMENT_VOICE_CATEGORY_ID = '1557879624677990411';

/**
 * `/torneo-1v1`: torneos 1v1 ARAM.
 * - `crear` (admin): crea el torneo y lo anuncia en el hub de eventos.
 * - `inscribir`: cualquiera se apunta al torneo activo.
 * - `llaves` (admin): genera el cuadro single-elimination y los canales de voz
 *   temporales bajo la categoría fija; los byes avanzan automáticamente.
 * - `reportar` (admin o jugadores): registra el ganador de un encuentro; al
 *   decidirse la final el torneo se cierra y se limpian los canales de voz.
 * El anuncio de `crear` se publica SIEMPRE en el canal público de eventos
 * (#clash-torneos, `DEFAULT_EVENTS_CHANNEL_ID`; override solo por env
 * `EVENTS_CHANNEL_ID`); la confirmación al admin es efímera e incluye el
 * enlace al mensaje publicado y al evento nativo de Discord.
 */
export const data = new SlashCommandBuilder()
  .setName('torneo-1v1')
  .setDescription('Torneos 1v1 ARAM: crear, inscribir, generar llaves y reportar resultados')
  .addSubcommand((sub) =>
    sub
      .setName('crear')
      .setDescription('(Admin) Crea un torneo 1v1 ARAM nuevo')
      .addStringOption((option) =>
        option
          .setName('nombre')
          .setDescription('Nombre del torneo')
          .setRequired(true)
          .setMaxLength(80),
      )
      .addStringOption((option) =>
        option
          .setName('inicio')
          .setDescription(
            'Inicio en hora Colombia: AAAA-MM-DD HH:MM (opcional; crea evento nativo de Discord)',
          )
          .setMaxLength(30),
      )
      .addChannelOption((option) =>
        option
          .setName('canal')
          .setDescription('Canal de voz del torneo (el evento nativo será de tipo Voice)')
          .addChannelTypes(ChannelType.GuildVoice)
          .setRequired(false),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('inscribir')
      .setDescription('Inscríbete en el torneo 1v1 activo')
      .addIntegerOption((option) =>
        option.setName('id').setDescription('ID del torneo (por defecto, el activo más reciente)'),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('llaves')
      .setDescription('(Admin) Genera las llaves y los canales de voz de los enfrentamientos')
      .addIntegerOption((option) =>
        option.setName('id').setDescription('ID del torneo (por defecto, el activo más reciente)'),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('reportar')
      .setDescription('Reporta el ganador de un encuentro (admin o jugadores del encuentro)')
      .addIntegerOption((option) =>
        option
          .setName('encuentro')
          .setDescription('ID del encuentro (el `#N` que se muestra en las llaves)')
          .setRequired(true),
      )
      .addUserOption((option) =>
        option.setName('ganador').setDescription('Ganador del encuentro').setRequired(true),
      )
      .addIntegerOption((option) =>
        option.setName('id').setDescription('ID del torneo (por defecto, el activo más reciente)'),
      ),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const sub = interaction.options.getSubcommand();
  if (sub === 'crear') await handleCrear(interaction, context);
  else if (sub === 'inscribir') await handleInscribir(interaction, context);
  else if (sub === 'llaves') await handleLlaves(interaction, context);
  else await handleReportar(interaction, context);
}

// ── Subcomandos ─────────────────────────────────────────────────────────────

async function handleCrear(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: 'Usa el comando dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!isAdmin(interaction)) {
    await interaction.reply({
      content: '⛔ Solo los administradores pueden crear torneos.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const name = interaction.options.getString('nombre', true).trim();

  // Inicio opcional (America/Bogota): si se indica, debe ser válido y futuro.
  const inicioRaw = interaction.options.getString('inicio');
  let startsMs: number | null = null;
  if (inicioRaw && inicioRaw.trim()) {
    startsMs = parseBogotaDateTime(inicioRaw.trim());
    if (startsMs === null) {
      await interaction.editReply({
        content:
          '❌ No entendí la fecha de inicio. Usa el formato `AAAA-MM-DD HH:MM` en hora Colombia (p. ej. `2026-12-20 21:00`).',
      });
      return;
    }
    if (startsMs <= Date.now()) {
      await interaction.editReply({
        content:
          '❌ El inicio del torneo debe ser en el futuro. Revisa la fecha/hora (hora Colombia).',
      });
      return;
    }
  }

  // Canal del anuncio: SIEMPRE el canal público fijo de eventos
  // (#clash-torneos, DEFAULT_EVENTS_CHANNEL_ID; override solo por env
  // EVENTS_CHANNEL_ID).
  const hubChannelId = context.config.eventsChannelId;
  const id = await context.database.createTournament(
    name,
    hubChannelId,
    TOURNAMENT_VOICE_CATEGORY_ID,
    interaction.user.id,
    { startsAt: startsMs !== null ? new Date(startsMs).toISOString() : null },
  );

  // Evento nativo de Discord (best effort): solo si se indicó fecha/hora
  // futura. Canal de voz válido → Voice; si no → External con ubicación
  // descriptiva. El id queda en `tournaments.discord_event_id`.
  let eventUrl: string | null = null;
  if (startsMs !== null) {
    const voiceChannel = interaction.options.getChannel('canal');
    const eventResult = await createGuildScheduledEvent(guild, {
      name,
      startsAtMs: startsMs,
      description: 'Torneo 1v1 ARAM · inscripciones con /torneo-1v1 inscribir',
      voiceChannelId: voiceChannel?.id ?? null,
      location: 'LoL Friends · ARAM 1v1',
    });
    if (eventResult) {
      eventUrl = eventResult.url;
      await context.database.setTournamentDiscordEventId(id, eventResult.eventId);
    }
  }

  // Banner IA del anuncio vía el pipeline unificado (Gemini → Cloudinary →
  // caché `event_banners`), con logs `[banner] …` de diagnóstico. Best effort:
  // sin GEMINI_API_KEY, o ante errores de cuota/billing 403/429 o timeout
  // >12 s, el torneo se anuncia igual, sin imagen.
  const bannerOutcome = await getOrCreateEventBanner(
    context.config,
    { title: name, detail: 'Torneo 1v1 ARAM, cuadro single elimination' },
    context.database,
  );

  const embed = new EmbedBuilder()
    .setColor(COLORS.purple)
    .setTitle(`🏆 Nuevo torneo 1v1 ARAM: ${name} (#${id})`)
    .setDescription(
      [
        'Inscripciones abiertas. Únete con:',
        '`/torneo-1v1 inscribir`',
        '',
        startsMs !== null
          ? `🕘 **Inicio previsto:** ${formatBogotaDateTime(startsMs)} (hora Colombia)`
          : null,
        eventUrl ? `📅 **Evento de Discord:** ${eventUrl}` : null,
        ...(startsMs !== null || eventUrl ? [''] : []),
        `Cuando haya suficientes inscritos, un admin generará las llaves con \`/torneo-1v1 llaves\` y se crearán los canales de voz bajo <#${TOURNAMENT_VOICE_CATEGORY_ID}>.`,
      ]
        .filter((line): line is string => line !== null)
        .join('\n'),
    )
    .setTimestamp(new Date());

  const channel = await context.client.channels.fetch(hubChannelId).catch(() => null);
  let announcementMessageId: string | null = null;
  if (channel && channel.isSendable()) {
    const files: AttachmentBuilder[] = [];
    if (bannerOutcome.kind === 'url') {
      embed.setImage(bannerOutcome.secureUrl);
    } else if (bannerOutcome.kind === 'attachment') {
      // Fallback (sin Cloudinary o con subida fallida): adjunto único.
      files.push(new AttachmentBuilder(bannerOutcome.buffer, { name: 'banner.png' }));
      embed.setImage('attachment://banner.png');
    }
    const announced = await channel.send({
      embeds: [embed],
      ...(files.length > 0 ? { files } : {}),
    });
    announcementMessageId = announced.id;
  } else {
    logger.warn('No se pudo anunciar el torneo en el hub de eventos', { channelId: hubChannelId });
  }

  await interaction.editReply({
    content: [
      `✅ Torneo **#${id}** creado e inscripciones abiertas. Anúncialo y espera inscritos con \`/torneo-1v1 inscribir\`.`,
      announcementMessageId
        ? `📣 Anuncio publicado en <#${hubChannelId}>: ${messageLink(guild.id, hubChannelId, announcementMessageId)}`
        : null,
      startsMs !== null
        ? `🕘 Inicio previsto: **${formatBogotaDateTime(startsMs)}** (hora Colombia).`
        : null,
      eventUrl ? `📅 Evento nativo de Discord: ${eventUrl}` : null,
      bannerOutcome.kind !== 'none' ? '🎨 Banner del torneo generado con IA.' : null,
    ]
      .filter((line): line is string => line !== null)
      .join('\n'),
  });
}

async function handleInscribir(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const tournament = await resolveTournament(context, interaction);
  if (!tournament) {
    await interaction.editReply({
      content: 'No hay ningún torneo activo. Un admin puede crearlo con `/torneo-1v1 crear`.',
    });
    return;
  }
  if (tournament.status !== 'abierto') {
    await interaction.editReply({
      content: `⚠️ El torneo **${escapeMarkdown(tournament.name)}** (#${tournament.id}) ya está en curso; las inscripciones están cerradas.`,
    });
    return;
  }

  const added = await context.database.addTournamentSignup(tournament.id, interaction.user.id);
  if (!added) {
    await interaction.editReply({
      content: `Ya estás inscrito en el torneo **${escapeMarkdown(tournament.name)}** (#${tournament.id}).`,
    });
    return;
  }

  const signups = await context.database.listTournamentSignups(tournament.id);
  await interaction.editReply({
    content: `✅ ¡Inscrito en el torneo **${escapeMarkdown(tournament.name)}** (#${tournament.id})! Van ${signups.length} ${signups.length === 1 ? 'inscrito' : 'inscritos'}.`,
  });
}

async function handleLlaves(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: 'Usa el comando dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }
  if (!isAdmin(interaction)) {
    await interaction.reply({
      content: '⛔ Solo los administradores pueden generar las llaves.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const tournament = await resolveTournament(context, interaction);
  if (!tournament) {
    await interaction.editReply({ content: 'No hay ningún torneo activo.' });
    return;
  }
  if (tournament.status !== 'abierto') {
    await interaction.editReply({
      content:
        tournament.status === 'en_curso'
          ? '⚠️ Las llaves de este torneo ya fueron generadas.'
          : '⚠️ Este torneo ya está cerrado.',
    });
    return;
  }

  const signups = await context.database.listTournamentSignups(tournament.id);
  if (signups.length < 2) {
    await interaction.editReply({
      content: '⚠️ Se necesitan al menos **2 inscritos** para generar las llaves.',
    });
    return;
  }

  // Ronda 1: empareja los inscritos y rellena con byes hasta la siguiente potencia de 2.
  const seeded = buildSeed(signups);
  for (let slot = 0; slot < seeded.length / 2; slot += 1) {
    await context.database.createTournamentMatch(
      tournament.id,
      1,
      slot,
      seeded[2 * slot] ?? null,
      seeded[2 * slot + 1] ?? null,
    );
  }
  await context.database.setTournamentStatus(tournament.id, 'en_curso');

  // Resuelve byes, crea canales de voz de los enfrentamientos reales y avanza.
  await progressTournament(context, guild, tournament.id);

  const matches = await context.database.listTournamentMatches(tournament.id);
  await postTournamentBracket(context, tournament, matches, '🔑 Llaves generadas');

  await interaction.editReply({
    content: `✅ Llaves generadas para el torneo **${escapeMarkdown(tournament.name)}** (#${tournament.id}) con ${signups.length} inscritos. Los canales de voz se crean bajo <#${TOURNAMENT_VOICE_CATEGORY_ID}>. Reporta cada resultado con \`/torneo-1v1 reportar\`.`,
  });
}

async function handleReportar(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: 'Usa el comando dentro del servidor.', flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const tournament = await resolveTournament(context, interaction);
  if (!tournament || tournament.status !== 'en_curso') {
    await interaction.editReply({
      content: 'No hay ningún torneo en curso. Genera las llaves con `/torneo-1v1 llaves`.',
    });
    return;
  }

  const matchId = interaction.options.getInteger('encuentro', true);
  const winner = interaction.options.getUser('ganador', true);
  const matches = await context.database.listTournamentMatches(tournament.id);
  const match = matches.find((candidate) => candidate.id === matchId);

  if (!match) {
    await interaction.editReply({
      content: `❌ No encontré el encuentro #${matchId} de este torneo. Revisa las llaves publicadas.`,
    });
    return;
  }
  if (match.winnerId) {
    await interaction.editReply({
      content: `⚠️ El encuentro #${matchId} ya tiene ganador (<@${match.winnerId}>).`,
    });
    return;
  }

  const isAdmin = interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
  const isPlayer = match.player1Id === interaction.user.id || match.player2Id === interaction.user.id;
  if (!isAdmin && !isPlayer) {
    await interaction.editReply({
      content: 'Solo un admin o los jugadores de ese encuentro pueden reportar el resultado.',
    });
    return;
  }
  if (winner.id !== match.player1Id && winner.id !== match.player2Id) {
    await interaction.editReply({
      content: '❌ El ganador debe ser uno de los dos jugadores del encuentro.',
    });
    return;
  }

  await context.database.setTournamentMatchWinner(match.id, winner.id, interaction.user.id);
  await progressTournament(context, guild, tournament.id);

  const latest = await context.database.getTournament(tournament.id);
  const closingNote =
    latest?.status === 'cerrado'
      ? '\n\n🏆 ¡Torneo cerrado! Canales de voz eliminados y campeón anunciado en el hub.'
      : '';
  await interaction.editReply({
    content: `✅ Resultado registrado: <@${winner.id}> gana el encuentro #${match.id}.${closingNote}`,
  });
}

// ── Llaves (single elimination) ─────────────────────────────────────────────

/** Rellena los inscritos con byes hasta la siguiente potencia de 2. */
function buildSeed(signups: readonly string[]): (string | null)[] {
  const size = 2 ** Math.ceil(Math.log2(signups.length));
  const seeded: (string | null)[] = [...signups];
  while (seeded.length < size) seeded.push(null);
  return seeded;
}

/**
 * Avanza el torneo: resuelve byes, crea la siguiente ronda cuando todos los
 * encuentros de la ronda actual están decididos y, al decidirse la final, cierra
 * el torneo, anuncia al campeón y limpia los canales de voz temporales.
 */
async function progressTournament(
  context: BotContext,
  guild: Guild,
  tournamentId: number,
): Promise<void> {
  const db = context.database;

  for (let guard = 0; guard < 16; guard += 1) {
    const tournament = await db.getTournament(tournamentId);
    if (!tournament || tournament.status === 'cerrado') return;

    const matches = await db.listTournamentMatches(tournamentId);
    if (matches.length === 0) return;
    const maxRound = Math.max(...matches.map((match) => match.roundNum));
    const current = matches.filter((match) => match.roundNum === maxRound);

    // Byes: el jugador con rival ausente avanza sin jugar.
    let resolvedBye = false;
    for (const match of current) {
      if (match.winnerId) continue;
      if (match.player1Id && !match.player2Id) {
        await db.setTournamentMatchWinner(match.id, match.player1Id, 'bye');
        resolvedBye = true;
      } else if (!match.player1Id && match.player2Id) {
        await db.setTournamentMatchWinner(match.id, match.player2Id, 'bye');
        resolvedBye = true;
      }
    }
    if (resolvedBye) continue;

    if (!current.every((match) => match.winnerId)) return; // esperando reportes

    if (current.length === 1) {
      // Final decidida → cierre, limpieza de canales y anuncio del campeón.
      const finalMatch = current[0];
      const championId = finalMatch?.winnerId;
      if (!finalMatch || !championId) return;
      await db.closeTournament(tournamentId, championId);
      // Si el torneo tenía evento nativo de Discord, se elimina y se limpia
      // su id (el torneo ya no está programado).
      if (tournament.discordEventId) {
        await deleteGuildScheduledEvent(guild, tournament.discordEventId);
        await db.setTournamentDiscordEventId(tournamentId, null);
      }
      await cleanupTournamentVoiceChannels(guild, matches);
      await announceTournamentChampion(context, tournament, championId, guild);
      return;
    }

    // Siguiente ronda: los ganadores avanzan; los enfrentamientos reales crean
    // su canal de voz temporal bajo la categoría fija.
    const nextRound = maxRound + 1;
    for (let i = 0; i < current.length; i += 2) {
      const first = current[i];
      const second = current[i + 1];
      if (!first) continue;
      const player1 = first.winnerId;
      const player2 = second?.winnerId ?? null;
      if (!player1) continue;
      const matchId = await db.createTournamentMatch(tournamentId, nextRound, i / 2, player1, player2);
      if (player2) {
        const voiceChannelId = await createMatchVoiceChannel(
          context,
          guild,
          tournament,
          nextRound,
          i / 2,
          player1,
          player2,
        );
        if (voiceChannelId) await db.setTournamentMatchVoiceChannel(matchId, voiceChannelId);
      }
    }

    const refreshed = await db.getTournament(tournamentId);
    const refreshedMatches = await db.listTournamentMatches(tournamentId);
    if (refreshed) {
      await postTournamentBracket(context, refreshed, refreshedMatches, `🔑 Ronda ${nextRound} lista`);
    }
  }
}

async function createMatchVoiceChannel(
  context: BotContext,
  guild: Guild,
  tournament: Tournament,
  roundNum: number,
  slot: number,
  player1Id: string,
  player2Id: string,
): Promise<string | null> {
  try {
    const categoryId = tournament.voiceCategoryId ?? TOURNAMENT_VOICE_CATEGORY_ID;
    const category =
      guild.channels.cache.get(categoryId) ??
      (await guild.channels.fetch(categoryId).catch(() => null));
    const parentId =
      category && category.type === ChannelType.GuildCategory ? category.id : null;

    const name1 = await displayNameOf(guild, player1Id);
    const name2 = await displayNameOf(guild, player2Id);
    const voice = await guild.channels.create({
      name: truncate(`⚔️ 1v1 R${roundNum}S${slot + 1} · ${name1} vs ${name2}`, 90),
      type: ChannelType.GuildVoice,
      parent: parentId,
      permissionOverwrites: [
        {
          id: guild.roles.everyone.id,
          allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect],
        },
      ],
    });
    return voice.id;
  } catch (error) {
    logger.warn('No se pudo crear el canal de voz del enfrentamiento', {
      tournamentId: tournament.id,
      error,
    });
    return null;
  }
}

/** Borra los canales de voz temporales del torneo (limpieza al cerrar). */
async function cleanupTournamentVoiceChannels(
  guild: Guild,
  matches: readonly TournamentMatch[],
): Promise<void> {
  for (const match of matches) {
    if (!match.voiceChannelId) continue;
    const channel =
      guild.channels.cache.get(match.voiceChannelId) ??
      (await guild.channels.fetch(match.voiceChannelId).catch(() => null));
    if (channel instanceof VoiceChannel) {
      await channel.delete().catch(() => undefined);
    }
  }
}

async function announceTournamentChampion(
  context: BotContext,
  tournament: Tournament,
  championId: string,
  guild: Guild,
): Promise<void> {
  const championName = await displayNameOf(guild, championId);
  const embed = new EmbedBuilder()
    .setColor(COLORS.gold)
    .setTitle(`🏆 Torneo cerrado: ${tournament.name} (#${tournament.id})`)
    .setDescription(
      [
        `✅ **Campeón:** <@${championId}> (${escapeMarkdown(championName)})`,
        '',
        'Los canales de voz temporales del torneo han sido eliminados. ¡GG a todos!',
      ].join('\n'),
    )
    .setTimestamp(new Date());

  try {
    const channel = await context.client.channels.fetch(tournament.channelId);
    if (channel && channel.isSendable()) {
      await channel.send({
        content: `🏆 **Campeón del torneo ${escapeMarkdown(tournament.name)}:** <@${championId}>`,
        embeds: [embed],
      });
    }
  } catch (error) {
    logger.warn('No se pudo anunciar al campeón del torneo', { tournamentId: tournament.id, error });
  }
}

// ── Embed de llaves ─────────────────────────────────────────────────────────

function buildBracketEmbed(
  tournament: Tournament,
  matches: readonly TournamentMatch[],
  title: string,
): EmbedBuilder {
  const rounds = new Map<number, TournamentMatch[]>();
  for (const match of matches) {
    const list = rounds.get(match.roundNum);
    if (list) list.push(match);
    else rounds.set(match.roundNum, [match]);
  }

  const lines: string[] = [];
  for (const [roundNum, roundMatches] of [...rounds.entries()].sort((a, b) => a[0] - b[0])) {
    lines.push(`**Ronda ${roundNum}**`);
    for (const match of roundMatches) {
      const player1 = match.player1Id ? `<@${match.player1Id}>` : '_bye_';
      const player2 = match.player2Id ? `<@${match.player2Id}>` : '_bye_';
      const status = match.winnerId
        ? `✅ gana <@${match.winnerId}>`
        : match.player1Id && match.player2Id
          ? '⏳ pendiente'
          : '';
      const voice = match.voiceChannelId ? ` · 🔊 <#${match.voiceChannelId}>` : '';
      lines.push(`\`#${match.id}\` R${roundNum}S${match.slot + 1}: ${player1} vs ${player2}${status ? ` — ${status}` : ''}${voice}`);
    }
    lines.push('');
  }

  return new EmbedBuilder()
    .setColor(COLORS.purple)
    .setTitle(`${title} — ${tournament.name} (#${tournament.id})`)
    .setDescription(lines.join('\n').trim())
    .setFooter({ text: 'Reporta resultados con /torneo-1v1 reportar encuentro:<#id> ganador:@usuario' })
    .setTimestamp(new Date());
}

async function postTournamentBracket(
  context: BotContext,
  tournament: Tournament,
  matches: readonly TournamentMatch[],
  title: string,
): Promise<void> {
  try {
    const channel = await context.client.channels.fetch(tournament.channelId);
    if (!channel || !channel.isSendable()) return;
    await channel.send({ embeds: [buildBracketEmbed(tournament, matches, title)] });
  } catch (error) {
    logger.warn('No se pudo publicar las llaves del torneo', { tournamentId: tournament.id, error });
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function resolveTournament(
  context: BotContext,
  interaction: ChatInputCommandInteraction,
): Promise<Tournament | null> {
  const id = interaction.options.getInteger('id');
  if (id !== null) return context.database.getTournament(id);
  return context.database.getLatestActiveTournament();
}

async function displayNameOf(guild: Guild, userId: string): Promise<string> {
  const cached = guild.members.cache.get(userId);
  if (cached) return cached.displayName;
  const member = await guild.members.fetch(userId).catch(() => null);
  return member?.displayName ?? 'Jugador';
}

function isAdmin(interaction: ChatInputCommandInteraction): boolean {
  return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
}

export const command: SlashCommand = { data, execute };
