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

  // `juego: valorant`: quita SOLO la cuenta secundaria de VALORANT. La
  // cuenta principal de LoL, su historial, sus rangos y el rol de verificado
  // quedan intactos.
  if (juego === 'valorant') {
    const actual = await context.accounts.findLinkedUser(idDiscordObjetivo);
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
          ? `<@${usuarioObjetivo.id}> no tiene cuenta secundaria de VALORANT vinculada.`
          : 'No tienes cuenta secundaria de VALORANT vinculada. Usa `/vincular Nombre#TAG` con la opción `juego: valorant` para guardar una.',
      });
      return;
    }

    const primary = `${escapeMarkdown(actual.gameName)}#${escapeMarkdown(actual.tagLine)}`;
    const secondary = escapeMarkdown(actual.valorantRiotId);
    await context.accounts.unlinkValorantSecondary(idDiscordObjetivo);

    await interaction.editReply({
      content: esOtro
        ? `✅ Se quitó la cuenta secundaria de VALORANT **${secondary}** de <@${idDiscordObjetivo}>. Su cuenta principal de LoL **${primary}** sigue vinculada.`
        : `✅ Se quitó tu cuenta secundaria de VALORANT **${secondary}**. Tu cuenta principal de LoL **${primary}** sigue vinculada.`,
    });
    return;
  }

  // `juego: todo` (valor por defecto): desvinculación completa (comportamiento
  // histórico). Se captura el estado previo para mostrar ambas cuentas cuando
  // el miembro tenía una secundaria de VALORANT distinta de la principal.
  const previo = await context.accounts.findLinkedUser(idDiscordObjetivo);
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

  const riotId = `${escapeMarkdown(desvinculado.gameName)}#${escapeMarkdown(desvinculado.tagLine)}`;
  const primaryRiotId = `${desvinculado.gameName}#${desvinculado.tagLine}`;
  const secondaryRemoved =
    previo?.valorantRiotId &&
    previo.valorantRiotId.trim().toLowerCase() !== primaryRiotId.trim().toLowerCase()
      ? `\n🎯 También se quitó la cuenta secundaria de VALORANT **${escapeMarkdown(previo.valorantRiotId)}**.`
      : '';
  await interaction.editReply({
    content: esOtro
      ? `✅ Se desvinculó la cuenta **${riotId}** de <@${idDiscordObjetivo}>.${secondaryRemoved}`
      : `✅ Se desvinculó tu cuenta **${riotId}**. Puedes vincular otra con \`/vincular\` cuando quieras.${secondaryRemoved}`,
  });
}

export const command: SlashCommand = { data, execute };
