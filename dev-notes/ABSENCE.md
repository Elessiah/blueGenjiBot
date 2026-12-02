# Absences (`/absence`)

Fonctionnalité **propre au réseau BlueGenji** : déclarer une plage de jours
d'absence, la noter au salon « Absences », et rappeler automatiquement l'absence
d'un membre mentionné pendant sa plage. Lire ce fichier avant de toucher
`src/absence/`.

## Vue d'ensemble

- Déclaration : `/absence date-debut:<JJ/MM/AAAA> jours:<n>`, ou
  `/absence-periode date-debut:<JJ/MM/AAAA> date-fin:<JJ/MM/AAAA>` (même
  comportement, plage donnée par sa fin incluse ; commande distincte plutôt
  qu'une option de `/absence`, Discord ne sachant pas rendre `jours` et
  `date-fin` mutuellement exclusifs). Les deux passent par `declareAbsence`
  (`commandsHandlers/absence.ts`). Annulation : `/absence-annuler`
  (`commandsHandlers/absenceCancel.ts`). Les deux sont enregistrées par
  `fillBlueCommands` → **serveurs BlueGenji seulement** (`SERV_GENJI`,
  `SERV_RIVALS`, comme les autres commandes Blue). Chacun ne gère que **sa
  propre** absence (choix produit) ; pas de déclaration pour autrui.
- **Aucun texte libre.** La commande ne prend ni motif ni commentaire : un motif
  facultatif, publié dans une ligne **permanente et publique**, deviendrait une
  donnée personnelle (parfois sensible : santé…) impossible à effacer une fois
  l'absence terminée. Retiré à la revue sécurité. La ligne publiée ne porte que
  le membre (par `<@id>`) et les dates.
- Saisie : **date de début + nombre de jours** (bornes incluses ; 1 jour ⇒
  `fin = début`) ; ou date de début + date de fin (`parseAbsenceRangeInput`,
  fin ≥ début, au plus `MAX_ABSENCE_DAYS` jours). Analyse et calcul dans `absence/absenceDates.ts`, module **pur**
  (dates de calendrier en UTC, comparaison de chaînes `AAAA-MM-JJ`). Le seul
  ancrage au fuseau est `parisDateString` : « le jour qu'il est » à Paris, qui
  décide si une absence est en cours. Le début est borné à **un an dans le futur**
  (`MAX_ABSENCE_START_AHEAD_DAYS`) : sans cette borne, une date lointaine ferait
  une ligne que la purge de nuit (`end_date < aujourd'hui`) ne retirerait jamais.
- Salon « Absences » : identifiant fixe, `ABSENCE_CHANNEL_ID` (défaut
  `1511777057896399009`, serveur BlueGenji), `absence/absenceChannel.ts` — même
  schéma que `VOICE_CATEGORY_ID`. Le bot y publie **définitivement** une ligne par
  absence (`absence/absenceNote.ts`) ; à l'annulation, la ligne est **barrée et
  annotée**, jamais supprimée (le registre reste lisible et juste).

## Rappel automatique (`absence/absenceReminder.ts`)

Branché dans `messageCreate` (`main.ts`), **serveurs BlueGenji seulement**
(`homeGuildIds`), sous sa propre garde try/catch (règle CLAUDE.md : un échec ne
prive pas la distribution partenaire, et l'inverse).

Déclenche un rappel quand un membre **absent** est appelé :
- par une **mention directe** (`<@membre>`) ;
- par la mention d'un **rôle qu'il porte** (`@staff` en réponse à une annonce de
  réunion, le rôle de la personne…).

Ne déclenche **jamais** sur `@everyone`/`@here` : discord.js ne les met ni dans
`mentions.users` ni dans `mentions.roles` (seulement `mentions.everyone`), donc
ne lire que ces deux collections les écarte de fait ; le rôle `@everyone`
(identifiant = celui du serveur) est en plus retiré explicitement. L'auteur du
message ne se rappelle jamais sa propre absence.

Le cœur de la décision, `selectTriggeredAbsentees`, est **pur** (identifiants et
ensembles de rôles seulement) : testé sans Discord. La résolution des rôles des
absents n'a lieu **que** si un rôle est mentionné ; sinon, sortie rapide. Elle ne
porte que sur les absents **pas déjà** mentionnés directement, et se fait **en
parallèle** (`Promise.all`, cache d'abord puis `members.fetch`) : à froid, la
latence ne s'additionne pas sur N absents (findings de la revue performance). Le
rappel répond au message **sans notifier personne** (`allowedMentions` à aucun) :
le `<@…>` n'affiche qu'un nom cliquable.

Anti-flood (`absence/absenceReminderThrottle.ts`, `pickRemindable`) : un même
absent n'est rappelé qu'une fois par salon et par fenêtre
(`REMINDER_COOLDOWN_MS`, 10 min). État en mémoire seulement, borné
(`MAX_TRACKED_REMINDERS`, les plus anciennes clés chassées), aucune donnée
personnelle persistée. Sans lui, un absent porteur d'un rôle souvent mentionné
(`@staff`) ferait répondre le bot à chaque message.

## Données et conservation (RGPD)

- Table `Absence` (`bdd/schema.ts`, méthodes dans `Bdd.ts`) : identifiant du
  membre, serveur, plage `[start_date, end_date]`, identifiant de la ligne
  publiée (`id_message`). **Aucun texte libre** n'est collecté ni publié.
- La table ne garde que les absences **en cours ou à venir**. Celles dont le
  dernier jour est passé sont purgées la nuit (`purgeEndedAbsences`, appelée dans
  `privacy/dataRetention.ts`, le huitième ménage). La ligne du salon, elle, reste
  (registre définitif). C'est un historique personnel borné dans le temps, comme
  `Scrim`/`Recrute` — donc **hors** `GUILD_CONFIG_TABLES` (ce n'est pas une
  configuration de serveur), purge par date plutôt que par `eraseGuild`.
- La règle « journal Discord : un identifiant, jamais un pseudo » vise le salon de
  **supervision** (`sendLog`). Le salon « Absences » est un salon destiné aux
  membres : il mentionne la personne par `<@id>` (un identifiant, pas un pseudo
  tapé), ce qui respecte la règle. Rien n'entre dans `recordEvent`.

## Déclaration RGPD à faire sur le site (requis, hors de ce dépôt)

La politique de confidentialité du bot a sa **source sur le site**
(`lib/shared/bot-legal-content.ts` d'AppBlueGenji), régénérée ensuite dans
`LegalTerms/` par `scripts/generate-legal-terms.py` — **jamais corrigée à la
main** ici (`LEGAL_AND_DATA.md`). Cette fonctionnalité ajoute un traitement de
données personnelles : elle doit donc être **déclarée côté site** avant/avec la
mise en production. À déclarer :

- une plage d'absence (identifiant du membre + dates) gardée en base **tant que
  l'absence n'est pas terminée**, puis supprimée dans la nuit qui suit sa fin
  (purge par date, comme `Scrim`/`Recrute`) ;
- une **ligne publiée dans un salon « Absences », conservée définitivement**
  (choix produit explicite : « noté définitivement, pas temporairement »),
  nommant le membre par mention et donnant ses dates — **aucun texte libre**.

Tant que cette déclaration n'est pas faite côté site, la fonctionnalité est
complète côté bot mais la conformité n'est pas close : à traiter dans le dépôt du
site (registre des traitements et `PRIVACY_CHANGES` compris).
