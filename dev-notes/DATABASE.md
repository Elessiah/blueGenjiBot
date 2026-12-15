# Base SQLite du bot : schéma, index, performances

Le code est la **seule source** du schéma : `src/bdd/schema.ts` (texte SQL) et `Bdd.schemaSteps()` (ordre joué à chaque ouverture). Une base vide en sort au schéma de la production ; une base existante y est remise à niveau sans reconstruction (`CREATE … IF NOT EXISTS`, colonnes ajoutées par `ALTER TABLE` après vérification). Le test `tests/bdd/prodSchemaMigration.test.ts` part du schéma relevé en production (`tests/fixtures/prodBotSchema.ts`, schéma seul, aucune donnée), y met une ligne synthétique par table, ouvre la base par le code et vérifie qu'aucune ligne n'est perdue ni modifiée, que les index et le WAL sont posés, et qu'une seconde ouverture ne change plus rien.

## Écarts avec la production (relevé du 2026-12-14)

La base de production a été en partie bâtie à la main. Deux écarts restaient :

- **`ChannelPartner.region`** : `CHECK (region BETWEEN 0 AND 8)` en production, `0..5` dans le code. Le code reprend `0..8` : une base neuve a le schéma de la production. Les régions réelles vont de 0 à 4 ; une base créée avec `0..5` les accepte toutes, rien n'est reconstruit.
- **`AdhesionInterval`** : `message`, `guild_id` et `author_id` sont nullables en production, `NOT NULL` dans le code. Gardé tel quel : le code n'y écrit jamais `NULL` (`message ?? ""`), et reconstruire la table pour relâcher une contrainte jamais sollicitée n'apporterait rien. Une base neuve est donc un peu plus stricte que la production, sans écart de comportement.

## Lignes orphelines

- **`MessageService` sans `OGMsg`** (563 sur 564 en production) : le service d'une annonce était écrit **avant** le relais, et `OGMsg` seulement s'il réussissait. Une annonce relayée nulle part laissait donc une ligne que la purge à 7 jours, qui passe par `OGMsg`, n'atteignait jamais. Corrigé : `MessageService` s'écrit dans `manageServiceSuccess`, après `OGMsg` (retentée une fois si la base la refuse : sans elle, l'annonce ne compterait pas dans le délai de 2 h de `checkCooldown`) ; `Bdd.purgeRelayOrphans` efface le stock chaque nuit (et au démarrage).
- **`ChannelPartnerRank` sans `ChannelPartner`** (278 sur 658) : un filtre de rang peut précéder `/assign-channel` (décision d'origine, gardée), mais il ne porte pas de serveur : ni `forgetGuild` au départ d'un serveur, ni une suppression de salon pendant un arrêt ne l'atteignaient, et l'ancien code ne retirait pas les filtres avec le salon. Corrigé par `forgetStaleRankFilters` (`privacy/dataRetention.ts`) : chaque nuit (au plus 1 000 relectures Discord par passe ; au-delà, la fenêtre, sur la liste triée par salon, avance d'un lot par jour, calée sur la date et non sur un compteur en mémoire qu'un redémarrage remettrait à zéro : toute la liste est relue en `ceil(n / 1000)` jours ; la production en compte moins de 700), le filtre d'un salon non relayé est effacé si le salon n'est plus en cache et que Discord répond « salon inconnu » ou « accès manquant » (serveur quitté) ; toute autre erreur le garde pour la nuit suivante ; tant qu'un serveur rejoint est indisponible (ses salons répondraient aussi « accès manquant »), seuls les « salon inconnu » partent, les « accès manquant » attendent la passe suivante, avec une alerte quand le report dure depuis trois jours, renouvelée tous les trois jours tant qu'il dure (une durée, pas un nombre de passes : le démarrage et une restauration en jouent aussi). Au départ d'un serveur, `eraseGuild` efface en une instruction les filtres non relayés de ses salons : discord.js vide `guild.channels.cache` **avant** d'émettre `guildDelete`, la liste est donc relevée au paquet `GUILD_DELETE` (évènement `raw`, `privacy/departedGuildChannels.ts`). Un départ pendant un arrêt est rattrapé par la passe de ménage du démarrage (`forgetStaleRankFilters`, « accès manquant »). Le filtre d'un salon toujours visible mais non relayé reste (il peut précéder `/assign-channel`) jusqu'à ce que les administrateurs le changent. `id_channel` est `NOT NULL` : aucun filtre sans salon.

## Réglages et index

| Réglage / index | Sert à |
| --- | --- |
| `journal_mode = WAL` | une écriture ne réécrit plus le fichier principal sous verrou exclusif ; une lecture ne bloque plus une écriture |
| `synchronous = NORMAL` | réglage recommandé en WAL : cohérent après une coupure, seules les dernières transactions validées peuvent manquer. Posé par `Bdd.enableWal` **seulement** si le mode obtenu est `wal` : dans un autre mode (passage refusé), `FULL` reste en place |
| `idx_dpmsg_date` | purge des relais expirés, `/internal/stats`, `/kpis`, `/activity` (fenêtre `date >= date('now', ?, '+1 day')` : une fonction sur la colonne, `date(date)`, ne s'en servait pas ; `relayActivitySql.test.ts` fixe le plan) |
| `idx_dpmsg_channel_date` + `idx_channelpartner_guild` | `/internal/servers` (relais par serveur) ; l'un sans l'autre ne sert à rien |
| `idx_dpmsg_id_og`, `idx_scrim_author_date`, `idx_recrute_author_date` | déjà présents |

**Sauvegardes et WAL** : la copie de nuit (`sqlite3 .backup`, API de sauvegarde en ligne) et `VACUUM INTO` (`Bdd.backupTo`) emportent les pages encore dans le `-wal` ; l'archive ne contient que `database.sqlite`, qui s'ouvre seul (vérifié, y compris par `validateSqliteFile`). La restauration (`/restore-backup`) efface les `-wal`/`-shm`/`-journal` de l'ancienne base, et aussi ceux de la base restaurée quand elle remet la copie de secours après un échec ; une restauration à la main les efface d'abord (`doc/backup-onedrive.md`) : SQLite ne vérifie pas à quelle base appartient un `-wal`. `scripts/backup-onedrive.sh` n'a pas changé.

**WAL et effacement** : `secure_delete` n'écrase que le fichier principal. `journal_size_limit = 0` et `Bdd.truncateWal` (`wal_checkpoint(TRUNCATE)`), joué après `eraseGuild` (`guildDelete`) et à la fin de chaque passe de ménage, ramènent le `-wal` à zéro octet : l'ancienne image d'une page effacée n'y reste pas. Le point de contrôle passe par une connexion à part sans délai d'attente (`busy_timeout = 0`) : occupé, il est retenté quatre fois à 250 ms d'intervalle (un relais qui écrit libère vite le verrou), puis rend « partiel » au lieu de bloquer le relais jusqu'à 10 s. Les connexions à part (repli de nuit, normalisation, point de contrôle) sont attendues par `resetBddInstance` : une restauration n'écrase plus le fichier sous une transaction de nuit en cours ; une connexion à part dont la fermeture a échoué (notée dans pm2, sans changer le résultat du travail) fait refuser toute restauration jusqu'au redémarrage. Avant d'écraser le fichier, la restauration vide le `-wal` (`drainWalBeforeOverwrite`, `wal_checkpoint(TRUNCATE)`, 5 s d'attente) : un autre programme connecté (le `sqlite3 .backup` de nuit) qui fermerait le dernier rejouerait sinon l'ancien journal sur la base restaurée ; s'il tient encore le journal, la restauration est refusée sans rien écraser. La restauration échoue (et le dit) si un ancien journal ne peut pas être effacé ; seul un journal absent est ignoré. Si, après la remise en place de la copie de secours, un journal reste encore, la base n'est **pas** rouverte (elle le rejouerait) : le bot reste en pause de restauration jusqu'à ce que le journal soit effacé à la main et le bot relancé. `Bdd.enableWal` relit le mode obtenu et signale un passage refusé (base tenue par une autre connexion).

## Mesures (base synthétique : 300 salons, 50 serveurs, 44 000 relais, 50 000 `MessageService`, 10 000 évènements, 2 ans d'instantanés)

Médiane (ms), requêtes par opération :

| Opération | Avant | Après |
| --- | --- | --- |
| Relais d'une annonce (45 salons) | 216 ms, 178 requêtes | 9 ms, 54 requêtes |
| Ajout + retrait d'un salon | 18 ms | 0,7 ms |
| Purge des relais expirés | 9,3 ms | 0,7 ms |
| Instantané quotidien | 10 ms | 0,8 ms |
| `/internal/stats` | 12 ms | 3,4 ms |
| `/internal/kpis` | 35 ms | 15 ms |
| `/internal/servers` (50 serveurs) | 3 793 ms | 36 ms |
| `/internal/activity` | 30 ms | 19 ms |

Essayé puis écarté : regrouper les trois requêtes par serveur de `/internal/servers` en trois requêtes `GROUP BY` (121 ms contre 38 ms avec les index : le parcours groupé de toute la fenêtre coûte plus que 150 lectures indexées) ; des index sur `OGMsg` (table de 7 jours, lectures déjà sous 0,3 ms) ; les clés étrangères avec `ON DELETE CASCADE` (reconstruction de toutes les tables liées en production, clés `TEXT` nullables, et les filtres de rang précèdent volontairement leur salon).

## Règles pour une nouvelle requête

- Toute lecture sur une plage de dates ou par serveur passe par un index : vérifier avec `EXPLAIN QUERY PLAN` qu'elle ne dit pas `SCAN` sur `DPMsg`, `OGMsg` ou `ChannelPartner`.
- Un nouvel index s'écrit `CREATE INDEX IF NOT EXISTS` dans `schema.ts` et s'ajoute à `schemaSteps()` (empreinte de `initDatabaseSql.test.ts` à mettre à jour).
- Pas de requête par élément dans une boucle quand une seule lecture suffit (`partnerRankMatcher` lit les filtres de rang de tous les salons cibles en une fois).
- `NOT EXISTS` plutôt que `NOT IN` contre une colonne qui admet `NULL`.
- Une écriture qui dépend d'une autre ne précède jamais son succès (cause des `MessageService` orphelins).
