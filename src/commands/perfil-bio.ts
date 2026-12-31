import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { logger } from '../utils/logger.js';
import { BIO_PERFIL_MAX_CHARS, sanearDescripcionPerfil } from '../utils/text.js';
import type { BotContext, SlashCommand } from '../types/bot.js';

export const data = new SlashCommandBuilder()
  .setName('perfil-bio')
  .setDescription('Gestiona la descripción pública de tu perfil en el portal LIGOLEYEN')
  .addStringOption((option) =>
    option
      .setName('descripcion')
      .setDescription(
        `Nueva descripción de tu perfil (máx. ${BIO_PERFIL_MAX_CHARS} caracteres); omítela para ver la actual`,
      )
      .setRequired(false)
      .setMaxLength(2000),
  );

/**
 * `/perfil-bio`: gestiona la descripción pública del perfil comunitario
 * (sección `/perfiles` del portal web, columna `linked_users.profile_bio`).
 *
 * - Sin opción `descripcion`: muestra la descripción actual.
 * - Con `descripcion`: sanea el texto (`sanearDescripcionPerfil`: sin
 *   menciones, sin URLs, sin Markdown de Discord, máx. 280 caracteres) y lo
 *   guarda. Si el texto queda vacío tras el saneado (solo menciones/links),
 *   NO pisa la descripción anterior y lo explica.
 *
 * Todas las respuestas se publican con `allowedMentions: { parse: [] }`: sin
 * @everyone/@here ni pings accidentales (la Riot ID del propio usuario viaja
 * escapada y nunca se menciona a terceros).
 */
export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply();

  const cuenta = await context.accounts.findLinkedAccount(interaction.user.id);
  if (!cuenta) {
    await interaction.editReply({
      content: [
        '🔗 No tienes ninguna cuenta de Riot vinculada, así que todavía no tienes perfil en el portal.',
        '',
        'Usa `/vincular Nombre#TAG` para conectar tu cuenta y después vuelve con `/perfil-bio` para escribir tu descripción.',
      ].join('\n'),
      allowedMentions: { parse: [] },
    });
    return;
  }

  const crudo = interaction.options.getString('descripcion');

  // Sin opción: muestra la descripción vigente (o invita a crearla).
  if (crudo === null) {
    await interaction.editReply({
      content: cuenta.profileBio
        ? [
            '📝 **Tu descripción actual en el portal LIGOLEYEN:**',
            '',
            cuenta.profileBio,
            '',
            `Para cambiarla usa \`/perfil-bio descripcion:...\` (máx. ${BIO_PERFIL_MAX_CHARS} caracteres).`,
          ].join('\n')
        : [
            '📝 Todavía no tienes descripción en tu perfil del portal LIGOLEYEN.',
            '',
            `Usa \`/perfil-bio descripcion:...\` para escribir una (máx. ${BIO_PERFIL_MAX_CHARS} caracteres; sin menciones ni enlaces).`,
          ].join('\n'),
      allowedMentions: { parse: [] },
    });
    return;
  }

  // Con opción: sanea y guarda. Un texto que queda vacío tras el saneado
  // (p. ej. solo menciones o enlaces) NO pisa la descripción anterior.
  const bio = sanearDescripcionPerfil(crudo);
  if (bio === null) {
    await interaction.editReply({
      content: [
        '⚠️ Tu descripción quedó vacía después de sanearla.',
        '',
        'No se admiten menciones (`@everyone`, `<@id>`…), enlaces ni formatos de Discord. Escribe texto normal (máx. ' +
          `${BIO_PERFIL_MAX_CHARS} caracteres) y tu descripción anterior se mantiene intacta.`,
      ].join('\n'),
      allowedMentions: { parse: [] },
    });
    return;
  }

  await context.database.updateProfileBio(interaction.user.id, bio);
  logger.info('Descripción del perfil comunitario actualizada desde Discord', {
    discordId: interaction.user.id,
    longitud: bio.length,
  });

  await interaction.editReply({
    content: [
      '✅ **Descripción de tu perfil actualizada.**',
      '',
      bio,
      '',
      'Ya se ve en tu perfil público de la sección Perfiles del portal LIGOLEYEN.',
    ].join('\n'),
    allowedMentions: { parse: [] },
  });
}

export const command: SlashCommand = { data, execute };