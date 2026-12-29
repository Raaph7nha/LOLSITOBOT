import type { AppConfig } from '../config/env.js';
import { BotDatabase } from '../db/database.js';
import { ActiveGameService } from './activeGameService.js';
import { AccountService } from './accountService.js';
import { BuildService } from './buildService.js';
import { CacheService } from './cacheService.js';
import { DdragonService } from './ddragonService.js';
import { DuoService } from './duoService.js';
import { LeaderboardService } from './leaderboardService.js';
import { OpggMcpClient } from './opgg/opggMcpClient.js';
import { ProfileService } from './profileService.js';
import { RiotClient } from './riot/riotClient.js';
import { RiotService } from './riot/riotService.js';
import { ScoutingService } from './scoutingService.js';

/** Import del cliente y servicio de Valorant**. */
import { ValorantClient } from './valorant/valorantClient.js';
import { ValorantService } from './valorant/valorantService.js';

export interface AppServices {
  config: AppConfig;
  database: BotDatabase;
  cache: CacheService;
  riot: RiotService;
  riotClient: RiotClient;
  valorant: ValorantService;
  valorantClient: ValorantClient;
  ddragon: DdragonService;
  accounts: AccountService;
  profiles: ProfileService;
  duos: DuoService;
  leaderboards: LeaderboardService;
  builds: BuildService;
  activeGames: ActiveGameService;
  scouting: ScoutingService;
}

/** Construye una única vez las dependencias compartidas por comandos y workers. */
export function createAppServices(config: AppConfig): AppServices {
  const database = new BotDatabase(config.databaseUrl);
  const cache = new CacheService(database);

  // Cliente y servicio de Riot (League of Legends)
  const riotClient = new RiotClient({
    apiKey: config.riotApiKey,
    platform: config.riotPlatform,
    region: config.riotRegion,
    minRequestIntervalMs: config.riotMinRequestIntervalMs,
    maxRetries: config.riotMaxRetries,
  });
  const riot = new RiotService(riotClient, cache, config.riotPlatform, config.riotRegion);

  // Cliente y servicio de Valorant: API oficial de HenrikDev (región latam),
  // NO la API de Riot (sus endpoints /val/... devuelven 403 con keys
  // personales y antes consumían el rate limit de LoL vía /lol/match/v5).
  // Sin HENRIK_API_KEY el cliente queda sin header Authorization (capa
  // gratuita) y el poller se omite en index.ts; LoL no se ve afectado. El
  // espaciado de 2 s (30 req/min) lo aplica el default de ValorantClient.
  const valorantClient = new ValorantClient({
    apiKey: config.henrikApiKey ?? '',
    maxRetries: config.riotMaxRetries,
  });
  const valorant = new ValorantService(valorantClient, cache, 'latam');

  const ddragon = new DdragonService(cache, config.lolLocale);
  const opgg = new OpggMcpClient({ endpoint: config.opggMcpUrl });

  return {
    config,
    database,
    cache,
    riot,
    riotClient,
    valorant,
    valorantClient,
    ddragon,
    accounts: new AccountService(database, riot, config.matchHistoryCount, valorant),
    // Perfil multi-juego de `/perfil`: LoL (Riot/Data Dragon) + VALORANT
    // (HenrikDev/valorant-api.com + caché local de Neon).
    profiles: new ProfileService(riot, database, valorant),
    duos: new DuoService(riot),
    leaderboards: new LeaderboardService(database, riot),
    builds: new BuildService(cache, ddragon, opgg, config.lolLocale),
    activeGames: new ActiveGameService(database, riot),
    scouting: new ScoutingService(riot, ddragon, cache),
  };
}
