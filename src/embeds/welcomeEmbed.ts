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
        '📝 Usa el comando `/vincular Nombre#TAG`',
        '(por ejemplo: `/vincular Faker#KR1`)',
        '',
        '📩 ¿Más fácil? Responde a este bot por **DM** con tu Riot ID (`Nombre#TAG`) y lo vinculo por ti.',
        '',
        'Al vincular recibirás automáticamente el rol de verificado, el rol de tu **rango**, el de tu **línea** y el de tu **campeón main**, además del acceso a perfiles, builds, leaderboard, winrate en dúo y reportes automáticos de tus partidas. ¡Que gane el mejor! 🏆',
      ].join('\n'),
    )
    .setThumbnail(member.user.displayAvatarURL())
    .setFooter({ text: 'Vinculación obligatoria · LoL Friends Bot' })
    .setTimestamp(new Date());
}
