import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { CHAT_LIGOLEYEN_CHANNEL_ID } from '../config/constants.js';
import {
  PARTY_LOBBY_MODES,
  createPartyLobby,
} from '../services/partyLobbyService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { PartyLobbyMode, PartySlotKey } from '../types/app.js';
import { truncate } from '../utils/format.js';

/**
 * `/buscar-equipo`: crea una sala interactiva de búsqueda de equipo publicada
 * directamente en el chat principal `#chat-ligoleyen`
 * (`1557880018032402503`), con cupos por rol (botones persistentes en Neon),
 * «llamar faltantes» con cooldown de 10 min y, al llenarse la sala, póster
 * épico generado con IA (Gemini + Cloudflare Workers AI + Cloudinary).
 *
 * El creador queda inscrito automáticamente en el rol elegido; la respuesta
 * efímera incluye el enlace directo al mensaje publicado.
 */

/** Opciones `rol` del comando (la etiqueta legible coincide con la UI). */
const ROLE_CHOICES: ReadonlyArray<{ name: string; value: PartySlotKey }> = [
  { name: 'Top', value: 'top' },
  { name: 'Jg', value: 'jg' },
  { name: 'Mid', value: 'mid' },
  { name: 'Adc', value: 'adc' },
  { name: 'Supp', value: 'supp' },
  { name: 'Fill', value: 'fill' },
];

/** Longitud máxima de la opción `nota` (además la aplica Discord vía max_length). */
const NOTE_MAX_LENGTH = 100;

export const data = new SlashCommandBuilder()
  .setName('buscar-equipo')
  .setDescription('Crea una sala interactiva para buscar equipo en #chat-ligoleyen')
  .addStringOption((option) => {
    option
      .setName('modo')
      .setDescription('Modalidad a la que jugarán')
      .setRequired(true);
    for (const modo of PARTY_LOBBY_MODES) {
      option.addChoices({ name: modo.label, value: modo.label });
    }
    return option;
  })
  .addStringOption((option) => {
    option
      .setName('rol')
      .setDescription('Rol que ocuparás en la sala')
      .setRequired(true);
    for (const rol of ROLE_CHOICES) {
      option.addChoices({ name: rol.name, value: rol.value });
    }
    return option;
  })
  .addStringOption((option) =>
    option
      .setName('nota')
      .setDescription('Nota opcional (máx. 100 caracteres), ej. "Subiendo a Platino"')
      .setRequired(false)
      .setMaxLength(NOTE_MAX_LENGTH),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const modo = interaction.options.getString('modo', true) as PartyLobbyMode;
  const rol = interaction.options.getString('rol', true) as PartySlotKey;
  const notaCruda = interaction.options.getString('nota');
  // Defensa adicional además del `max_length` de la opción: recorte local.
  const nota = notaCruda?.trim() ? truncate(notaCruda.trim(), NOTE_MAX_LENGTH) : null;

  const resultado = await createPartyLobby(context, interaction, { mode: modo, role: rol, note: nota });
  if (!resultado.ok) {
    await interaction.editReply({ content: resultado.message });
    return;
  }

  const lineas = [
    `✅ Sala creada en <#${CHAT_LIGOLEYEN_CHANNEL_ID}>: [abrir mensaje](${resultado.messageLink})`,
    `🎮 Modo **${resultado.mode}** · tu rol: **${resultado.roleLabel}**`,
  ];

  // Aviso de vinculación si el creador no tiene cuenta de Riot ligada.
  const vinculado = await context.database
    .getLinkedUserByDiscordId(interaction.user.id)
    .catch(() => null);
  if (!vinculado) {
    lineas.push(
      '💡 No tienes cuenta de Riot vinculada: usa `/vincular Nombre#TAG` para mostrar tu Riot ID y elo en la sala.',
    );
  }

  await interaction.editReply({ content: lineas.join('\n') });
}

export const command: SlashCommand = { data, execute };
