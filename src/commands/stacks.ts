import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS, formatCapacity, isUnlimitedSlots } from '../config/constants.js';
import { listActiveStacks, type ActiveStack } from '../services/stackService.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import { truncate } from '../utils/format.js';

/** Máximo de botones «pedir unirme» en un solo mensaje de /stacks. */
const MAX_JOIN_BUTTONS = 25;

/**
 * `/stacks`: muestra los grupos activos del servidor —salas de voz de la
 * categoría de LoL con ≥ 2 humanos y partidas donde ≥ 2 miembros vinculados
 * coinciden (detectadas por el worker de scouting)— y permite pedir cupo con
 * un botón 🙋 que el líder (o un miembro) aprueba con ✅/❌.
 */
export const data = new SlashCommandBuilder()
  .setName('stacks')
  .setDescription('Muestra los grupos activos (voz o en partida) y permite pedir unirse');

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

  // Respuesta PÚBLICA en el canal: el panel de stacks (embed + botones 🙋) es
  // visible para todos. Lo efímero queda solo para el feedback de los botones
  // (solicitud enviada, cooldown, etc. — en stackService).
  await interaction.deferReply();

  const stacks = await listActiveStacks(context, guild);
  if (stacks.length === 0) {
    await interaction.editReply({
      content:
        'No hay stacks activos ahora mismo (2+ jugadores en una sala de voz de LoL o en la misma partida). Vuelve a intentarlo cuando el servidor esté más activo. 🎮',
    });
    return;
  }

  const embed = new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle(`👥 Stacks activos (${stacks.length})`)
    .setDescription(stacks.map(formatStackLines).join('\n\n'))
    .setFooter({
      text: '🙋 Pide cupo con un botón · al aprobar, entras al instante al canal de voz',
    })
    .setTimestamp(new Date());

  await interaction.editReply({
    embeds: [embed],
    components: buildJoinRows(stacks),
  });
}

/** Tarjeta de texto de un stack: nombre, estado, integrantes y cupos. */
function formatStackLines(stack: ActiveStack): string {
  const memberList = stack.members.map((member) => `<@${member.discordId}>`).join(' ');
  const status =
    stack.status === 'in_game'
      ? `🎮 En partida · ${stack.gameMode ?? 'modo desconocido'}${
          stack.gameMinutes !== null ? ` · ${stack.gameMinutes} min` : ''
        }`
      : '🔊 En lobby';
  const slots =
    isUnlimitedSlots(stack.maxSlots)
      ? '∞ ilimitado'
      : stack.openSlots > 0
        ? `${stack.openSlots} de ${stack.maxSlots} libres (${stack.currentCount}/${stack.maxSlots})`
        : 'Completo';
  const voice = stack.voiceChannelId
    ? stack.locked
      ? ` · 🔒 <#${stack.voiceChannelId}> (requiere solicitud)`
      : ` · 🔊 <#${stack.voiceChannelId}>`
    : stack.status === 'in_game'
      ? ' · 🎧 Sin voz (jugando en LoL)'
      : '';
  return [
    `**${stack.name}**${voice}`,
    `└ Estado: ${status}`,
    `└ Integrantes (${stack.currentCount}/${formatCapacity(stack.maxSlots)}): ${memberList}`,
    `└ Cupos: ${slots}`,
  ].join('\n');
}

/** Botones 🙋 «Pedir unirme» (5 por fila, máximo MAX_JOIN_BUTTONS). */
function buildJoinRows(stacks: readonly ActiveStack[]): ActionRowBuilder<ButtonBuilder>[] {
  const joinable = stacks.filter((stack) => stack.openSlots > 0).slice(0, MAX_JOIN_BUTTONS);
  const rows: ActionRowBuilder<ButtonBuilder>[] = [];
  for (let i = 0; i < joinable.length; i += 5) {
    const row = new ActionRowBuilder<ButtonBuilder>();
    for (const stack of joinable.slice(i, i + 5)) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`stacks_join:${stack.id}`)
          .setLabel(truncate(`Pedir unirme (${stack.name})`, 75))
          .setEmoji('🙋')
          .setStyle(ButtonStyle.Primary),
      );
    }
    rows.push(row);
  }
  return rows;
}

export const command: SlashCommand = { data, execute };
