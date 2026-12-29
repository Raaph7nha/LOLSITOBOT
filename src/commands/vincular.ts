import {
  GuildMember,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type User,
} from 'discord.js';
import { buildLinkEmbed } from '../embeds/linkEmbed.js';
import { sendLinkConfirmationDm } from '../services/linkNotificationService.js';
import { syncUserRolesAsync } from '../services/roleSyncService.js';
import { syncValorantRolesAsync } from '../services/valorant/valorantRoleService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import { ensureVerifiedRole } from '../utils/roles.js';
import { escapeMarkdown } from '../utils/text.js';

export const data = new SlashCommandBuilder()
  .setName('vincular')
  .setDescription('Vincula tu cuenta de Riot con tu usuario de Discord')
  .addStringOption((option) =>
    option
      .setName('riot_id')
      .setDescription('Riot ID en formato Nombre#TAG')
      .setRequired(true)
      .setMaxLength(24),
  )
  .addStringOption((option) =>
    option
      .setName('juego')
      .setDescription('Juego al que pertenece la Riot ID (por defecto: ambos)')
      .setRequired(false)
      .addChoices(
        { name: 'Ambos (LoL y VALORANT)', value: 'ambos' },
        { name: 'Solo LoL', value: 'lol' },
        { name: 'Solo VALORANT', value: 'valorant' },
      ),
  )
  .addUserOption((option) =>
    option
      .setName('usuario')
      .setDescription('Admin: vincula la Riot ID de otro miembro (requiere Administración)')
      .setRequired(false),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const riotId = interaction.options.getString('riot_id', true);
  const targetUser = interaction.options.getUser('usuario');
  const juego = interaction.options.getString('juego') ?? 'ambos';

  // Vinculación administrativa: `usuario` apunta a un miembro distinto del
  // ejecutor. Solo administradores, y jamás sobre bots.
  if (targetUser && targetUser.id !== interaction.user.id) {
    if (!interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) {
      await interaction.reply({
        content:
          '❌ Solo los administradores pueden vincular la cuenta de Riot de otro miembro. Para vincular la tuya, ejecuta `/vincular` sin la opción `usuario`.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (targetUser.bot) {
      await interaction.reply({
        content: '❌ No se pueden vincular cuentas de Riot a bots.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await linkForAnotherMember(interaction, context, riotId, targetUser, juego);
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // `juego: valorant`: cuenta de VALORANT independiente (no toca la cuenta de
  // LoL; no exige tener LoL vinculado).
  if (juego === 'valorant') {
    await linkSecondaryForSelf(interaction, context, riotId);
    return;
  }

  // `juego: ambos` (valor por defecto): la misma cuenta rige para ambos
  // juegos → se limpia cualquier cuenta de VALORANT previa distinta.
  // `juego: lol`: solo LoL → conserva una cuenta de VALORANT vinculada aparte.
  const result = await context.accounts.linkAccount(
    interaction.user.id,
    riotId,
    interaction.user.id,
    { clearValorantSecondary: juego === 'ambos' },
  );
  const embed = await buildLinkEmbed(result, context.ddragon);

  // Roles automáticos de rango/main tras vincular (fire-and-forget, no bloquea).
  syncUserRolesAsync(context, interaction.user.id, 'vinculación vía /vincular');

  // Roles automáticos de VALORANT (rango + agente más jugado) cuando la Riot
  // ID rige también para VALORANT (`juego: ambos`). Fire-and-forget con
  // force: la vinculación JAMÁS falla porque HenrikDev responda lento o 429.
  if (juego === 'ambos') {
    syncValorantRolesAsync(context, interaction.user.id, '/vincular juego: ambos');
  }

  let roleNote = '';
  const member = interaction.member;
  const roleId = context.config.verifiedRoleId;
  if (roleId && member instanceof GuildMember) {
    const assigned = await ensureVerifiedRole(
      member,
      roleId,
      'Cuenta de Riot vinculada vía /vincular',
    );
    if (!assigned) {
      roleNote =
        '⚠️ Tu cuenta quedó vinculada, pero no pude asignarte el rol de verificado. Avisa a un administrador (revisa el permiso "Gestionar roles" y que el rol esté por debajo del rol más alto del bot).';
    }
  }

  // Juego(s) vinculados con esta Riot ID (claro, sin las etiquetas antiguas
  // de cuenta principal/secundaria) + estado cuando el miembro conserva una
  // cuenta de VALORANT distinta (efímero, en español).
  const juegoLine =
    juego === 'ambos'
      ? '🎮🎯 Esta Riot ID quedó vinculada a **LoL y VALORANT** (la misma cuenta rige para ambos juegos).'
      : '🎮 Esta Riot ID quedó vinculada a **League of Legends**.';
  const secondaryNote = buildSecondaryNote(
    `${result.user.gameName}#${result.user.tagLine}`,
    result.user.valorantRiotId,
  );
  const extraLines = [juegoLine, roleNote, secondaryNote].filter(Boolean);
  await interaction.editReply({
    embeds: [embed],
    content: extraLines.length > 0 ? extraLines.join('\n') : undefined,
  });

  // DM de confirmación con carta de perfil (se envía una sola vez; best
  // effort: si tiene los DMs cerrados (50007) queda marcado como notificado).
  void sendLinkConfirmationDm(context, interaction.user.id, interaction.user.id);
}

/**
 * Nota de estado de vinculación cuando la Riot ID de LoL y la de VALORANT
 * difieren; null si no hay cuenta de VALORANT aparte o es la misma Riot ID
 * (compatibilidad total con quien juega un solo Riot ID).
 */
function buildSecondaryNote(lolRiotId: string, valorantRiotId: string | null): string | null {
  if (!valorantRiotId) return null;
  if (valorantRiotId.trim().toLowerCase() === lolRiotId.trim().toLowerCase()) {
    return '🎯 Usas la misma cuenta en LoL y VALORANT: todo sigue funcionando como antes.';
  }
  return [
    '🎯 Estado de vinculación:',
    `🎮 LoL: **${escapeMarkdown(lolRiotId)}**`,
    `🎯 VALORANT: **${escapeMarkdown(valorantRiotId)}**`,
  ].join('\n');
}

/**
 * `/vincular ... juego: valorant` (flujo propio): vincula la cuenta de
 * VALORANT del ejecutor de forma independiente — sin exigir ni sobrescribir su
 * cuenta de LoL (si no tiene LoL vinculado, la fila nace solo con VALORANT).
 * Además marca el OPT-IN ESTRICTO del poller (`linked_users.valorant_enabled =
 * TRUE`): solo las cuentas vinculadas con `juego: valorant` o `juego: ambos`
 * se escanean en HenrikDev (los exclusivos de LoL no generan 404).
 * La respuesta es efímera y muestra ambas cuentas cuando el miembro tiene las
 * dos.
 */
async function linkSecondaryForSelf(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
  riotId: string,
): Promise<void> {
  // Flujo 100% VALORANT: NO se consulta ningún endpoint de LoL (ni
  // `lol/summoner/v4`): una cuenta exclusiva de VALORANT no tiene invocador y
  // devolvería 404. linkValorantSecondary valida formato
  // (InvalidRiotIdError), comprueba existencia vía Account-V1
  // (`riot/account/v1/accounts/by-riot-id/...`, sirve para cualquier juego de
  // Riot; 404 → ValorantAccountNotFoundError con log interno de estado +
  // endpoint) y deduplica por PUUID; el manejador global de errores responde
  // efímeramente con toUserMessage (mensaje amable en español). No exige
  // vínculo LoL previo.
  const account = await context.accounts.linkValorantSecondary(
    interaction.user.id,
    riotId,
    interaction.user.id,
  );
  const valorantId = account.valorantRiotId ?? riotId;
  const tieneLol =
    account.puuid !== null && account.gameName !== null && account.tagLine !== null;

  const lines = [
    tieneLol
      ? `✅ **VALORANT**: **${escapeMarkdown(valorantId)}** quedó vinculada a tu usuario de Discord. Tu cuenta de LoL no se tocó.`
      : `✅ **VALORANT**: **${escapeMarkdown(valorantId)}** quedó vinculada a tu usuario de Discord.`,
  ];
  if (tieneLol) {
    const primary = `${account.gameName}#${account.tagLine}`;
    const sameAccount =
      valorantId.trim().toLowerCase() === primary.trim().toLowerCase();
    lines.push(
      '',
      '🎯 Estado de vinculación:',
      `🎮 LoL: **${escapeMarkdown(primary)}**`,
      `🎯 VALORANT: **${escapeMarkdown(valorantId)}**`,
      '',
      sameAccount
        ? 'Usas la misma cuenta en ambos juegos: el poller de VALORANT te seguirá reportando como antes.'
        : 'El poller de VALORANT usará tu cuenta de VALORANT para los reportes de partidas.',
    );
  } else {
    lines.push(
      '',
      'No tienes una cuenta de LoL vinculada. Si también juegas League of Legends, usa `/vincular` con la opción `juego: Solo LoL`.',
    );
  }
  lines.push(
    '',
    '🎯 El poller de VALORANT ya escanea esta Riot ID para los reportes automáticos de partidas.',
  );
  await interaction.editReply({ content: lines.join('\n') });

  // Roles automáticos de VALORANT (rango + agente más jugado): fire-and-forget
  // con force; si HenrikDev va lento o responde 429, la vinculación ya quedó
  // guardada y el worker periódico reintenta la sincronización de roles.
  syncValorantRolesAsync(context, interaction.user.id, '/vincular juego: valorant');

  logger.info('Cuenta de VALORANT vinculada vía /vincular', {
    discordId: interaction.user.id,
    valorantId,
    tieneLol,
  });
}

/**
 * Flujo administrativo: vincula la Riot ID indicada al miembro objetivo.
 * Reutiliza el flujo completo de validación (`accounts.linkAccount`: Riot ID →
 * PUID vía Account-V1, comprobación de que el PUID no pertenezca a otro
 * usuario de Discord e inserción/actualización en `linked_users` para el
 * `discord_id` objetivo) y le asigna de inmediato el rol de verificado y los
 * roles automáticos de rango/main.
 */
async function linkForAnotherMember(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
  riotId: string,
  targetUser: User,
  juego: string,
): Promise<void> {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({
      content: 'La vinculación a otro miembro solo puede hacerse dentro de un servidor.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  // El objetivo debe ser miembro del servidor: caché primero y, si no está,
  // un fetch puntual de ese único userId (nunca un fetch masivo).
  const targetMember =
    guild.members.cache.get(targetUser.id) ??
    (await guild.members.fetch(targetUser.id).catch(() => null));
  if (!targetMember) {
    await interaction.reply({
      content: `❌ <@${targetUser.id}> no está en el servidor; no se le puede vincular una cuenta de Riot.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  // Admin + `juego: valorant`: cuenta de VALORANT del objetivo, independiente
  // (no exige ni toca su cuenta de LoL; puede no tener LoL vinculado). Al
  // igual que el flujo propio, NO consulta ningún endpoint de LoL
  // (`lol/summoner/v4`): la validación es solo Account-V1 + deduplicación.
  if (juego === 'valorant') {
    const account = await context.accounts.linkValorantSecondary(
      targetUser.id,
      riotId,
      interaction.user.id,
    );
    const valorantId = account.valorantRiotId ?? riotId;
    const tieneLol =
      account.puuid !== null && account.gameName !== null && account.tagLine !== null;
    await interaction.editReply({
      content: [
        `🔧 Vinculación administrativa: **VALORANT** **${escapeMarkdown(valorantId)}** quedó vinculada a <@${targetUser.id}>.`,
        tieneLol
          ? `🎮 LoL: **${escapeMarkdown(`${account.gameName}#${account.tagLine}`)}**`
          : '🎯 El miembro no tiene una cuenta de LoL vinculada.',
        valorantId.trim().toLowerCase() ===
          (tieneLol ? `${account.gameName}#${account.tagLine}` : '').trim().toLowerCase()
          ? '🎯 Usa la misma cuenta en LoL y VALORANT.'
          : '🎯 El poller de VALORANT usará la cuenta de VALORANT para los reportes.',
        '🎯 El poller de VALORANT ya escanea esta Riot ID.',
      ]
        .filter(Boolean)
        .join('\n'),
    });
    // Roles automáticos de VALORANT del miembro objetivo (fire-and-forget).
    syncValorantRolesAsync(context, targetUser.id, '/vincular administrativo juego: valorant');
    logger.info('Cuenta de VALORANT vinculada por un administrador', {
      adminId: interaction.user.id,
      targetUserId: targetUser.id,
      valorantId,
      tieneLol,
    });
    return;
  }

  // Valida con Riot y guarda el vínculo para el discord_id objetivo. Si el
  // PUID ya pertenece a otro miembro, `linkAccount` lanza
  // `AccountAlreadyLinkedError` con el dueño actual y el manejador global lo
  // responde con el mensaje (incluye la mención al usuario que lo tiene).
  // `juego: ambos` limpia la cuenta de VALORANT previa del objetivo; `juego:
  // lol` conserva una cuenta de VALORANT vinculada aparte.
  const result = await context.accounts.linkAccount(
    targetUser.id,
    riotId,
    interaction.user.id,
    { clearValorantSecondary: juego === 'ambos' },
  );

  // Roles automáticos de rango/main del objetivo (fire-and-forget, no bloquea).
  syncUserRolesAsync(context, targetUser.id, 'vinculación administrativa vía /vincular');

  let roleNote = '';
  const roleId = context.config.verifiedRoleId;
  if (roleId) {
    const assigned = await ensureVerifiedRole(
      targetMember,
      roleId,
      'Cuenta de Riot vinculada por un administrador vía /vincular',
    );
    if (!assigned) {
      roleNote = `⚠️ La cuenta quedó vinculada, pero no pude asignar el rol de verificado a <@${targetUser.id}> (revisa el permiso "Gestionar roles" y que el rol esté por debajo del rol más alto del bot).`;
    }
  }

  const embed = await buildLinkEmbed(result, context.ddragon);
  const riotIdText = `${escapeMarkdown(result.user.gameName)}#${escapeMarkdown(result.user.tagLine)}`;
  const alcance =
    juego === 'ambos'
      ? 'para **LoL y VALORANT** (la misma cuenta rige para ambos juegos)'
      : 'a **League of Legends**';
  const secondaryNote = buildSecondaryNote(
    `${result.user.gameName}#${result.user.tagLine}`,
    result.user.valorantRiotId,
  );
  await interaction.editReply({
    embeds: [embed],
    content: [
      `🔧 Vinculación administrativa: **${riotIdText}** quedó vinculada a <@${targetUser.id}> ${alcance}.`,
      roleNote,
      secondaryNote,
    ]
      .filter(Boolean)
      .join('\n'),
  });

  logger.info('Vinculación administrativa completada', {
    adminId: interaction.user.id,
    targetUserId: targetUser.id,
    riotId: `${result.user.gameName}#${result.user.tagLine}`,
  });

  // DM de confirmación con carta de perfil y atribución al administrador
  // (se envía una sola vez; best effort: los fallos quedan en WARN).
  void sendLinkConfirmationDm(context, targetUser.id, interaction.user.id);

  // Roles automáticos de VALORANT cuando la Riot ID rige también para este
  // juego (fire-and-forget; la vinculación nunca depende de HenrikDev).
  if (juego === 'ambos') {
    syncValorantRolesAsync(context, targetUser.id, '/vincular administrativo juego: ambos');
  }
}

export const command: SlashCommand = { data, execute };
