import { SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { buildGameProfileEmbed } from '../embeds/perfilEmbed.js';
import type { BotContext, SlashCommand } from '../types/bot.js';

export const data = new SlashCommandBuilder()
  .setName('perfil')
  .setDescription('Muestra tu perfil de LOLSITO: rangos, campeones y agentes de LoL y VALORANT')
  .addUserOption((option) =>
    option.setName('usuario').setDescription('Amigo a consultar; por defecto, tú').setRequired(false),
  );

/**
 * `/perfil`: carta de perfil MULTI-JUEGO que se adapta a los juegos vinculados
 * del miembro (LoL y/o VALORANT, de forma independiente — ver
 * `ProfileService.getGameProfile` y `buildGameProfileEmbed`).
 *
 * - Opción `usuario` opcional: por defecto el autor de la interacción.
 * - Sin ninguna cuenta vinculada: mensaje claro invitando a usar `/vincular`.
 * - El embed se publica SIEMPRE con `allowedMentions: { parse: [] }`: sin
 *   @everyone/@here ni pings (las Riot IDs viajan escapadas y el usuario se
 *   muestra por su nombre, nunca con mención cruda).
 */
export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply();

  const objetivo = interaction.options.getUser('usuario') ?? interaction.user;

  // Vista de BD COMPLETA (incluye filas solo-VALORANT con los campos de LoL a
  // NULL): `/perfil` debe funcionar para miembros vinculados a cualquier
  // juego, no solo a LoL.
  const cuenta = await context.accounts.findLinkedAccount(objetivo.id);
  const tieneLol =
    cuenta !== null && cuenta.puuid !== null && cuenta.gameName !== null && cuenta.tagLine !== null;
  // Cuenta LoL Secundaria (slot independiente): también cuenta como vínculo.
  const tieneLolSecundaria =
    cuenta !== null && cuenta.lolSecondaryPuuid !== null;
  // VALORANT vinculado = opt-in del poller (`valorant_enabled`, marcado por
  // `/vincular` con `juego: valorant` o `juego: ambos`) o cuenta propia.
  const tieneValorant =
    cuenta !== null && (cuenta.valorantEnabled === true || cuenta.valorantRiotId !== null);

  if (!cuenta || (!tieneLol && !tieneLolSecundaria && !tieneValorant)) {
    const nombre = objetivo.globalName ?? objetivo.username;
    await interaction.editReply({
      content: [
        `🔗 **${nombre}** no tiene ninguna cuenta de Riot vinculada.`,
        '',
        'Usa `/vincular Nombre#TAG` para conectar tu cuenta: con la opción `juego` puedes elegir **LoL (Principal)**, **LoL (Secundaria)**, **VALORANT** o **Ambos (LoL Principal + VALORANT)**.',
        'También puedes responder al bot por DM con tu Riot ID (formato `Nombre#TAG`).',
      ].join('\n'),
      allowedMentions: { parse: [] },
    });
    return;
  }

  const perfil = await context.profiles.getGameProfile(cuenta);
  const embed = await buildGameProfileEmbed(perfil, objetivo, context.ddragon);
  await interaction.editReply({
    embeds: [embed],
    allowedMentions: { parse: [] },
  });
}

export const command: SlashCommand = { data, execute };
