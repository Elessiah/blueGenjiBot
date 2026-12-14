/*
 * Instructions SQL du schéma, jouées dans l'ordre par `Bdd.initDatabase`
 * (liste `Bdd.schemaSteps()`). Chaque texte est repris à l'octet près de sa
 * version d'origine, retours à la ligne et indentation compris : SQLite garde
 * le texte d'un `CREATE TABLE` dans `sqlite_master`, et `initDatabaseSql.test.ts`
 * en fixe l'empreinte.
 */

/**
 * Une ligne effacée ou réécrite (auteur anonymisé, table `UserLink`
 * supprimée, serveur oublié) laisserait sinon ses octets dans les pages
 * libérées du fichier — et la sauvegarde, qui copie les pages telles
 * quelles, les emporterait. Réglage de connexion, rejoué à chaque ouverture.
 * `ON` plutôt que `FAST` : `FAST` ne réécrit pas les pages rendues à la
 * liste libre, justement celles d'une table supprimée. Le coût (quelques
 * écritures de plus par purge de relais) est négligeable sur cette base.
 */
export const SECURE_DELETE_PRAGMA = "PRAGMA secure_delete = ON";

/**
 * Une écriture qui trouve la base verrouillée (sauvegarde en cours)
 * attend jusqu'à 5 s au lieu d'échouer aussitôt : les reprises des
 * appelants ne font alors plus dix échecs en rafale.
 */
export const BUSY_TIMEOUT_PRAGMA = "PRAGMA busy_timeout = 5000";

/**
 * Journal en écriture anticipée (WAL). Une écriture n'a plus à réécrire le
 * fichier principal sous verrou exclusif : un relais (une ligne par salon
 * touché) passe de ~205 à ~27 ms sur une base de 300 salons, et une lecture
 * ne bloque plus une écriture. Persistant dans le fichier : rejoué à chaque
 * ouverture, sans effet s'il est déjà posé. Sauvegardes compatibles : la copie
 * de nuit (`sqlite3 .backup`, API de sauvegarde) comme `VACUUM INTO`
 * (`Bdd.backupTo`) emportent les pages encore dans le `-wal`, et la
 * restauration efface déjà les fichiers `-wal`/`-shm` de l'ancienne base
 * (restauration à la main : `doc/backup-onedrive.md`, les effacer aussi).
 * Lu en retour par `Bdd.enableWal`, qui signale un passage refusé.
 */
export const JOURNAL_MODE_PRAGMA = "PRAGMA journal_mode = WAL";

/**
 * Taille gardée du `-wal` après un point de contrôle : zéro. Sans borne, le
 * fichier garde sa plus grande taille atteinte, et avec elle d'anciennes
 * images de pages effacées que `secure_delete` n'atteint pas (il n'écrase
 * que le fichier principal). Complété par `Bdd.truncateWal` après
 * l'effacement d'un serveur quitté (`eraseGuild`) et en fin de chaque passe
 * de nuit ; les autres effacements (salon supprimé, levée d'exclusion,
 * routes internes) attendent ce point de contrôle de nuit, ou le
 * point de contrôle automatique qui survient avant.
 */
export const JOURNAL_SIZE_LIMIT_PRAGMA = "PRAGMA journal_size_limit = 0";

/**
 * Synchronisation `NORMAL`, le réglage recommandé en WAL : la base reste
 * cohérente après une coupure de courant, seules les dernières transactions
 * validées avant la coupure peuvent manquer (jamais à moitié écrites). Propre
 * à la connexion : rejoué à chaque ouverture.
 */
export const SYNCHRONOUS_PRAGMA = "PRAGMA synchronous = NORMAL";

/** Table `OGMsg` (sans effet si elle existe déjà). */
export const OGMSG_TABLE = `CREATE TABLE IF NOT EXISTS OGMsg
           (
             id_msg
               TEXT,
             id_author
               TEXT,
             date
               DATETIME
               DEFAULT
                 CURRENT_TIMESTAMP,
             PRIMARY
               KEY
               (
                id_msg
                 )
           );`;

/** Table `MessageService` (sans effet si elle existe déjà). */
export const MESSAGE_SERVICE_TABLE = `CREATE TABLE IF NOT EXISTS MessageService
           (
             id_msg
               text,
             id_service
               INTEGER,
             PRIMARY
               KEY
               (
                id_msg,
                id_service
                 )
           );`;

/** Table `DPMsg` (sans effet si elle existe déjà). */
export const DPMSG_TABLE = `CREATE TABLE IF NOT EXISTS DPMsg
           (
             id_msg
               TEXT,
             id_channel
               TEXT,
             id_og
               TEXT,
             date
               DATETIME
               DEFAULT
                 CURRENT_TIMESTAMP,
             PRIMARY
               KEY
               (
                id_msg
                 )
           );`;

/**
 * Index de `DPMsg.id_og` : la suppression d'un message source cherche ses
 * copies par cette colonne, et, depuis le partiel `Message` (annonces GETI),
 * elle part pour tout message supprimé hors cache, de tout serveur — sans
 * index, un balayage de la table à chaque suppression.
 */
export const DPMSG_OG_INDEX = `CREATE INDEX IF NOT EXISTS idx_dpmsg_id_og ON DPMsg (id_og);`;

/**
 * Index de `DPMsg.date` : purge des relais expirés, compteurs et courbes de
 * l'API interne (`/internal/stats`, `/kpis`, `/activity`) lisent une fenêtre
 * de dates au lieu de parcourir toute la table.
 */
export const DPMSG_DATE_INDEX = `CREATE INDEX IF NOT EXISTS idx_dpmsg_date ON DPMsg (date);`;

/**
 * Index `(id_channel, date)` de `DPMsg` : relais d'un serveur sur la fenêtre
 * et dernier relais (`/internal/servers`), avec `idx_channelpartner_guild`.
 * Seul, il ne sert à rien : sans l'index de serveur, SQLite parcourt `DPMsg`.
 */
export const DPMSG_CHANNEL_DATE_INDEX = `CREATE INDEX IF NOT EXISTS idx_dpmsg_channel_date ON DPMsg (id_channel, date);`;

/** Table `ChannelPartner` (sans effet si elle existe déjà). */
export const CHANNEL_PARTNER_TABLE = `CREATE TABLE IF NOT EXISTS ChannelPartner
           (
             id_channel
               TEXT
               PRIMARY
                 KEY,
             id_guild
               TEXT
           );`;

/**
 * Index de `ChannelPartner.id_guild` : salons d'un serveur (retrait d'un
 * serveur, `/internal/servers` avec `idx_dpmsg_channel_date`).
 */
export const CHANNEL_PARTNER_GUILD_INDEX = `CREATE INDEX IF NOT EXISTS idx_channelpartner_guild ON ChannelPartner (id_guild);`;

/** Table `Service` (sans effet si elle existe déjà). */
export const SERVICE_TABLE = `CREATE TABLE IF NOT EXISTS Service
           (
             id_service
               INTEGER
               PRIMARY
                 KEY
               AUTOINCREMENT,
             name
               TEXT
               NOT
                 NULL
           );`;

/** Table `ChannelPartnerService` (sans effet si elle existe déjà). */
export const CHANNEL_PARTNER_SERVICE_TABLE = `CREATE TABLE IF NOT EXISTS ChannelPartnerService
           (
             id_channel
               TEXT
               NOT
                 NULL,
             id_service
               INTEGER
               NOT
                 NULL,
             PRIMARY
               KEY
               (
                id_channel,
                id_service
                 )
           );`;

/** Table `Ban` (sans effet si elle existe déjà). */
export const BAN_TABLE = `CREATE TABLE IF NOT EXISTS Ban
           (
             id_user
               TEXT
               PRIMARY
                 KEY,
             id_moderator
               TEXT
               NOT
                 NULL,
             id_reason
               TEXT
               NOT
                 NULL,
             date
               DATETIME
               DEFAULT
                 CURRENT_TIMESTAMP,
             id_reason_owner TEXT,
             id_notice_admin TEXT,
             id_notice_user TEXT,
             notice_user_at INTEGER
           );`;

/** Table `Ranks` (sans effet si elle existe déjà). */
export const RANKS_TABLE = `CREATE TABLE IF NOT EXISTS Ranks
           (
             id_rank INTEGER PRIMARY KEY AUTOINCREMENT,
             name    TEXT NOT NULL
           );`;

/** Table `ChannelPartnerRank` (sans effet si elle existe déjà). */
export const CHANNEL_PARTNER_RANK_TABLE = `CREATE TABLE IF NOT EXISTS ChannelPartnerRank
           (
               id_channel TEXT    NOT NULL,
               id_rank    INTEGER NOT NULL,
               PRIMARY KEY (id_channel, id_rank)
           );`;

/** Table `AdhesionInterval` (sans effet si elle existe déjà). */
export const ADHESION_INTERVAL_TABLE = `CREATE TABLE IF NOT EXISTS AdhesionInterval
            (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                message TEXT NOT NULL ,
                guild_id TEXT NOT NULL,
                channel_id TEXT,
                member_id TEXT,
                role_id TEXT,
                author_id TEXT NOT NULL,
                interval_days INTEGER NOT NULL,
                iteration INTEGER NOT NULL DEFAULT -1,
                nextTransmission DATETIME DEFAULT CURRENT_TIMESTAMP
           );`;

/** Table `RoleAdmin` (sans effet si elle existe déjà). */
export const ROLE_ADMIN_TABLE = `CREATE TABLE IF NOT EXISTS RoleAdmin
          (
            guild_id TEXT NOT NULL PRIMARY KEY,
            role_id TEXT NOT NULL
          );
        `;

/** Table `ServerModule` (sans effet si elle existe déjà). */
export const SERVER_MODULE_TABLE = `CREATE TABLE IF NOT EXISTS ServerModule
          (
            id_guild TEXT NOT NULL,
            module_key TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (id_guild, module_key)
          );
        `;

/** Table `FeedEvent` (sans effet si elle existe déjà). */
export const FEED_EVENT_TABLE = `CREATE TABLE IF NOT EXISTS FeedEvent
          (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts DATETIME DEFAULT CURRENT_TIMESTAMP,
            type TEXT NOT NULL,
            source TEXT,
            target TEXT,
            summary TEXT NOT NULL
          );
        `;

/** Table `DailySnapshot` (sans effet si elle existe déjà). */
export const DAILY_SNAPSHOT_TABLE = `CREATE TABLE IF NOT EXISTS DailySnapshot
          (
            date TEXT PRIMARY KEY,
            servers_count INTEGER NOT NULL DEFAULT 0,
            channels_count INTEGER NOT NULL DEFAULT 0,
            messages_count INTEGER NOT NULL DEFAULT 0,
            relays_count INTEGER NOT NULL DEFAULT 0
          );
        `;

/** Table `Scrim` (sans effet si elle existe déjà). */
export const SCRIM_TABLE = `CREATE TABLE IF NOT EXISTS Scrim
          (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            id_author TEXT NOT NULL,
            game TEXT NOT NULL,
            level TEXT NOT NULL,
            id_guild TEXT,
            date DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `;

/** Table `Recrute` (sans effet si elle existe déjà). */
export const RECRUTE_TABLE = `CREATE TABLE IF NOT EXISTS Recrute
          (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            id_author TEXT NOT NULL,
            role TEXT NOT NULL,
            id_guild TEXT,
            date DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `;

/**
 * Index `(id_author, date)` de `Scrim` et `Recrute` : le quota de `/scrim` et
 * `/recrute` (`check/searchCooldown.ts`) cherche à chaque appel, refusé
 * compris, la dernière publication d'un auteur — sans index, deux balayages
 * de la table par essai, sous le verrou d'écriture de SQLite.
 */
export const SCRIM_AUTHOR_INDEX = `CREATE INDEX IF NOT EXISTS idx_scrim_author_date ON Scrim (id_author, date);`;

/** Index `(id_author, date)` de `Recrute` (voir {@link SCRIM_AUTHOR_INDEX}). */
export const RECRUTE_AUTHOR_INDEX = `CREATE INDEX IF NOT EXISTS idx_recrute_author_date ON Recrute (id_author, date);`;

/**
 * `/link` a été retirée : elle promettait une liaison que le site n'a
 * jamais su recevoir, et sa table ne gardait plus que des identifiants
 * Discord et des codes expirés. La supprimer efface les lignes des
 * bases qui tournent ; aucune ne sera plus jamais écrite.
 */
export const DROP_USER_LINK = "DROP TABLE IF EXISTS UserLink";

/**
 * Modules retirés : `oauth` n'existait que pour `/link`, `notifications`
 * et `stats` n'étaient relus par aucune commande. Leurs préférences,
 * qu'aucun code ne relit plus, partent avec eux.
 */
export const PURGE_RETIRED_MODULES = "DELETE FROM ServerModule WHERE module_key IN ('oauth', 'notifications', 'stats')";

/** Table `ServerInvite` (sans effet si elle existe déjà). */
export const SERVER_INVITE_TABLE = `CREATE TABLE IF NOT EXISTS ServerInvite
          (
            id_guild TEXT PRIMARY KEY,
            invite_url TEXT NOT NULL,
            set_by TEXT,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `;

/**
 * Role arbitre d'un serveur : destinataires des signalements de probleme
 * pousses par l'app web sur /internal/notify/referees. Une ligne par
 * serveur, definie par la commande /set-referee-role.
 */
export const REFEREE_ROLE_TABLE = `CREATE TABLE IF NOT EXISTS RefereeRole
          (
            id_guild TEXT PRIMARY KEY,
            id_role TEXT NOT NULL,
            set_by TEXT,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `;

/**
 * Instantane de frequentation du site, pousse par l'app web sur
 * /internal/site-visits. Une seule ligne (id = 1) : le bot ne conserve
 * que la derniere mesure, l'historique restant du cote du site.
 */
export const SITE_VISIT_TABLE = `CREATE TABLE IF NOT EXISTS SiteVisit
          (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            total_visits INTEGER NOT NULL DEFAULT 0,
            unique_visitors INTEGER NOT NULL DEFAULT 0,
            visits_24h INTEGER NOT NULL DEFAULT 0,
            unique_24h INTEGER NOT NULL DEFAULT 0,
            visits_7d INTEGER NOT NULL DEFAULT 0,
            unique_7d INTEGER NOT NULL DEFAULT 0,
            visits_30d INTEGER NOT NULL DEFAULT 0,
            unique_30d INTEGER NOT NULL DEFAULT 0,
            identified_visitors INTEGER NOT NULL DEFAULT 0,
            first_visit_at DATETIME,
            last_visit_at DATETIME,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `;

/**
 * Scrims et recherches de plus de 30 jours, repliés en nombres : ni
 * auteur, ni ordre, ni heure (voir `anonymizeActivityAuthors`).
 */
export const ACTIVITY_DAILY_TABLE = `CREATE TABLE IF NOT EXISTS ActivityDaily
          (
            kind TEXT NOT NULL,
            day TEXT NOT NULL,
            id_guild TEXT NOT NULL DEFAULT '',
            detail TEXT NOT NULL DEFAULT '',
            count INTEGER NOT NULL,
            PRIMARY KEY (kind, day, id_guild, detail)
          );
        `;

/**
 * Application Discord propriétaire de cette base (une ligne). Le
 * rattrapage des serveurs quittés s'y fie avant tout effacement : un bot
 * lancé avec un autre jeton sur cette base verrait un cache qui ne la
 * décrit pas, et oublierait tout le réseau.
 */
export const BOT_OWNER_TABLE = `CREATE TABLE IF NOT EXISTS BotOwner
          (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            application_id TEXT NOT NULL
          );
        `;

/**
 * Liens d'un tournoi BlueGenji (règlements, formulaire de cast) remplacés
 * par `/set-tournoi-lien`. Une ligne par lien modifié : un lien absent vaut
 * sa valeur par défaut (`tournament/tournamentLinks.ts`). Ni serveur ni
 * auteur : ce réglage appartient au réseau, pas à un serveur.
 */
export const TOURNAMENT_LINK_TABLE = `CREATE TABLE IF NOT EXISTS TournamentLink
          (
            kind TEXT PRIMARY KEY,
            url TEXT NOT NULL,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `;

/**
 * Salons vocaux d'équipe créés par le bot pour un match (MATCH-VOICE,
 * `voice/matchVoice.ts`). Seul ce que la table énumère peut être supprimé :
 * un salon que le bot n'a pas créé n'y entre jamais. `voice_key` est la clé
 * d'idempotence fournie par le site (`match:<id>:team:<id>`), les dates des
 * instants en millisecondes. Ni nom d'équipe ni membre : le site les garde.
 */
export const MATCH_VOICE_CHANNEL_TABLE = `CREATE TABLE IF NOT EXISTS MatchVoiceChannel
          (
            channel_id TEXT PRIMARY KEY,
            voice_key TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL,
            released_at INTEGER
          );
        `;

/**
 * Avis d'exclusion remis à un exclu qui n'ont pas pu être retirés (Discord
 * indisponible à la levée, ou au remplacement par l'avis du jour). La purge de
 * nuit les réessaie (`retryBanNoticeWithdrawals`) pendant 30 jours au plus
 * (comptés sur l'horloge du serveur, depuis la date notée).
 * Seuls les identifiants Discord (compte, message) et l'instant (ms).
 */
export const BAN_NOTICE_WITHDRAWAL_TABLE = `CREATE TABLE IF NOT EXISTS BanNoticeWithdrawal
          (
            id_user TEXT NOT NULL,
            id_message TEXT NOT NULL,
            queued_at INTEGER NOT NULL,
            PRIMARY KEY (id_user, id_message)
          );
        `;

/**
 * Absences déclarées (`/absence`) : la plage `[start_date, end_date]` (bornes
 * `AAAA-MM-JJ` incluses), le serveur où elle vaut (ses rôles servent au rappel
 * automatique) et l'identifiant de la ligne publiée au salon « Absences »
 * (`id_message`), pour la barrer à l'annulation. Seul ce qui sert au rappel :
 * un identifiant de membre, des dates, un identifiant de message — aucun texte
 * libre n'est collecté. La table ne garde que les
 * absences en cours ou à venir : celles dont le dernier jour est passé sont
 * purgées la nuit (`privacy/dataRetention.ts`), la ligne du salon restant, elle,
 * en place (le registre est définitif).
 */
export const ABSENCE_TABLE = `CREATE TABLE IF NOT EXISTS Absence
          (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            id_user TEXT NOT NULL,
            id_guild TEXT NOT NULL,
            start_date TEXT NOT NULL,
            end_date TEXT NOT NULL,
            id_message TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
        `;
