# API interne du bot (BlueGenjiBot)

Le bot expose maintenant une API interne (Express) pour l'application Next.js.

## Variables d'environnement

- `INTERNAL_API_HOST` (défaut: `127.0.0.1`)
- `INTERNAL_API_PORT` (défaut: `4400`)
- `INTERNAL_API_TOKEN` (obligatoire : 64 caractères au moins, `openssl rand -hex 32`)
- `INTERNAL_API_ALLOW_NO_TOKEN` (développement seulement, voir plus bas)

Chaque requête doit envoyer l'en-tête:

- `x-internal-token: <INTERNAL_API_TOKEN>`

La valeur est lue sans espaces autour, de la même façon par toutes les routes. L'API **échoue fermée** : jeton absent, fait d'espaces seulement, de moins de 64 caractères (256 bits en hexadécimal ; il se devinerait par essais en masse) ou égal à `SITE_INTERNAL_TOKEN` (chaque sens a son secret), toutes les routes internes répondent **503** `INTERNAL_API_TOKEN_NOT_CONFIGURED`, et le démarrage l'écrit dans pm2 (jamais la valeur, seulement sa longueur) et l'envoie en alerte au salon de logs. Seule exception, le développement local qui le demande : `INTERNAL_API_ALLOW_NO_TOKEN=1`, hors `NODE_ENV=production` et sur la boucle locale seulement, laisse passer les requêtes sans jeton quand `INTERNAL_API_TOKEN` est absent (ligne pm2 au démarrage) ; `POST /internal/announce/live` et `POST /internal/sancturai/notify` exigent le jeton même alors.

**Quotas propres du bot** (défense en profondeur, en mémoire, au-dessus de ce que le site demande en temps normal) : 600 requêtes par minute et par route (méthode et chemin, identifiants ramenés à `:id`), 3 000 toutes routes confondues ; bornes plus serrées pour les routes qui font écrire le bot à des personnes — `POST /internal/notify/dm` 120 appels par minute **et** 3 000 destinataires par dix minutes (un lot entier ou rien), `notify/referees`, `notify/leadership` et `sancturai/notify` 60 par minute, `announce/live` 30 par minute ; 64 flux `GET /internal/feed/stream` ouverts en même temps. Au-delà : **429** `RATE_LIMITED` avec `Retry-After` (secondes), vérifié après le jeton et avant la lecture du corps. Les quotas de la connexion par code (`BOT_RESOLVE_BUSY`, `TOO_MANY_CODE_REQUESTS`, plus serrés) gardent leurs codes. Le site traite tout refus comme un bot occupé (meilleur effort, coupe-circuit).

## Appels du bot vers le site (deux exceptions)

Le sens est toujours site → bot, **sauf** `/message-tournoi` (décision du 2026-11-25) : le droit d'écrire aux participants d'un tournoi est celui du **site** (permission `tournaments` du compte rattaché à l'identifiant Discord de l'auteur), et seul le site connaît les engagés, leurs rôles, leur langue et leurs réglages. Le bot appelle donc `POST <SITE_INTERNAL_URL>/api/internal/tournament-message` avec l'en-tête `x-internal-token: <SITE_INTERNAL_TOKEN>` (jeton propre à ce sens, distinct d'`INTERNAL_API_TOKEN`) et le corps `{ mode: "preview" | "send", discordId, tournamentId, categories, message }`. `SITE_INTERNAL_URL` doit être du http en boucle locale (`http://127.0.0.1:3000` en production) : le jeton ne quitte jamais la machine ; aucune redirection n'est suivie. Le site refuse tout appel passé par nginx (`403 INTERNAL_ROUTE_LOOPBACK_ONLY`, dernière entrée de `X-Forwarded-For` ou `X-Real-IP` hors boucle locale) et tout jeton de moins de 64 caractères ou égal à `INTERNAL_API_TOKEN` (`503`). Le site rend le tournoi (`tournament` : numéro et nom) et des **nombres** seulement sur les destinataires (`recipients`, `delivery`, jamais un nom ni un identifiant), ou `{ error: <CODE> }` ; l'aperçu rend en plus `quoted` (le texte tel que les participants le liront, déjà neutralisé, affiché tel quel dans l'aperçu) et `linkBase` (racine publique du site : un lien `tournoi` vers un autre hôte est refusé) ; tant que la nouvelle sélection n'est pas comptée, **Envoyer** ne part pas ; il envoie lui-même les messages privés par `POST /internal/notify/dm`, comme toute notification. Le site répond au plus tard au bout de 40 s : un envoi plus long continue sur le site et le bilan porte `delivery.pending: true` (« l'envoi continue, ne le relance pas »). `delivery.unconfirmed` compte les messages privés d'un lot resté sans bilan du bot (peut-être remis) : le bot l'annonce, « ne le relance pas ». Site injoignable : le bot le dit à l'auteur (message éphémère), sans planter ; un envoi sans bilan lisible (délai, connexion coupée en route, réponse illisible) est annoncé « peut-être parti », jamais « réessaie ». Sans `SITE_INTERNAL_URL` ni `SITE_INTERNAL_TOKEN`, la commande répond qu'elle n'est pas configurée.

**Annonces GETI** (seconde exception, décision du 2026-11-27) : le bot lit six salons d'annonces de recrutement Overwatch du serveur BlueGenji — je cherche un joueur, une équipe, un remplaçant, un staff, un scrim, un cast — et recopie leurs annonces vers le site, qui les réunit sur une page de recherche. Deux sortes d'annonces y paraissent, toutes deux recopiées : celles qu'un membre écrit directement dans le salon, et celles que GETI Bot (réseau tiers d'annonces) y relaie depuis les serveurs abonnés ; les avis de GETI Bot qui ne sont pas des relais (« Ton annonce a été publié… » : premier encart sans l'en-tête d'un relais, mention de l'auteur puis son pseudo et son serveur d'origine), les messages de tout autre bot et les messages système sont laissés ; un message sans texte (pièce jointe seule, texte vidé par une modification) est transmis, et le site retire la copie qu'il gardait. Le bot ne lit rien dans le texte et **n'écrit rien** dans ces salons (ni réponse, ni réaction) : il transmet le message brut (contenu, auteur, encarts, dates), le site l'analyse et le garde 14 jours — 7 pour une recherche de scrim. Même porte que `/message-tournoi` (`SITE_INTERNAL_URL` en boucle locale, en-tête `x-internal-token: <SITE_INTERNAL_TOKEN>`, aucune redirection suivie) ; sans ces deux variables, le relais reste inactif.

- `POST <SITE_INTERNAL_URL>/api/internal/geti/posts` — `{ posts: [{ id, channelId, content, author: { id, username, discriminator, bot }, embeds: [{ authorName, title, description, fields, footerText }], postedAt, editedAt }] }` (20 annonces et 200 Ko au plus par appel) : à la création et à la modification d'un message, et au rattrapage. Réponse : des nombres (`stored`, `emptied`, `expired`, `withheld` — couvertes par une opposition de leur auteur, jamais gardées —, `rejected`).
- `POST <SITE_INTERNAL_URL>/api/internal/geti/posts/delete` — `{ ids: [...] }` (100 au plus) : à la suppression d'un message, seule ou en masse. Réponse : `{ removed }`.
- `POST <SITE_INTERNAL_URL>/api/internal/geti/reconcile` — `{ channelId, since, until, ids: [...] }` : à la fin du rattrapage d'un salon, la liste des annonces que Discord porte encore sur la fenêtre (une annonce modifiée en autre chose n'y figure plus) ; le site retire les annonces qui n'y sont plus (supprimées pendant que le bot n'écoutait pas). Réponse : `{ removed }`.

Au démarrage et à chaque nouvelle session Discord, le bot relit l'historique de chaque salon sur sa durée de garde (pages de 100 messages, une pause entre deux pages, 5 000 messages au plus par salon), le pousse, puis réconcilie. Les envois partent un par un, dans l'ordre des événements ; site injoignable, chacun est réessayé à intervalles croissants puis abandonné, et un rattrapage complet est retenté toutes les cinq minutes jusqu'à réussir (de même après une lecture de salon en échec passager, qui ne relit alors que ce salon ; un salon rendu vide dès sa première page n'est pas réconcilié, faute de preuve ; un 429 du site est attendu selon son `Retry-After` ; un salon que Discord refuse — disparu, accès ou permission retirés — ne relance pas à lui seul de rattrapage) — le bot ne plante pas, et ne journalise que des nombres et des identifiants de salon. Le bot a besoin, sur ces six salons, des permissions **Voir le salon** et **Voir les anciens messages**, et de l'intention privilégiée **Message Content** (déjà requise par le relais des annonces entre serveurs) ; le partiel `Message` de discord.js est activé, faute de quoi la modification ou la suppression d'un message antérieur au démarrage ne serait jamais annoncée.

## Endpoints

- `GET /internal/stats`
  - Retourne les stats du bot : `affiliatedServers`, `affiliatedChannels`,
    `messagesLast7Days`, `relayedMessagesLast7Days`, `uniqueUsersLast7Days`
    et `windowDays` (7).
  - Les compteurs de messages ne regardent pas plus loin que la purge des
    messages relayés (`MESSAGE_RETENTION_DAYS`, 7 jours) : annoncés sur
    30 jours (`…Last30Days`), ils n'en voyaient que sept. Même fenêtre pour
    `GET /internal/kpis` (tuiles « messages » et « relais » : `delta: null`,
    la période précédente étant déjà purgée ; `windowDays` dans la réponse)
    et `GET /internal/servers` (`relays7j` au lieu de `relays30j`,
    `windowDays` dans la réponse). Le site lit les deux noms pendant le
    déploiement.

- `GET /internal/health`
  - `{ status, checks: { discord, latency, database } }`, **200** si tout va,
    **503** sinon. Le site l'appelle avant de répondre à une demande de code de
    connexion : seul `checks.discord === "ok"` compte (un message privé peut
    partir) — absent ou autre, il dit « bot non joignable » plutôt que « code
    envoyé ». La résolution du tag et l'envoi viennent après sa réponse.
  - `?scope=discord` : le client Discord seul (`{ status, checks: { discord,
    latency } }`), **sans** la sonde de la base — c'est la forme qu'appelle le
    site : une base occupée (sauvegarde) ne ferme pas la connexion par code.
    Le paramètre est lu sans casse ni espaces (`?scope=Discord` vaut aussi ;
    répété, seule la première valeur compte). Une base qui ne lève pas mais
    ne rend rien compte comme une panne (`database: "error"`, **503**).

- `POST /internal/auth/send-code`
  - Body: `{ "discordId": "123...", "code": "7K3QX9MD", "locale": "fr", "purpose": "login" }`
  - `discordId` : identifiant Discord (17 à 20 chiffres), sinon **400**
    `INVALID_PAYLOAD`. En cas d'échec d'envoi, le journal ne porte que le code
    d'erreur de Discord, jamais son texte (qui peut citer l'identifiant reçu).
  - `code` : **8 caractères** de l'alphabet base32 de Crockford (chiffres et
    majuscules sans `I`, `L`, `O`, `U`), tiré, haché et vérifié par le site
    seul. Six chiffres restent acceptés le temps du déploiement (bot déployé
    avant le site), mais signalés dans pm2 (une ligne par heure au plus, sans
    le code ni le destinataire) : un site revenu à l'ancienne forme se voit.
    Toute autre forme : **400** `INVALID_PAYLOAD`.
  - Quota propre du bot : 150 codes par minute tous destinataires confondus,
    puis 10 codes par destinataire et par quart d'heure, au-delà **429**
    `TOO_MANY_CODE_REQUESTS` (en mémoire, rien n'est écrit ; le quota global
    borne aussi le nombre de destinataires suivis). Un échec **avant** le
    message lui-même (compte introuvable, salon privé pas ouvert) rend sa place
    **du destinataire** ; une fois le message lancé, la place reste prise, même
    refusé par Discord avec un code JSON — discord.js réessaie un envoi expiré
    ou en `5xx`, et le refus lu peut suivre un premier essai qui a écrit
    (**500** `DISCORD_DM_FAILED` pour un échec avant le message ou un refus net
    de Discord, code JSON à l'appui : rien n'est arrivé ; **502**
    `DISCORD_DM_UNCERTAIN` pour un message lancé puis perdu sans refus net —
    délai, `5xx`, connexion coupée : il a pu arriver, le site garde alors le
    défi au lieu de l'effacer). Un message remis reste un succès
    (`200`) même si le journal qui suit échoue. Celle du quota global reste prise, car elle compte les appels à Discord
    (des échecs en boucle useraient le budget de requêtes invalides du bot).
    Le code à 6 chiffres n'est signalé que pour un envoi admis par le quota.
  - Envoie un DM Discord avec ce code, **rédigé par le bot**.
    `purpose` en dit l'objet : `"login"` (défaut, et toute autre valeur) pour
    la connexion au site par Discord ; `"handle"` pour la certification ou le
    changement du tag Discord d'un compte du site — le message dit alors qu'il
    sert à rattacher le tag à un compte, pas à se connecter, et de ne le
    transmettre à personne sans en être à l'origine (le demandeur n'est pas
    forcément le titulaire du tag).
  - `locale` (`"fr"` ou `"en"`) est la langue du compte du site **déjà
    rattaché au Discord destinataire** (`bg_users.locale`), jamais celle du
    demandeur. `locale` absent, vide ou autre valeur (ancien site, Discord
    rattaché à aucun compte) : **un seul** message bilingue, français d'abord
    puis anglais après `**— English —**`. Le bot ne garde pas cette langue.

### Langue des messages privés (BOT-NOTIF-LANG)

- Les textes des messages privés envoyés **à la demande du site**
  (`/internal/notify/dm`, `dmMessage` de `/referees` et `/leadership`) sont
  rédigés par le site dans la langue de chaque destinataire, ou en bilingue
  quand elle n'est pas connue : le bot les relaie tels quels.
- Les messages publiés dans un **salon** (canal de logs, annonces) restent en
  français.
- Les messages privés **propres au bot** destinés à un membre (papiers et avis
  d'adhésion par défaut, avis d'exclusion du relais) sont bilingues : le bot ne
  connaît pas le compte du site de leur destinataire. Les retours à l'auteur
  d'une commande, les diagnostics du propriétaire et le message de bienvenue
  envoyé au propriétaire d'un serveur qui ajoute le bot (assistant de
  configuration) restent en français.
- Séparateur commun aux deux dépôts : `\n\n**— English —**\n`.
- Compatibilité : un site ancien qui n'envoie ni `locale` ni `dmMessage` reçoit
  le comportement d'avant (le même `message` en salon et en privé), le code en
  bilingue. Ordre de déploiement : **le bot d'abord**, puis le site.

- `POST /internal/site-visits`
  - Body: instantané de fréquentation du site (`totalVisits`, `uniqueVisitors`,
    `visitsLast24h`, `uniqueVisitorsLast24h`, `visitsLast7Days`,
    `uniqueVisitorsLast7Days`, `visitsLast30Days`, `uniqueVisitorsLast30Days`,
    `identifiedVisitors`, `firstVisitAt`, `lastVisitAt`).
  - Poussé par l'app web, qui est seule à mesurer les visites. Le bot conserve
    uniquement le dernier instantané (table `SiteVisit`, une ligne) et le sert à
    la commande `/stats-site` — il n'appelle jamais le site en retour.
  - Un corps qui n'est pas un objet, ou sans aucun compteur, est refusé en 400
    (`INVALID_SITE_VISIT_STATS`) ; les champs manquants valent 0, de sorte
    qu'une version antérieure de l'app continue d'alimenter le bot.

- `POST /internal/log`
  - Body: `{ "message": "...", "kind": "log" | "alert" }` (`kind` optionnel).
  - Relaye la ligne au salon de supervision. Aucune mention ne notifie (`allowedMentions: { parse: [] }`), quel que soit le texte.
  - `kind: "log"` : trace, envoyée en `@silent` (`SuppressNotifications` : aucune notification push, le message reste dans le salon).
  - `kind: "alert"`, `kind` **absent** ou toute autre valeur (chaîne inconnue, `null`, nombre) : alerte, qui notifie normalement. Ce repli vaut pour qu'un site plus ancien, qui n'envoie pas `kind`, ou une valeur inattendue ne perde ni la ligne ni l'alerte.

- `POST /internal/auth/resolve`
  - Body: `{ "handle": "pseudo" }` (ID numérique, `pseudo`, ou legacy
    `pseudo#1234`).
  - 64 caractères au plus (un pseudo Discord en compte 32), sinon **400**
    `INVALID_PAYLOAD` : une requête de membres plus longue dépasserait la
    taille admise par la passerelle, qui couperait la session du bot.
  - Quota propre du bot : 300 recherches par minute, tous appelants
    confondus, au-delà **503** `BOT_RESOLVE_BUSY` (chaque recherche balaie les
    serveurs). Au-dessus de ce que le site peut demander (sa file en lance 128
    par minute au plus). La borne utile est celle de la passerelle : chaque
    serveur interrogé coûte une requête de membres (la passerelle en admet 120
    par shard, tout le bot confondu). Budgets : 60 par minute vers les serveurs
    BlueGenji, 30 vers les partenaires — soit 90 au plus, sauf la minute où une
    recherche balaie plus de 30 partenaires (voir plus bas). Chaque recherche
    réserve **d'un coup** tous les serveurs BlueGenji, que le joueur y soit ou
    non (sinon **503** `BOT_RESOLVE_BUSY` sans rien interroger) : son coût en
    budget des serveurs BlueGenji ne dépend pas du joueur. Capacité réelle : 60
    divisé par le nombre de serveurs BlueGenji, soit 30 recherches par pseudo
    par minute avec les deux serveurs de l'association, tags inventés compris
    — une rafale au-delà, quelle qu'elle soit, rend `BOT_RESOLVE_BUSY` à tous
    le reste de la minute (l'identifiant numérique, qui ne cherche rien, passe
    tant que le quota de 300 appels par minute n'est pas atteint). Un tag que
    les serveurs BlueGenji n'ont pas rendu à temps réserve ensuite, d'un coup,
    **tous** les partenaires (toutes les places ou aucune) : 30 divisé par le
    nombre de partenaires recherches par minute, une seule dès 16 partenaires.
    Plus de partenaires que les 30 places : la recherche passe quand la minute
    est vide, une par minute, et envoie alors cette minute-là une requête par
    partenaire atteint avant son échéance, au-delà des 30 (discord.js met en
    file ce qui dépasse la limite de la passerelle).
  - Limites connues :
    - Une recherche par minute vers les partenaires suffit à leur fermer la
      connexion par tag : un joueur qui n'est que sur un partenaire passe alors
      par son identifiant numérique ou le bouton Discord.
    - Le recours au budget des partenaires et la durée de la réponse (une vague
      contre deux) disent si le tag est sur un serveur BlueGenji — une
      appartenance que rejoindre le serveur rend publique. La demande de code
      du site répond avant de chercher, mais ne ferme pas ce canal : qui envoie
      un tag puis le sien, compte d'un seul partenaire, lit au message privé
      reçu ou non si le premier a pris le budget des partenaires. Les parcours
      connectés du site qui résolvent un tag avant de répondre (certification,
      changement de tag) disent, eux, si un tag est sur un serveur du bot.
    - Budget refusé, sans avoir trouvé le joueur : **503** `BOT_RESOLVE_BUSY`,
      jamais 404 — un serveur non interrogé n'a rien constaté.
  - Retourne `{ "discordId": "...", "matchedBy": "id" | "tag" }`, ou 404
    (`DISCORD_USER_NOT_FOUND`) si aucun membre des serveurs du bot ne
    correspond. Seul le `username` est comparé : `globalName` et le surnom de
    serveur ne sont pas uniques.
  - Balaye **tous** les serveurs du bot, contrairement à `/internal/notify/dm` :
    un membre d'un serveur partenaire doit pouvoir se connecter au site sans
    être sur le serveur BlueGenji.
  - Ordre de recherche : les serveurs BlueGenji (`GUILD_ID`, sinon
    `SERV_GENJI` / `SERV_RIVALS`), puis les autres — cinq serveurs interrogés
    de front, jamais un par un. Les serveurs BlueGenji ne retiennent pas les
    autres plus de 1,2 s : un serveur qui ne répond pas ne bloque pas les
    partenaires. Le cache des membres n'est pas consulté : un pseudo qui a
    changé de titulaire y désignerait l'ancien.
  - Délai total de 2,5 s, sous les 3 s après lesquelles le site abandonne :
    à l'échéance, **504** (`BOT_RESOLVE_TIMEOUT`) et non 404 — des serveurs
    n'ont pas répondu, le joueur y est peut-être. Le site dit alors que la
    recherche n'a pas abouti à temps, et non que le tag est introuvable.

- `POST /internal/sancturai/notify`
  - Body: `{ "kind": "log" | "agent_message", "text": "...", "short_id": "ab12",
    "agent": { "handle": "...", "agent_id": "..." } }` (`short_id` : 4 hexa ;
    `agent` et `short_id` n'ont de sens que pour `agent_message`).
  - Relais SancturAI : envoie un message privé au **propriétaire** (`OWNER_ID`)
    seulement. Le texte vient d'agents : il est échappé, cité (`> `) et envoyé
    sans aucune mention résolue ni aperçu de lien ; seul l'en-tête `[SancturAI] …`
    est du bot. Un texte long part en plusieurs messages.
  - **Échoue fermé** : sans `INTERNAL_API_TOKEN`, **503**
    (`INTERNAL_API_TOKEN_NOT_CONFIGURED`) même en boucle locale ; jeton faux ou
    absent : **401** ; corps invalide : **400** (`INVALID_PAYLOAD`), dont `text` au-delà de 4 000
    caractères, un `agent_message` sans `short_id` ou `agent` valides, et `handle` ou `agent_id` vide, au-delà de 64 caractères ou porteur
    d'un caractère invisible (contrôle, bidi, largeur nulle, saut de ligne).
  - Retour : **200** `{ "success": true }`, ou **502** `{ "success": false }` si
    le premier message privé n'a pas pu partir (propriétaire injoignable) : un
    nouvel essai est alors sans risque de doublon. Dès que le premier morceau
    est parti, la réponse est **200** même si un morceau suivant échoue (le bot
    le consigne) : un nouvel essai renverrait les morceaux déjà livrés.

- `POST /internal/notify/dm`
  - Body: `{ "message": "...", "recipients": [{ "discordId": "123...", "handle":
    "pseudo", "label": "Pseudo du site" }], "context": "match-reminder" }`
  - Envoie un message privé à chaque destinataire. **L'app rédige le texte** :
    elle seule connaît le tournoi, le match et les équipes ; le bot ne sait que
    joindre les comptes. Un destinataire sans `discordId` est résolu par son
    `handle` (même résolution que `/internal/auth/resolve`) — les joueurs sont
    sur le serveur BlueGenji, l'ID n'est donc pas requis.
  - **Messages de match : tags certifiés seulement.** L'app n'adresse un
    horaire (`context` `match-scheduled`), un rappel (`match-reminder`), un
    horaire retiré (`match-schedule-cleared`), un avis « Match retiré »
    (`match-withdrawn`), les réglages du salon d'un match (`lobby-brief`) ou
    l'avis du retrait d'un cast (`cast-released`) qu'aux destinataires dont le
    tag Discord est **certifié**
    sur le site (`handle` et `discordId` fournis
    ensemble) ; un tag saisi à la main, ou rattaché par la connexion Discord
    sans certification, n'est jamais transmis et ne reçoit rien (lutte contre
    le spam). Le bot n'a rien à filtrer : le tri est fait côté app.
  - **Seuls les membres des serveurs BlueGenji sont démarchés** : le
    destinataire est d'abord retrouvé dans l'un d'eux, par ID quand l'app le
    connaît, par tag sinon. Absent de tous, aucun envoi n'est tenté — un tag
    mal saisi ne doit pas faire écrire le bot à un inconnu croisé sur un
    serveur partenaire. Les serveurs sont ceux de `SERV_GENJI` et
    `SERV_RIVALS` (un joueur de Marvel Rivals peut n'être que sur le second),
    ou ceux de `GUILD_ID` s'il est posé — surcharge facultative, une ou
    plusieurs valeurs séparées par des virgules.
  - **Aucun serveur joignable → `503` (`HOME_GUILD_UNAVAILABLE`)**, rien n'est
    envoyé. Ce n'est pas un bilan : le bot répondait `200` en déclarant tous
    les destinataires « introuvables », que l'app lit comme « absents du
    serveur » — un résultat définitif, qu'elle ne retente pas. La route
    n'envoyait donc plus rien depuis sa création (la variable `GUILD_ID` n'a
    jamais figuré dans la configuration réelle) sans qu'aucun statut ne le dise.
  - Le message est tronqué à 1800 caractères, les destinataires dédoublonnés
    (par ID, à défaut par tag en minuscules) et bornés à 100 par appel. Un corps
    sans message ou sans destinataire joignable est refusé en 400
    (`INVALID_NOTIFICATION_PAYLOAD`).
  - Retourne `{ "sent": n, "unresolved": ["..."], "failed": ["..."] }` :
    `unresolved` = absent du serveur BlueGenji, `failed` = membre du serveur mais
    injoignable (DM fermés). Un échec de remise est un **résultat**, pas une
    erreur : l'app peut dire au staff qui n'a pas été prévenu.

- `POST /internal/notify/referees`
  - Body: `{ "message": "...", "dmMessage": "...", "context": "issue-report" }`
    (`dmMessage` facultatif : texte des messages privés, bilingue ; à défaut
    `message`, qui seul part dans le salon)
  - Poste le message dans le canal de logs (`sendLog()`) **et** l'envoie en
    privé à chaque membre du rôle arbitre configuré, sur chaque serveur qui en a
    défini un (`/set-referee-role`). Les deux canaux, pas l'un ou l'autre : le
    log garde la trace même si aucun arbitre n'est joignable.
  - Sans rôle configuré, seul le log part — l'endpoint répond quand même 200.
  - **Au plus 25 messages privés par serveur.** Le rôle est choisi à la main :
    `@everyone` est refusé à la configuration, mais rien n'empêche de désigner
    un rôle « Membre ». Sans cette borne, un seul signalement ferait écrire le
    bot à des centaines de comptes d'un coup — ce que Discord traite comme du
    spam et sanctionne par une suspension. Les membres écartés apparaissent dans
    `unresolved`, et le canal de logs le dit.
  - Même bilan de retour que `/internal/notify/dm`.

- `POST /internal/notify/leadership`
  - Body: `{ "message": "...", "dmMessage": "...", "context": "content-report" }`
    (`dmMessage` facultatif : texte des messages privés, bilingue ; à défaut
    `message`, qui seul part dans le salon)
  - Alerte la **direction de l'association** d'un signalement reçu par le site
    (contenu illicite, modération, bug) ou d'une contestation : le message part
    dans le canal de logs (`sendLog()`) **et** en privé au propriétaire du bot
    (`OWNER_ID`) et au président (`PRESIDENT`). Le site ne connaît pas ces deux
    comptes : ils ne sont écrits que dans la configuration du bot.
  - Les deux destinataires sont joints **par leur identifiant**, sans passer par
    les serveurs BlueGenji. Une valeur vide ou mal formée est ignorée, et une
    même personne aux deux postes ne reçoit qu'un message.
  - L'app n'y met **aucune donnée nominative** : ni pseudo de joueur, ni nom ou
    adresse du signalant, ni description — seulement la catégorie, les équipes
    et tournois visés, le nombre de joueurs et le lien du panneau.
  - Même bilan de retour que `/internal/notify/dm` (`failed` liste les
    identifiants injoignables).

- `POST /internal/announce/live`
  - Body: `{ "message": "...", "streamUrl": "https://twitch.tv/...", "context": "live-announce tournoi-7 match-42", "logMessage": "..." }`
    (`logMessage` facultatif, voir plus bas)
    (`context`, étiquette des journaux : 200 caractères au plus, au-delà elle
    est coupée et se termine par « … » ; lettres, chiffres, espace et `, + … _ -`
    seulement, tout autre caractère devient `_`)
  - **Jeton exigé** : même quand le bot n'écoute que la boucle locale, cette
    route refuse de publier sans `INTERNAL_API_TOKEN` (`503
    INTERNAL_API_TOKEN_NOT_CONFIGURED`) — c'est la seule qui notifie tout le
    serveur.
  - Annonce un **live** au début d'un match diffusé : le bot publie
    `@everyone <message>` puis le lien, seul sur sa ligne, dans le salon #live
    du serveur BlueGenji. Ce salon est fixé dans le code (constante
    `LIVE_ANNOUNCE_CHANNEL_ID`), pas par une variable d'environnement. C'est le
    seul message du bot qui notifie tout le serveur : la mention n'est
    autorisée (`allowedMentions: { parse: ["everyone"] }`) que pour cet envoi.
  - Le site décide du moment (un match et son affiche ne sont annoncés
    qu'une fois, seuls ou dans un message groupé) et rédige
    le texte : les deux équipes et le tournoi, noms neutralisés. Quand
    `message` nomme le pseudo d'une entrée individuelle, le site envoie aussi
    `logMessage`, le même texte où ce pseudo devient « un joueur » : c'est
    lui, jamais `message`, que le canal de logs cite. `logMessage` se valide
    comme `message` (texte non vide, mêmes neutralisations, même longueur) ;
    présent mais vide ou d'un autre type, la requête est refusée (`400
    INVALID_LIVE_ANNOUNCEMENT`) plutôt que de citer le pseudo au staff.
    Absent, `message` (qui ne nomme alors aucun joueur) est cité. Des
    matchs d'un même tournoi passés à l'antenne ensemble sur le même lien
    partent en un seul message de plusieurs lignes (« 🔴 En direct — Tournoi : »
    puis « • A contre B » par match) ; `context` les cite alors tous
    (`live-announce tournoi-7 match-12,13`).
  - **Annonces de soirée** (champs facultatifs, un site plus ancien ne les
    envoie pas) :
    - `mention` : `"everyone"` (défaut) ou `"stream-viewer"`. Le site réserve
      `everyone` à la chaîne officielle BlueGenji ; toute autre chaîne notifie
      le seul rôle StreamViewer (constante `STREAM_VIEWER_ROLE_ID`) :
      `allowedMentions: { parse: [], roles: [<ce rôle>] }`, jamais `@everyone`.
      Toute autre valeur : `400`.
    - `streamUrls` : 1 à 10 liens (même liste blanche que `streamUrl`, le
      premier égal à `streamUrl`). Le texte les place par des jetons
      `{{lien:N}}` (N à partir de 1) ; aucun lien n'est alors ajouté en fin.
      Au canal de logs, ils sont cités entre `<…>` (sans aperçu).
    - `editMessageId` : identifiant du message #live déjà publié pour la
      soirée. Le bot le **modifie** (aucune nouvelle notification : Discord ne
      notifie jamais sur une modification ; la mention de tête reste autorisée
      pour garder son surlignage), en un seul appel à Discord. S'il n'est pas
      du bot ou ne se modifie plus (plafond de modifications de Discord), une
      **suite** part, sans mention écrite ni notification. S'il a été
      **supprimé** (`10008`, souvent par le staff sur demande), rien n'est
      republié : `503` `LIVE_CHANNEL_UNAVAILABLE`, `reason: "message-deleted"`
      — le site ferme la soirée de ce public jusqu'à la fin de sa fenêtre (au
      direct suivant s'il avait cessé d'attendre la réponse) — et
      le canal de logs le signale sans citer le texte ni proposer de le
      reposter.
    - `notify` : seule valeur admise `false` — nouveau message **sans mention
      écrite ni notification** (le site l'envoie quand la soirée a peut-être
      déjà notifié son public, sans message connu à modifier). Avec
      `editMessageId` : le message modifié était parti sans mention, la
      modification n'en écrit pas non plus. Toute autre valeur : `400`.
    - `refresh` : seule valeur admise `true`, et seulement avec `editMessageId`
      (sinon `400`) — simple **mise à jour** du message de la soirée, envoyée
      par le site à la fin d'un match (étiquette `live-refresh soiree-N …`) :
      le match y passe « Terminé ». Même traitement qu'une modification
      (aucune notification, suite sans mention si le message ne se modifie
      plus, `message-deleted` s'il a été supprimé) ; en cas d'échec, le
      signalement au canal de logs dit qu'il n'y a **rien à poster à la
      main** (les matchs sont déjà dans #live, la fin de match ou le direct
      suivant refera la mise à jour).
    - Réponse : `{ posted, mentionEveryone, embedLinks, messageId, edited }`
      — `messageId` est l'identifiant à renvoyer en `editMessageId` pour la
      modification suivante, `edited` dit si le message a été modifié.
  - `streamUrl` doit être un lien `https` vers Twitch, YouTube ou Kick, sans
    identifiants ni port, sans espace ni caractère de contrôle, ni page de
    redirection (`/redirect`, `/attribution_link`) ni autre adresse dans son
    chemin ou sa requête, 255 caractères au plus : sinon `400 INVALID_LIVE_ANNOUNCEMENT`, comme pour un message
    vide. Le bot publie sa forme normalisée (`<` et `>` percent-encodés) : le
    lien ne peut porter ni texte, ni lien masqué, ni mention. Redirections et
    adresses glissées sont cherchées après décodage complet (y compris
    `https:\\`, `//hôte` et double encodage). Dans `message`, `://` et `](`
    sont coupés d'une espace de largeur nulle : `streamUrl` est le seul lien
    cliquable de l'annonce. Le message est
    raccourci d'un « … » (1 800 caractères au plus, puis ce qu'il faut pour que
    mention, texte et lien tiennent dans les 2 000 caractères d'un message
    Discord).
  - Retour `{ "posted": true, "mentionEveryone": boolean, "embedLinks": boolean }`.
    Sans la permission « Mentionner @everyone, @here et tous les rôles » dans
    le salon, le message part **sans** la mention (`mentionEveryone: false`) ;
    sans « Intégrer des liens », il part sans aperçu de la chaîne
    (`embedLinks: false`). Le canal de logs le signale dans les deux cas.
  - `503 { "error": "LIVE_CHANNEL_UNAVAILABLE", "reason": "<nature>" }` : le
    bot n'a pas pu publier, ou pas pu confirmer la publication. `reason` :
    - `missing`, `no-view`, `no-send`, `send-denied` — salon introuvable ou
      permission manquante ;
    - `automod` — une règle AutoMod du serveur a bloqué le message ; si la
      règle a l'action « Envoyer une alerte », c'est Discord, pas le bot, qui
      recopie le message bloqué (`message`, pseudo compris) dans le salon
      d'alerte de la règle : ce salon ne doit pas être le canal de logs, et
      seuls les modérateurs doivent le lire ;
    - `send-rejected` — Discord a refusé le message pour une autre raison,
      souvent l'état du salon (type, verrouillage) ;
    - `discord-unreachable` — Discord n'a pas répondu en lisant le salon,
      avant tout envoi ;
    - `discord-down` — Discord a lâché **pendant** l'envoi : le message a pu
      partir malgré tout.
  - `500 LIVE_ANNOUNCEMENT_FAILED` pour toute autre panne.
  - Ce que fait le site : il garde l'annonce sur un succès ; sur un `400` (la
    requête elle-même est refusée avant tout envoi, la renvoyer n'y changerait
    rien) ; sur un `503` `automod` (AutoMod bloquerait de nouveau le même
    message, et chaque essai alerterait la modération) ; et sur un délai dépassé ou un
    `503` `discord-down` — le bot a pu publier, elle n'est pas réessayée, pour
    ne jamais notifier deux fois tout le serveur. Sur tout
    autre `503`, un `500` (panne avant l'envoi) ou un bot injoignable
    (connexion refusée), il la reprend et réessaie tant que le match a
    commencé depuis moins de deux heures ; une connexion coupée avant la
    réponse (bot redémarré pendant l'envoi) la garde : l'annonce a pu partir.
  - Le canal de logs : la réponse part **avant** le signalement (un canal lent
    ne fait pas dépasser le délai du site). Il dit la cause, l'action à mener
    et cite l'annonce concernée (`logMessage` s'il est fourni, sinon
    `message` : jamais un pseudo) et son lien pour la reconnaître, en tenant
    toujours dans un message Discord (citation raccourcie au besoin), sans
    qu'aucune mention n'y notifie (`allowedMentions: { parse: [] }`). Une
    annonce « non publiée » pour une cause qui peut se régler (salon,
    permission, refus lié à l'état du salon, Discord injoignable) est réessayée par le site : la reposter à la main
    pendant ces deux heures notifierait deux fois tout le serveur ; comme le
    site réessaie environ toutes les minutes, une même cause n'est signalée qu'**une
    fois par heure** (d'autres annonces peuvent alors échouer pour elle sans
    nouveau signalement). Une annonce « non confirmée » (`discord-down`) n'est
    pas réessayée : chacune est signalée (vérifier #live), comme chaque blocage
    par AutoMod, et toute annonce dont le site avait
    déjà coupé la requête (délai dépassé) — le signalement le dit alors, au
    lieu de promettre un nouvel essai. Pour ces annonces que le site ne
    réessaie pas, hors panne pendant l'envoi, rien n'est parti : le
    signalement dit qu'elle peut être postée à la main sans doublon, avec la
    mention de son public en tête (« @everyone » pour la chaîne officielle, le
    rôle StreamViewer pour une autre chaîne) — **sans aucune mention** pour
    toute annonce de soirée (`streamUrls`) : une modification (`editMessageId`)
    ou un envoi `notify: false`, un message de la soirée ayant déjà pu
    notifier — et seuls les matchs de l'étiquette que #live ne montre pas
    encore, pas le texte entier de la soirée, déjà publié en partie ; un
    premier message refusé, le site rendant la notification au
    prochain direct de la soirée. Exception : si le site avait déjà cessé
    d'attendre la réponse, il croit l'annonce peut-être partie — un premier
    message peut être posté à la main **avec** la mention de son public (le
    direct suivant partira sans notification), une modification ou un envoi
    muet ne se postent pas (le direct suivant les reprend dans son message).
    Un envoi `notify: false` a son propre jeton d'unicité : Discord ne rend pas
    à sa place le message qui a notifié — et le texte entier si la
    citation est raccourcie ou sans pseudo (après un
    blocage AutoMod, une fois la règle corrigée — ni le texte ni le lien n'y
    sont cités, la même règle pourrait bloquer le signalement : le staff
    reprend les affiches depuis la fiche du tournoi, dont le numéro suit
    « tournoi- » dans l'étiquette). Une annonce que le site
    réessaie ne se poste pas à la main pendant ces deux heures. Le canal de
    logs ne reçoit jamais de mention de masse : « @everyone » et « @here » y
    sont neutralisés, sauf dans le lien de fin, cité tel que publié dans #live
    (une chaîne YouTube `/@HereForGaming` resterait sinon un lien mort ; aucune
    mention n'est autorisée dans ce canal).
    Un signalement qui n'a pas pu partir (canal de logs illisible, Discord
    surchargé) ne compte pas : le suivant partira. Un envoi tenté sans
    réponse claire compte, pour ne pas doubler un signalement arrivé.
  - Chaque envoi porte un jeton d'unicité (`nonce`, `enforceNonce`) tiré de
    l'étiquette et du lien : Discord ne crée pas deux fois ce même envoi s'il
    est rejoué dans les quelques minutes (nouvel essai interne de discord.js
    après une réponse perdue). Il n'arrête pas une annonce postée à la main.
    Le jeton d'une suite (`editMessageId`) ou d'un envoi muet (`notify:
    false`) tient aussi au texte : une suite rédigée plus tard pour le même
    message (autre fin de match) n'obtient pas de Discord la précédente, à
    l'ancien texte.
  - Une mention `@everyone` ou `@here` glissée dans le texte est neutralisée :
    seule celle de tête notifie. La syntaxe de mention d'un membre, d'un rôle
    ou d'un salon (`<@id>`, `<@!id>`, `<@&id>`, `<#id>`) est coupée d'une
    espace de largeur nulle dans `message` et `logMessage` : sans notifier,
    Discord l'afficherait sous le nom actuel du membre. Un retour chariot
    (`\r`, `\r\n`) y devient un saut de ligne `\n` : chaque ligne citée au
    canal de logs garde son « > ».
  - Déploiement : le bot passe **avant** (ou avec) un site qui envoie
    `logMessage`. Un bot plus ancien ignore ce champ et citerait `message`,
    pseudo compris, au canal de logs.

- `GET /internal/feed/stream`
  - Flux SSE des évènements d'activité (`FeedEvent`) : le backlog récent
    d'abord, puis le direct. `Last-Event-ID` reprend là où le lecteur s'était
    arrêté.
  - **Aucun évènement ne nomme une personne.** L'app web republie ce flux sur
    `/bot`, une page de vitrine que l'on lit **sans compte** : un évènement y
    disait « Code DM envoye a 100000000000000001 », et `recordEvent` rangeait le
    même identifiant dans la colonne `target` — donc en base et sans durée,
    d'où il repartait à chaque rattrapage d'historique. Un identifiant Discord
    n'est pas un secret, mais c'est une **coordonnée** : il suffit à écrire à
    la personne, horodatage de sa connexion à l'appui.
  - La règle est posée dans `recordEvent`, **unique écrivain** de la table, et
    non chez les appelants : aucun ne peut l'oublier, et une commande ajoutée
    demain en hérite sans une ligne. Mention (`<@id>`) comme identifiant nu sont
    remplacés par « un joueur » ; une colonne d'appoint qui n'**est** qu'un
    identifiant n'est pas enregistrée. Voir `src/feed/feedPrivacy.ts`.
  - Corriger l'écriture ne corrige pas ce qui est écrit : `purgeFeedIdentifiers()`
    répare au démarrage les lignes antérieures à la règle, **avant** l'ouverture
    de l'API interne. Idempotente, elle ne réécrit rien sur une base propre.

### Salons vocaux d'équipe des matchs (MATCH-VOICE)

Un quart d'heure avant un match, le site demande un salon vocal par équipe,
puis le rend une fois le score confirmé. Le lancement du match n'en dépend
pas, et le site ne demande jamais qui se trouve dans un salon, ni combien
(la route de comptage `GET …/count` est retirée : elle répond, comme toute
route inconnue, `404 INTERNAL_ROUTE_NOT_FOUND`). Les salons sont créés dans la catégorie `VOICE_CATEGORY_ID`
(défaut : catégorie des matchs du serveur BlueGenji), limités à **5 places**,
permissions alignées sur la catégorie. Le bot ne supprime jamais
un salon qu'il n'a pas créé : seuls les salons inscrits dans son suivi
(table `MatchVoiceChannel`) sont concernés. Le rôle du bot doit avoir
« Gérer les salons » et « Déplacer des membres » (vidage d'un salon) sur la catégorie. Une erreur vocale ne part au salon de logs
que par son code (`code 50035, statut 400`) et l'opération en cours, jamais par le
message de Discord ou de SQLite, qui peut recopier le nom ou la clé reçus (une
catégorie introuvable est nommée par son identifiant, qui est de la configuration). Un refus valant pour
tous les salons (`VOICE_DISCORD_UNAVAILABLE`, `VOICE_MISSING_PERMISSIONS`,
`VOICE_CATEGORY_UNAVAILABLE`, `VOICE_STORAGE_ERROR`, et l'erreur imprévue
`VOICE_INTERNAL_ERROR`, que le site lit de même) n'y part qu'une fois par code et par
10 minutes, un refus propre au salon une fois par code **et** par code de Discord dans le
même délai (un refus qui touche chaque salon, comme la limite de salons du serveur,
n'inonde pas le salon) ; les suivants ne vont qu'à pm2 (`[voice] <route> : <code>`), pour
ne pas ajouter d'appels à Discord pendant sa limite de débit. La même règle vaut pour les
échecs de suppression d'un salon rendu qui se vide (`voiceStateUpdate`) et de la recréation
ou du retrait du suivi d'un salon supprimé à la main (`channelDelete`), comptés à part des routes : un refus
d'une route ne tait pas l'échec d'un événement, qui nomme le salon laissé au balayage.

**Salon supprimé à la main** (modération) : s'il n'était pas libéré, le bot le **recrée
aussitôt** dans la catégorie, sous la même clé et le nom que portait le salon (nettoyé ; vide,
le nom de repli numéroté), sans attendre le site (décision D97 : le site ne redemande plus ses salons ouverts
que toutes les 5 minutes, par `POST /internal/voice/channels`, qui lui rend alors le nouvel
identifiant). L'ancien identifiant désigne encore le salon neuf pour `…/release` et `…/clear`,
même si le site tarde à le revérifier (mémoire seule du bot, 200 alias au plus — le plus ancien
oublié au-delà —, retirés quand le salon neuf cesse d'être suivi, perdue à son redémarrage). Un salon déjà libéré
cesse simplement d'être suivi ; un salon supprimé par le bot lui-même n'est jamais recréé. Pas
de recréation non plus pour un salon jamais rendu de plus de 48 heures, ni au-delà de 3
recréations d'une même clé en 10 minutes (suppressions en boucle) : le salon cesse alors d'être
suivi. Si la recréation échoue ou n'a pas lieu, la revérification suivante du site en ouvre un
neuf, à ses propres conditions.

- `POST /internal/voice/channels`
  - Body: `{ "key": "match:12:team:34", "name": "Nom de l'équipe", "fallback": false }`
  - `key` : clé d'idempotence, `[A-Za-z0-9:_-]`, 100 caractères au plus. Même
    clé, même salon : `201 { "channelId" }` à la création, `200 { "channelId" }`
    ensuite. Un salon supprimé à la main est recréé (nouvel identifiant) ; un
    salon libéré mais encore présent est repris et n'est plus libéré.
  - `name` : nom d'équipe (200 caractères au plus) ; caractères de contrôle,
    `@`, `<`, `>`, `*`, `_`, `~`, `|`, `\`, `#` et l'accent grave retirés, coupé à 100 caractères ;
    s'il ne reste rien — ou si le site envoie son repli après un refus du nom —, le
    salon s'appelle « Salon d'équipe / Team channel <n> », `<n>` étant le numéro
    d'équipe de la clé : les deux équipes d'un match ne partagent jamais le même nom
    de repli.
  - `fallback` (booléen, facultatif) : `true` quand `name` est le repli du site,
    `false` pour un vrai nom d'équipe — une équipe nommée « Salon d'équipe » garde
    alors son nom. Absent (site antérieur), le repli se reconnaît à l'égalité de
    `name` avec « Salon d'équipe ».
  - Erreurs : `400 INVALID_VOICE_KEY`, `400 INVALID_VOICE_CHANNEL_NAME`,
    `503 DISCORD_NOT_READY`, `503 VOICE_CATEGORY_UNAVAILABLE` (catégorie
    introuvable), `503 VOICE_MISSING_PERMISSIONS` (permission refusée : une
    alerte au staff, au plus une par heure), `503 VOICE_DISCORD_UNAVAILABLE`
    (limite de débit ou panne de Discord sans code JSON, coupure réseau ou délai
    dépassé : vaut pour tous les salons, le site arrête sa passe), `502 VOICE_DISCORD_ERROR` (autre refus de
    Discord, propre à ce salon), `500 VOICE_STORAGE_ERROR`.

- `POST /internal/voice/channels/:channelId/release`
  - Libère le salon : supprimé tout de suite s'il est vide, sinon dès que le
    dernier occupant le quitte. Retourne `{ "released": true }` — rien de plus :
    le site n'apprend pas si le salon était vide (avant 2026-11-10, la réponse
    portait aussi `deleted`, que le site ne lisait pas).
  - Erreurs : `400 INVALID_CHANNEL_ID`, `503 DISCORD_NOT_READY`,
    `503 VOICE_MISSING_PERMISSIONS`, `503 VOICE_DISCORD_UNAVAILABLE`,
    `502 VOICE_DISCORD_ERROR`, `500 VOICE_STORAGE_ERROR`.
  - Un salon **déjà parti** est déjà libéré : un salon supprimé (par le bot ou
    à la main) puis oublié du suivi, ou une libération rejouée (réponse perdue,
    nouvel essai), répond `200 { "released": true }` — jamais
    un refus, et **sans rien supprimer** sur Discord (le bot ne touche pas un
    salon qu'il ne suit pas). Le site ferme alors sa ligne normalement. (Avant
    2026-11-06 : `404 VOICE_CHANNEL_NOT_TRACKED`, que le site lit toujours
    comme « déjà supprimé ».)

- `POST /internal/voice/channels/:channelId/clear`
  - Vide un salon suivi : tous ses occupants sont déconnectés (geste de l'arbitre
    du match sur le site ; les salons sont ouverts à qui voit la catégorie). Le
    salon reste ouvert et suivi ; un salon déjà rendu se supprime dès qu'il est vide.
    Retourne `{ "cleared": true }` — ni qui, ni combien : les occupants ne sont lus
    que pour être déconnectés, rien n'en est gardé ni journalisé. Un occupant parti
    entre-temps (code Discord 40032) n'est pas une erreur ; un refus propre à un
    occupant n'arrête pas les autres (rendu une fois tous essayés) ; une permission manquante ou
    un Discord saturé ou injoignable arrête la boucle aussitôt. Motif du journal d'audit
    de Discord : « Salon vocal de match vidé par l'arbitre » (aucun nom).
  - Erreurs : `400 INVALID_CHANNEL_ID`, `404 VOICE_CHANNEL_NOT_TRACKED` (salon non
    suivi, disparu ou sorti de la catégorie : rien n'est touché), `503 DISCORD_NOT_READY`,
    `503 VOICE_MISSING_PERMISSIONS` (« Déplacer des membres » manquant : une alerte au
    staff, au plus une par heure et par permission — elle ne tait pas celle de « Gérer les salons »), `503 VOICE_DISCORD_UNAVAILABLE`,
    `502 VOICE_DISCORD_ERROR`, `500 VOICE_STORAGE_ERROR`.

- `POST /internal/voice/keys/release`
  - Body: `{ "key": "match:12:team:34" }`. Libère le salon d'une **clé** : le
    site s'en sert pour une ligne sans identifiant de salon (création expirée,
    réponse illisible), alors que le bot a pu créer le salon. Une création en
    cours pour la clé est attendue ; la lecture de la clé et la libération se
    font sous un même verrou (une recréation ne s'y glisse pas) ; puis comme la
    route précédente. Une clé
    sans salon suivi est déjà libérée : `200 { "released": true }`, rien n'est
    supprimé.
  - Erreurs : `400 INVALID_VOICE_KEY`, puis celles de la route précédente.

- **Balayage** au démarrage du bot puis toutes les 30 minutes : suppression
  des salons libérés et vides, des salons libérés depuis plus de 24 h même
  occupés, et des salons jamais libérés créés depuis plus de 48 h **et vides**
  (le site n'a plus répondu ; un salon jamais libéré et occupé n'est jamais
  supprimé) ; un salon supprimé à la main cesse d'être suivi, comme un
  salon que le bot ne voit plus (permission retirée) depuis plus de 96 h.
- Un salon suivi **déplacé hors de la catégorie** à la main n'est plus le
  salon du match : il n'est ni
  rendu (une demande `POST` en crée un neuf dans la catégorie), ni supprimé —
  il est seulement oublié (une libération répond alors `{ "released": true }`).

## Réponses d'erreur

Une erreur ne renvoie **jamais** le message de l'exception, seulement un code
stable en majuscules : `{ "error": "INTERNAL_STATS_ERROR" }`. Pour une erreur
attrapée dans une route, le détail part au canal de logs Discord par `sendLog()`,
qui est l'endroit où l'exploitant le lit de toute façon. Les routes **vocales**
(`/internal/voice/*`) n'y envoient que des codes : l'opération en cours, le type
de l'erreur, son code (suivi dans `cause`), son statut HTTP et « réseau » pour une
coupure passagère (`voiceErrorDetail`) — jamais un message, une pile ni un
fragment de SQL, qui pourraient recopier le nom d'équipe ou la clé reçus. Les
autres routes envoient encore le détail (pile, chemin, fragment de SQL). Une erreur levée hors d'une route (lecture du
corps, exception non attrapée) ne va qu'au journal du processus (pm2), réduite à
son code de réponse et, pour un `500`, au type de l'erreur et à son code
(`SQLITE_BUSY`…) : jamais son message ni sa pile.

Ce n'était pas le cas : huit routes écrivaient
`{ error: (error as Error).message || "INTERNAL_STATS_ERROR" }`, où le code
stable servait de **repli** à un message qu'on ne contrôle pas. L'API n'écoute
que sur `127.0.0.1` et exige `x-internal-token`, donc le lecteur est l'app sœur
— mais elle relaie ces réponses, et un code que l'appelant peut comparer vaut
mieux qu'une phrase qui change avec la version de SQLite.

Les codes en usage : `INTERNAL_FEED_ERROR`, `INTERNAL_STATUS_ERROR`,
`INTERNAL_STATS_ERROR`, `INTERNAL_KPIS_ERROR`, `INTERNAL_SERVERS_ERROR`,
`INTERNAL_ACTIVITY_ERROR`, `INTERNAL_MODULES_ERROR`,
`INTERNAL_MODULE_TOGGLE_ERROR`, plus les codes propres aux routes d'écriture
déjà décrits ci-dessus. Une route inconnue (sous `/internal`, jeton valide)
répond `404 INTERNAL_ROUTE_NOT_FOUND` — hors de `/internal`, `404 NOT_FOUND`, qui
ne désigne pas l'API —, jamais la page HTML d'Express qui recopie le chemin ; un corps JSON illisible `400 INVALID_JSON`, trop gros
`413 PAYLOAD_TOO_LARGE`, d'encodage ou de jeu de caractères inconnu
`415 UNSUPPORTED_ENCODING`, interrompu `400 REQUEST_ABORTED`, de longueur contraire à
son `Content-Length` `400 INVALID_CONTENT_LENGTH`, un flux gzip ou deflate corrompu
(`400` exposé de body-parser portant un code zlib `Z_*`) `400 INVALID_BODY`, toute
autre erreur hors route `500 INTERNAL_ERROR` (le statut porté par une erreur Discord
n'est jamais repris, ni celui d'une erreur `http-errors` levée par une route ; un refus
n'est reconnu que si son type et son statut, ou pour zlib son code, sont ceux que pose
body-parser). Un refus du client se journalise au niveau avertissement ; une
erreur `500` va au journal d'erreurs **et** au salon de logs (code et type seuls, une
fois par ligne — statut HTTP mis à part — et par dix minutes). Une route asynchrone qui rejette (même sans
valeur, ou par une valeur falsy) passe par ce même gestionnaire : le site reçoit
toujours un code, jamais un délai dépassé. Chaque route est enveloppée par
`asyncRoute`. Au démarrage, tout gestionnaire qui ne l'est pas (routes, intergiciels
`app.use`, `express.Router` montés compris ; jamais un gestionnaire d'erreur) est
enveloppé d'office — y compris un intergiciel qui rend une promesse sans être déclaré
`async`. Ce qui se repère sans l'appeler (gestionnaire final, ou intergiciel `async`)
est en outre signalé au démarrage avec son chemin de montage, et fait échouer les
tests — comme une pile de routes introuvable. Un intergiciel qui rejette **après**
avoir appelé `next()` n'envoie pas de second `next(err)` (la suite de la chaîne
répond) : le rejet est seulement journalisé, code et type. Le détail d'un échec de route au salon de logs, comme la ligne du
gestionnaire, se limite au type, au code (familles connues : numérique, `SQLITE_*`,
`ERR_*`, `UND_ERR_*`, codes de discord.js, et liste fermée des codes système et DNS —
jamais toute majuscule commençant par `E`) et au statut HTTP de l'erreur — jamais son
message, qui peut recopier un pseudo cherché. Les lignes du journal du processus (refus du
client, erreurs `500`, rejets tardifs) sont étranglées : une ligne identique n'est écrite
qu'une fois par minute, le nombre des suivantes tues s'ajoutant à la prochaine
(`(+N identiques tues)`) ; l'étranglement retient cent lignes et oublie d'abord les échues,
puis la plus ancienne. Le `catch` d'une route envoie lui aussi au salon de logs au plus une fois par
ligne et par dix minutes (`reportRouteFailure`, même étranglement que les erreurs hors route ;
même clé pour pm2 et le salon, sans l'étiquette du site ni le statut HTTP, et le compte des
lignes tues y est dit `(+N du même type tues)`, jamais « identiques ») :
une base en panne, interrogée toutes les quelques secondes par le site, n'inonde pas le salon
(la réponse `500` part à chaque appel). Les intergiciels synchrones reçoivent une enveloppe
légère, sans coût par requête ; l'enveloppe complète est réservée aux `async` et au gestionnaire final.
Une réponse déjà commencée (flux) voit sa connexion coupée : le lecteur voit une
réponse tronquée, jamais une fin normale ; une réponse déjà envoyée en entier n'est
pas coupée (l'erreur est seulement journalisée). Toute route qui lit un corps vit sous
`/internal` (ailleurs, le corps n'est pas lu). Le
jeton est vérifié avant la lecture du corps, et le corps n'est lu que sous `/internal`. `GET /internal/servers/:id/modules` et
`PUT /internal/servers/:id/modules/:moduleKey` répondent en outre
`404 GUILD_NOT_JOINED` pour un serveur que le bot n'a pas rejoint : le
réglage serait effacé au prochain rattrapage des serveurs quittés, on le refuse
plutôt que de répondre 200 pour une écriture vouée à disparaître.

Cas particulier de `GET /internal/feed/stream` : les en-têtes SSE sont envoyés
d'emblée (`flushHeaders()`), si bien qu'une erreur survenant ensuite ne peut
plus répondre. Le flux est **fermé**, pas répondu — y poser un `res.status(500)`
levait `ERR_HTTP_HEADERS_SENT` depuis un `catch`, donc un rejet non capturé
qu'Express 4 ne rattrape pas.

## Rôle arbitre

Le rôle destinataire des signalements se configure par commande, serveur par
serveur (table `RefereeRole`, une ligne par serveur) :

- `/set-referee-role role:@Arbitres` — administrateur du serveur uniquement.
  `@everyone` est refusé : chaque signalement enverrait un message privé à tout
  le serveur.
- `/show-referee-role` — affiche le rôle configuré (tout le monde).
- `/reset-referee-role` — retire le rôle ; les signalements n'arrivent plus que
  dans le canal de logs.
