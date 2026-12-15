/**
 * Schéma de la base du bot **en production** (relevé le 2026-12-14, `.schema`,
 * sans aucune donnée), bâtie en partie à la main. Base de départ du test de
 * migration (`bdd/prodSchemaMigration.test.ts`) : le code doit ouvrir cette base
 * sans perdre une ligne. `sqlite_sequence`, créée par SQLite lui-même, est omise.
 */
export const PROD_BOT_SCHEMA = `
CREATE TABLE ChannelPartner
         (
           id_channel
           TEXT
           PRIMARY
           KEY,
           id_guild
           TEXT
         , region INTEGER DEFAULT 0 CHECK (region BETWEEN 0 AND 8));
CREATE TABLE Service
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
         );
CREATE TABLE ChannelPartnerService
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
          );
CREATE TABLE MessageService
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
            );
CREATE TABLE Ban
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
             CURRENT_TIMESTAMP
           , id_reason_owner TEXT, id_notice_admin TEXT, id_notice_user TEXT, notice_user_at INTEGER);
CREATE TABLE OGMsg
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
            );
CREATE TABLE DPMsg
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
            );
CREATE TABLE Ranks
           (
             id_rank INTEGER PRIMARY KEY AUTOINCREMENT,
             name    TEXT NOT NULL
           );
CREATE TABLE ChannelPartnerRank
           (
               id_channel TEXT    NOT NULL,
               id_rank    INTEGER NOT NULL,
               PRIMARY KEY (id_channel, id_rank)
           );
CREATE TABLE AdhesionInterval
            (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                message TEXT,
                guild_id TEXT,
                channel_id TEXT,
                member_id TEXT,
                role_id TEXT,
                author_id TEXT,
                interval_days INTEGER NOT NULL,
                iteration INTEGER NOT NULL DEFAULT -1,
                nextTransmission DATETIME DEFAULT CURRENT_TIMESTAMP
           );
CREATE TABLE RoleAdmin
          ( 
            guild_id TEXT NOT NULL PRIMARY KEY,
            role_id TEXT NOT NULL
          );
CREATE TABLE ServerModule
          (
            id_guild TEXT NOT NULL,
            module_key TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (id_guild, module_key)
          );
CREATE TABLE FeedEvent
          (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts DATETIME DEFAULT CURRENT_TIMESTAMP,
            type TEXT NOT NULL,
            source TEXT,
            target TEXT,
            summary TEXT NOT NULL
          );
CREATE TABLE DailySnapshot
          (
            date TEXT PRIMARY KEY,
            servers_count INTEGER NOT NULL DEFAULT 0,
            channels_count INTEGER NOT NULL DEFAULT 0,
            messages_count INTEGER NOT NULL DEFAULT 0,
            relays_count INTEGER NOT NULL DEFAULT 0
          );
CREATE TABLE Scrim
          (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            id_author TEXT NOT NULL,
            game TEXT NOT NULL,
            level TEXT NOT NULL,
            id_guild TEXT,
            date DATETIME DEFAULT CURRENT_TIMESTAMP
          );
CREATE TABLE Recrute
          (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            id_author TEXT NOT NULL,
            role TEXT NOT NULL,
            id_guild TEXT,
            date DATETIME DEFAULT CURRENT_TIMESTAMP
          );
CREATE TABLE ServerInvite
          (
            id_guild TEXT PRIMARY KEY,
            invite_url TEXT NOT NULL,
            set_by TEXT,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
CREATE TABLE SiteVisit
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
CREATE TABLE RefereeRole
          (
            id_guild TEXT PRIMARY KEY,
            id_role TEXT NOT NULL,
            set_by TEXT,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
CREATE TABLE ActivityDaily
          (
            kind TEXT NOT NULL,
            day TEXT NOT NULL,
            id_guild TEXT NOT NULL DEFAULT '',
            detail TEXT NOT NULL DEFAULT '',
            count INTEGER NOT NULL,
            PRIMARY KEY (kind, day, id_guild, detail)
          );
CREATE TABLE BotOwner
          (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            application_id TEXT NOT NULL
          );
CREATE TABLE TournamentLink
          (
            kind TEXT PRIMARY KEY,
            url TEXT NOT NULL,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
CREATE TABLE MatchVoiceChannel
          (
            channel_id TEXT PRIMARY KEY,
            voice_key TEXT NOT NULL UNIQUE,
            created_at INTEGER NOT NULL,
            released_at INTEGER
          );
CREATE TABLE BanNoticeWithdrawal
          (
            id_user TEXT NOT NULL,
            id_message TEXT NOT NULL,
            queued_at INTEGER NOT NULL,
            PRIMARY KEY (id_user, id_message)
          );
CREATE INDEX idx_dpmsg_id_og ON DPMsg (id_og);
CREATE TABLE Absence
          (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            id_user TEXT NOT NULL,
            id_guild TEXT NOT NULL,
            start_date TEXT NOT NULL,
            end_date TEXT NOT NULL,
            id_message TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
          );
CREATE INDEX idx_scrim_author_date ON Scrim (id_author, date);
CREATE INDEX idx_recrute_author_date ON Recrute (id_author, date);
`;
