# API interne : jeton et quotas

Détail interne de `doc/internal-api.md` (public, servi sur `/bot/docs` : on n'y met que le contrat).

## Jeton (`INTERNAL_API_TOKEN`)

Lu sans espaces autour, de la même façon par toutes les routes (`internalApiToken`). L'API **échoue fermée** : toutes les routes internes répondent **503** `INTERNAL_API_TOKEN_NOT_CONFIGURED` quand le jeton est

- absent, ou fait d'espaces seulement ;
- trop faible pour 256 bits d'après le plus petit alphabet qui l'écrit (`internalApiTokenBits`, `=` final non compté) : 4 bits par caractère s'il n'est fait que d'hexadécimal, séparateurs `-` `_` `.` `:` retirés (64 chiffres, `openssl rand -hex 32`) ; 5 s'il n'est fait que de chiffres et de lettres d'une seule casse (base32, mots en minuscules) ; 6 en base64 / base64url (43 caractères, `openssl rand -base64 32`) ; 4 pour tout autre alphabet. Les formes visiblement faibles valent ce qu'elles valent : lettres seules (phrase de passe, `Mon_Secret_…`, `MonSecret…`) 2 bits par lettre ; un début repris à la fin sur 8 caractères ou plus (motif répété, `abab…`) ne compte que le motif ; moins de 10 caractères distincts, au plus `log2(distincts)` bits par caractère (64 chiffres hexadécimaux tirés au hasard en ont 16 ; moins de 10, une chance sur mille milliards) — le bot ne verrouille rien après des essais ratés, un jeton court se devinerait par essais en masse. C'est une borne haute : seul un tirage aléatoire (`openssl rand`) donne vraiment ces 256 bits ;
- égal à `SITE_INTERNAL_TOKEN` (chaque sens a son secret : une fuite d'un sens ne doit pas ouvrir l'autre).

Le démarrage l'écrit dans pm2 (jamais la valeur, seulement sa longueur et les bits comptés) et l'envoie en alerte au salon de logs. Comparaison en temps constant (`timingSafeEqual`).

**Avant de déployer** un bot qui durcit ces règles : vérifier la longueur et la distinction du jeton de production (noms et longueurs seulement, jamais les valeurs), sinon le site perd le bot (503 partout). Faire tourner un jeton : `INTERNAL_API_TOKEN` du bot et `BOT_INTERNAL_TOKEN` du site ensemble (le site s'en sert aussi de sel par défaut des empreintes de visite et d'arbitre, sans `VISIT_HASH_SALT`).

**Développement local seulement** : `INTERNAL_API_ALLOW_NO_TOKEN=1` **et** `NODE_ENV=development`, sur la boucle locale, laisse passer les requêtes sans jeton quand `INTERNAL_API_TOKEN` est absent (ligne pm2 au démarrage). La production du bot ne définit pas `NODE_ENV` (`node dist/main.js`) : un test « hors production » n'y garderait rien, d'où l'exigence positive. `POST /internal/announce/live` et `POST /internal/sancturai/notify` exigent le jeton même alors.

## Quotas (`src/internalApi/routeQuotas.ts`)

Défense en profondeur, en mémoire (remis à zéro au redémarrage), chaque borne au-dessus de ce que le site demande en temps normal. Vérifiés après le jeton et avant la lecture du corps. Au-delà : **429** `RATE_LIMITED`, `Retry-After` en secondes.

- Jeton faux : 120 refus 401 par minute toutes routes confondues (`FAILED_AUTH_PER_MINUTE`), au-delà 429 ; la comparaison a toujours lieu, un appelant au bon jeton n'est jamais refusé pour cela. Le vrai rempart reste la force du jeton.
- Chaque route déclarée de l'application est enregistrée au démarrage (`registerRouteKeys(appRouteKeys(app))`) : tout autre chemin (404 inventé, paramètre non numérique) partage un seul quota (`OTHER_ROUTES_KEY`, 120 par minute, compteur à part qui ne prend rien au quota global) — des chemins inventés n'affament pas les vraies routes et n'y versent jamais une route réelle.
- 600 requêtes par minute et par route (méthode et chemin tel qu'Express le route — `baseUrl` + `path`, sans hôte même pour une cible en forme absolue —, en minuscules, `HEAD` compté comme `GET`, identifiants numériques ramenés à `:id`, `moduleKey` à son motif : une variante d'écriture n'ouvre pas un quota neuf), 3 000 toutes routes confondues.
- Bornes plus serrées pour les routes qui font écrire le bot à des personnes : `POST /internal/notify/dm` 120 appels par minute **et** 3 000 destinataires par dix minutes (un lot entier ou rien ; rendus si rien n'est parti — serveur BlueGenji injoignable, échec levé avant le premier envoi ; jamais après des envois ; `Retry-After` = délai réel avant que le lot tienne), rendus aussi quand rien n'est parti du tout (`sent` à 0 : tous introuvables ou injoignables, Discord en panne) ; `notify/referees`, `notify/leadership` et `sancturai/notify` 60 par minute, et les messages privés des alertes au staff (arbitres, direction) bornés à 1 500 par dix minutes (`STAFF_ALERT_DMS_PER_WINDOW`, budget à part des rappels, imputé après l'envoi ; plein, l'alerte suivante est refusée en 429) ; `announce/live` 30 par minute ; `POST /internal/voice/channels` 240 par minute (un salon Discord créé par appel) ; `POST /internal/log` 300 par minute (le site regroupe déjà ses lignes).
- 64 flux `GET /internal/feed/stream` ouverts en même temps (le site en tient 40 au plus).
- **`GET /internal/stats` échappe aux quotas ordinaires** (`CACHED_ROUTES`) : la page publique `/bot` du site la suit, plafonnée par IP seulement ; un 429 y compterait comme un échec au coupe-circuit du site, et un afflux de visiteurs suffirait à couper les rappels de match. Son coût est borné par un cache de 30 s (`STATS_CACHE_MS`, un seul calcul en vol) ; un plafond propre de 6 000 par minute (`CACHED_ROUTE_REQUESTS_PER_MINUTE`, compteur à part qui ne prend rien au quota global) borne une boucle ou un jeton fuité.
- La limite de 3 000 destinataires ne s'atteint pas en usage normal : le bot écrit un destinataire après l'autre au rythme de Discord, et le site envoie par lots (rappels de match, annonces RGPD par 20 comptes par minute). Un 429 y dit une boucle, que le coupe-circuit du site a raison d'arrêter.

Les quotas de la connexion par code (`authQuotas.ts` : `BOT_RESOLVE_BUSY`, `TOO_MANY_CODE_REQUESTS`) sont plus serrés et gardent leurs codes. Le site traite tout refus comme un bot occupé (meilleur effort, coupe-circuit).

### Coût par requête (revue performance)

- Les quotas (`createRateLimiter`) tiennent les dates d'une clé dans un tableau croissant avec un indice de tête : contrôle sans allocation ni balayage, compactage amorti. Le budget de destinataires (`createBulkWindowBudget`) garde un seau par appel, pas une date par place.
- Les clés de route : chemin au-delà de 200 caractères, ou absent des routes enregistrées, tombe dans un seul quota commun (`OTHER_ROUTES_KEY`) ; sans routes enregistrées (tests), au-delà de 256 clés distinctes, sauf les routes à borne propre ou en cache. Un petit cache chemin brut → clé évite le recalcul.
- La force d'`INTERNAL_API_TOKEN` et le condensat du jeton attendu sont calculés une fois par valeur lue, pas à chaque requête.
- Un échec du calcul de `/internal/stats` est rendu tel quel 5 s (`STATS_FAILURE_CACHE_MS`, comptées depuis la fin du calcul, comme la durée de vie d'une valeur) : une base verrouillée n'est pas réinterrogée au rythme des visites.
- Le flux d'activité : la fermeture est observée dès l'ouverture ; fermé pendant la lecture de l'historique, il ne s'abonne pas et n'arme aucune minuterie.
