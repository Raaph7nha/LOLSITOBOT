import {
  AttachmentBuilder,
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  type GuildBasedChannel,
} from 'discord.js';
import { commandCollection } from './commands/index.js';
import { handleAnunciarPortalButton } from './commands/anunciar-portal.js';
import { handleClashButton } from './commands/clash-aviso.js';
import {
  handleEventosButton,
  handleEventosModal,
  handleEventosSelect,
} from './commands/eventos.js';
import { handlePanelRoleButton } from './commands/panel-roles.js';
import { handleInviteAll, handleSelectInvite } from './commands/sin-vincular.js';
import { loadConfig } from './config/env.js';
import {
  CANAL_ALERTAS_REPORTES_ID,
  CANAL_REPORTES_OBSOLETO_ID,
  CHAT_LIGOLEYEN_CHANNEL_ID,
} from './config/constants.js';
import type { BotDatabase } from './db/database.js';
import { buildWelcomeEmbed, buildWelcomeEmbedTarjeta } from './embeds/welcomeEmbed.js';
import {
  handleChannelSetupButton,
  handleChannelSetupSelect,
  ensureScoutingChannel,
  ensureWelcomeChannel,
} from './services/channelSetupService.js';
import { handleCustomEventButton } from './services/customEventService.js';
import { publishServerInfoBoard } from './services/infoBoardService.js';
import { createAppServices } from './services/index.js';
import {
  backfillLinkConfirmationDms,
  sendLinkConfirmationDm,
} from './services/linkNotificationService.js';
import { syncUserRolesAsync } from './services/roleSyncService.js';
import {
  StackRoomService,
  handleStackRoomClose,
  handleStackRoomSelect,
} from './services/stackRoomService.js';
import {
  GameVoiceRoomService,
  handleGameRolesSelect,
  handleGameVoiceRoomButton,
} from './services/gameHubSetupService.js';
import { handleStacksButton } from './services/stackService.js';
import { TeamLobbyService } from './services/teamLobbyService.js';
import { handlePartyLobbyButton } from './services/partyLobbyService.js';
import {
  esBotonVincularDm,
  esModalVincularDm,
  manejarBotonVincularDm,
  manejarModalVincularDm,
} from './services/vincularDmService.js';
import {
  WELCOME_CARD_FILENAME,
  componerTarjetaBienvenida,
  obtenerConfiguracionBienvenida,
} from './services/welcomeCardService.js';
import {
  esBotonPanelVinculacion,
  esModalPanelVinculacion,
  esSelectPanelVinculacion,
  manejarBotonPanelVinculacion,
  manejarModalPanelVinculacion,
  manejarSelectPanelVinculacion,
} from './services/panelVinculacionService.js';
import { registerGuildCommands } from './scripts/registerGuildCommands.js';
import type { BotContext } from './types/bot.js';
import { DM_FORMAT_HINT, sendLinkReminderDM } from './utils/dmReminder.js';
import { replyWithError } from './utils/discord.js';
import { toUserMessage } from './utils/errors.js';
import { fetchGuildMembersOnce } from './utils/memberCache.js';
import { logger, setLogLevel } from './utils/logger.js';
import { ensureVerifiedRole } from './utils/roles.js';
import { LolNewsWorker } from './workers/lolNewsWorker.js';
import { MatchWorker } from './workers/matchWorker.js';
import { buildDefaultScheduledJobs, SchedulerWorker } from './workers/schedulerWorker.js';
import {
  DEFAULT_TEAM_POLL_INTERVAL_MS,
  TeamMatchWorker,
} from './workers/teamMatchWorker.js';
import { ValorantRoleWorker } from './workers/valorantRoleWorker.js';
import { startWebServer, type WebServer } from './web/server.js';

/** Detecta un Riot ID (Nombre#TAG) dentro del texto de un DM; el TAG admite espacios. */
const DM_RIOT_ID_REGEX = /^([^#\n]{3,16})#([A-Za-z0-9 ]{2,5})$/;

/** Pausa antes de sincronizar los miembros al conectar, para dejar estabilizar el gateway. */
const READY_MEMBER_SYNC_DELAY_MS = 3_000;

/**
 * Sincronización ÚNICA de miembros al conectar: tras un reinicio (p. ej. en
 * Render) el bot arranca con la caché de miembros casi vacía (p. ej. 2/35) y
 * comandos como `/sin-vincular` solo verían a unos pocos miembros. Tras una
 * pausa corta se intenta un único `guild.members.fetch()` por guild (con el
 * lock compartido `fetchGuildMembersOnce`, que deduplica fetches concurrentes
 * para no provocar el rate limit del gateway, opcode 8). Si falla por opcode
 * 8 o timeout, solo se loguea WARN: nunca se rompe el arranque.
 */
async function syncGuildMembersOnReady(client: Client): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, READY_MEMBER_SYNC_DELAY_MS));
  for (const guild of client.guilds.cache.values()) {
    try {
      const miembros = await fetchGuildMembersOnce(guild);
      logger.info('Caché de miembros sincronizada al conectar', {
        guildId: guild.id,
        memberCount: guild.memberCount,
        cacheSize: miembros !== null ? miembros.size : guild.members.cache.size,
      });
    } catch (error) {
      // `fetchGuildMembersOnce` no lanza, pero se conserva la guarda: cualquier
      // fallo aquí no debe propagarse ni interrumpir el arranque del bot.
      logger.warn('No se pudo sincronizar la caché de miembros al conectar', {
        guildId: guild.id,
        error,
      });
    }
  }
}

/**
 * Asegura el canal de bienvenida (`bot_channels` -> `welcome`) en cada guild
 * al conectar: reutiliza la entrada viva, adopta un canal `bienvenida`
 * preexistente o crea `👋 • bienvenida` bajo la categoría `CENTRO DE
 * BIENVENIDA`. Nunca toca los canales fijos (rank_alerts / events_hub /
 * voice_category) y nunca lanza: los fallos quedan en WARN.
 */
async function ensureWelcomeChannelsOnReady(
  client: Client,
  database: BotDatabase,
): Promise<void> {
  for (const guild of client.guilds.cache.values()) {
    try {
      const canal = await ensureWelcomeChannel(guild, database);
      if (canal) {
        logger.info('Canal de bienvenida disponible', {
          guildId: guild.id,
          channelId: canal.id,
        });
      }
    } catch (error) {
      // `ensureWelcomeChannel` no lanza, pero se conserva la guarda: el
      // arranque del bot nunca debe depender de este paso.
      logger.warn('No se pudo asegurar el canal de bienvenida al conectar', {
        guildId: guild.id,
        error,
      });
    }
  }
}

/**
 * Asegura el canal dedicado de alertas de scouting (`bot_channels` ->
 * `scouting`) en cada guild al conectar: reutiliza la entrada viva, adopta un
 * canal `scouting-vivo` preexistente o crea `🕵️ • scouting-vivo` en la
 * categoría de LIGOLEYEN. El worker de scouting lo reutiliza para sus avisos
 * (enrutamiento estricto, sin fallback a #chat-ligoleyen). Nunca lanza.
 */
async function ensureScoutingChannelsOnReady(
  client: Client,
  database: BotDatabase,
): Promise<void> {
  for (const guild of client.guilds.cache.values()) {
    try {
      const canal = await ensureScoutingChannel(guild, database);
      if (canal) {
        logger.info('Canal de scouting disponible', {
          guildId: guild.id,
          channelId: canal.id,
        });
      }
    } catch (error) {
      // `ensureScoutingChannel` no lanza, pero se conserva la guarda: el
      // arranque del bot nunca debe depender de este paso.
      logger.warn('No se pudo asegurar el canal de scouting al conectar', {
        guildId: guild.id,
        error,
      });
    }
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);

  // Dependencias compartidas (Neon, Riot, Data Dragon…) y servidor HTTP: el
  // puerto se abre primero (healthcheck `GET /health` + API REST del portal
  // web `/api/*`) para que Render detecte el servicio pronto.
  const services = createAppServices(config);
  const web: WebServer = startWebServer({ config, services });

  // Crea el esquema (tablas) antes de iniciar el cliente de Discord y el worker.
  await services.database.init();

  // Precarga idempotente de los canales fijos del servidor LoL en bot_channels
  // (rank_alerts / events_hub / voice_category); nunca pisa overrides del admin.
  await services.database
    .ensureDefaultBotChannels(config.discordGuildId)
    .catch((error: unknown) => {
      logger.error('No se pudo sembrar bot_channels', { error });
    });

  // Saneamiento de los canales de alertas/reportes: migra a
  // `CANAL_ALERTAS_REPORTES_ID` (`1583450880940965999`) las referencias
  // residuales del canal obsoleto roto `1557880079407906909` y las filas de
  // alertas/reportes que quedaron en el chat general `1557880018032402503`
  // por la migración intermedia anterior, en `bot_channels` y
  // `scheduled_jobs`. Idempotente: tras la primera pasada no quedan
  // coincidencias (0 filas) y el arranque nunca se rompe por esto.
  await services.database
    .saneamientoCanalesReportes(
      CANAL_REPORTES_OBSOLETO_ID,
      CHAT_LIGOLEYEN_CHANNEL_ID,
      CANAL_ALERTAS_REPORTES_ID,
    )
    .then((resultado) => {
      const total = resultado.botChannels + resultado.scheduledJobs;
      if (total > 0) {
        logger.info('Referencias del canal obsoleto migradas al chat general #chat-ligoleyen', {
          botChannels: resultado.botChannels,
          scheduledJobs: resultado.scheduledJobs,
        });
      }
    })
    .catch((error: unknown) => {
      logger.error('No se pudo sanear el canal obsoleto de las asociaciones', { error });
    });

  // Portal web LIGOLEYEN (Fase 1): roster de Clash idempotente — siembra el
  // registro inicial `open` solo si `clash_rosters` está vacía (nunca pisa un
  // roster existente, ni siquiera uno `confirmed`).
  await services.database
    .ensureClashRosterSeed()
    .catch((error: unknown) => {
      logger.error('No se pudo sembrar clash_rosters', { error });
    });

  // Siembra idempotente de la agenda persistente (ON CONFLICT DO NOTHING: los
  // overrides hechos en la BD sobreviven a reinicios de Render).
  await services.database
    .ensureDefaultScheduledJobs(buildDefaultScheduledJobs(config))
    .catch((error: unknown) => {
      logger.error('No se pudo sembrar la agenda persistente', { error });
    });

  // Limpieza del job automático de skins (eliminado junto con /ofertas-skins);
  // la tabla scheduled_jobs y sus migraciones existentes se mantienen intactas.
  await services.database
    .deleteScheduledJob('skins')
    .catch((error: unknown) => {
      logger.error('No se pudo limpiar el job obsoleto de skins', { error });
    });

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Channel],
  });
  // Las rutas web que publican mensajes (/api/posts/publish-ranking y el
  // anuncio 5/5 de Clash) resuelven el canal con este cliente en cada request.
  web.setClient(client);
  const teamLobbies = new TeamLobbyService(client, services.database);
  const context: BotContext = { ...services, client, teamLobbies };
  // Salas privadas por solicitud (CREAR -> sala bloqueada + panel de stack).
  const stackRooms = new StackRoomService({ context });
  // Salas de voz temporales Join-to-Create de los juegos de la comunidad
  // (Roblox / TFT / Dofus Retro / Valorant), con registro persistente en Neon.
  const gameVoiceRooms = new GameVoiceRoomService({ context });

  client.once(Events.ClientReady, async (readyClient) => {
    logger.info('Bot conectado a Discord', {
      user: readyClient.user.tag,
      guilds: readyClient.guilds.cache.size,
    });
    try {
      await registerGuildCommands(config);
    } catch (error) {
      logger.error('No se pudieron registrar los Slash Commands al iniciar', { error });
    }

    // Guía del servidor + catálogo dinámico de comandos (canal de información):
    // @everyone solo en la primera publicación; después, auto-edición
    // silenciosa si cambian los comandos (nunca rompe el arranque).
    const infoGuild = readyClient.guilds.cache.get(config.discordGuildId);
    if (infoGuild) {
      void publishServerInfoBoard(context, infoGuild);
    }

    // Canal de bienvenida idempotente (bot_channels -> `welcome`) tras conectar.
    void ensureWelcomeChannelsOnReady(readyClient, services.database);

    // Canal dedicado de alertas de scouting/stacks (bot_channels -> `scouting`).
    void ensureScoutingChannelsOnReady(readyClient, services.database);

    // Limpieza inmediata de salas temporales de juegos: escanea las categorías
    // de juegos y elimina de inmediato cualquier sala registrada que esté
    // vacía (members.size === 0) tras un reinicio de Render.
    void gameVoiceRooms.cleanupEmptyRoomsOnReady();

    // Sincronización única de miembros tras conectar (fire-and-forget con su
    // propio try/catch: un fallo aquí jamás debe romper el arranque). Tras
    // sincronizar, backfill de DMs de confirmación con carta de perfil a los
    // ya vinculados que nunca han sido notificados (uno por uno, ~1.5 s).
    void syncGuildMembersOnReady(readyClient)
      .catch((error: unknown) =>
        logger.warn('Falló la sincronización de miembros al conectar', { error }),
      )
      .then(() => backfillLinkConfirmationDms(context));
  });

  client.on(Events.Error, (error) => {
    logger.error('Error del cliente de Discord', { error });
  });

  client.on(Events.InteractionCreate, async (interaction) => {
    if (interaction.isButton()) {
      try {
        if (interaction.customId.startsWith('team_')) {
          await teamLobbies.handleButton(interaction);
        } else if (interaction.customId.startsWith('lobby:')) {
          // Salas interactivas de /buscar-equipo: cupos por rol, llamar
          // faltantes, salir y cerrar (el estado vive en Neon `party_lobbies`
          // y se resuelve por message.id: sobrevive a reinicios de Render).
          await handlePartyLobbyButton(interaction, context);
        } else if (interaction.customId.startsWith('chan:')) {
          // Setup de canales del bot: chan:new:<key> / chan:pick:<key>
          await handleChannelSetupButton(interaction, context);
        } else if (interaction.customId.startsWith('panel_role:')) {
          // Botones del panel de líneas de /panel-roles
          await handlePanelRoleButton(interaction, context);
        } else if (interaction.customId.startsWith('eventos_')) {
          // Panel de eventos: toggle/delete/confirmación (el select y el modal
          // llegan por sus propias ramas más abajo)
          await handleEventosButton(interaction, context);
        } else if (interaction.customId.startsWith('clash:')) {
          // Botones de los avisos de Clash: clash:voy:<id>, clash:suplente:<id>, clash:paso:<id>
          await handleClashButton(interaction, context);
        } else if (interaction.customId.startsWith('anunciarportal:')) {
          // Confirmación del anuncio one-shot del portal web (/anunciar-portal):
          // anunciarportal:confirm / anunciarportal:confirm-repetir / anunciarportal:cancel
          await handleAnunciarPortalButton(interaction, context);
        } else if (interaction.customId.startsWith('customevent:')) {
          // Eventos personalizados (/crear-evento): customevent:going/maybe/remove:<id>
          await handleCustomEventButton(interaction, context);
        } else if (interaction.customId.startsWith('stacks_')) {
          // /stacks: solicitud de cupo y aprobación (stacks_join/accept/reject).
          await handleStacksButton(interaction, context);
        } else if (interaction.customId.startsWith('stackroom_')) {
          // Panel de salas privadas (Cerrar sala, etc.)
          await handleStackRoomClose(interaction, context);
        } else if (interaction.customId.startsWith('vc_')) {
          // Salas temporales de juegos: vc_request:<channelId> («Pedir
          // permiso») y vc_approve/vc_deny:<channelId>:<requesterId> (decisión
          // del dueño con ✅/❌).
          await handleGameVoiceRoomButton(interaction, context);
        } else if (interaction.customId === 'sinvin_invite_all') {
          await handleInviteAll(interaction, context);
        } else if (esBotonVincularDm(interaction.customId)) {
          // Botones de vinculación por DM (vincular_juego:lol/valorant/ambos):
          // abren el modal de Riot ID del juego elegido (vincularDmService).
          await manejarBotonVincularDm(interaction);
        } else if (esBotonPanelVinculacion(interaction.customId)) {
          // Panel interactivo de vinculación (/publicar-panel-vinculacion):
          // Vincular cuenta / Ver cuentas / Actualizar datos / Lo entiendo
          // (panelVinculacionService); el flujo completo es efímero.
          await manejarBotonPanelVinculacion(interaction, context);
        }
      } catch (error) {
        logger.error('Falló la interacción de botón', { customId: interaction.customId, error });
      }
      return;
    }
    if (interaction.isUserSelectMenu()) {
      if (interaction.customId === 'sin_vincular_select') {
        try {
          await handleSelectInvite(interaction, context);
        } catch (error) {
          logger.error('Falló la interacción del menú de usuarios', {
            customId: interaction.customId,
            error,
          });
        }
      }
      return;
    }
    if (interaction.isChannelSelectMenu()) {
      // Selector de "usar canal existente" del setup de canales (chan_select:<key>)
      if (interaction.customId.startsWith('chan_select:')) {
        try {
          await handleChannelSetupSelect(interaction, context);
        } catch (error) {
          logger.error('Falló la interacción del menú de canales', {
            customId: interaction.customId,
            error,
          });
        }
      }
      return;
    }
    if (interaction.isStringSelectMenu()) {
      // Menú de eventos de /eventos (eventos_select)
      if (interaction.customId === 'eventos_select') {
        try {
          await handleEventosSelect(interaction, context);
        } catch (error) {
          logger.error('Falló la interacción del menú de eventos', {
            customId: interaction.customId,
            error,
          });
        }
      } else if (interaction.customId === 'game_roles_select') {
        // Selector multi-juego del panel LIGOLEYEN (game_roles_select)
        try {
          await handleGameRolesSelect(interaction);
        } catch (error) {
          logger.error('Falló la interacción del selector multijuego', {
            customId: interaction.customId,
            error,
          });
        }
      } else if (interaction.customId.startsWith('stackroom_')) {
        // Panel de configuración de salas privadas (stackroom_mode/slots/looking)
        try {
          await handleStackRoomSelect(interaction, context);
        } catch (error) {
          logger.error('Falló la interacción del panel de sala privada', {
            customId: interaction.customId,
            error,
          });
        }
      } else if (esSelectPanelVinculacion(interaction.customId)) {
        // Selectores del panel de vinculación: panelvinc_slot (paso 1: elige
        // el slot y habilita «Lo entiendo») y panelvinc_desvincular (Ver
        // cuentas: desvincula un slot específico sin borrar los demás).
        try {
          await manejarSelectPanelVinculacion(interaction, context);
        } catch (error) {
          logger.error('Falló la interacción del panel de vinculación (selector)', {
            customId: interaction.customId,
            error,
          });
        }
      }
      return;
    }
    if (interaction.isModalSubmit()) {
      // Modal de edición de eventos de /eventos (eventos_modal:<key>)
      if (interaction.customId.startsWith('eventos_modal:')) {
        try {
          await handleEventosModal(interaction, context);
        } catch (error) {
          logger.error('Falló el modal de edición de eventos', {
            customId: interaction.customId,
            error,
          });
        }
      } else if (esModalVincularDm(interaction.customId)) {
        // Modal de Riot ID de la vinculación por DM (vincular_modal:<juego>):
        // vincula con la misma lógica de AccountService que /vincular.
        try {
          await manejarModalVincularDm(interaction, context);
        } catch (error) {
          logger.error('Falló el modal de vinculación por DM', {
            customId: interaction.customId,
            error,
          });
        }
      } else if (esModalPanelVinculacion(interaction.customId)) {
        // Modal de Riot ID del panel de vinculación (panelvinc_modal:<slot>):
        // vincula con la misma lógica de AccountService que /vincular.
        try {
          await manejarModalPanelVinculacion(interaction, context);
        } catch (error) {
          logger.error('Falló el modal del panel de vinculación', {
            customId: interaction.customId,
            error,
          });
        }
      }
      return;
    }
    if (!interaction.isChatInputCommand()) return;
    const command = commandCollection.get(interaction.commandName);
    if (!command) {
      logger.warn('Se recibió un comando desconocido', { command: interaction.commandName });
      return;
    }

    try {
      await command.execute(interaction, context);
    } catch (error) {
      await replyWithError(interaction, error);
    }
  });

  client.on(Events.GuildMemberAdd, async (miembro) => {
    // Solo miembros humanos: sin bienvenida pública ni DM para bots.
    if (miembro.user.bot) return;

    // 1) Bienvenida pública en el canal `welcome` (bot_channels). Si la
    //    garantía del canal falla, se reintenta con el canal de fallback por
    //    env (WELCOME_CHANNEL_ID ?? DISCORD_CHANNEL_ID) para no perderla.
    try {
      let canal: GuildBasedChannel | null = await ensureWelcomeChannel(
        miembro.guild,
        context.database,
      );
      if (!canal) {
        canal = await miembro.guild.channels
          .fetch(config.welcomeChannelId)
          .catch(() => null);
      }
      if (!canal || !canal.isSendable()) {
        logger.warn('No hay canal de bienvenida válido; no se envió la bienvenida pública', {
          guildId: miembro.guild.id,
          channelId: config.welcomeChannelId,
        });
      } else {
        // Tarjeta de bienvenida configurable desde el panel /admin
        // (`discord_welcome_config`, caché en memoria 60 s): si está activada
        // se compone el PNG (fondo + avatar + marco + texto superior) con
        // fallback seguro por capa; si no, se mantiene el embed clásico.
        const configBienvenida = await obtenerConfiguracionBienvenida(context.database);
        if (configBienvenida.enabled) {
          try {
            const tarjeta = await componerTarjetaBienvenida({
              backgroundUrl: configBienvenida.backgroundUrl,
              frameUrl: configBienvenida.frameUrl,
              topText: configBienvenida.topText,
              avatarUrl: miembro.user.displayAvatarURL({ extension: 'png', size: 256 }),
            });
            await canal.send({
              files: [new AttachmentBuilder(tarjeta.buffer, { name: WELCOME_CARD_FILENAME })],
              embeds: [
                buildWelcomeEmbedTarjeta({
                  mention: `<@${miembro.id}>`,
                  nombreArchivoImagen: WELCOME_CARD_FILENAME,
                }),
              ],
              // Política del panel: nunca se pinguea a nadie (la mención
              // `<@id>` se muestra como enlace pero no notifica).
              allowedMentions: { parse: [] },
            });
            logger.info('Bienvenida con tarjeta enviada', {
              userId: miembro.id,
              guildId: miembro.guild.id,
              capas: tarjeta.capas,
              usoFallback: tarjeta.usoFallback,
            });
          } catch (error) {
            // Fallo inesperado de la tarjeta: la bienvenida pública NUNCA se
            // pierde — se degrada al embed clásico de siempre.
            logger.warn('Falló la tarjeta de bienvenida; se envía el embed clásico', {
              userId: miembro.id,
              error,
            });
            await canal.send({
              embeds: [buildWelcomeEmbed(miembro)],
              allowedMentions: { parse: [] },
            });
          }
        } else {
          await canal.send({
            embeds: [buildWelcomeEmbed(miembro)],
            // Política del panel: sin pingues (@everyone/@here/usuarios).
            allowedMentions: { parse: [] },
          });
          logger.info('Bienvenida enviada', { userId: miembro.id, guildId: miembro.guild.id });
        }
      }
    } catch (error) {
      logger.error('Falló el mensaje de bienvenida', { error });
    }

    // 2) DM invitando a vincular su Riot ID (formato `Nombre#TAG`).
    //    `sendLinkReminderDM` captura silenciosamente los DMs cerrados
    //    (error 50007) y cualquier otro fallo sin lanzar.
    try {
      // Filtro MULTI-JUEGO: solo se invita a vincular a quien NO tiene ningún
      // vínculo — ni cuenta de LoL (`puuid`/`game_name`) ni cuenta de VALORANT
      // (`valorant_riot_id` / `valorant_enabled = TRUE`). Las filas
      // solo-VALORANT cuentan como vinculadas (vista de BD completa).
      const existing = await context.database.getLinkedAccountByDiscordId(miembro.id);
      const yaVinculado =
        existing !== null &&
        ((existing.puuid !== null && existing.gameName !== null) ||
          existing.valorantRiotId !== null ||
          existing.valorantEnabled === true);
      if (!yaVinculado) {
        const sent = await sendLinkReminderDM(miembro);
        logger.info(sent ? 'DM de vinculación enviado' : 'DM de vinculación no enviado (DMs cerrados)', {
          userId: miembro.id,
        });
      }
    } catch (error) {
      logger.warn('No se pudo enviar el DM de vinculación', { userId: miembro.id, error });
    }
  });

  // Vinculación por DM: cuando un usuario manda su Riot ID por privado, se vincula
  // reutilizando exactamente la misma lógica que /vincular (Account-V1 + Neon + rol).
  client.on(Events.MessageCreate, async (mensaje) => {
    // Solo DMs (no servidor) y no bots.
    if (mensaje.guild !== null || mensaje.author.bot) return;

    const text = mensaje.content.trim();
    if (!DM_RIOT_ID_REGEX.test(text)) {
      await mensaje.reply(DM_FORMAT_HINT);
      return;
    }

    try {
      const resultado = await context.accounts.linkAccount(
        mensaje.author.id,
        text,
        mensaje.author.id,
      );

      const roleId = config.verifiedRoleId;
      if (roleId) {
        try {
          const guild = await client.guilds.fetch(config.discordGuildId);
          const miembro = await guild.members.fetch(mensaje.author.id);
          await ensureVerifiedRole(miembro, roleId, 'Cuenta de Riot vinculada vía DM');
        } catch (error) {
          logger.warn('No se pudo asignar el rol tras vincular por DM', {
            userId: mensaje.author.id,
            error,
          });
        }
      }

      // Roles automáticos de rango/main tras vincular por DM (fire-and-forget).
      syncUserRolesAsync(context, mensaje.author.id, 'vinculación vía DM');

      await mensaje.reply(
        `✅ ¡Vinculación exitosa! **${resultado.user.gameName}#${resultado.user.tagLine}** ya quedó conectada a tu usuario de Discord.`,
      );

      // DM de confirmación con carta de perfil (se envía una sola vez;
      // best effort: si tiene los DMs cerrados (50007), queda marcado).
      void sendLinkConfirmationDm(context, mensaje.author.id, mensaje.author.id);
    } catch (error) {
      await mensaje.reply(`❌ No pude vincular tu cuenta. ${toUserMessage(error)}`);
    }
  });

  // Limpieza del canal de voz temporal de /buscar-team cuando queda con 0 humanos.
  client.on(Events.VoiceStateUpdate, async (oldState, newState) => {
    try {
      await teamLobbies.handleVoiceStateUpdate(oldState, newState);
    } catch (error) {
      logger.error('Falló el manejo de voiceStateUpdate (lobbies)', { error });
    }
    try {
      // Salas privadas por solicitud: CREAR -> sala bloqueada + conteo de vacíos.
      await stackRooms.handleVoiceStateUpdate(oldState, newState);
    } catch (error) {
      logger.error('Falló el manejo de voiceStateUpdate (salas privadas)', { error });
    }
    try {
      // Salas temporales Join-to-Create de los juegos (Roblox/TFT/Dofus/Valorant).
      await gameVoiceRooms.handleVoiceStateUpdate(oldState, newState);
    } catch (error) {
      logger.error('Falló el manejo de voiceStateUpdate (juegos)', { error });
    }
  });

  await client.login(config.discordToken);

  // Worker de partidas de League of Legends
  const worker = new MatchWorker({
    client,
    context,
    channelId: config.discordChannelId,
    intervalMs: config.pollIntervalMs,
    historyCount: config.matchHistoryCount,
  });
  worker.start();

  // Worker de scouting: revisa los lobbies de /buscar-team cada ~50 s.
  const teamWorker = new TeamMatchWorker({
    context,
    intervalMs: DEFAULT_TEAM_POLL_INTERVAL_MS,
  });
  // El snapshot de partidas activas del worker lo consume /stacks (sin Riot extra).
  context.teamWorker = teamWorker;
  teamWorker.start();

  // Worker de Valorant: polling de partidas vía la API oficial de HenrikDev
  // (HENRIK_API_KEY, región latam). Sin esa key se omite el arranque del
  // worker EN SILENCIO y LoL no se ve afectado; la vinculación de cuentas y
  // las crónicas de VALORANT siguen funcionando con la capa gratuita.
  let valorantWorker: any = null;
  if (config.henrikApiKey) {
    try {
      const { ValorantWorker } = await import('./workers/valorantWorker.js');
      valorantWorker = new ValorantWorker({
        client,
        context,
        intervalMs: config.pollIntervalMs * 2, // HenrikDev gratis: 30 req/min (espaciado ≥2 s por petición)
        // size=5 por jugador: HenrikDev `/valorant/v3/matches/latam/...?size=5`
        // (mínimo de consultas por tick; el poller espacia ≥3 s entre jugadores).
        historyCount: 5,
      });
      valorantWorker.start();
      logger.info('Worker de Valorant iniciado');
    } catch (error) {
      logger.warn('No se pudo iniciar el worker de Valorant', { error });
    }
  } else {
    logger.info('[valorant] Worker omitido: falta HENRIK_API_KEY (API de HenrikDev); LoL no se ve afectado');
  }

  // Worker de roles de VALORANT (rango + agente más jugado): sincronización
  // periódica por lotes (default cada 25 min, 3–5 cuentas por ciclo, con
  // marca de tiempo en `valorant_role_sync` para no re-consultar a todos en
  // cada vuelta). Gateado por HENRIK_API_KEY igual que el poller de partidas:
  // sin key los datos de roles no tienen fuente y LoL no se ve afectado.
  let valorantRoleWorker: ValorantRoleWorker | null = null;
  if (config.henrikApiKey) {
    try {
      valorantRoleWorker = new ValorantRoleWorker({
        context,
        intervalMs: config.valorantRoleSyncIntervalMs,
      });
      valorantRoleWorker.start();
    } catch (error) {
      logger.warn('No se pudo iniciar el worker de roles de VALORANT', { error });
    }
  }

  // Scheduler persistente (scheduled_jobs en Neon): reportes semanales y
  // recordatorios de Clash, con deduplicación tras reinicios.
  const schedulerWorker = new SchedulerWorker({ context });
  schedulerWorker.start();

  // Worker de anuncios automáticos de noticias de League of Legends:
  // revisa los feeds oficiales cada 15 min (con jitter inicial de 0-90 s para
  // no saturar el despliegue en Render) y publica lo nuevo en el canal de
  // anuncios (`lol_news` en bot_channels, default 1557863305224388648) con
  // allowedMentions { parse: [] }. El primer arranque siembra el historial
  // SIN publicar y anuncia solo la noticia más reciente.
  const lolNewsWorker = new LolNewsWorker({ client, context });
  lolNewsWorker.start();
  context.lolNewsWorker = lolNewsWorker;
  web.setLolNewsWorker(lolNewsWorker);

  // Sweeper de canales de voz temporales de /buscar-team: pasada inmediata al
  // iniciar + barrido cada 30 s (persistente en Neon, sobrevive a reinicios).
  teamLobbies.startSweeper();

  // Sweeper de salas privadas de stack: pasada inmediata + barrido cada 30 s.
  stackRooms.startSweeper();

  // Sweeper de salas temporales de juegos: pasada inmediata + barrido cada 30 s
  // (registro persistente en Neon; solo borra canales registrados por el bot).
  gameVoiceRooms.startSweeper();

  const shutdown = (signal: string): void => {
    logger.info(`Recibida señal ${signal}; cerrando el bot`);
    worker.stop();
    teamWorker.stop();
    if (valorantWorker) valorantWorker.stop();
    if (valorantRoleWorker) valorantRoleWorker.stop();
    schedulerWorker.stop();
    teamLobbies.stopSweeper();
    stackRooms.stopSweeper();
    gameVoiceRooms.stopSweeper();
    web.close();
    void (async () => {
      await services.database.close().catch(() => undefined);
      await client.destroy().catch(() => undefined);
      process.exit(0);
    })();
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((error: unknown) => {
  logger.error('Error fatal al iniciar el bot', { error });
  process.exit(1);
});
