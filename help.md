# BlueGenjiBot - Help

## What this bot does
BlueGenjiBot links partner servers through shared services.
If you post in an assigned channel with the right prefix, your message is forwarded to other partner servers using the same service.

## Games covered
The bot does not offer the same services for each game:
- **Marvel Rivals**: announcements dispatched across partner servers (every service below) **and** BlueGenji tournament management.
- **Overwatch**: BlueGenji tournament management **only** (match times and reminders, lobby settings of a match, « Match retiré » (match withdrawn) notices, notice that a cast was withdrawn, referee alerts, tournament log). No Overwatch announcement is dispatched across servers.
- **Team voice channels**: when a tournament enables them, the bot opens one voice channel per team (5 slots) 15 minutes before a scheduled match, in the BlueGenji match category, and deletes it once the match is over and the channel is empty.

## Services (prefixes)
Every service below, tournament announcements included, is for
**Marvel Rivals only**.

- `LFS`: Looking for scrim (Marvel Rivals).
- `TA`: Tournament announcement (Marvel Rivals).
- `LFSub`: Looking for a substitute player (Marvel Rivals).
- `LFT`: Looking for a competitive team (Marvel Rivals).
- `LFP`: Looking for players for a competitive team (Marvel Rivals).
- `LFG`: Looking for a casual/ranked group (Marvel Rivals).
- `LFStaff`: Looking for staff (coach, manager, admin, etc.) for Marvel Rivals.
- `LFCast`: Looking for casters (Marvel Rivals).

## Good message format
Include these details to get better matches:
- Region: `EU`, `NA`, `LATAM`, `ASIA`
- Rank or rank range
- Date + hour
- Timezone
- Useful context (format, role, map pool, etc.)

Example:
`LFS EU Diamond Tuesday 21:00 CET - BO3 scrim`

## Deleting a forwarded message
If you delete your original message, the bot deletes the copies it posted in the
other partner channels.

It can only do so while it still holds the relay record, which lasts **seven
days**. After that the original can still be deleted, but the copies stay where
they are: the bot no longer knows which message they belonged to.

## Slash commands
Everyone:
- `/help language:<English|Français>`
- `/list-partner service:<service>`
- `/display-channel-filter-region channel:<channel>`
- `/display-channel-filter-rank channel:<channel>`
- `/show-bot-admin`
- `/scrim <level>`: posts a scrim search, **Marvel Rivals only** — level chosen from a list (Débutant, Intermédiaire, Avancé). One search every 10 minutes per person.
- `/recrute <role>`: posts a player or staff search, **Marvel Rivals only** — role chosen from a list (Tank, DPS, Heal, Coach, Manager). One search every 10 minutes per person.
- `/stats`: shows **your own** recent activity (only you see the reply): partner messages from the last 7 days, scrims and searches from the last 30 days. Nobody can look up another player's activity.
- `/stats-site`: shows BlueGenji website traffic (total visits, and unique visitors over the last 25 months).
- `/tournoi`: posts the BlueGenji tournament links in the channel: rules in French and in English, and the form to apply as a caster.
- `/absence date-debut:<DD/MM/YYYY> jours:<number>` (**BlueGenji servers only**): declares an absence over a range of days. The bot logs it permanently in the “Absences” channel (member and dates, no free text) and, if you are mentioned during that period — directly or through a role you hold (e.g. `@staff`) —, it replies to remind people you are away and when you return. `@everyone` and `@here` never trigger a reminder. One absence at a time; start at most one year ahead.
- `/absence-periode date-debut:<DD/MM/YYYY> date-fin:<DD/MM/YYYY>` (**BlueGenji servers only**): same as `/absence`, but you give the last day of absence (included) instead of a number of days; at most 180 days.
- `/absence-annuler` (**BlueGenji servers only**): cancels your current or upcoming absence; the “Absences” channel line is struck through and marked cancelled.

Bans are **network-wide**: this is community moderation, decided by the admins of servers with 50+ members; only BlueGenji staff lifts a ban (`/unban`). `/ban-list` shows the full list of network bans (banned player, moderator, reason, date, player's Discord ID) to BlueGenji staff only: the bot owner and the association's presidency, and the admins (or holders of the bot admin role) of the BlueGenji servers, when they run it there. Partner server admins still ban, but no longer read the list nor lift bans: they ask BlueGenji staff (`/unban` takes the player's Discord ID). A banned player who tries to post receives a bilingual private notice (French then English) followed by the reason (shortened if it is very long), at most once a day — a new notice replaces the previous one, which is deleted first when Discord allows it; the bot keeps the ID of that message and the time of its last attempt to send one, and deletes the notice when the ban is lifted. If Discord cannot be reached for a deletion, the bot queues the IDs of the player and of the message, with the time queued, and tries again during its clean-up (every night, on restart or after a restore) for up to 30 days, even after the ban is lifted; a deletion Discord refuses for good (conversation or access closed) is not retried once the refusal is recorded, and that notice stays in the player's private messages. If even those IDs cannot be kept, no new notice is sent that day and the previous one stays. If the bot's database is unavailable right after sending, or Discord's reply is lost, a notice may also stay without its ID being kept; so may a notice sent since the backup a restored database comes from.

To link your Discord account to the BlueGenji website, sign in to the website with Discord, or use « Applications connectées » on your profile (the former `/link` command is gone).

Retention: tracking of relayed messages (IDs, date) 7 days, erased at the latest during the following night — the copies posted in partner channels then stay on Discord; `/scrim` and `/recrute` posts 30 days with their author, then folded during the following night into plain counts per day, server and level (or role) — no author, time or order remains; the public activity feed (time, server, level or role of each post) 30 days, deleted during the following night; absences (`/absence`: member ID and dates) kept while the absence is not over, then deleted during the night after it ends — the line posted in the “Absences” channel stays (a log members can read); network bans until they are lifted — their notice and reason (staff's private log channel; the reason also in a private message to the bot owner and in the notice sent to the banned player) are deleted when the ban is lifted (for a ban issued before this rule, only the reason posted in the channel, the rest after one year; the latest notice sent to the banned player is deleted for every ban, except the notices sent before the bot kept their ID, which it cannot find and delete, a notice that Discord refuses to delete for good or still refuses after 30 days of retries, and, rarely, a notice whose sending was cut off — bot stopped, Discord answer lost — or sent after the last backup when the bot's database is restored); the IDs of a notice awaiting deletion 30 days at most (by the server's clock); the other messages of the staff's private log channel 1 year; a server's configuration is erased when the bot leaves it — including when it left while the bot was offline, at the next startup; likewise a deleted relay channel is removed from the database, at the next startup if it was deleted while the bot was offline.

Server admins:
- `/ban-list` (network-wide list, BlueGenji staff only, see above)
- `/relay <channel>`: adds or removes an inter-server relay channel
- `/config <module>`: turns a module on or off (annonces, scrims, recrutement)
- `/assign-channel channel:<channel> service:<service> region-filter:<region> [rank-min] [rank-max]`
- `/edit-channel-filter-region channel:<channel> region:<region>`
- `/edit-channel-filter-rank channel:<channel> rank-min:<rank> rank-max:<rank>`
- `/reset-channel channel:<channel>`
- `/reset-all`
- `/set-bot-admin role:<role>`

Moderation (servers with 50+ members):
- `/ban-user-of-this-server user:<user> reason:<reason>`
- `/ban-user-of-another-server username:<username> reason:<reason>`

BlueGenji staff (network-wide):
- `/unban id_ban:<id>`: BlueGenji staff only (bot owner and presidency from any server; admins or bot admin role from a BlueGenji server). Partner server admins ask BlueGenji staff to lift a ban.

BlueGenji admins (BlueGenji servers only):
- `/set-tournoi-lien lien:<link> [url]`: replaces a link shown by `/tournoi` (`https` address); without `url`, restores the default link.
- Membership commands (`/adhesion-valide`, `/adhesion-perimee`, `/show-rappel-adhesion`, `/delete-rappel-adhesion`): BlueGenji staff only (bot owner, presidency, bot admin role or server admin); anyone else gets a refusal only they see. `/adhesion-perimee`, any `/get-adhesion` send to a member or role, `/adhesion-valide` with a custom text or an attached file, `/contact-admin-server` and `/broadcast` share a quota per staff member: 10 sends delivered and 20 attempts per hour; a send to a role, to a server's admins or to every partner channel counts as one (`/adhesion-perimee` always counts, even with its default text). A staff member keeps at most 5 recurring `/get-adhesion` reminders (any text, any target: member, role or channel), across all servers; the request is refused before anything is sent, and a reminder is deleted on the server where it was set (or by the bot owner or presidency, from any server). Reminders are listed and deleted for the server the command is run on (the bot owner and presidency: every server). `/adhesion-perimee`, `/show-rappel-adhesion` and `/delete-rappel-adhesion` are shown by Discord to server admins only until an admin allows the bot admin role on them (Server Settings > Integrations).

Website tournament staff (BlueGenji servers only, permission checked by the website):
- `/tournament-message tournament:<number or link> message:<text>` (`/message-tournoi` in French): writes to the participants of a website tournament (registration open or running). The bot first answers with a **preview only you can see**: the message as it will be sent, the number of recipients (including those without a linked Discord, who only get the push notification, and those who turned these messages off), a menu to pick the recipients — Players, Managers, Captains, Owners, Everyone (several choices allowed; Everyone means everybody; picking other categories while Everyone is ticked narrows the choice to them) — and the **Send** / **Cancel** buttons. The preview expires after 5 minutes and only the author of the command can use it. The message goes out by direct message (in each account's language) and by push notification, signed “the tournament staff”, without naming its author; anyone can turn these messages off in “My profile” on the website. Your Discord account must be linked to a website account that manages tournaments; at most 3 sendings per hour for each staff member and each tournament. If the website does not confirm a sending (timeout, lost answer), the bot says the message may have gone out: do not run it again before checking the staff log. A link must lead to the BlueGenji website. After changing the recipients, wait for the new count before clicking **Send** (the bot asks you to click again otherwise). A Discord option holds a single line: for a multi-line message, use the “Message participants” button on the tournament page of the website. The bot stores neither the text nor the recipients: it passes your Discord ID, the text and the chosen categories to the website, which checks your permission (and refuses otherwise), picks the recipients and sends.

## Support
Need help, have feedback, or found an issue?
Contact: `elessiah`
