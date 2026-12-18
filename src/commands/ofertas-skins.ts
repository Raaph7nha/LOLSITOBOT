import {
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { BotContext, SlashCommand } from '../types/bot.js';
import type { SkinDeal } from '../types/app.js';
import { formatBogotaDateTime, parseBogotaDateTime } from '../utils/time.js';
import { escapeMarkdown } from '../utils/text.js';

/**
 * `/ofertas-skins`: rotaciones y descuentos de skins. La API de Riot no expone
 * un endpoint oficial de "Your Shop", así que las ofertas las registra un admin
 * a mano (subcomando `agregar`) y se publican en el hub de eventos.
 */
export const data = new SlashCommandBuilder()
  .setName('ofertas-skins')
  .setDescription('Ofertas y descuentos de skins del servidor (registro manual, sin endpoint oficial)')
  .addSubcommand((sub) =>
    sub.setName('ver').setDescription('Lista las ofertas de skins vigentes'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('agregar')
      .setDescription('(Admin) Agrega una oferta de skin')
      .addStringOption((option) =>
        option.setName('campeon').setDescription('Nombre del campeón').setRequired(true).setMaxLength(60),
      )
      .addStringOption((option) =>
        option.setName('skin').setDescription('Nombre de la skin').setRequired(true).setMaxLength(80),
      )
      .addIntegerOption((option) =>
        option
          .setName('descuento')
          .setDescription('Porcentaje de descuento (1-100)')
          .setRequired(true)
          .setMinValue(1)
          .setMaxValue(100),
      )
      .addStringOption((option) =>
        option.setName('precio_original').setDescription('Precio original (texto libre, p. ej. "990 RP")').setMaxLength(30),
      )
      .addStringOption((option) =>
        option.setName('precio_descuento').setDescription('Precio con descuento (texto libre)').setMaxLength(30),
      )
      .addStringOption((option) =>
        option
          .setName('expira')
          .setDescription('Fecha de expiración AAAA-MM-DD (hora Colombia; vacío = sin expirar)')
          .setMaxLength(10),
      ),
  )
  .addSubcommand((sub) =>
    sub
      .setName('limpiar')
      .setDescription('(Admin) Elimina ofertas expiradas (o todas si indicas `todo`)')
      .addBooleanOption((option) =>
        option.setName('todo').setDescription('Elimina TAMBIÉN las ofertas vigentes (false por defecto)'),
      ),
  );

export async function execute(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const sub = interaction.options.getSubcommand();

  if (sub === 'ver') {
    await listDeals(interaction, context);
    return;
  }
  if (sub === 'agregar') {
    if (!isAdmin(interaction)) {
      await interaction.reply({
        content: '⛔ Solo los administradores pueden agregar ofertas.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    await addDeal(interaction, context);
    return;
  }
  if (!isAdmin(interaction)) {
    await interaction.reply({
      content: '⛔ Solo los administradores pueden limpiar ofertas.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await clearDeals(interaction, context);
}

function isAdmin(interaction: ChatInputCommandInteraction): boolean {
  return interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ?? false;
}

async function listDeals(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  const deals = await context.database.listSkinDeals();
  if (deals.length === 0) {
    await interaction.reply({
      content: '🛍️ No hay ofertas de skins vigentes. Un admin puede agregarlas con `/ofertas-skins agregar`.',
    });
    return;
  }

  const lines = deals.map((deal) => {
    const prices =
      deal.originalPrice && deal.discountPrice
        ? `~~${escapeMarkdown(deal.originalPrice)}~~ → **${escapeMarkdown(deal.discountPrice)}**`
        : deal.discountPrice
          ? `**${escapeMarkdown(deal.discountPrice)}**`
          : deal.originalPrice
            ? escapeMarkdown(deal.originalPrice)
            : '_precio n/d_';
    const expiry = deal.expiresAt
      ? ` · expira ${formatBogotaDateTime(Date.parse(deal.expiresAt))}`
      : '';
    return `• **${escapeMarkdown(deal.championName)}** — ${escapeMarkdown(deal.skinName)} · **-${deal.discountPct}%** · ${prices}${expiry}`;
  });

  const embed = new EmbedBuilder()
    .setColor(COLORS.gold)
    .setTitle('🛍️ Ofertas de skins vigentes')
    .setDescription(lines.join('\n'))
    .setFooter({ text: 'Registro manual del admin · la API de Riot no expone Your Shop' })
    .setTimestamp(new Date());

  await interaction.reply({ embeds: [embed] });
}

async function addDeal(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const championName = interaction.options.getString('campeon', true).trim();
  const skinName = interaction.options.getString('skin', true).trim();
  const discountPct = interaction.options.getInteger('descuento', true);
  const originalPrice = interaction.options.getString('precio_original')?.trim() || null;
  const discountPrice = interaction.options.getString('precio_descuento')?.trim() || null;
  const expiraRaw = interaction.options.getString('expira')?.trim();

  let expiresAt: string | null = null;
  if (expiraRaw) {
    const expiraMs = parseBogotaDateTime(`${expiraRaw} 23:59`);
    if (expiraMs === null) {
      await interaction.editReply({
        content: '❌ Fecha de expiración no válida. Usa `AAAA-MM-DD` (p. ej. `2026-12-31`).',
      });
      return;
    }
    if (expiraMs <= Date.now()) {
      await interaction.editReply({ content: '❌ La fecha de expiración ya pasó.' });
      return;
    }
    expiresAt = new Date(expiraMs).toISOString();
  }

  await context.database.addSkinDeal({
    championName,
    skinName,
    discountPct,
    originalPrice,
    discountPrice,
    expiresAt,
    createdBy: interaction.user.id,
  });

  const hubChannelId = context.config.eventsHubChannelId;
  await interaction.editReply({
    content: `✅ Oferta registrada: **${championName}** — ${skinName} (-${discountPct}%). Puedes publicarla en el hub con \`/ofertas-skins ver\` en <#${hubChannelId}>.`,
  });
}

async function clearDeals(
  interaction: ChatInputCommandInteraction,
  context: BotContext,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const todo = interaction.options.getBoolean('todo') ?? false;
  // Primero las expiradas; con `todo`, clearSkinDeals borra el resto de vigentes.
  const expired = await context.database.deleteExpiredSkinDeals();
  const all = todo ? await context.database.clearSkinDeals() : 0;
  const removed = expired + all;

  await interaction.editReply({
    content: todo
      ? `🧹 Se eliminaron **todas** las ofertas de skins (${removed} en total).`
      : `🧹 Se eliminaron ${expired} ${expired === 1 ? 'oferta expirada' : 'ofertas expiradas'}. Las vigentes se mantienen.`,
  });
}

export const command: SlashCommand = { data, execute };
