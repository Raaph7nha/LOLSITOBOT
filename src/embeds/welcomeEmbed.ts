import { EmbedBuilder, type GuildMember } from 'discord.js';
import { COLORS } from '../config/constants.js';

/** Embed de bienvenida para miembros nuevos: los invita a vincular su cuenta de Riot. */
export function buildWelcomeEmbed(member: GuildMember): EmbedBuilder {
  return new EmbedBuilder()
    .setColor(COLORS.brand)
    .setTitle('👋 ¡Bienvenido/a al servidor!')
    .setDescription(
      [
        `¡Hola <@${member.id}>, nos alegra que estés por aquí!`,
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
      ].join('\n'),
    )
    .setThumbnail(member.user.displayAvatarURL())
    .setFooter({ text: 'Vinculación obligatoria · LoL Friends Bot' })
    .setTimestamp(new Date());
}
