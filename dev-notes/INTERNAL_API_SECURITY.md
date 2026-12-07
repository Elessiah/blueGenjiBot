# API interne : jeton et quotas

Détail interne de `doc/internal-api.md` (public, servi sur `/bot/docs` : on n'y met que le contrat).

## Jeton (`INTERNAL_API_TOKEN`)

Lu sans espaces autour, de la même façon par toutes les routes (`internalApiToken`). L'API **échoue fermée** : toutes les routes internes répondent **503** `INTERNAL_API_TOKEN_NOT_CONFIGURED` quand le jeton est

- absent, ou fait d'espaces seulement ;
- trop court pour 256 bits : 64 caractères s'il n'est fait que d'hexadécimal (`openssl rand -hex 32`), 43 sinon (base64, `openssl rand -base64 32`) — le bot ne verrouille rien après des essais ratés, un jeton court se devinerait par essais en masse ;
- égal à `SITE_INTERNAL_TOKEN` (chaque sens a son secret : une fuite d'un sens ne doit pas ouvrir l'autre).

Le démarrage l'écrit dans pm2 (jamais la valeur, seulement sa longueur) et l'envoie en alerte au salon de logs. Comparaison en temps constant (`timingSafeEqual`).

**Avant de déployer** un bot qui durcit ces règles : vérifier la longueur et la distinction du jeton de production (noms et longueurs seulement, jamais les valeurs), sinon le site perd le bot (503 partout). Faire tourner un jeton : `INTERNAL_API_TOKEN` du bot et `BOT_INTERNAL_TOKEN` du site ensemble (le site s'en sert aussi de sel par défaut des empreintes de visite et d'arbitre, sans `VISIT_HASH_SALT`).

**Développement local seulement** : `INTERNAL_API_ALLOW_NO_TOKEN=1` **et** `NODE_ENV=development`, sur la boucle locale, laisse passer les requêtes sans jeton quand `INTERNAL_API_TOKEN` est absent (ligne pm2 au démarrage). La production du bot ne définit pas `NODE_ENV` (`node dist/main.js`) : un test « hors production » n'y garderait rien, d'où l'exigence positive. `POST /internal/announce/live` et `POST /internal/sancturai/notify` exigent le jeton même alors.

## Quotas (`src/internalApi/routeQuotas.ts`)

Défense en profondeur, en mémoire (remis à zéro au redémarrage), chaque borne au-dessus de ce que le site demande en temps normal. Vérifiés après le jeton et avant la lecture du corps. Au-delà : **429** `RATE_LIMITED`, `Retry-After` en secondes.

- 600 requêtes par minute et par route (méthode et chemin en minuscules, `HEAD` compté comme `GET`, identifiants numériques ramenés à `:id` : une variante de casse n'ouvre pas un quota neuf), 3 000 toutes routes confondues.
- Bornes plus serrées pour les routes qui font écrire le bot à des personnes : `POST /internal/notify/dm` 120 appels par minute **et** 3 000 destinataires par dix minutes (un lot entier ou rien ; rendus si rien n'est parti — serveur BlueGenji injoignable, échec levé ; `Retry-After` = délai réel avant que le lot tienne), `notify/referees`, `notify/leadership` et `sancturai/notify` 60 par minute, `announce/live` 30 par minute.
- 64 flux `GET /internal/feed/stream` ouverts en même temps (le site en tient 40 au plus).
- **`GET /internal/stats` échappe aux quotas de requêtes** (`CACHED_ROUTES`) : la page publique `/bot` du site la suit, plafonnée par IP seulement ; un 429 y compterait comme un échec au coupe-circuit du site, et un afflux de visiteurs suffirait à couper les rappels de match. Son coût est borné par un cache de 30 s (`STATS_CACHE_MS`, un seul calcul en vol).

Les quotas de la connexion par code (`authQuotas.ts` : `BOT_RESOLVE_BUSY`, `TOO_MANY_CODE_REQUESTS`) sont plus serrés et gardent leurs codes. Le site traite tout refus comme un bot occupé (meilleur effort, coupe-circuit).
