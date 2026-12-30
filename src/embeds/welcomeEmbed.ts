import { EmbedBuilder, type GuildMember } from 'discord.js';
import { COLORS } from '../config/constants.js';

/**
 * Texto compartido de la bienvenida (misma prosa para el embed clásico y el
 * embed que acompaña a la tarjeta compuesta del panel `/admin`): `saludo`
 * lleva la mención del miembro (`<@id>`) o un saludo genérico en pruebas.
 */
function descripcionBienvenida(saludo: string): string {
  return [
    `${saludo} nos alegra que estés por aquí!`,
    '',
    'Para **desbloquear el resto del servidor** necesitas vincular tu cuenta de Riot Games:',
    '',
    '🎮 **League of Legends**, 🎯 **VALORANT** o 🎮🎯 **Ambos**',
    '(admite cuentas distintas para cada juego):',
    '',
    '📝 Usa `/vincular Nombre#TAG` (opción `juego`: ambos, lol o valorant)',
    '',
    '📩 ¿Más fácil? Responde a este bot por **DM**: te espera el recordatorio con',
    'botones para elegir tu juego (LoL / VALORANT / Ambos) y un formulario para tu Riot ID.',
    '',
    'Al vincular recibirás automáticamente el rol de verificado, el rol de tu **rango**, el de tu **línea** y el de tu **campeón main**, además del acceso al leaderboard, la búsqueda de equipo, los eventos y los reportes automáticos de tus partidas de LoL y VALORANT. ¡Que gane el mejor! 🏆',
  ].join('\n');
}

/** Embed de bienvenida para miembros nuevos: los invita a vincular su cuenta de Riot. */
export function buildWelcomeEmbed(member: GuildMember): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('👋 ¡Bienvenido/a al servidor!')
    .setDescription(descripcionBienvenida(`¡Hola <@${member.id}>,`))
    .setThumbnail(member.user.displayAvatarURL())
    .setFooter({ text: 'Vinculación obligatoria · LoL Friends Bot' })
    .setTimestamp(new Date());
}

/**
 * Embed que acompaña a la tarjeta compuesta (`guildMemberAdd` con tarjeta
 * activada desde el panel `/admin`): misma prosa de vinculación, pero la
 * imagen principal es la tarjeta PNG adjunta (`attachment://`) en vez de la
 * miniatura del avatar (el avatar ya va dentro de la tarjeta).
 */
export function buildWelcomeEmbedTarjeta(options: {
  /** Mención del miembro (`<@id>`, se muestra como enlace sin pinguear). */
  mention: string | null;
  /** Nombre del archivo adjunto de la tarjeta (`bienvenida.png`). */
  nombreArchivoImagen: string;
}): EmbedBuilder {
  const saludo = options.mention !== null ? `¡Hola ${options.mention},` : '¡Hola,';
  return new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('👋 ¡Bienvenido/a al servidor!')
    .setDescription(descripcionBienvenida(saludo))
    .setImage(`attachment://${options.nombreArchivoImagen}`)
    .setFooter({ text: 'Vinculación obligatoria · LoL Friends Bot' })
    .setTimestamp(new Date());
}