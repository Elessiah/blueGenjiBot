# Documentation utilisateur - Commandes d'adhesions

## Portee
Les commandes de cette page sont disponibles uniquement sur les serveurs BlueGenji (serveurs `BlueGenji eSport` et `BlueRivals`).

## Vue d'ensemble
- `/get-adhesion`: envoie les fichiers d'adhesion (immediatement), avec possibilite de programmer un rappel.
- `/show-rappel-adhesion`: affiche les rappels programmes.
- `/delete-rappel-adhesion`: supprime un rappel programme par son identifiant.
- `/load-adhesion-files`: met a jour les fichiers d'adhesion utilises par le bot.
- `/adhesion-valide`: notifie un membre que son adhesion est validee et programme sa date de peremption.
- `/adhesion-perimee`: notifie un membre que son adhesion est perimee.

## Droits
`/show-rappel-adhesion`, `/delete-rappel-adhesion`, `/adhesion-valide` et `/adhesion-perimee` sont reservees au staff: titulaire du bot, presidence, role admin du bot (`/set-bot-admin`) ou administrateur du serveur. Un membre sans ce droit recoit un refus, visible de lui seul, et rien n'est lu, envoye ni supprime. `/load-adhesion-files` reste reservee au titulaire et a la presidence.

Quota des envois du staff: `/adhesion-perimee`, `/get-adhesion` vers un `membre` ou un `role` (avec ou sans `message`), `/adhesion-valide` avec `message-valide`, `message-perimee` ou une piece jointe `adhesion`, ainsi que `/contact-admin-server` et `/broadcast`, font ecrire le bot a d'autres. Ces envois partagent un quota par auteur: 10 envois remis et 20 essais par heure (un envoi vers un role, aux administrateurs d'un serveur ou a tous les salons partenaires compte pour un ; un envoi est rendu seulement si aucun destinataire ne l'a recu en message prive (le `channel` demande en meme temps ne compte pas, comme un envoi dans un `channel` seul), et reste compte des qu'un destinataire l'a recu en message prive, meme si le salon demande en meme temps ou d'autres membres echouent ; `/broadcast`, qui n'envoie aucun message prive, est rendu seulement si aucun salon partenaire ne l'a recu, et reste compte des qu'un salon l'a recu ; le texte `message-perimee` de `/adhesion-valide` part plus tard avec le rappel de peremption, hors quota). `/adhesion-perimee` compte toujours, meme avec son texte par defaut ; `/adhesion-valide` sans texte personnalise ni piece jointe et les envois de `/get-adhesion` dans un `channel` seul n'y sont pas soumis. Le quota vit en memoire (identifiant Discord de l'auteur et heure de ses envois et essais d'envoi, oublies une heure apres le dernier envoi ou essai) et repart de zero au redemarrage du bot. Un auteur garde au plus 5 rappels recurrents `/get-adhesion` (quels que soient le texte, par defaut ou personnalise, et la cible: `membre`, `role` ou `channel` seul), tous serveurs confondus ; au-dela, la commande est refusee avant le quota, la lecture des membres d'un `role` et tout envoi (rien ne part, aucun rappel n'est enregistre ; l'ecriture plafonnee en une instruction reste la garde finale) : en supprimer un avec `/delete-rappel-adhesion`, sur le serveur ou il a ete pose (`/show-rappel-adhesion` ne liste que ceux du serveur courant), ou le demander au titulaire du bot ou a la presidence, qui les listent et les suppriment depuis tout serveur (leur propre refus le dit). Le quota des envois du staff est lui aussi verifie avant la lecture des membres d'un `role`.

Par defaut, Discord n'affiche `/show-rappel-adhesion`, `/delete-rappel-adhesion` et `/adhesion-perimee` qu'aux administrateurs du serveur. Pour les ouvrir au role admin du bot: Parametres du serveur > Integrations > BlueGenji Bot, puis autoriser ce role sur chacune. Ce reglage ne remplace pas la verification du bot, qui refuse toujours un membre sans droit.

## 1) /get-adhesion
Envoie les documents d'adhesion (et de statut d'association) avec un message.

Options:
- `message` (texte, optionnel): message d'accompagnement. Une mention qu'il contient (`@everyone`, `@here`, un role, un membre) s'affiche sans notifier personne, dans un `channel` comme en message prive.
- `channel` (salon, optionnel): salon cible.
- `membre` (utilisateur, optionnel): membre cible en message prive.
- `role` (role, optionnel): envoi en message prive a tous les membres du role (les bots du role sont ignores).
- Le role `@everyone` est refuse (envoi immediat comme rappel automatique): il enverrait les papiers en prive a tout le serveur. La commande repond par un message qui le dit, rien n'est envoye ni enregistre (pas meme dans un `channel` demande en meme temps: relancer la commande sans ce role). Pour toucher tout le serveur, utiliser `channel`. (Sans les permissions admin du bot, rien ne part vers le role de toute facon: l'auteur recoit sa copie, comme plus bas.)
- Un envoi est limite a 50 messages prives (membres du `role` hors bots, plus le `membre` designe). Au-dela, personne ne recoit les papiers en prive (aucun tri arbitraire): l'auteur recoit un avis qui donne le nombre de membres du role et la limite, et la commande repond "Echec de l'envoi !" suivi de la meme explication (utile si vos messages prives sont fermes). Un `channel` demande en meme temps recoit quand meme les papiers. Un `membre` designe qui fait deja partie du `role` n'est compte (et servi) qu'une fois. Demander un rappel (`interval`) vers un role trop grand est refuse d'emblee: rien n'est envoye ni enregistre. De meme si Discord ne permet pas de lire les membres du role au moment de creer le rappel: reessayer plus tard. Un rappel automatique dont le role a grossi depuis (ou vers `@everyone`, s'il a ete cree avant ce refus) est refuse de la meme facon a chaque echeance (son `channel` est servi quand meme): chaque echeance refusee compte comme un envoi du rappel (pour un role trop grand, l'envoi reprend des que le role repasse sous la limite), et l'avis a l'auteur nomme le rappel et rappelle `/delete-rappel-adhesion` pour l'arreter.
- `interval` (texte, optionnel): intervalle en jours pour un envoi automatique.

Comportement:
- Si aucune cible n'est fournie, le bot envoie les fichiers en message prive a l'auteur de la commande.
- Sans `message`, le texte par defaut est bilingue (francais puis anglais) dans les messages prives aux membres (`membre`, `role`) ; il reste en francais dans le `channel` et dans la copie de l'auteur.
- Si l'auteur n'a pas les permissions admin du bot, les envois vers `channel`/`membre`/`role` sont ignores et le bot envoie en prive a l'auteur.
- Les membres du `role` sont lus apres recuperation de la liste des membres du serveur: un role peuple n'apparait plus vide apres un redemarrage du bot.
- Si le bot ne trouve personne a servir en prive (aucun membre dans le `role` vise, sans `membre` designe), personne ne recoit les papiers en prive: l'auteur recoit un avis qui nomme le role et le dit, et la commande repond "Echec de l'envoi !". Un `channel` demande en meme temps recoit quand meme les papiers (et l'auteur en est avise): ne pas relancer la commande pour lui. Un rappel automatique vers ce role previent l'auteur de la meme facon a chaque echeance.
- Si Discord ne permet pas de lire les membres du `role` (delai depasse, limite de debit), aucun d'eux ne recoit les papiers: l'auteur recoit un avis qui nomme le role et l'invite a reessayer plus tard en ne visant que ce role (un `channel` ou un `membre` servis en meme temps recevraient sinon les papiers deux fois), et la commande repond "Echec de l'envoi !". Le `membre` designe en meme temps est servi quand meme, avec sa propre confirmation. (Pour un rappel automatique, voir plus bas: il est reporte.)
- Si `interval` est defini a une valeur > 0 et que l'auteur n'a pas les permissions, la programmation est refusee.
- En cas de programmation, le prochain envoi est prevu a 10:00 (heure Europe/Paris) apres le nombre de jours indique.
- L'intervalle est un nombre de jours, **sans plafond**: le rappel se repete
  jusqu'a ce que `/delete-rappel-adhesion` l'efface. Une valeur si grande que
  le bot ne peut pas en dater l'echeance lui fait repondre "Echeance
  invalide", sans rien programmer.

Exemples:
- `/get-adhesion`
- `/get-adhesion message:"Bienvenue chez BlueGenji"`
- `/get-adhesion channel:#adhesions message:"Documents officiels"`
- `/get-adhesion role:@Membres interval:30`

## 2) /show-rappel-adhesion
Affiche les rappels automatiques d'adhesion programmes.

Comportement:
- Reservee au staff (voir « Droits »): la liste dit quels membres sont vises par un rappel.
- Le staff d'un serveur ne voit que les rappels de ce serveur; le titulaire du bot et la presidence voient ceux de tous les serveurs.
- Base du bot indisponible (restauration): le bot le dit, au lieu d'annoncer « aucun rappel ».
- Affichage ephemere (visible uniquement par l'auteur).
- Pagination par boutons (precedent/suivant/fermer).
- Chaque rappel affiche: ID, cible(s), cadence, date du prochain envoi.
- La commande est en **lecture seule**: elle n'envoie rien et ne supprime rien.

Deux cadences apparaissent, et **les deux** sont listees:
- `Tous les Nj, sans fin` : rappel recurrent pose par `/get-adhesion`.
- `Peremption - N envoi(s) restant(s)` : avis pose par `/adhesion-valide`, qui
  s'efface de lui-meme apres son dernier envoi.

Les seconds etaient auparavant masques. Ils continuaient d'etre envoyes, et
comme `/delete-rappel-adhesion` reclame un identifiant que seule cette commande
donne, ils etaient impossibles a annuler: la liste pouvait afficher
"Aucun rappel programme" pendant que des membres recevaient des rappels.

Un rappel sans aucune cible est signale (`Aucune cible`): il part en message
prive a son auteur.

## 3) /delete-rappel-adhesion
Supprime un rappel programme.

Option:
- `id-rappel` (entier, requis): identifiant du rappel a supprimer.

Reservee au staff (voir « Droits »). Le staff d'un serveur ne supprime que les rappels de ce serveur (un numero d'un autre serveur est « introuvable »); le titulaire du bot et la presidence, tous.

Conseil:
- Recuperer d'abord l'ID via `/show-rappel-adhesion`.

Exemple:
- `/delete-rappel-adhesion id-rappel:12`

## 4) /load-adhesion-files
Charge/remplace les fichiers sources utilises par le bot pour les envois d'adhesion.

Options:
- `adhesion` (fichier, optionnel): nouveau fichier du bulletin d'adhesion.
- `status` (fichier, optionnel): nouveau fichier du statut d'association.

Droits:
- Reserve au dev et au président de l'association.

Comportement:
- Si un ancien fichier existe, il est remplace.
- Vous pouvez charger seulement `adhesion`, seulement `status`, ou les deux.
- Si aucun fichier n'est fourni, le bot repond "Pas de fichier a charger".

## 5) /adhesion-valide
Informe un membre que son adhesion est validee, puis programme automatiquement un message de peremption a la date indiquee.

Options:
- `user` (utilisateur, requis): membre concerne.
- `date-peremption` (texte, requis): format `DD/MM/YYYY`.
- `adhesion` (fichier, optionnel): fichier joint au message "valide".
- `message-valide` (texte, optionnel): personnalisation du message de validation.
- `message-perimee` (texte, optionnel): personnalisation du message de peremption future.

Droits:
- Necessite les permissions admin du bot (ou OWNER/PRESIDENT).

Comportement:
- Le message "valide" est envoye immediatement en message prive au membre.
- Le message "perimee" est programme pour la date de peremption (envoi unique). Sans texte personnalise, les messages "valide" et "perimee" par defaut sont bilingues (francais puis anglais). Un rappel programme avant les messages bilingues avec l'ancien texte "perimee" par defaut (francais seul) est remis au texte bilingue au demarrage du bot ; un texte personnalise n'est jamais modifie.
- **Le format de la date compte.** `DD/MM/YYYY`, et rien d'autre: une date
  ecrite autrement (la forme ISO `2026-12-31`, par exemple) n'est pas comprise.
  Le bot repond alors "Echeance invalide" et **ne programme aucun rappel** --
  le message "valide", lui, est deja parti. Refaire la commande avec la bonne
  forme suffit: seul le rappel manque.

Exemple:
- `/adhesion-valide user:@Pseudo date-peremption:31/12/2026`

## 6) /adhesion-perimee
Informe un membre que son adhesion est perimee.

Options:
- `user` (utilisateur, requis): membre concerne.
- `message` (texte, optionnel, 1 800 caracteres au plus): message personnalise, envoye a la place du message par defaut.

Comportement:
- Reservee au staff (voir « Droits »).
- Quota par auteur, partage avec `/get-adhesion`, `/adhesion-valide`, `/contact-admin-server` et `/broadcast` (voir « Droits »): 10 envois remis par heure au plus; au-dela, le bot refuse et indique dans combien de minutes reessayer. Un message non remis (messages prives fermes, erreur Discord) ne compte pas dans ces 10, mais tout essai, remis ou non, compte dans une seconde limite de 20 essais par heure.
- Envoi immediat en message prive.
- Si `message` est vide, un message par defaut est utilise, bilingue (francais puis anglais) : le bot ne connait pas la langue du compte du site du membre.

Exemple:
- `/adhesion-perimee user:@Pseudo`
- `/adhesion-perimee user:@Pseudo message:"Votre adhesion est expiree, merci de la renouveler."`

## Fonctionnement des rappels automatiques
- Le bot verifie les rappels a chaque demarrage.
- Ensuite, verification quotidienne a 10:00 (Europe/Paris).
- Quand une cible (salon/role/membre) n'existe plus, elle est retiree du rappel.
- Si Discord ne permet pas de lire les membres du role vise (delai depasse, limite de debit), le rappel entier (salon et membre compris) est reporte a la verification suivante: rien n'est envoye, aucun envoi n'est consomme, et l'auteur recoit un avis qui nomme le rappel et le role a chaque report. Si les reports se repetent, `/delete-rappel-adhesion` arrete le rappel.
- Si un rappel n'a plus aucune cible, il est supprime.
- Un rappel a nombre d'envois fini (`/adhesion-valide`) est supprime apres son
  dernier envoi; un rappel recurrent (`/get-adhesion`) n'a pas de terme et ne
  s'arrete qu'avec `/delete-rappel-adhesion`.

### A propos de l'heure
`10:00 (Europe/Paris)` se lit au pied de la lettre: c'est l'heure parisienne,
changements d'heure compris, et elle ne depend pas du fuseau de la machine qui
heberge le bot. Le point merite d'etre ecrit parce qu'il ne l'a pas toujours
ete: la date du prochain envoi se calculait sur l'horloge du serveur pendant
que la verification quotidienne, elle, etait bien reglee sur Paris. Les deux
coincidaient tant que le serveur etait a Paris; ailleurs -- une image Docker
tourne en UTC par defaut -- le rappel n'etait plus du au moment de la
verification, partait le lendemain, et **gagnait ainsi un jour a chaque
periode**, sans message d'erreur.

## Bonnes pratiques
- Mettre a jour les fichiers via `/load-adhesion-files` avant tout envoi massif.
- Tester d'abord avec `/get-adhesion` sans cible pour verifier le contenu en message prive.
- Utiliser `/show-rappel-adhesion` regulierement pour nettoyer les rappels obsoletes.
