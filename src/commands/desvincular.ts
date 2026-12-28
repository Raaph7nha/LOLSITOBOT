import {
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { logger } from '../utils/logger.js';
import { escapeMarkdown } from '../utils/text.js';

export const data = new SlashCommandBuilder()
  .setName('desvincular')
  .setDescription('Elimina el vínculo entre tu cuenta de Riot y tu usuario de Discord')
  .addStringOption((option) =>
    option
      .setName('juego')
      .setDescription('Qué quieres desvincular (por defecto: todo)')
      .setRequired(false)
      .addChoices(
        { name: 'todo — Desvincular LoL y VALORANT', value: 'todo' },
        { name: 'valorant — Quitar solo la cuenta secundaria de VALORANT', value: 'valorant' },
      ),
  )
  .addUserOption((option) =>
    option
      .setName('usuario')
      .setDescription('Miembro a desvincular (requiere Administración o Gestionar servidor)')
      .setRequired(false),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const usuarioObjetivo = interaction.options.getUser('usuario');
  const juego = interaction.options.getString('juego') ?? 'todo';
  const permisos = interaction.memberPermissions;
  const esAdmin = permisos?.has(PermissionFlagsBits.Administrator) ?? false;
  const puedeGestionarServidor = permisos?.has(PermissionFlagsBits.ManageGuild) ?? false;
  const puedeGestionarOtros = esAdmin || puedeGestionarServidor;

  // A otro miembro solo se le puede quitar el vínculo a quien tiene permisos de gestión.
  if (usuarioObjetivo && usuarioObjetivo.id !== interaction.user.id && !puedeGestionarOtros) {
    await interaction.editReply({
      content:
        'Solo puedes desvincular tu propia cuenta. Para desvincular a otro miembro se requiere el permiso *Administración* o *Gestionar servidor*.',
    });
    return;
  }

  const idDiscordObjetivo = usuarioObjetivo?.id ?? interaction.user.id;
  const esOtro = usuarioObjetivo !== null && usuarioObjetivo.id !== interaction.user.id;

  // `juego: valorant`: quita SOLO la cuenta de VALORANT. La cuenta principal de
  // LoL, su historial, sus rangos y el rol de verificado quedan intactos (si el
  // miembro estaba vinculado solo a VALORANT, la fila se elimina entera).
  if (juego === 'valorant') {
    const actual = await context.accounts.findLinkedAccount(idDiscordObjetivo);
    if (!actual) {
      await interaction.editReply({
        content: usuarioObjetivo
          ? `<@${usuarioObjetivo.id}> no tiene ninguna cuenta de Riot vinculada.`
          : 'No tienes ninguna cuenta de Riot vinculada. Usa `/vincular Nombre#TAG` para vincular una.',
      });
      return;
    }
    if (!actual.valorantRiotId) {
      await interaction.editReply({
        content: usuarioObjetivo
          ? `<@${usuarioObjetivo.id}> no tiene cuenta de VALORANT vinculada.`
          : 'No tienes cuenta de VALORANT vinculada. Usa `/vincular Nombre#TAG` con la opción `juego: valorant` para guardar una.',
      });
      return;
    }

    const tieneLol =
      actual.puuid !== null && actual.gameName !== null && actual.tagLine !== null;
    const primaryNote = tieneLol
      ? ` ${
          esOtro
            ? `Su cuenta principal de LoL **${escapeMarkdown(`${actual.gameName}#${actual.tagLine}`)}** sigue vinculada.`
            : `Tu cuenta principal de LoL **${escapeMarkdown(`${actual.gameName}#${actual.tagLine}`)}** sigue vinculada.`
        }`
      : '';
    const secondary = escapeMarkdown(actual.valorantRiotId);
    await context.accounts.unlinkValorantSecondary(idDiscordObjetivo);

    await interaction.editReply({
      content: esOtro
        ? `✅ Se quitó la cuenta de VALORANT **${secondary}** de <@${idDiscordObjetivo}>.${primaryNote}`
        : `✅ Se quitó tu cuenta de VALORANT **${secondary}**.${primaryNote}`,
    });
    return;
  }

  // `juego: todo` (valor por defecto): desvinculación completa (comportamiento
  // histórico; también elimina filas solo-VALORANT). Se captura el estado
  // previo para mostrar ambas cuentas cuando el miembro tenía una cuenta de
  // VALORANT distinta de la principal.
  const previo = await context.accounts.findLinkedAccount(idDiscordObjetivo);
  const desvinculado = await context.accounts.unlinkAccount(idDiscordObjetivo);

  if (!desvinculado) {
    await interaction.editReply({
      content: usuarioObjetivo
        ? `<@${usuarioObjetivo.id}> no tiene ninguna cuenta de Riot vinculada.`
        : 'No tienes ninguna cuenta de Riot vinculada. Usa `/vincular Nombre#TAG` para vincular una.',
    });
    return;
  }

  // Retira el rol de verificado (si está configurado y el miembro sigue en el guild).
  const roleId = context.config.verifiedRoleId;
  if (roleId && interaction.guild) {
    try {
      const miembro = await interaction.guild.members.fetch(idDiscordObjetivo);
      if (miembro.roles.cache.has(roleId)) {
        await miembro.roles.remove(roleId, 'Cuenta de Riot desvinculada vía /desvincular');
      }
    } catch (error) {
      // El miembro puede no estar en el guild o faltar jerarquía; no es fatal.
      logger.warn('No se pudo remover el rol de verificado al desvincular', {
        targetDiscordId: idDiscordObjetivo,
        roleId,
        error,
      });
    }
  }

  // Nombre desvinculado: cuenta de LoL cuando existe; si la fila era solo de
  // VALORANT (campos de LoL NULL), el Riot ID de VALORANT.
  const tieneLol =
    desvinculado.gameName !== null && desvinculado.tagLine !== null;
  const riotId =
    desvinculado.gameName !== null && desvinculado.tagLine !== null
      ? `${escapeMarkdown(desvinculado.gameName)}#${escapeMarkdown(desvinculado.tagLine)}`
      : escapeMarkdown(desvinculado.valorantRiotId ?? 'cuenta');
  const primaryRiotId =
    desvinculado.gameName !== null && desvinculado.tagLine !== null
      ? `${desvinculado.gameName}#${desvinculado.tagLine}`
      : null;
  const secondaryRemoved =
    primaryRiotId !== null &&
    previo?.valorantRiotId &&
    previo.valorantRiotId.trim().toLowerCase() !== primaryRiotId.trim().toLowerCase()
      ? `\n🎯 También se quitó la cuenta de VALORANT **${escapeMarkdown(previo.valorantRiotId)}**.`
      : '';
  await interaction.editReply({
    content: esOtro
      ? `✅ Se desvinculó la cuenta **${riotId}** de <@${idDiscordObjetivo}>.${secondaryRemoved}`
      : `✅ Se desvinculó tu cuenta **${riotId}**. Puedes vincular otra con \`/vincular\` cuando quieras.${secondaryRemoved}`,
  });
}

export const command: SlashCommand = { data, execute };
