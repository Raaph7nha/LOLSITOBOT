import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  UserSelectMenuBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type Guild,
  type GuildMember,
  type MessageActionRowComponentBuilder,
  type User,
  type UserSelectMenuInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import {
  extractRateLimitWaitSeconds,
  sendPersonalInviteDM,
} from '../utils/dmReminder.js';
import { logger } from '../utils/logger.js';
import { fetchGuildMembersOnce, type MemberCollection } from '../utils/memberCache.js';
import { escapeMarkdown } from '../utils/text.js';

/** Límite seguro por embed (el de Discord es 4096 caracteres). */
const MAX_DESCRIPTION_CHARS = 3_500;
/** Máximo de miembros seleccionables a la vez en el menú desplegable de usuarios. */
const MAX_SELECT_VALUES = 10;
/** Pausa entre envíos masivos de DM para no saturar los límites de Discord. */
const DM_BULK_PAUSE_MS = 1000;

export const data = new SlashCommandBuilder()
  .setName('sin-vincular')
  .setDescription('Muestra los miembros humanos del servidor que aún no han vinculado su cuenta de Riot')
  .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
  .addUserOption((option) =>
    option
      .setName('usuario')
      .setDescription('Envía de inmediato la invitación por DM a este miembro (opcional)')
      .setRequired(false),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'Este comando solo puede usarse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
    await interaction.reply({
      content: 'Este comando es exclusivo de administradores.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // Opción directa: /sin-vincular usuario:@alguien → invitación inmediata por DM,
  // sin necesidad de abrir menús.
  const targetUser = interaction.options.getUser('usuario');
  if (targetUser) {
    await inviteSingleUser(interaction, guild, context, targetUser);
    return;
  }

  let snapshot: UnlinkedSnapshot;
  try {
    snapshot = await fetchUnlinked(guild, context);
  } catch (error) {
    // BD caída o lista de miembros no disponible: NUNCA responder con el falso
    // «todos vinculados»; informar del error para que el admin reintente.
    logger.error('Falló la consulta de miembros/vinculados en /sin-vincular', {
      guildId: guild.id,
      error,
    });
    await interaction.editReply({
      content:
        '❌ No pude consultar la base de datos o la lista de miembros. Inténtalo de nuevo en unos instantes.',
    });
    return;
  }

  const { humans, unlinked, cacheComplete, memberCount, cacheSize } = snapshot;

  if (unlinked.size === 0) {
    if (!cacheComplete) {
      // Caché parcial: puede haber miembros sin vincular que aún no están en caché.
      await interaction.editReply({
        content: `⚠️ No puedo confirmar que todos estén vinculados: la caché de miembros está incompleta (${cacheSize}/${memberCount} miembros conocidos). Espera a que el bot lleve más tiempo encendido o usa la opción \`usuario\` para revisar a alguien en concreto.`,
      });
      return;
    }
    await interaction.editReply({
      content: '✅ Todos los miembros humanos del servidor ya tienen su cuenta de Riot vinculada.',
    });
    return;
  }

  const header = [
    `Hay ${unlinked.size} ${unlinked.size === 1 ? 'miembro' : 'miembros'} sin cuenta de Riot registrada en la base de datos.`,
    'Recuérdaselo: deben usar `/vincular Nombre#TAG` para desbloquear el resto del servidor.',
  ].join('\n');

  const lines = [...unlinked.values()].map(
    (member) => `- <@${member.id}> · ${escapeMarkdown(member.displayName)}`,
  );
  const chunks = chunkLines(lines, MAX_DESCRIPTION_CHARS - header.length - 1);

  const summary = new EmbedBuilder()
    .setColor(COLORS.tilt)
    .setTitle('🔗 Miembros sin vincular')
    .setDescription(`${header}\n${chunks[0] ?? ''}`)
    .setFooter({
      text: `Miembros humanos revisados: ${humans.size} · Base de datos: PostgreSQL`,
    })
    .setTimestamp(new Date());

  // Componentes interactivos (efímeros para el admin): botón «invitar a todos» +
  // menú de usuarios (funciona con servidores de cualquier tamaño, sin el límite de
  // 25 opciones de los menús de texto) para invitar a 1 o varios miembros específicos.
  const components: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId('sinvin_invite_all')
        .setLabel('Invitar a todos por DM')
        .setEmoji('📨')
        .setStyle(ButtonStyle.Primary),
    ),
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new UserSelectMenuBuilder()
        .setCustomId('sin_vincular_select')
        .setPlaceholder('Selecciona 1 o varios miembros para invitar...')
        .setMinValues(1)
        .setMaxValues(MAX_SELECT_VALUES),
    ),
  ];

  await interaction.editReply({ embeds: [summary], components });

  for (const chunk of chunks.slice(1)) {
    await interaction.followUp({
      embeds: [new EmbedBuilder().setColor(COLORS.neutral).setDescription(chunk)],
      flags: MessageFlags.Ephemeral,
    });
  }
}

/** Manejador del botón «Invitar a todos por DM». */
export async function handleInviteAll(
  interaction: ButtonInteraction,
  context: BotContext,
): Promise<void> {
  await inviteUnlinked(interaction, context, null);
}

/** Manejador del menú desplegable de usuarios (selección específica). */
export async function handleSelectInvite(
  interaction: UserSelectMenuInteraction,
  context: BotContext,
): Promise<void> {
  await inviteUnlinked(interaction, context, interaction.values);
}

async function inviteUnlinked(
  interaction: ButtonInteraction | UserSelectMenuInteraction,
  context: BotContext,
  selectedIds: readonly string[] | null,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'Esto solo puede usarse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const linkedDiscordIds = await fetchLinkedIdSet(context);

    let targets: GuildMember[] = [];
    const skipped: string[] = [];

    if (selectedIds) {
      // Resuelve cada ID EN SECUENCIA (nunca en paralelo): primero la caché local
      // y, solo si el miembro no está cacheado, un fetch puntual de ese userId.
      for (const id of selectedIds) {
        const member = await resolveMember(guild, id);
        if (!member || member.user.bot || linkedDiscordIds.has(member.id.trim())) {
          skipped.push(`<@${id}>`);
          continue;
        }
        targets.push(member);
      }
    } else {
      const snapshot = await fetchUnlinked(guild, context);
      if (snapshot.unlinked.size === 0 && !snapshot.cacheComplete) {
        await interaction.editReply({
          content: `⚠️ La caché de miembros está incompleta (${snapshot.cacheSize}/${snapshot.memberCount}); no puedo garantizar que no haya miembros sin vincular.`,
        });
        return;
      }
      targets = [...snapshot.unlinked.values()];
    }

    if (targets.length === 0) {
      await interaction.editReply({
        content:
          skipped.length > 0
            ? `No hay miembros a los que invitar (omitidos: ${skipped.join(', ')} — ya vinculados o bots).`
            : 'No hay miembros a los que invitar.',
      });
      return;
    }

    const { sent, closed, rateLimitWaitSeconds, notAttempted } =
      await sendInvitesSequentially(targets);

    const report = new EmbedBuilder()
      .setColor(sent.length > 0 ? COLORS.win : COLORS.tilt)
      .setTitle('📨 Invitaciones por DM')
      .setDescription(
        [
          sent.length > 0
            ? `✅ **Enviadas (${sent.length}):**\n${sent.map((n) => `• ${escapeMarkdown(n)}`).join('\n')}`
            : '',
          closed.length > 0
            ? `⚠️ **DMs cerrados (${closed.length}):**\n${closed.map((n) => `• ${escapeMarkdown(n)}`).join('\n')}`
            : '',
          skipped.length > 0
            ? `ℹ️ **Omitidos (${skipped.length}):** ya vinculados o bots → ${skipped.join(', ')}`
            : '',
          rateLimitWaitSeconds !== null
            ? `🛑 **Discord limitó la tanda:** ${notAttempted} ${notAttempted === 1 ? 'invitación quedó' : 'invitaciones quedaron'} pendiente(s). Espera ~${rateLimitWaitSeconds}s y vuelve a intentarlo.`
            : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      )
      .setTimestamp(new Date());

    await interaction.editReply({ embeds: [report] });
  } catch (error) {
    logger.error('Falló el envío masivo de invitaciones', {
      customId: interaction.customId,
      error,
    });
    const waitSeconds = extractRateLimitWaitSeconds(error);
    await interaction
      .editReply({
        content:
          waitSeconds !== null
            ? `🛑 Discord limitó las peticiones (rate limit). Espera ~${waitSeconds}s y vuelve a intentarlo.`
            : '❌ Ocurrió un error al enviar las invitaciones. Revisa los logs del bot.',
      })
      .catch(() => undefined);
  }
}

interface BulkInviteResult {
  sent: string[];
  closed: string[];
  /** Segundos de espera si Discord limitó la tanda; null si no hubo rate limit. */
  rateLimitWaitSeconds: number | null;
  /** Miembros a los que no se llegó a enviar por el rate limit. */
  notAttempted: number;
}

/**
 * Envía las invitaciones EN SECUENCIA con una pausa de {@link DM_BULK_PAUSE_MS}
 * entre usuarios para no disparar los rate limits de Discord. Si Discord limita
 * la tanda (429/retryAfter o error de gateway), detiene los envíos restantes y
 * devuelve los segundos de espera sugeridos.
 */
async function sendInvitesSequentially(
  members: readonly GuildMember[],
): Promise<BulkInviteResult> {
  const sent: string[] = [];
  const closed: string[] = [];
  let rateLimitWaitSeconds: number | null = null;
  let notAttempted = 0;

  for (const [i, member] of members.entries()) {
    try {
      const ok = await sendPersonalInviteDM(member);
      if (ok) sent.push(member.displayName);
      else closed.push(member.displayName);
    } catch (error) {
      const waitSeconds = extractRateLimitWaitSeconds(error);
      if (waitSeconds !== null) {
        rateLimitWaitSeconds = waitSeconds;
        notAttempted = members.length - i;
        break;
      }
      closed.push(member.displayName);
    }
    if (i < members.length - 1) await sleep(DM_BULK_PAUSE_MS);
  }

  return { sent, closed, rateLimitWaitSeconds, notAttempted };
}

/** Invitación inmediata a un usuario concreto (opción `usuario` del comando). */
async function inviteSingleUser(
  interaction: ChatInputCommandInteraction,
  guild: Guild,
  context: BotContext,
  user: User,
): Promise<void> {
  // Caché primero; fetch puntual (un solo userId) solo si no está cacheado.
  const member =
    guild.members.cache.get(user.id) ??
    (await guild.members.fetch(user.id).catch(() => null));
  if (!member) {
    await interaction.editReply({ content: '⚠️ Ese usuario no está en el servidor.' });
    return;
  }
  if (member.user.bot) {
    await interaction.editReply({ content: '⚠️ No se pueden enviar invitaciones a bots.' });
    return;
  }

  const linkedDiscordIds = await fetchLinkedIdSet(context);
  if (linkedDiscordIds.has(member.id.trim())) {
    await interaction.editReply({
      content: `ℹ️ **${escapeMarkdown(member.displayName)}** ya tiene su cuenta de Riot vinculada.`,
    });
    return;
  }

  const ok = await sendPersonalInviteDM(member);
  if (ok) {
    await interaction.editReply({
      content: `✅ Invitación enviada por DM a **${escapeMarkdown(member.displayName)}**. Puede responder al DM con su Riot ID (\`Nombre#TAG\`) o usar los botones **LoL / VALORANT / Ambos** del DM (misma plantilla que la bienvenida).`,
    });
  } else {
    await interaction.editReply({
      content: `⚠️ No pude enviar el DM a **${escapeMarkdown(member.displayName)}**: tiene los DMs cerrados o Discord rechazó el envío.`,
    });
  }
}

interface UnlinkedSnapshot {
  humans: MemberCollection;
  unlinked: MemberCollection;
  /** Total de miembros del guild (incluye bots), según Discord. */
  memberCount: number;
  /** Miembros efectivamente disponibles (caché, o fetch completo controlado si la caché estaba incompleta). */
  cacheSize: number;
  /** Tamaño real de `guild.members.cache` en el momento del análisis. */
  guildCacheSize: number;
  /** true si la lista analizada cubre a todos los miembros del guild. */
  cacheComplete: boolean;
  linkedCount: number;
}

/**
 * IDs de Discord VINCULADOS (visión multi-juego), normalizados
 * (`String(id).trim()`) para el cruce. Cuentan como vinculados tanto los
 * miembros con cuenta de LoL (`puuid`/`game_name`) como los que tienen
 * cuenta de VALORANT (`valorant_riot_id` / `valorant_enabled = TRUE`): las
 * filas solo-VALORANT NO se listan como «sin vincular» ni reciben DMs de
 * recordatorio (ver `BotDatabase.listLinkedDiscordIds`).
 */
async function fetchLinkedIdSet(context: BotContext): Promise<Set<string>> {
  const linkedIds = await context.database.listLinkedDiscordIds();
  return new Set(linkedIds.map((id) => String(id).trim()));
}

/**
 * Fuente principal: la caché local de miembros. Si la caché está incompleta
 * (p. ej. `cacheSize` 2/35 tras un reinicio de Render), se hace UN fetch
 * controlado vía `fetchGuildMembersOnce`, que reutiliza la promesa en vuelo
 * (`membersFetchPromise`, lock por guild) para que llamadas concurrentes no
 * envíen `guild.members.fetch()` dos veces y disparen el rate limit del
 * gateway (opcode 8). Si el fetch falla o hace timeout, se analiza solo la
 * caché local y se informa de que el resultado es parcial.
 *
 * Lanza si la consulta a PostgreSQL/Neon falla: el llamador debe responder con
 * un error, nunca con el falso «todos vinculados» sobre una lista incompleta.
 */
async function fetchUnlinked(
  guild: Guild,
  context: BotContext,
): Promise<UnlinkedSnapshot> {
  const memberCount = guild.memberCount;
  let members: MemberCollection = guild.members.cache;

  // Caché incompleta (tras un reinicio el guild puede tener p. ej. 2/35):
  // un único fetch controlado, deduplicado por guild con la promesa en vuelo.
  if (members.size < memberCount) {
    const fetched = await fetchGuildMembersOnce(guild);
    if (fetched) {
      members = fetched;
    } else {
      logger.warn('Fetch masivo de miembros no disponible; se analiza solo la caché local', {
        guildId: guild.id,
        memberCount,
        cacheSize: guild.members.cache.size,
      });
    }
  }
  const guildCacheSize = guild.members.cache.size;
  const cacheComplete = members.size >= memberCount;

  const humans = members.filter((member) => !member.user.bot);
  // Vista MULTI-JUEGO: vinculados de LoL y/o VALORANT (las filas solo-VALORANT
  // cuentan como vinculadas y se excluyen del listado de pendientes).
  const linkedIds = await context.database.listLinkedDiscordIds();
  const linkedDiscordIds = new Set(linkedIds.map((id) => String(id).trim()));
  const unlinked = humans.filter((member) => !linkedDiscordIds.has(member.id.trim()));

  // Si la lista analizada no cubre al guild entero, el conteo de pendientes es
  // acotado: registrar los números reales antes de decidir cualquier respuesta.
  if (guildCacheSize < memberCount) {
    logger.warn('Caché de miembros incompleta en /sin-vincular; el resultado puede ser parcial', {
      guildId: guild.id,
      memberCount,
      cacheSize: guildCacheSize,
      analyzedSize: members.size,
      linkedCount: linkedIds.length,
      pendingCount: unlinked.size,
    });
  }

  return {
    humans,
    unlinked,
    memberCount,
    cacheSize: members.size,
    guildCacheSize,
    cacheComplete,
    linkedCount: linkedIds.length,
  };
}

/**
 * Resuelve un miembro desde la caché local; si no está, hace un fetch puntual de
 * ese único userId (nunca un fetch masivo). Devuelve null si no existe o falla.
 */
async function resolveMember(guild: Guild, userId: string): Promise<GuildMember | null> {
  const cached = guild.members.cache.get(userId);
  if (cached) return cached;
  try {
    return await guild.members.fetch(userId);
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** agrupa líneas en trozos que caben en maxChars dentro de la descripción de un embed */
function chunkLines(lines: readonly string[], maxChars: number): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    if (current.length > 0 && current.length + line.length + 1 > maxChars) {
      chunks.push(current);
      current = '';
    }
    current += current.length > 0 ? `\n${line}` : line;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

export const command: SlashCommand = { data, execute };
