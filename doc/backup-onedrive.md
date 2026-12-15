# Sauvegarde chiffrée vers un stockage distant

> Le nom de ce fichier, et ceux des scripts (`backup-onedrive.sh`,
> `sync-uploads-onedrive.sh`, `backup-onedrive.env`), sont **historiques** : le
> cron de production les appelle sous ces noms. Le stockage distant est celui du
> remote `rclone` configuré, quel que soit son fournisseur — aujourd'hui un
> Nextcloud géré (WebDAV), hébergé dans l'Union européenne.

La sauvegarde de référence n'est plus la pièce jointe Discord (plafonnée à 24 Mo,
sans rétention, et qui ignorait la base MySQL du site). Elle est assurée par
`scripts/backup-onedrive.sh`, lancé en cron système sur le Raspberry :

1. snapshot SQLite du bot (`.backup`, sûr pendant les écritures) ;
2. `mysqldump --single-transaction` de la base du site ;
3. archive `tar`, chiffrée avec `age` pour une clé **post-quantique**
   (hybride ML-KEM-768 + X25519, `age1pq1…`) ;
4. envoi `rclone` vers le stockage distant et purge des archives de plus de
   **30 jours**, durée annoncée par la politique de confidentialité du site —
   les deux doivent bouger ensemble ;
5. synchronisation des images téléversées du site (voir plus bas) ;
6. écriture d'un fichier de statut que le bot relit chaque lundi.

Le script est indépendant du bot : la sauvegarde continue même si le process
Discord est arrêté. Le bot n'envoie plus aucun fichier — les sauvegardes vivent
uniquement sur le stockage distant. Son message hebdomadaire du lundi 4 h se
limite au statut de la dernière sauvegarde, aux échecs survenus depuis le
rapport précédent (relus dans l'historique des statuts : un échec du mardi
n'est pas effacé par le succès du dimanche) et à l'espace disque restant, et
passe en alerte dès qu'aucune sauvegarde réussie n'a moins de trois jours ou
qu'une exécution a échoué depuis le rapport précédent. Une sauvegarde encore en
cours au moment du rapport (marqueur `<statut>.running`, posé au départ du script,
retiré à sa sortie, ignoré au-delà de 12 h ou quand son PID ne tourne plus — une
exécution tuée sans repasser par sa sortie ne compte pas, et la suivante efface sa ligne, comme une ligne illisible ou sans PID de plus de 12 h) accorde trois jours de plus au statut
réussi précédent (celui du mardi 23 h 49 a 5 jours 4 h au rapport), et le rapport le dit : le dimanche 23 h 49 qui déborde sur le
lundi 4 h ne lève plus de fausse alerte.
Le statut, le marqueur et l'historique ne sont jamais écrits en place : chaque écriture
passe par un temporaire `mktemp` voisin (nom imprévisible ; droits et groupe du fichier
remplacé, lus par un seul `stat` qui ne suit pas les liens et réglés par l'exploitant pour
que le bot le lise — ou ceux de l'umask s'il n'existe pas encore, n'est pas un fichier
ordinaire, ou si son groupe ne peut pas être repris, ce que le script signale) puis un
renommage, si bien qu'un lien posé à leur place n'est jamais suivi. Sans temporaire
possible (dossier plein, ou fermé au compte du cron), le statut n'est écrit que si aucun
autre compte ne peut écrire dans son dossier (ni groupe ni autres) : dossier ouvert à ce
compte, retiré puis recréé en exclusif (`set -C`) ; dossier fermé, statut existant
réécrit en place ; sinon rien, et le script le dit (`statut non écrit`). La cause d'un
échec part au journal avant toute écriture du statut, et un statut impossible à écrire
n'arrête jamais le script.
Le bot ne lit le statut que s'il est un fichier ordinaire de 16 Kio au plus, ne relit que
la fin de l'historique (64 Kio) et du marqueur (4 Kio), d'un fichier ordinaire seulement,
sans jamais suivre un lien posé à leur chemin (`O_NOFOLLOW`), et n'accepte du statut qu'un
chemin d'historique absolu en `.jsonl`, sans `..`, rangé dans le dossier du statut ou égal
à `BACKUP_STATUS_HISTORY_PATH`. Un historique refusé n'est pas tu : le rapport le dit
(`⚠️ Historique des statuts ignoré`) et passe en alerte, avec une ligne pm2.

**Tout part chiffré depuis le Raspberry** : `age` pour les archives, un remote
`rclone crypt` pour les images, les logos masqués et le journal des
suppressions. Les clés restent chez l'hébergeur technique ; le fournisseur du
stockage ne reçoit que des fichiers qu'il ne peut pas lire.

Les archives portent le dump complet du site et dorment 30 jours chez un tiers :
une copie volée aujourd'hui ne doit pas devenir lisible le jour où un ordinateur
quantique casse X25519. Elles sont donc chiffrées pour des clés **hybrides
post-quantiques** d'`age` (ML-KEM-768 + X25519, clés publiques `age1pq1…`,
`age` 1.3.0 au moins). Le script **refuse**, sans exception, une ligne de
`backup-recipients.txt` qui n'est pas une clé `age1pq1…` et un `age` plus ancien
que 1.3.0 (ou dont la version est illisible) : la sauvegarde échoue avant tout
travail, avec un statut d'échec lisible dans le rapport du lundi. Aucun réglage
ne rouvre le chiffrement classique. Le remote `crypt` des images, lui, est un
chiffrement symétrique de 256 bits, déjà hors de portée d'un ordinateur
quantique.

## Suppression définitive : corbeille et versions

Les durées annoncées par le site (30 jours pour une archive, moins d'une heure
pour une image supprimée) ne tiennent que si une suppression est **définitive**
chez le fournisseur. Or la plupart gardent une corbeille et un historique de
versions :

- **OneDrive** — les scripts le détectent seuls (`scripts/rclone-backend.sh`,
  qui suit un remote `crypt` jusqu'au remote qu'il enveloppe) et passent alors
  `--onedrive-hard-delete` (pas de corbeille) et `--onedrive-no-versions` (pas
  d'anciennes versions). Ces options ne sont passées à aucun autre fournisseur.
  **Limite** : `--onedrive-hard-delete` n'agit que sur OneDrive Entreprise /
  SharePoint ; sur un OneDrive **personnel**, une suppression passe quand même
  par la corbeille, qui ne se vide qu'à la main, depuis le site de OneDrive.
- **Nextcloud / WebDAV** (dont un Nextcloud géré) — aucune option `rclone` n'y
  peut rien : un fichier supprimé part dans la corbeille du serveur, un fichier
  réécrit y garde ses versions. **Action requise en production** : dans
  l'administration du Nextcloud, **désactiver les applications « Deleted files »
  (corbeille) et « Versions »**, ou, si l'offre ne permet pas de les désactiver,
  régler leur rétention à zéro (`trashbin_retention_obligation` et
  `versions_retention_obligation` à `auto, 0` ou équivalent proposé par
  l'offre), puis vider la corbeille et les versions déjà accumulées. Sans cela,
  une archive purgée ou un avatar supprimé survit chez le fournisseur — chiffré,
  mais au-delà de la durée annoncée.
- **Autre fournisseur** — vérifier de la même façon corbeille, versions et
  instantanés avant de le mettre en service.

## Images du site

Avatars, logos d'équipe et de partenaires, photos de bénévoles et illustrations
de tournoi vivent dans `public/uploads` de l'app, **hors de la base** : le dump
MySQL n'en garde que le chemin. Sans eux, une base restaurée afficherait des
images cassées partout.

Ils sont traités à part, par `scripts/sync-uploads-onedrive.sh` :

- **au fil de l'eau** — `rclone sync` n'envoie que les fichiers nouveaux ou
  modifiés, le script tourne donc chaque heure pour presque rien, et une image
  n'attend pas la sauvegarde suivante (dimanche ou mardi soir) pour sa première copie ;
- **en miroir strict** — un fichier supprimé du site (avatar changé, compte
  supprimé, logo retiré) est supprimé du stockage distant au passage suivant,
  soit en moins d'une heure, et **définitivement** (voir la section précédente).
  Garder une copie « au cas où » reviendrait à conserver précisément ce qu'on
  nous a demandé d'effacer. Contrepartie : une image supprimée par erreur ne se
  récupère pas ici, et un dump ancien restauré peut désigner des images qui
  n'existent plus (le site affiche alors l'initiale à la place) ;
- **garde-fou** — si `public/uploads` est vide (mauvais chemin après un
  redéploiement, disque non monté), le script refuse de synchroniser : le miroir
  viderait la sauvegarde ;
- **chiffré** — un avatar est une donnée personnelle, même masqué sur le site,
  et le fournisseur du stockage ne doit pas pouvoir le lire : les images passent
  par un remote `crypt` (étape 3 bis ci-dessous), qui chiffre contenu **et**
  noms de fichiers avant envoi tout en gardant la synchronisation incrémentale.
  Le script **refuse** un remote qui n'est pas de type `crypt`, sans exception :
  aucun réglage ne permet d'envoyer les images en clair.

Le **journal des suppressions** du site (`<app>/data/account-deletions.jsonl`)
part avec les images, sur le même remote chiffré. Une ligne par compte supprimé
(identifiant, date de création, date de suppression) : c'est ce qui permet, après
la restauration d'une archive, de supprimer à nouveau les comptes supprimés
depuis (voir « Restauration »). Il est élagué par le site et recopié tel quel,
sans conserver d'ancienne version.

Les **logos masqués** après un signalement (`<app>/data/quarantine`) partent
aussi, sur le même remote chiffré et en miroir : un logo masqué n'est plus servi
par le site, mais il doit pouvoir être **rétabli** si la contestation de
l'équipe aboutit — y compris après la perte de la machine. Rétabli ou supprimé
définitivement, il quitte le dossier, donc la sauvegarde au passage suivant. Un
dossier vide est normal ici (aucun logo en attente) : pas de garde-fou, un
miroir vide est la bonne copie d'une quarantaine vide. Un dossier **absent**,
lui, laisse la copie distante intacte : c'est l'état d'une machine reconstruite
avant la restauration.

```
distant:BlueGenji/chiffre/      # vu en clair par distant-crypt: uniquement
├── uploads/     avatars/ teams/ sponsors/ benevoles/ tournaments/
├── quarantine/  teams/        (logos masqués, en attente de contestation)
└── deletions/   account-deletions.jsonl
```

(`distant` et `distant-crypt` sont des noms d'exemple : ce sont ceux que
`RCLONE_REMOTE` et `UPLOADS_RCLONE_REMOTE` désignent dans `backup-onedrive.env`.)

Chaque sauvegarde (dimanche et mardi soir) lance aussi cette synchronisation : le statut annonce
alors `sqlite+mysql+images`, et passe en échec si les images n'ont pas pu partir
— c'est le seul endroit où une panne du cron horaire se remarque.

## Installation (à faire sur le Raspberry)

### 1. Outils

```bash
sudo apt update && sudo apt install -y sqlite3 mariadb-client gnupg golang-go
```

`gnupg` vérifie la signature de `rclone`, `golang-go` sert seulement à
installer `sigsum-verify`, qui vérifie celle d'`age` (ci-dessous). Il faut
**Go 1.23 au moins** (`go version`) : Debian 13 le livre ; sous Debian 12 /
Raspberry Pi OS Bookworm (Go 1.19), prendre celui des rétroportages Debian :

```bash
echo 'deb http://deb.debian.org/debian bookworm-backports main' \
  | sudo tee /etc/apt/sources.list.d/bookworm-backports.list
sudo apt update && sudo apt install -y -t bookworm-backports golang-1.23-go
/usr/lib/go-1.23/bin/go version   # go1.23.x
```

puis remplacer `go` par `/usr/lib/go-1.23/bin/go` dans la commande `go install`
du § 1 bis. Si `golang-1.23-go` a quitté les rétroportages (`apt` répond
« Unable to locate package »), prendre le plus récent qui y reste
(`apt-cache search '^golang-1\.2[3-9]-go$'`, même chemin avec son numéro) ; à
défaut, vérifier la preuve Sigsum du § 1 bis sur une autre machine munie de
Go 1.23 au moins (mêmes commandes, jusqu'à `PREUVE-OK`), puis copier l'archive
vérifiée sur le Raspberry et y refaire le `sha256sum -c` avant de l'installer
— jamais un Go téléchargé dont seule la page de téléchargement atteste la
somme.

**`rclone` ne doit pas venir d'APT** : Debian livre une version de 2022, trop
ancienne pour certains fournisseurs (sur OneDrive, elle échoue à l'envoi en
`401 Unauthorized` alors que la lecture fonctionne — symptôme trompeur).
On installe donc le binaire officiel.

La somme `SHA256SUMS` vient du même serveur que le binaire : seule, elle ne
prouve rien contre un miroir compromis, qui servirait les deux. Elle est donc
d'abord vérifiée par sa **signature PGP**, contre l'empreinte de la clé de
publication de rclone, **figée ici** (`FBF737ECE9F8AB18604BD2AC93935E02FF3B54FA`,
publiée sur <https://rclone.org/release_signing/> et dans le DNS :
`dig +short key.rclone.org txt`). Les commandes, à coller **d'un seul
tenant** (sous-shell `set -euo pipefail`) : une signature ou une somme fausse
arrête tout **avant `sudo install`**, rien n'est installé.

```bash
(
set -euo pipefail
cd "$(mktemp -d)"
VNUM=$(curl -fsSL https://downloads.rclone.org/version.txt | sed 's/^rclone //')
curl -fsSLO "https://downloads.rclone.org/$VNUM/rclone-$VNUM-linux-arm64.zip"
curl -fsSLO "https://downloads.rclone.org/$VNUM/SHA256SUMS"
gpg --keyserver hkps://keys.openpgp.org --recv-keys FBF737ECE9F8AB18604BD2AC93935E02FF3B54FA
# Signature valide ET faite par cette clé-là (ou l'une de ses sous-clés : la
# clé principale est le dernier champ de VALIDSIG), sinon on s'arrête :
gpg --status-fd 1 --verify SHA256SUMS 2>/dev/null \
  | awk '$1 == "[GNUPG:]" && $2 == "VALIDSIG" && ($3 == "FBF737ECE9F8AB18604BD2AC93935E02FF3B54FA" || $NF == "FBF737ECE9F8AB18604BD2AC93935E02FF3B54FA") { ok = 1 } END { exit !ok }' \
  || { echo "SIGNATURE INVALIDE : rien n'est installé"; exit 1; }
echo SIGNATURE-OK
# Puis la somme, lue dans le texte signé seulement :
gpg --decrypt SHA256SUMS 2>/dev/null | grep " rclone-$VNUM-linux-arm64.zip\$" | sha256sum -c - \
  || { echo "SOMME FAUSSE : rien n'est installé"; exit 1; }
unzip -q "rclone-$VNUM-linux-arm64.zip"
sudo install -m 755 rclone-*/rclone /usr/local/bin/rclone
rclone version | head -n 1
)
```

Un message `INVALIDE` ou `FAUSSE` (rien n'est alors installé) : recommencer
plus tard, ou ailleurs.

### 1 bis. `age` (binaire officiel, post-quantique)

**`age` ne doit plus venir d'APT** : Debian livre une version antérieure à
1.3.0, sans clés post-quantiques, que le script refuse. On installe la version
officielle **figée** ci-dessous (v1.4.0, du 2026-12-01), vérifiée deux fois :
par sa somme SHA-256, figée ici, et par sa **preuve Sigsum** (une signature
consignée dans un journal public, voir
<https://github.com/FiloSottile/age/blob/main/SIGSUM.md>), contre les deux
clés de publication du projet, figées ici aussi. Comme pour rclone, le
premier bloc se colle d'un seul tenant : une somme ou une preuve fausse
arrête tout **avant `sudo install`**.

```bash
(
set -euo pipefail
GOBIN="$HOME/.local/bin" go install sigsum.org/sigsum-go/cmd/sigsum-verify@v0.13.1
cd "$(mktemp -d)"
AGE_V=v1.4.0
AGE_TGZ="age-$AGE_V-linux-arm64.tar.gz"
curl -fsSLO "https://github.com/FiloSottile/age/releases/download/$AGE_V/$AGE_TGZ"
curl -fsSLO "https://github.com/FiloSottile/age/releases/download/$AGE_V/$AGE_TGZ.proof"
echo "2d6f8a8c3eb30f365103993601a71fce71e57eeccf6a4c43c42192f899eab436  $AGE_TGZ" | sha256sum -c - \
  || { echo "SOMME FAUSSE : rien n'est installé"; exit 1; }
cat > age-sigsum-key.pub <<'EOF'
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIM1WpnEswJLPzvXJDiswowy48U+G+G1kmgwUE2eaRHZG
ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAz2WM5CyPLqiNjk7CLl4roDXwKhQ0QExXLebukZEZFS
EOF
"$HOME/.local/bin/sigsum-verify" -k age-sigsum-key.pub -P sigsum-generic-2025-1 \
  "$AGE_TGZ.proof" < "$AGE_TGZ" \
  || { echo "PREUVE INVALIDE : rien n'est installé"; exit 1; }
echo PREUVE-OK
tar -xzf "$AGE_TGZ"
sudo install -m 755 age/age age/age-keygen /usr/local/bin/
) && {
# Puis, age installé (rien de ce qui suit ne part si le bloc a échoué) :
if dpkg -s age >/dev/null 2>&1; then sudo apt remove -y age; fi   # l'ancien paquet, s'il est là
# Go ne sert qu'à la vérification : retirer les paquets golang-* réellement
# installés (leur nom change avec la version de Debian).
dpkg-query -W -f '${Package} ${db:Status-Abbrev}\n' 'golang-*' 2>/dev/null \
  | awk '$2 == "ii" { print $1 }' | xargs -r sudo apt remove -y
sudo apt autoremove -y
hash -r
command -v age age-keygen       # /usr/local/bin/age et /usr/local/bin/age-keygen
age --version                   # v1.4.0
}
```

Sur une machine x86 (`amd64`), prendre `age-v1.4.0-linux-amd64.tar.gz`, de
somme `63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd`.
Un message `FAUSSE` ou `INVALIDE` (rien n'est alors installé) : recommencer
plus tard, ou ailleurs.
La chaîne Go (plusieurs centaines de Mo) ne sert qu'à construire
`sigsum-verify` : les lignes `dpkg-query … apt remove` retirent les paquets
`golang-*` installés, quelle que soit la version de Debian (le binaire
`sigsum-verify` reste dans `~/.local/bin`).

`age` 1.4.0 **avertit** à chaque emploi d'une clé classique (X25519) : pendant
les 31 jours de la transition, chaque ouverture d'une ancienne archive
(`/restore-backup`, `/backup-check`, journaux de `pm2`) écrit un tel
avertissement sur la sortie d'erreur. C'est attendu et sans gravité.

Passer à une version plus récente d'`age` : reprendre ces commandes avec la
nouvelle version et **sa** somme (lue sur la page de la publication GitHub),
la preuve Sigsum restant vérifiée contre les mêmes clés — et mettre à jour
ce document.

La restauration a les mêmes besoins : **déchiffrer une archive post-quantique
demande `age` 1.3.0 au moins**, sur le Raspberry comme sur toute machine de
secours (`doc/disaster-recovery.md`).

### 2. Connexion au stockage distant

**Nextcloud / WebDAV** (cas actuel) :

```bash
rclone config
```

`n` (new remote) → nom `distant` → type `webdav` → `url` : l'adresse WebDAV du
compte (`https://<instance>/remote.php/dav/files/<utilisateur>/`) → `vendor` :
`nextcloud` → `user` : l'identifiant du compte → mot de passe : un **mot de
passe d'application** créé dans les réglages de sécurité du Nextcloud (jamais le
mot de passe du compte).

> L'adresse, l'identifiant et le mot de passe ne s'écrivent nulle part dans ce
> dépôt : ils ne vivent que dans `rclone.conf` du Raspberry.

Puis désactiver la corbeille et les versions côté serveur (section « Suppression
définitive » plus haut).

**OneDrive** (ancien fournisseur, toujours pris en charge) : `rclone authorize
"onedrive"` sur un PC muni d'un navigateur, puis `rclone config` sur le
Raspberry (type `onedrive`, `client_id` et `client_secret` vides, auto config
**non**, coller le jeton). Les options de suppression définitive sont alors
ajoutées d'office par les scripts.

Vérification, quel que soit le fournisseur :

```bash
rclone lsd distant:
```

### 3. Clé de chiffrement

```bash
age-keygen -pq -o ~/.bluegenji-backup.key   # chmod 600, à sauvegarder AILLEURS
chmod 600 ~/.bluegenji-backup.key
```

Le fichier produit contient deux choses : deux lignes de commentaire dont la
clé **publique** post-quantique (`age1pq1…`, près de 2 000 caractères), puis la
clé **privée** (`AGE-SECRET-KEY-PQ-1…`). `-pq` est le défaut depuis `age` 1.4.0 ;
il reste écrit pour qu'une version plus ancienne ne produise pas, en silence,
une clé classique (`age1…` sans `pq1`) — que le script refuserait de toute façon.

Le fichier des destinataires ne reçoit que la clé publique. `age-keygen -y` la
redérive sans risque de recopier la mauvaise ligne :

```bash
age-keygen -y ~/.bluegenji-backup.key > scripts/backup-recipients.txt
```

> Ne mets **jamais** `AGE-SECRET-KEY-…` dans ce fichier. Chiffrer ne demande que
> la clé publique ; le fichier des destinataires ne contient rien de secret et
> peut se recopier n'importe où, une clé privée n'a rien à y faire. Elle reste
> dans son propre fichier (`chmod 600`), que le bot lit pour `/restore-backup` et
> `/backup-check` : quiconque accède au Raspberry peut donc relire les archives,
> et une machine compromise impose de changer de clé.

Le fichier accepte plusieurs destinataires, une clé publique par ligne : chaque
archive devient alors déchiffrable par n'importe laquelle des clés privées
correspondantes. Utile pour te donner une seconde clé de secours, rangée
ailleurs que la première — **post-quantique elle aussi** (`age-keygen -pq`) :
une seule ligne qui n'est pas une clé `age1pq1…` fait échouer la sauvegarde.

> **Sans la clé privée, les archives sont irrécupérables.** Garde une copie hors
> du Raspberry (gestionnaire de mots de passe, clé USB) — sinon la sauvegarde ne
> sert à rien le jour où la carte SD lâche. La clé n'est jamais envoyée au
> fournisseur du stockage.

### 3 bis. Chiffrement des images (remote `crypt`)

Les archives sont chiffrées par `age` ; les images et le journal des suppressions
le sont par un remote `rclone crypt`, qui garde la synchronisation incrémentale
(chaque fichier est chiffré à part, noms compris).

```bash
rclone config
```

`n` (new remote) → nom `distant-crypt` → type `crypt` → `remote` :
`distant:BlueGenji/chiffre` → `filename_encryption` : `standard` →
`directory_name_encryption` : `true` → mot de passe : **générer** (`g`, 256 bits)
→ second mot de passe (sel) : **générer** aussi.

> **Recopie les deux mots de passe affichés** là où tu gardes la clé `age`.
> `rclone.conf` ne les contient qu'obscurcis, et sans eux les images sont
> irrécupérables depuis une autre machine.

Vérification — le premier listage montre des noms lisibles, le second des noms
chiffrés :

```bash
rclone lsf distant-crypt:
rclone lsf distant:BlueGenji/chiffre
```

### 4. Accès MySQL en lecture seule

MariaDB sait authentifier par socket Unix : l'utilisateur système est reconnu
sans mot de passe, et il n'y a donc aucun secret à poser sur le disque. C'est
strictement préférable à un mot de passe dans un fichier de configuration.

Remplacer `<compte_systeme>` par le compte Unix qui lance le cron de
sauvegarde, et `<base_site>` par la base du site (`DB_DATABASE` de son `.env`).

```sql
CREATE USER IF NOT EXISTS '<compte_systeme>'@'localhost' IDENTIFIED VIA unix_socket;
GRANT SELECT, SHOW VIEW, EVENT, TRIGGER ON <base_site>.* TO '<compte_systeme>'@'localhost';
FLUSH PRIVILEGES;
```

Les droits sont ceux dont `mysqldump` a besoin, pas un de plus : `LOCK TABLES`
est inutile avec `--single-transaction`, et rien n'autorise l'écriture.

```bash
printf '[client]
user=<compte_systeme>
' > ~/.mysql-backup.cnf
chmod 600 ~/.mysql-backup.cnf
```

Ne pas renseigner `host` : c'est ce qui garde la connexion sur le socket local.
Avec `host=127.0.0.1`, mysqldump passerait en TCP et l'authentification par
socket ne s'appliquerait plus.

### 5. Configuration du script

```bash
cp scripts/backup-onedrive.env.example scripts/backup-onedrive.env
chmod 600 scripts/backup-onedrive.env
```

Renseigne `RCLONE_REMOTE` (remote du stockage, ex. `distant`) et
`UPLOADS_RCLONE_REMOTE` (remote chiffré, ex. `distant-crypt`), ajuste les
chemins, puis prépare le dossier de statut :

```bash
sudo mkdir -p /var/lib/bluegenji && sudo chown "$USER" /var/lib/bluegenji
```

Premier essai à la main :

```bash
./scripts/backup-onedrive.sh && cat /var/lib/bluegenji/backup-status.json
```

### 6. Cron

`crontab -e`, deux fois par semaine : le dimanche et le mardi à 23 h 49 (heure de
Paris) — celle du dimanche soir précède le rapport du bot, le lundi à 4 h. La ligne
`PATH` n'est pas décorative : cron ne voit que `/usr/bin:/bin` par défaut, donc
sans elle c'est la `rclone` d'APT, trop ancienne, qui serait appelée, et l'échec
ne se manifesterait qu'en production.

```cron
PATH=/usr/local/bin:/usr/bin:/bin
49 23 * * 0,2 /home/<compte_systeme>/apps/blueGenjiBot/scripts/backup-onedrive.sh >> /home/<compte_systeme>/apps/logs/bluegenji-backup.log 2>&1
17 * * * * /home/<compte_systeme>/apps/blueGenjiBot/scripts/sync-uploads-onedrive.sh >> /home/<compte_systeme>/apps/logs/bluegenji-uploads.log 2>&1
```

La seconde ligne synchronise les images et le journal des suppressions chaque
heure : une image ou un compte supprimé du site quitte le stockage distant dans
l'heure. Elle purge aussi les archives de plus de `RETENTION_DAYS` jours — la
purge des seules sauvegardes (dimanche et mardi) laisserait une archive vivre jusqu'à 35 jours.
Les deux purges visent les archives d'au moins `RETENTION_DAYS × 24 − 3` heures
(717 h) : passant chaque heure, la purge efface une archive entre 29 j 21 h et
29 j 22 h, avant ses 30 jours pleins même quand un passage attend le verrou
d'une longue sauvegarde du dimanche ; un passage manqué (serveur arrêté) se
rattrape au suivant. `RETENTION_DAYS` doit être un nombre entier de jours, au
moins 1 : toute autre valeur fait échouer les deux scripts avant la purge (un
seuil nul ou négatif effacerait toutes les archives).
Renseigner d'abord `UPLOADS_DIR` dans `backup-onedrive.env` (chemin absolu de
`public/uploads` de l'app) et créer le remote chiffré (3 bis), puis faire un
premier passage à la main — c'est lui qui envoie tout le dossier, les suivants
n'envoient que les nouveautés :

```bash
./scripts/sync-uploads-onedrive.sh
```

Les deux tâches partagent un verrou (`flock`) : la sauvegarde démarre à 23 h 49,
à l'écart du passage horaire (minute 17), mais si elle dure assez pour le
croiser, la seconde attend la première au lieu de synchroniser en même temps.

### Passage aux clés post-quantiques (machine déjà en service)

À faire **une fois**, sur le Raspberry, hors des heures de jeu. Rien ne
s'efface : les fichiers classiques sont gardés à côté, pour le retour arrière.

- **Étapes 1 à 3 : à tout moment avant le déploiement.** Elles ne changent rien
  pour la version en service : les destinataires restent classiques.
- **Étapes 4 et 5 : dans la même fenêtre, l'une juste après l'autre**, avant la
  sauvegarde suivante de 23 h 49. La nouvelle version refuse les destinataires
  classiques (la sauvegarde échouerait) ; l'ancienne affiche la clé publique
  des destinataires **en entier** — une clé post-quantique (≈ 2 000 caractères)
  ferait refuser par Discord le rapport du lundi et `/backup-check`. Elle ne doit
  donc jamais tourner avec des destinataires post-quantiques.

1. **Installer `age` 1.4.0** (§ 1 bis) ; `age --version` affiche `v1.4.0`.
2. **Créer la clé post-quantique**, à côté de l'ancienne :

   ```bash
   age-keygen -pq -o ~/.bluegenji-backup-pq.key && chmod 600 ~/.bluegenji-backup-pq.key
   ```

   La recopier **hors de la machine**, avec l'ancienne
   (`doc/disaster-recovery.md`, § 0).
3. **Donner les deux clés au bot.** Un fichier d'identités `age` en accepte
   plusieurs : la nouvelle ouvre les archives à venir, l'ancienne celles déjà
   envoyées, que `/restore-backup` doit pouvoir relire jusqu'à leur purge.

   ```bash
   test ! -e ~/.bluegenji-backup-classique.key \
     && grep -q '^AGE-SECRET-KEY-PQ-1' ~/.bluegenji-backup-pq.key \
     && grep -q '^AGE-SECRET-KEY-1' ~/.bluegenji-backup.key \
     && cp -p ~/.bluegenji-backup.key ~/.bluegenji-backup-classique.key \
     && cmp ~/.bluegenji-backup.key ~/.bluegenji-backup-classique.key \
     && (set -o pipefail; cat ~/.bluegenji-backup-classique.key ~/.bluegenji-backup-pq.key \
           | install -m 600 /dev/stdin ~/.bluegenji-backup.key.new) \
     && test "$(grep -c '^AGE-SECRET-KEY-' ~/.bluegenji-backup.key.new)" = 2 \
     && mv ~/.bluegenji-backup.key.new ~/.bluegenji-backup.key \
     && grep -c '^AGE-SECRET-KEY-' ~/.bluegenji-backup.key   # 2
   ```

   Si le bot tourne sous un autre compte que celui qui joue ces commandes,
   garder le propriétaire et le groupe du fichier d'origine : ajouter
   `&& sudo chown --reference=$HOME/.bluegenji-backup.key ~/.bluegenji-backup.key.new`
   avant le `mv`, puis vérifier que `/backup-check` rend toujours « ✅ » pour
   la clé de déchiffrement.

   Chaque commande ne part que si la précédente a réussi : le fichier du bot
   n'est remplacé (`mv`, d'un seul geste) qu'une fois le nouveau écrit en
   entier avec ses deux clés, et la copie classique identique à l'original
   (`cmp`) — un disque plein laisse donc `~/.bluegenji-backup.key` tel quel.
   Les deux clés privées passent directement dans un fichier déjà en `600` :
   aucun fichier intermédiaire lisible par un autre compte. La clé classique
   reste **la première** du fichier : la version en service, qui cite en
   entier la première clé de ce fichier quand une vérification échoue, n'y
   lirait sinon que la clé post-quantique (≈ 2 000 caractères, refusée par
   Discord). Le `test ! -e` empêche une seconde exécution d'écraser la copie
   classique.

   Sans le `2` final, ne pas continuer : l'ancien fichier est intact. Pour
   recommencer (place libérée), retirer les restes, puis relancer le bloc :

   ```bash
   grep -q '^AGE-SECRET-KEY-1' ~/.bluegenji-backup.key \
     && rm -f ~/.bluegenji-backup.key.new ~/.bluegenji-backup-classique.key
   ```

4. **Déployer** la version du bot qui porte le contrôle (bot d'abord, comme
   toujours). Les destinataires sont encore classiques : passer **aussitôt** à
   l'étape 5.
5. **Remplacer les destinataires** — la nouvelle clé seule, plus une clé de
   secours **post-quantique** s'il y en avait une (à régénérer avec
   `age-keygen -pq` : l'ancienne ligne classique serait refusée) — puis
   **essayer à la main**. **Avant** l'essai, noter la date de la **dernière
   sauvegarde classique**, lue sur le stockage (les sauvegardes ne passent que
   le dimanche et le mardi : ne pas la deviner) — l'étape 7 compte ses 31
   jours à partir d'elle :

   ```bash
   rclone lsf distant:BlueGenji/backups --include 'bluegenji-*.tar.age' | sort | tail -n 1
   # bluegenji-AAAA-MM-JJ.tar.age : AAAA-MM-JJ est la date à noter
   ```

   Puis :

   ```bash
   cd <bot>
   { test -e scripts/backup-recipients-classique.txt \
       || cp -p scripts/backup-recipients.txt scripts/backup-recipients-classique.txt; } \
     && ! grep -q '^age1pq1' scripts/backup-recipients-classique.txt \
     && age-keygen -y ~/.bluegenji-backup-pq.key > scripts/backup-recipients.txt.new \
     && mv scripts/backup-recipients.txt.new scripts/backup-recipients.txt \
     && grep -c '^age1pq1' scripts/backup-recipients.txt \
     && ./scripts/backup-onedrive.sh
   ```

   `grep -c` affiche `1` ; une clé de secours post-quantique s'ajoute ensuite
   à la fin du fichier (`2`). La copie classique n'est faite qu'une fois, et le
   bloc s'arrête si elle porte déjà une clé post-quantique : le retour arrière
   doit toujours y retrouver les destinataires classiques. Si l'essai échoue
   (réseau, stockage), corriger puis relancer **seulement**
   `./scripts/backup-onedrive.sh`.

   Le script doit finir par `Sauvegarde … envoyée`, et `"ok": true` dans le
   statut. Si l'essai tombe le jour même d'une sauvegarde classique, il
   remplace l'archive de cette date : la date notée reste la bonne (le bloc de
   l'étape 7 attend alors simplement la purge de cette archive).
6. **Vérifier** : `/backup-check` rend trois « ✅ » ; l'empreinte affichée est
   celle de ta copie hors ligne de la nouvelle clé (§ « Vérification de
   restauration »). Puis, depuis une autre machine munie d'`age` 1.3.0 au
   moins, déchiffrer la nouvelle archive avec la seule copie de
   `~/.bluegenji-backup-pq.key` (contrôle périodique de
   `doc/disaster-recovery.md`).
7. **Retirer l'ancienne clé — pas avant 31 jours** après la **dernière**
   sauvegarde chiffrée pour elle : celle d'avant l'étape 5 ou, après un retour
   arrière, celle d'avant le nouveau passage (les archives faites pendant le
   retour arrière ne s'ouvrent qu'avec elle). Attendre que `rclone lsf
   distant:BlueGenji/backups` ne liste plus aucune archive datée d'avant ce
   dernier passage (purge de `RETENTION_DAYS`), que le dossier local
   `BACKUP_ARCHIVE_DIR` n'en garde plus, et que la corbeille et les versions du
   stockage soient vides (section « Suppression définitive » ; chez Hetzner /
   Nextcloud, depuis son interface). Alors seulement (le bloc ci-dessous refuse de s'exécuter avant 31 jours ou
tant que le stockage liste encore une archive de cette date ou d'avant ;
`distant:BlueGenji/backups` désigne `RCLONE_REMOTE:REMOTE_DIR`) :

   ```bash
   DERNIERE_CLASSIQUE=AAAA-MM-JJ   # date de la dernière sauvegarde chiffrée pour l'ancienne clé
   LISTE=$(rclone lsf distant:BlueGenji/backups --include 'bluegenji-*.tar.age') \
     && test "$(date +%s)" -ge "$(date -d "$DERNIERE_CLASSIQUE + 31 days" +%s)" \
     && ! printf '%s\n' "$LISTE" \
          | awk -v d="bluegenji-$DERNIERE_CLASSIQUE.tar.age" '$0 <= d' | grep -q . \
     && install -m 600 ~/.bluegenji-backup-pq.key ~/.bluegenji-backup.key.new \
     && cmp ~/.bluegenji-backup-pq.key ~/.bluegenji-backup.key.new \
     && sudo chown --reference="$HOME/.bluegenji-backup.key" ~/.bluegenji-backup.key.new \
     && mv ~/.bluegenji-backup.key.new ~/.bluegenji-backup.key \
     && shred -u ~/.bluegenji-backup-classique.key ~/.bluegenji-backup-pq.key \
     && rm scripts/backup-recipients-classique.txt
   ```

   Le `chown --reference` garde au fichier son propriétaire et son groupe
   d'origine (cas d'un bot sous un autre compte, voir l'étape 3) : sans lui,
   le bot ne lirait plus sa clé. `shred -u` écrase les clés privées avant de
   les effacer ; sur une carte SD ou un SSD (répartition de l'usure), des
   copies peuvent survivre dans des blocs libérés : une carte qui quitte la
   machine (panne, remplacement) se détruit physiquement, ou s'efface en
   entier (`blkdiscard`), jamais jetée telle quelle. Détruire de même la copie
   hors ligne de l'ancienne clé : support effacé en entier ou détruit, papier
   déchiqueté. `/backup-check` doit toujours rendre trois « ✅ ».

**Retour arrière.** Le fichier d'identités du bot (`~/.bluegenji-backup.key`)
**garde ses deux clés** dans tous les cas : dès l'étape 5, une sauvegarde peut
déjà être partie chiffrée pour la clé post-quantique, et `/restore-backup`
comme `/backup-check` ne la reliraient plus sans elle. Seuls les destinataires
et la version du bot reviennent en arrière.

- **Avant l'étape 4** (rien n'est déployé, destinataires classiques) : rien à
  défaire. L'`age` officiel peut rester : il chiffre et déchiffre aussi les
  clés classiques.
- **Entre les étapes 4 et 5** : redéployer la version précédente du bot.
- **Après l'étape 5** : le contrôle n'a **aucun réglage** pour revenir aux clés
  classiques. Une sauvegarde qui échoue se répare (le statut dit pourquoi :
  version d'`age`, ou numéro de la ligne refusée de `backup-recipients.txt`) ;
  à défaut, dans la même fenêtre et dans cet ordre : **d'abord** remettre les
  destinataires classiques (`cp -p scripts/backup-recipients-classique.txt
  scripts/backup-recipients.txt`), **puis** redéployer la version précédente
  du bot — jamais l'ancienne version avec des destinataires post-quantiques
  (rapport du lundi refusé, voir plus haut). Un nouveau passage reprend aux
  étapes 4 et 5, et repousse d'autant l'étape 7.
- **Une archive post-quantique déjà envoyée** reste lisible tant que la clé
  post-quantique existe : ne jamais la retirer de `~/.bluegenji-backup.key` ni
  effacer `~/.bluegenji-backup-pq.key` (ou sa copie hors ligne) lors d'un retour
  arrière, ni avant la purge de la dernière archive post-quantique
  (`RETENTION_DAYS`, corbeille et versions comprises).
- **Plus tard, quelle qu'en soit la raison** (régression sans rapport, retour
  à une étiquette plus ancienne) : une fois les destinataires post-quantiques
  en place — et à coup sûr après l'étape 7, où le fichier d'identités ne
  garde plus que la clé post-quantique — **ne jamais redéployer une version
  du bot antérieure à celle-ci**. Elle afficherait la clé en entier
  (≈ 2 000 caractères) : Discord refuserait le rapport du lundi et
  `/backup-check`, et la surveillance des sauvegardes se tairait. Corriger
  vers l'avant ; avant l'étape 7 seulement, le retour arrière ci-dessus
  (destinataires classiques d'abord) reste possible.

### Changement de fournisseur

Pour passer d'un stockage à un autre : créer les deux nouveaux remotes (2 et
3 bis), les renseigner dans `backup-onedrive.env`, faire un passage complet à la
main (`backup-onedrive.sh` puis `sync-uploads-onedrive.sh`), vérifier la
restauration d'une archive et d'une image depuis le nouveau stockage — **puis
seulement** effacer définitivement les copies laissées chez l'ancien fournisseur
(corbeille et versions comprises), et retirer ses remotes de `rclone.conf`.
Le cron n'a pas à changer : les noms des scripts sont restés les mêmes.

**Délai : avant que la plus ancienne archive de l'ancien stockage n'atteigne
`RETENTION_DAYS` (30 jours).** Les purges (horaire et à chaque sauvegarde) ne visent que
le remote configuré : une fois `RCLONE_REMOTE` passé au nouveau stockage, plus
rien n'efface les copies de l'ancien, qui survivraient alors à la durée
annoncée par le site. Pour un ancien OneDrive (remotes `onedrive` et
`onedrive-crypt`, dossiers par défaut — à adapter) :

```bash
rclone purge onedrive:BlueGenji --onedrive-hard-delete   # archives et copie chiffrée
rclone purge onedrive:uploads --onedrive-hard-delete     # anciennes copies en clair,
rclone purge onedrive:quarantine --onedrive-hard-delete  # si elles existent encore
rclone purge onedrive:deletions --onedrive-hard-delete
rclone cleanup onedrive:                                 # anciennes versions seulement
rclone config delete onedrive-crypt && rclone config delete onedrive
```

**Puis, obligatoirement, vider la corbeille à la main** sur le site de OneDrive
(« Corbeille » → « Vider la corbeille », y compris la corbeille secondaire) :
sur un compte personnel, ni `--onedrive-hard-delete` ni `rclone cleanup` ne la
vident, et les copies purgées y resteraient jusqu'à 30 jours de plus. Même
geste chez tout autre ancien fournisseur : corbeille et historique de versions
vidés depuis son interface.

## Restauration

> **Machine perdue** (carte SD morte, vol, panne matérielle) : suivre
> `doc/disaster-recovery.md`, qui reprend les étapes ci-dessous dans l'ordre
> d'une reconstruction complète — secrets à garder hors de la machine, bot,
> base et images du site, rejeu des suppressions, crons remis **en dernier**.

**Base du bot** — la commande Discord lit l'archive chiffrée **sur la machine
du bot** et la déchiffre sur place ; aucune base ne transite par Discord.
Elle se règle dans le `.env` du bot :

```env
# Dossier local d'archives bluegenji-AAAA-MM-JJ.tar.age (facultatif)
BACKUP_ARCHIVE_DIR=
# Remote rclone et dossier des archives (facultatif) — celui du script de sauvegarde
BACKUP_RCLONE_REMOTE=distant:BlueGenji/backups
# Clé privée age (défaut : ~/.bluegenji-backup.key), en chmod 600, lisible du seul compte du bot
BACKUP_AGE_IDENTITY=/home/pi/.bluegenji-backup.key
```

```
/restore-backup confirmer:False                     # liste les archives disponibles
/restore-backup confirmer:True archive:2026-09-08   # restaure cette archive
```

Une archive présente dans le dossier local est lue là, sinon elle est
téléchargée (`rclone copyto`) dans un dossier temporaire privé (`mkdtemp`,
0700). `age` déchiffre dans un tube que `tar` lit, et seul `database.sqlite`
est extrait : le dump du site (`appbluegenji.sql`) n'est jamais écrit en clair.
Le dossier temporaire est effacé à la fin, succès ou échec. La saisie ne
compose jamais un chemin : seule une archive déjà listée peut être désignée.

Un échec ne montre sur Discord — réponse comme salon de logs — ni la sortie de
`rclone`, `age` ou `tar`, ni un chemin, ni le nom du remote : seulement la
source en cause (« stockage distant », « dossier local ») et un renvoi au
journal du bot (`pm2 logs`, préfixe `[restore-backup]`), où se lit le détail.
Seule une commande introuvable est nommée, sans chemin.

La commande n'accepte que le propriétaire déclaré dans `OWNER_ID` — aucun rôle
Discord ne l'ouvre à quelqu'un d'autre. Elle refuse une base corrompue
(`PRAGMA integrity_check`, en lecture seule), et recopie la base courante en
`database.sqlite.avant-<date>` avant de l'écraser. La connexion SQLite est
fermée — et la fermeture attendue, sinon le checkpoint du WAL écrirait
par-dessus la base restaurée — puis rouverte, sans redémarrage du bot.

Si la copie échoue en cours d'écriture, la base précédente est automatiquement
remise en place, à condition qu'elle passe elle-même la vérification d'intégrité.
Une copie de secours est la base d'avant, **en clair** : elle est supprimée à la
restauration réussie suivante (qui ne garde que la sienne), et au plus tard au
bout de 30 jours par le ménage de nuit (`ROLLBACK_RETENTION_DAYS`, aligné sur
`RETENTION_DAYS`). **Attention** : deux restaurations de suite perdent l'état d'avant la première, y compris ce qui a été écrit depuis la dernière sauvegarde. Pour chercher la bonne archive, l'essayer d'abord à la main sur une autre machine (ci-dessous).

À la main, depuis n'importe quelle machine ayant la clé (base du site, ou bot
arrêté) :

```bash
rclone copy distant:BlueGenji/backups/bluegenji-2026-09-08.tar.age .
age --decrypt -i ~/.bluegenji-backup.key bluegenji-2026-09-08.tar.age | tar -x
# -> database.sqlite (bot) et appbluegenji.sql (site)
```

`age` **1.3.0 au moins** (§ 1 bis) : une version plus ancienne ne sait pas
déchiffrer une archive post-quantique et répond `no identity matched any of the
recipients` — l'archive n'est pas en cause.

**Base du bot à la main** (bot arrêté) : la base est en mode WAL. Avant de
poser `database.sqlite` à la place de la base du bot, effacer les journaux de
l'ancienne base, sans quoi SQLite les rejouerait sur la base restaurée et la
corromprait. Depuis le dossier où l'archive a été déchiffrée, `DB` désignant la
base du bot (`BDD_PATH` de son `.env`, par défaut `data/database.sqlite` dans
le dossier du bot) :

```bash
DB=~/apps/blueGenjiBot/data/database.sqlite   # adapter : BDD_PATH du bot
rm -f "$DB-wal" "$DB-shm" "$DB-journal"
ls "$DB-wal" "$DB-shm" "$DB-journal" 2>/dev/null && echo "journal restant : ne pas continuer"
cp database.sqlite "$DB"
```

**Base du site** — restauration manuelle, le bot n'y touche pas :

```bash
mysql -u root <base_site> < appbluegenji.sql
```

**Images du site** — à recopier dans `public/uploads` de l'app :

```bash
rclone copy distant-crypt:uploads /chemin/vers/appbluegenji/public/uploads
```

C'est l'état **actuel** des images, pas celui de la date du dump : avec un dump
ancien, les images supprimées depuis manquent — c'est voulu.

**Logos en quarantaine** — à recopier dans `data/quarantine` de l'app, **avant**
de rouvrir le site : sans eux, « Rétablir » échoue sur chaque logo masqué en
attente de contestation. Tant que le dossier local n'existe pas, la
synchronisation horaire ne touche pas à la copie distante.

```bash
rclone copy distant-crypt:quarantine /chemin/vers/appbluegenji/data/quarantine
```

**Suppressions de compte — obligatoire avant de rouvrir le site.** Le dump date
d'avant certaines suppressions de compte, qui y sont donc revenues. Le site les
rejoue depuis son journal (`docs/features/BACKUP_DATA_PROTECTION.md` côté site) :

```bash
cd /chemin/vers/appbluegenji
# Si la machine a été perdue, le journal local aussi : on reprend sa copie.
rclone copy distant-crypt:deletions/account-deletions.jsonl data/
NODE_ENV=production npm run replay:deletions -- --dry-run   # ce qui va être supprimé
NODE_ENV=production npm run replay:deletions
```

Sans cette étape, restaurer ferait revenir les pseudos, identités de connexion et
tags Discord de joueurs qui avaient demandé leur suppression.

## Sauvegarde à la demande (`/backup-now`)

`/backup-now confirmer: true` (propriétaire seul, `OWNER_ID`, comme
`/restore-backup` ; réponse éphémère) lance **tout de suite** la sauvegarde du
cron : le même `scripts/backup-onedrive.sh`, avec la même configuration. Il est
lancé sans shell, sans argument et sans aucun secret du `.env` du bot.

La réponse donne l'issue : réussie ou non, durée, parties sauvegardées
(`sqlite+mysql+images`) et taille de l'archive, lues dans le statut écrit par
**cette** exécution (un statut plus ancien compte comme un échec). Aucun
chemin, nom de remote ni sortie du script ne part sur Discord : le détail va aux
journaux pm2. Une sauvegarde longue rend son issue en message privé.

- **Même jour** : l'archive porte la date du jour (`bluegenji-AAAA-MM-JJ.tar.age`).
  Lancée un jour où une archive existe déjà, la sauvegarde la **remplace** par
  l'état plus récent — d'où `confirmer: true`, obligatoire. La rétention
  (`RETENTION_DAYS`, 30 jours) ne change pas.
- **Une seule sauvegarde à la fois** : `/backup-now` est refusé pendant une
  autre sauvegarde (la sienne ou celle du cron) ou une restauration, et
  `/restore-backup` pendant une sauvegarde. Un lancement par période de
  10 minutes ; une sauvegarde trop longue est arrêtée (échec).
- **Archive jamais tronquée** : le script envoie l'archive sous un nom
  provisoire (`….tar.age.uploading`), puis la renomme sur le stockage. Une
  exécution interrompue **pendant l'envoi** laisse l'archive précédente du jour
  intacte ; le provisoire est purgé avec les archives. Si c'est le **renommage**
  qui échoue, l'archive précédente du jour a pu être effacée (le stockage efface
  la destination avant d'y renommer) : la nouvelle reste sous son nom
  provisoire, et la réponse dit que l'archive du jour a pu être remplacée ou
  effacée (`/backup-check` montre la dernière archive lisible). Une fois
  l'archive en place, elle est l'archive du jour même si la suite échoue
  (images, délai) : la réponse le dit (« L'archive des bases a toutefois été
  envoyée », ou « a pu être remplacée ou effacée » après un arrêt forcé).
- **Copie remplacée effacée pour de bon** : l'archive du jour remplacée est
  supprimée avec les mêmes options que la purge (sur OneDrive,
  `--onedrive-hard-delete --onedrive-no-versions`). Elle n'est gardée ni en
  corbeille ni en version **à la condition** posée par la section « Suppression
  définitive » : sur Nextcloud / WebDAV (la production), corbeille et versions
  coupées côté serveur ; sur un OneDrive personnel, la corbeille vidée à la main.
- **Arrêt forcé, redémarrage du bot** : un arrêt forcé (délai dépassé) ou un
  redémarrage du bot (pm2 arrête aussi ses processus enfants, donc la
  sauvegarde) interrompt l'exécution ; la relancer ensuite. Le dossier de
  travail qu'elle laisserait (`$TMPDIR/bluegenji-backup.*` ; les bases en clair
  n'y restent que jusqu'à la création de l'archive) est effacé au départ de
  l'exécution suivante **du même compte**. Si le bot et le cron tournent sous
  deux comptes, celui d'un `/backup-now` interrompu ne part qu'au prochain
  `/backup-now` : en relancer un, ou effacer le dossier à la main. Le dossier
  d'une restauration interrompue (`bluegenji-restore-*`, base en clair) est
  effacé au redémarrage du bot et avant chaque restauration.
- **Compte du bot** : le script tourne sous le compte du bot, pas sous celui du
  cron. S'ils diffèrent, le compte du bot doit pouvoir lire la configuration,
  le fichier des destinataires, la configuration rclone et
  `MYSQL_DEFAULTS_FILE` (identifiants de la base du site), et écrire dans le
  dossier du statut — sans quoi chaque `/backup-now` échoue. Ouvrir ces
  fichiers à ce compte lui donne l'accès à la base du site : c'est un choix de
  sécurité à faire en connaissance de cause (un groupe dédié, droits `0640`),
  sinon garder le cron seul.

## Vérification de restauration (rapport hebdomadaire et `/backup-check`)

Le rapport du lundi (4 h, en message privé à `OWNER_ID`) ne se contente plus de
dire qu'une archive est partie : il vérifie qu'elle **se relit**. La même
vérification se lance à la demande par `/backup-check` (propriétaire seul,
réponse éphémère). Trois contrôles, chacun « ✅ » ou « ❌ », les échecs repris
en rouge dans un bloc `diff` en fin de message :

- **Archive la plus récente** — `rclone cat` | `age --decrypt` | `tar -t` :
  l'archive est déchiffrée **en flux**, seule la liste de ses fichiers sort du
  tube, et rien n'est écrit en clair sur le disque. `database.sqlite` et
  `appbluegenji.sql` doivent y figurer ;
- **Miroir des images** — le remote des images doit être de type `crypt` et
  lister au moins une entrée (`rclone lsf`, un niveau) : des noms déchiffrables
  prouvent que son mot de passe est le bon. Rien n'est téléchargé ni affiché ;
- **Clé de déchiffrement** — `age-keygen -y` tire la clé publique de la clé
  privée du bot, qui doit figurer dans `scripts/backup-recipients.txt` ; sinon
  « 🚨 la clé du bot n'est PAS dans backup-recipients.txt » : les archives
  sont chiffrées pour une clé que le bot ne détient pas.

La clé publique (pas un secret) est affichée pour que tu la compares à ta
copie hors ligne. Une clé classique (`age1…`, une soixantaine de caractères)
l'est en entier : `age-keygen -y <copie>` doit afficher exactement la même. Une
clé post-quantique (`age1pq1…`, près de 2 000 caractères, plus qu'un message
Discord n'en admet) l'est par son **empreinte SHA-256** (de la clé suivie d'un
saut de ligne) ; depuis ta copie, une empreinte par clé du fichier :

```bash
age-keygen -y <copie> | while read -r k; do printf '%s\n' "$k" | sha256sum; done
```

L'une d'elles doit être exactement celle du rapport (voir
`doc/disaster-recovery.md`, contrôle périodique). Le message ne contient
ni chemin, ni nom de remote, ni nom d'hôte, ni sortie d'erreur d'une commande :
le détail d'un échec va au journal du bot (`pm2 logs`, préfixe `[backup-check]`).

`age`, `age-keygen`, `rclone` et `tar` doivent être installés dans
`/usr/local/bin`, `/usr/bin` ou `/bin` : le bot ne cherche ces commandes que
là, jamais dans le `PATH` de son processus (`/restore-backup` aussi). Un
binaire installé ailleurs (snap, `~/.local/bin`) répond à `which` mais pas au
bot : le rapport le dit « introuvable dans les dossiers système où le bot le
cherche », `/restore-backup` aussi. La clé
privée doit être lisible par son compte (c'est déjà le cas pour
`/restore-backup`).

Ces commandes ne reçoivent pas l'environnement du bot (jeton Discord, jeton de
l'API interne…) : seulement `HOME`, `USER`, `LOGNAME`, `TMPDIR`,
`XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, la langue (`LANG`, `LANGUAGE`, `LC_*`),
`TZ`, le mandataire réseau (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, en
majuscules ou minuscules), les certificats (`SSL_CERT_FILE`, `SSL_CERT_DIR`),
les variables `RCLONE_*` et le `PATH` figé ci-dessus. rclone y trouve sa
configuration comme en ligne de commande : `~/.config/rclone/rclone.conf` du
compte du bot, ou le fichier que désigne `RCLONE_CONFIG`. Un remote dont les
identifiants viendraient de l'environnement (`env_auth = true`, `AWS_*`,
`GOOGLE_APPLICATION_CREDENTIALS`…) ne les recevrait pas : ses identifiants se
mettent dans `rclone.conf`, ou dans des variables `RCLONE_CONFIG_<REMOTE>_*`.

## Variables côté bot

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `BACKUP_LOCK_WAIT_S` (script) | `1800` | Attente, en secondes, du verrou d'exécution du script (une seule sauvegarde à la fois, pris sur le dossier du script) : le cron attend qu'une sauvegarde à la demande finisse. Le bot passe `0` par l'environnement, qui l'emporte sur la configuration : s'il ne l'obtient pas, le script sort en `75` sans rien faire. |
| `BACKUP_STATUS_PATH` | `/var/lib/bluegenji/backup-status.json` | Fichier de statut relu pour le rapport hebdomadaire et par `/backup-now` (doit être le `STATUS_FILE` du script). |
| `BACKUP_STATUS_HISTORY_PATH` | `BACKUP_STATUS_PATH` sans `.json`, suivi de `-history.jsonl` (même défaut que `STATUS_HISTORY_FILE` du script) | Repli seulement : le script écrit le chemin de son historique dans le statut (`historyFile`), et le bot relit celui-là s'il est rangé dans le dossier du statut — surcharger `STATUS_HISTORY_FILE` seul ne lui fait plus lire un fichier absent. Hors de ce dossier, le même chemin doit être déclaré ici : un chemin que le statut seul désigne ailleurs est ignoré (repli sur cette variable), et le rapport le signale en alerte. Historique des statuts (une ligne JSON par exécution, 20 dernières gardées) : le rapport y relit les échecs des sept derniers jours. Le script l'écrit sous verrou `flock` (pris sur le dossier de l'historique, sans fichier de verrou voisin) : deux exécutions qui se chevauchent n'y perdent aucune ligne. |
| `BACKUP_UPLOADS_REMOTE` | `UPLOADS_RCLONE_REMOTE:UPLOADS_REMOTE_DIR` de `scripts/backup-onedrive.env` (défauts du script compris) ; sans objet si `UPLOADS_DIR` est vide | Remote `crypt` et dossier des images, lu par la vérification. |
| `BACKUP_RECIPIENTS_FILE` | `AGE_RECIPIENTS_FILE` du même fichier (chemin absolu, `$SCRIPT_DIR`, `~` ou `$HOME` en tête — un chemin relatif n'est pas deviné, régler alors cette variable), sinon `scripts/backup-recipients.txt` (`$SCRIPT_DIR` est le dossier du script, même si sa configuration vit ailleurs) | Clés publiques autorisées, comparées à la clé du bot. |
| `BACKUP_ONEDRIVE_ENV` (ou `BACKUP_CONFIG`) | `scripts/backup-onedrive.env` | Fichier de configuration du script, relu (jamais exécuté) pour les défauts ci-dessus. |

Sans `BACKUP_RCLONE_REMOTE`, la vérification lit aussi les archives là où le
script les écrit (`RCLONE_REMOTE:REMOTE_DIR`, défaut du script compris), en plus
d'un éventuel `BACKUP_ARCHIVE_DIR` : la plus récente des deux est déchiffrée. Elle n'exige
`appbluegenji.sql` que si le script a MySQL à sauvegarder (`MYSQL_DEFAULTS_FILE`
et `DB_DATABASE`), comme le script lui-même. Les trois contrôles tournent en
parallèle, chaque commande bornée à 6 minutes : la réponse de `/backup-check`
arrive avant les 15 minutes d'une réponse différée de Discord.
