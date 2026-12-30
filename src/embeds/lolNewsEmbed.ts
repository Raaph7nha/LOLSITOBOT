import { EmbedBuilder } from 'discord.js';
import { COLORS } from '../config/constants.js';
import type { LolNewsArticle, LolNewsCategory } from '../types/app.js';

/**
 * Etiqueta legible de la categoría de la noticia (campo del embed).
 */
const ETIQUETAS_CATEGORIA: Record<LolNewsCategory, string> = {
  'patch-notes': '📄 Notas del parche',
  'game-updates': '🎮 Actualizaciones del juego',
};

/**
 * Color del embed según categoría: dorado para parches (mismo tono que las
 * notas oficiales) y azul de marca para el resto de actualizaciones.
 */
const COLORES_CATEGORIA: Record<LolNewsCategory, number> = {
  'patch-notes': COLORS.gold,
  'game-updates': COLORS.brand,
};

/**
 * Embed de anuncio de una noticia oficial de League of Legends para el canal
 * de anuncios (`1557863305224388648`). El mensaje que lo envía SIEMPRE lleva
 * `allowedMentions: { parse: [] }`: nadie recibe ping.
 *
 * - Título enlazado a la URL canónica (sin locale).
 * - Resumen corto en texto plano (el scraper ya lo sanea y recorta).
 * - Imagen de portada a tamaño completo (1920×1080 del CMS de Riot).
 * - Categoría y fecha de publicación como metadatos.
 */
export function buildLolNewsEmbed(articulo: LolNewsArticle): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(COLORES_CATEGORIA[articulo.category])
    .setTitle(articulo.title.slice(0, 256))
    .setURL(articulo.canonicalUrl)
    .setFooter({ text: 'Noticias oficiales de League of Legends' })
    .setTimestamp(articulo.publishedAt ? new Date(articulo.publishedAt) : new Date());

  if (articulo.summary) {
    // Límite de descripción de embed de Discord: 4096 caracteres (el scraper
    // ya entrega ≤ 300, pero se acota por defensa).
    embed.setDescription(articulo.summary.slice(0, 4096));
  }
  if (articulo.imageUrl) {
    embed.setImage(articulo.imageUrl);
  }
  embed.addFields({
    name: 'Categoría',
    value: ETIQUETAS_CATEGORIA[articulo.category],
    inline: true,
  });
  if (articulo.publishedAt) {
    embed.addFields({ name: 'Publicado', value: `<t:${Math.floor(Date.parse(articulo.publishedAt) / 1000)}:R>`, inline: true });
  }
  return embed;
}

/**
 * Embed de PRUEBA del panel `/admin`: envuelve la noticia más reciente con un
 * prefijo visible para distinguirla de un anuncio real (no se registra en
 * `lol_news_announcements`).
 */
export function buildLolNewsEmbedPrueba(articulo: LolNewsArticle): EmbedBuilder {
  return buildLolNewsEmbed(articulo).setFooter({
    text: '🧪 PRUEBA · Noticias oficiales de League of Legends',
  });
}
