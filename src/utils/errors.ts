import { RiotApiError } from '../services/riot/riotApiError.js';

export class AppError extends Error {
  readonly userMessage: string;

  constructor(userMessage: string, opciones?: { cause?: unknown }) {
    super(userMessage, opciones);
    this.name = new.target.name;
    this.userMessage = userMessage;
  }
}

export class UserInputError extends AppError {}

export class InvalidRiotIdError extends AppError {
  constructor() {
    super(
      'El Riot ID debe tener el formato `Nombre#TAG` (por ejemplo, `Faker#KR1` o `KtadorDKalista#x ZOE`). El nombre debe tener entre 1 y 16 caracteres y el TAG entre 3 y 5 letras, números o espacios.',
    );
  }
}

export class RiotAccountNotFoundError extends AppError {
  constructor() {
    super('Riot no encontró esa cuenta. Revisa mayúsculas, espacios y el TAG (formato `Nombre#TAG`).');
  }
}

export class ValorantAccountNotFoundError extends AppError {
  constructor() {
    super(
      'Riot no encontró esa cuenta de VALORANT. Revisa mayúsculas, espacios y el TAG (formato `Nombre#TAG`). Si tu cuenta de Valorant es muy nueva, inténtalo de nuevo en unos minutos.',
    );
  }
}

/**
 * La cuenta existe en Riot (Account-V1 la resolvió) pero NO tiene invocador de
 * League of Legends: caso típico de cuentas que solo juegan VALORANT. El
 * endpoint `lol/summoner/v4/summoners/by-puuid` responde 404 y el mensaje
 * genérico ("Riot no encontró esos datos") confundía al usuario.
 */
export class NoLoLSummonerError extends AppError {
  constructor(gameName: string, tagLine: string) {
    super(
      `La cuenta **${gameName}#${tagLine}** existe en Riot pero no tiene invocador de League of Legends (¿solo juega VALORANT?). Vincúlala solo a VALORANT con \`/vincular ${gameName}#${tagLine}\` y la opción \`juego: valorant\`.`,
    );
  }
}

export class AccountAlreadyLinkedError extends AppError {
  /**
   * @param owner Dueño actual del PUID en `linked_users` (opcional). Si se
   *   pasa, el mensaje indica qué usuario de Discord lo tiene registrado,
   *   algo clave cuando un administrador intenta vincular la cuenta a otro.
   */
  constructor(owner?: { discordId: string; gameName?: string; tagLine?: string } | null) {
    const ownerNote = owner
      ? ` Actualmente aparece registrada para <@${owner.discordId}>${
          owner.gameName && owner.tagLine ? ` (**${owner.gameName}#${owner.tagLine}**)` : ''
        }.`
      : '';
    super(
      `Esa cuenta de Riot ya está vinculada a otro miembro del servidor.${ownerNote} Si cambió de dueño, primero hay que quitar el vínculo anterior (p. ej. con \`/desvincular\`).`,
    );
  }
}

/**
 * El mismo PUID no puede ocupar dos slots de LoL del MISMO miembro: la
 * cuenta LoL Principal y la cuenta LoL Secundaria deben ser cuentas Riot
 * distintas (deduplicación exigida por el soporte de 2 cuentas de LoL).
 */
export class LolSameAccountInBothSlotsError extends AppError {
  constructor(slot: 'principal' | 'secundaria') {
    super(
      slot === 'principal'
        ? 'Esa cuenta ya está registrada como tu **LoL Secundaria**. El slot de **LoL Principal** es para otra cuenta Riot distinta: no se puede registrar la misma cuenta en ambos slots de LoL.'
        : 'Esa cuenta ya está registrada como tu **LoL Principal**. El slot de **LoL Secundaria** es para otra cuenta Riot distinta: no se puede registrar la misma cuenta en ambos slots de LoL.',
    );
  }
}

export class NotLinkedError extends AppError {
  constructor(discordId: string) {
    super(
      `<@${discordId}> no tiene una cuenta de Riot vinculada. Debe usar \`/vincular Nombre#TAG\` primero.`,
    );
  }
}

export class DifferentUsersRequiredError extends AppError {
  constructor() {
    super('Elige a dos amigos distintos para calcular el winrate en dúo.');
  }
}

export class ChampionNotFoundError extends AppError {}
export class BuildUnavailableError extends AppError {}

export class LaneDetectionError extends AppError {
  constructor(
    mensaje = 'No pude detectar la línea habitual de ese campeón. Indícala con el argumento `linea`.',
    opciones?: { cause?: unknown },
  ) {
    super(mensaje, opciones);
  }
}

export class ProviderUnavailableError extends AppError {
  constructor(
    mensaje = 'No pude consultar la fuente de builds en este momento. Inténtalo de nuevo en unos minutos.',
    opciones?: { cause?: unknown },
  ) {
    super(mensaje, opciones);
  }
}

export function toUserMessage(error: unknown): string {
  if (error instanceof AppError) return error.userMessage;

  if (error instanceof RiotApiError) {
    if (error.kind === 'network') {
      return 'No pude conectar con Riot. Revisa la conexión e inténtalo de nuevo.';
    }
    if (error.kind === 'invalid_response') {
      return 'Riot devolvió una respuesta inesperada. Inténtalo de nuevo en unos minutos.';
    }
    if (error.status === 400) {
      return 'Riot rechazó la consulta (400). Revisa los datos introducidos.';
    }
    if (error.status === 401 || error.status === 403) {
      return 'Riot rechazó la API Key (401/403). Revisa `RIOT_API_KEY` y comprueba que siga vigente.';
    }
    if (error.status === 404) {
      return 'Riot no encontró esos datos. Verifica el Riot ID o vuelve a intentarlo.';
    }
    if (error.status === 429) {
      return 'Riot sigue limitando las consultas (429) incluso después de esperar. Prueba de nuevo en unos instantes.';
    }
    if (error.status !== null && error.status >= 500) {
      return 'Riot está teniendo problemas temporales. Inténtalo de nuevo en unos minutos.';
    }
    return 'Ocurrió un error consultando la API de Riot.';
  }

  return 'Ocurrió un error inesperado. Revisa los logs del bot para más detalles.';
}
