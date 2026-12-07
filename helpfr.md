# BlueGenjiBot - Aide

## À quoi sert le bot
BlueGenjiBot connecte des serveurs partenaires via des services partagés.
Si vous postez dans un salon assigné avec le bon préfixe, votre message est retransmis aux autres serveurs partenaires utilisant le même service.

## Jeux couverts
Le bot ne rend pas les mêmes services selon le jeu :
- **Marvel Rivals** : diffusion des annonces entre serveurs partenaires (tous les services ci-dessous) **et** gestion des tournois BlueGenji.
- **Overwatch** : gestion des tournois BlueGenji **uniquement** (horaires et rappels de match, réglages du salon de jeu d'un match, avis « Match retiré », avis du retrait d'un cast, alertes d'arbitrage, journal du tournoi). Aucune annonce Overwatch n'est diffusée entre serveurs.
- **Salons vocaux d'équipe** : quand un tournoi les active, le bot ouvre un salon vocal par équipe (5 places) 15 minutes avant un match programmé, dans la catégorie des matchs BlueGenji, et le supprime une fois le match terminé et le salon vide.

## Services (préfixes)
Tous les services ci-dessous, annonces de tournoi comprises, sont réservés
à **Marvel Rivals**.

- `LFS` : Recherche de scrim (Marvel Rivals).
- `TA` : Annonce de tournoi (Marvel Rivals).
- `LFSub` : Recherche de remplaçant (Marvel Rivals).
- `LFT` : Recherche d'équipe compétitive (Marvel Rivals).
- `LFP` : Recherche de joueurs pour une équipe compétitive (Marvel Rivals).
- `LFG` : Recherche de groupe casu/classé (Marvel Rivals).
- `LFStaff` : Recherche de staff (coach, manager, admin, etc.) pour Marvel Rivals.
- `LFCast` : Recherche de commentateurs/casters (Marvel Rivals).

## Format de message recommandé
Ajoutez ces informations pour obtenir de meilleures réponses :
- Région : `EU`, `NA`, `LATAM`, `ASIA`
- Rang ou plage de rang
- Date + heure
- Fuseau horaire
- Contexte utile (format, rôle, map pool, etc.)

Exemple :
`LFS EU Diamond Mardi 21:00 CET - Scrim BO3`

## Effacer un message retransmis
Si vous supprimez votre message d'origine, le bot supprime les copies qu'il a
posées dans les autres salons partenaires.

Il ne peut le faire que tant qu'il garde la trace du relais, soit **sept jours**.
Passé ce délai, le message d'origine peut toujours être supprimé, mais les copies
restent là où elles sont : le bot ne sait plus à quel message elles se
rattachaient.

## Commandes slash
Pour tout le monde :
- `/help language:<English|Français>`
- `/list-partner service:<service>`
- `/display-channel-filter-region channel:<channel>`
- `/display-channel-filter-rank channel:<channel>`
- `/show-bot-admin`
- `/show-server-invite`

Admins du serveur :
- `/ban-list` (liste de tout le réseau, staff BlueGenji seulement, voir plus bas)
- `/assign-channel channel:<channel> service:<service> region-filter:<region> [rank-min] [rank-max]`
- `/edit-channel-filter-region channel:<channel> region:<region>`
- `/edit-channel-filter-rank channel:<channel> rank-min:<rank> rank-max:<rank>`
- `/reset-channel channel:<channel>`
- `/reset-all`
- `/set-bot-admin role:<role>`
- `/set-server-invite invite:<lien>` : définit un lien d'invitation personnalisé pour ce serveur (prioritaire sur le lien auto-généré).
- `/reset-server-invite` : retire le lien personnalisé (retour au lien auto-généré).

Modération (serveurs de 50+ membres) :
- `/ban-user-of-this-server user:<user> reason:<reason>`
- `/ban-user-of-another-server username:<username> reason:<reason>`

Staff BlueGenji (tout le réseau) :
- `/unban id_ban:<id>` : staff BlueGenji seulement (titulaire du bot et présidence depuis tout serveur ; administrateurs ou rôle admin du bot depuis un serveur BlueGenji). Les administrateurs des serveurs partenaires demandent la levée au staff BlueGenji.

## Nouvelles commandes (v2)

Publiques :
- `/ping` : vérifie la latence du bot.
- `/scrim <niveau>` : publie une recherche de scrim, **Marvel Rivals uniquement** — niveau choisi dans une liste (Débutant, Intermédiaire, Avancé). Une recherche toutes les 10 minutes par personne.
- `/recrute <role>` : publie une recherche de joueurs ou staff, **Marvel Rivals uniquement** — rôle choisi dans une liste (Tank, DPS, Heal, Coach, Manager). Une recherche toutes les 10 minutes par personne.
- `/stats` : affiche **votre propre** activité récente (réponse visible de vous seul) : messages partenaires des 7 derniers jours, scrims et recherches des 30 derniers jours. On ne consulte pas l'activité d'un autre joueur.
- `/stats-site` : affiche la fréquentation du site BlueGenji (visites totales, et visiteurs uniques des 25 derniers mois).
- `/tournoi` : publie dans le salon les liens du tournoi BlueGenji : règlement en français et en anglais, et formulaire pour candidater comme caster.
- `/absence date-debut:<JJ/MM/AAAA> jours:<nombre>` (**serveurs BlueGenji uniquement**) : déclare une absence sur une plage de jours. Le bot la note définitivement dans le salon « Absences » (membre et dates, sans texte libre) et, si on vous mentionne pendant cette période — directement ou via un rôle que vous portez (ex. `@staff`) —, il répond pour rappeler votre absence et votre date de retour. Les `@everyone` et `@here` ne déclenchent jamais de rappel. Une seule absence à la fois ; début au plus tard dans un an.
- `/absence-periode date-debut:<JJ/MM/AAAA> date-fin:<JJ/MM/AAAA>` (**serveurs BlueGenji uniquement**) : comme `/absence`, mais avec le dernier jour d'absence (inclus) au lieu d'un nombre de jours ; 180 jours au plus.
- `/absence-annuler` (**serveurs BlueGenji uniquement**) : annule votre absence en cours ou à venir ; la ligne du salon « Absences » est barrée et annotée « annulée ».

Pour lier votre compte Discord au site, connectez-vous au site avec Discord, ou utilisez « Applications connectées » sur votre profil.

Admin :
- `/relay <channel>` : ajoute ou retire un salon de relais inter-serveurs.
- `/config <module>` : active/désactive un module (annonces, scrims, recrutement).

Admins BlueGenji (serveurs BlueGenji uniquement) :
- `/set-tournoi-lien lien:<lien> [url]` : remplace un lien affiché par `/tournoi` (adresse `https`) ; sans `url`, rétablit le lien par défaut.
- Commandes d'adhésion (`/adhesion-valide`, `/adhesion-perimee`, `/show-rappel-adhesion`, `/delete-rappel-adhesion`) : staff BlueGenji seulement (titulaire du bot, présidence, rôle admin du bot ou administrateur du serveur) ; tout autre membre reçoit un refus visible de lui seul. `/adhesion-perimee`, tout envoi de `/get-adhesion` à un membre ou à un rôle, `/adhesion-valide` avec un texte personnalisé ou une pièce jointe, `/contact-admin-server` et `/broadcast` partagent un quota par membre du staff : 10 envois remis et 20 essais par heure ; un envoi à un rôle, aux administrateurs d'un serveur ou à tous les salons partenaires compte pour un (`/adhesion-perimee` compte toujours, même avec son texte par défaut). Un membre du staff garde au plus 5 rappels récurrents `/get-adhesion` (quels que soient le texte et la cible : membre, rôle ou salon), tous serveurs confondus ; la demande est refusée avant tout envoi, et un rappel se supprime sur le serveur où il a été posé (ou par le titulaire du bot ou la présidence, depuis tout serveur). Les rappels listés et supprimés sont ceux du serveur où la commande est lancée (le titulaire et la présidence : ceux de tous les serveurs). Discord n'affiche `/adhesion-perimee`, `/show-rappel-adhesion` et `/delete-rappel-adhesion` qu'aux administrateurs du serveur tant qu'un administrateur ne les ouvre pas au rôle admin du bot (Paramètres du serveur > Intégrations).

Staff des tournois du site (serveurs BlueGenji uniquement, droit vérifié par le site) :
- `/message-tournoi tournoi:<numéro ou lien> message:<texte>` (en anglais `/tournament-message`) : écrit aux participants d'un tournoi du site (inscriptions ouvertes ou en cours). Le bot répond d'abord par un **aperçu visible de vous seul** : le message tel qu'il partira, le nombre de destinataires (dont ceux sans Discord rattaché, qui n'ont que la notification push, et ceux qui ont coupé ces messages), un menu pour choisir les destinataires — Joueurs, Managers, Capitaines, Propriétaires, Tous (plusieurs choix possibles ; Tous vaut tout le monde ; cocher d'autres catégories alors que Tous est coché restreint le choix à celles-ci) — et les boutons **Envoyer** / **Annuler**. L'aperçu expire au bout de 5 minutes et seul l'auteur de la commande s'en sert. Le message part en message privé (dans la langue du compte de chacun) et en notification push, signé « le staff du tournoi », sans nommer son auteur ; chacun peut couper ces messages dans « Mon profil » sur le site. Votre compte Discord doit être rattaché à un compte du site qui gère les tournois ; au plus 3 envois par heure pour chaque membre du staff et chaque tournoi. Si le site ne confirme pas un envoi (délai dépassé, réponse perdue), le bot dit que le message est peut-être parti : ne le relancez pas avant d'avoir vérifié le journal du staff. Un lien doit mener au site BlueGenji. Après un changement de destinataires, attendez le nouveau décompte avant de cliquer sur **Envoyer** (sinon le bot vous demande de cliquer de nouveau). Une option Discord tient sur une seule ligne : pour un message sur plusieurs lignes, utilisez le bouton « Message aux participants » de la fiche du tournoi sur le site. Le bot n'enregistre ni le texte ni les destinataires : il transmet votre identifiant Discord, le texte et les catégories choisies au site, qui vérifie votre droit (et refuse sinon), choisit les destinataires et envoie.

## Durées de conservation
- Suivi des messages relayés (identifiants, date) : 7 jours, effacé au plus tard dans la nuit qui suit. Les copies publiées dans les salons partenaires restent ensuite sur Discord (voir « Effacer un message retransmis »).
- Scrims et recherches (`/scrim`, `/recrute`) : 30 jours avec leur auteur. Dans la nuit qui suit, ils sont repliés en simples nombres par jour, serveur et niveau (ou rôle) : ni auteur, ni heure, ni ordre ne restent.
- Fil d'activité public (heure, serveur, niveau ou rôle de chaque annonce) : 30 jours, supprimé dans la nuit qui suit.
- Absences (`/absence`) : la plage déclarée (identifiant du membre, dates) est gardée tant que l'absence n'est pas terminée, puis supprimée dans la nuit qui suit sa fin. La ligne publiée au salon « Absences » reste, elle, en place (registre lisible par les membres).
- Exclusions du réseau : jusqu'à leur levée. Leur avis et leur motif (salon de journal privé du staff ; le motif aussi en message privé au titulaire du bot et dans l'avis remis à l'exclu) sont supprimés à la levée (pour une exclusion prononcée avant cette règle, seul le motif publié au salon, le reste au bout d'un an ; le dernier avis remis à l'exclu est supprimé pour toute exclusion, sauf les avis remis avant que le bot n'en garde l'identifiant, qu'il ne peut pas retrouver pour les supprimer, un avis que Discord refuse d'effacer pour de bon ou encore après 30 jours d'essais, et, rarement, un avis dont l'envoi a été interrompu — bot arrêté, réponse de Discord perdue — ou remis après la dernière sauvegarde quand la base du bot est restaurée).
- Avis d'exclusion à effacer : les identifiants de l'exclu et du message, 30 jours au plus (selon l'horloge du serveur).
- Autres messages du salon de journal privé du staff : 1 an.
- Configuration d'un serveur : effacée quand le bot le quitte — y compris s'il l'a quitté pendant un arrêt du bot, au démarrage suivant. De même pour un salon relayé supprimé : il est retiré de la base, au démarrage suivant s'il a été supprimé pendant un arrêt.

## `/ban-list` et exclusions du réseau
Une exclusion s'applique à **tout le réseau** : c'est une modération communautaire, prononcée par les administrateurs des serveurs de 50 membres et plus ; seul le staff BlueGenji lève une exclusion (`/unban`). `/ban-list` montre la liste complète des exclusions du réseau (joueur exclu, modérateur, motif, date, identifiant Discord du joueur) au seul staff BlueGenji : le titulaire du bot et la présidence de l'association, et les administrateurs (ou titulaires du rôle admin du bot) des serveurs BlueGenji, quand ils la lancent depuis ces serveurs. Les administrateurs des serveurs partenaires prononcent toujours les exclusions, mais ne lisent plus la liste et ne les lèvent plus : ils le demandent au staff BlueGenji (`/unban` prend l'identifiant Discord du joueur). Un joueur exclu qui tente de publier reçoit en message privé un avis bilingue (français puis anglais) suivi du motif (abrégé s'il est très long), au plus une fois par jour — un nouvel avis remplace le précédent, effacé d'abord quand Discord le permet ; le bot garde l'identifiant de ce message et l'heure de son dernier essai d'envoi, et supprime l'avis à la levée de l'exclusion. Si Discord est injoignable pour un effacement, le bot met en file les identifiants du joueur et du message, avec l'heure de mise en file, et réessaie lors de son ménage (chaque nuit, au redémarrage ou après une restauration), 30 jours au plus, même après la levée ; un effacement que Discord refuse pour de bon (conversation ou accès fermé) n'est plus réessayé une fois le refus noté, et cet avis reste dans les messages privés du joueur. Si même ces identifiants ne peuvent être gardés, aucun nouvel avis ne part ce jour-là et l'ancien reste. Si la base du bot est indisponible juste après l'envoi, ou que la réponse de Discord se perd, un avis peut aussi rester sans que son identifiant soit gardé ; de même pour un avis envoyé depuis la sauvegarde d'où vient une base restaurée.

## Support
Besoin d'aide, une suggestion ou un problème ?
Contact : `elessiah`
