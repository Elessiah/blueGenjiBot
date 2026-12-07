/**
 * Quota des recherches publiées par `/scrim` et `/recrute` : une recherche
 * par auteur et par commande toutes les {@link SEARCH_COOLDOWN_MINUTES}
 * minutes, le titulaire du bot (`OWNER_ID`) excepté.
 *
 * Chaque recherche ajoute une ligne en base et un événement au flux
 * d'activité public du site ; sans quota, un script inondait le flux et
 * faussait les chiffres publics (`/stats`, `ActivityDaily`).
 *
 * Le quota se **réserve en une instruction** : l'insertion porte elle-même la
 * condition « aucune recherche du même auteur depuis N minutes »
 * (`INSERT … SELECT … WHERE NOT EXISTS`), et le nombre de lignes écrites dit
 * le verdict. Deux commandes simultanées ne peuvent donc pas passer toutes
 * deux. Rien de nouveau n'est gardé : le quota relit les lignes que la
 * commande écrivait déjà (`id_author`, `date`).
 */

import type { Bdd } from "../bdd/Bdd.js";

/** Délai minimal entre deux recherches d'un même auteur, par commande. */
export const SEARCH_COOLDOWN_MINUTES = 10;

/** Modificateur SQLite de la fenêtre (`datetime('now', '-10 minutes')`). */
const WINDOW = `-${SEARCH_COOLDOWN_MINUTES} minutes`;

/** Verdict d'une publication. */
export type SearchPostVerdict =
    | { posted: true }
    | { posted: false; retryAfterMinutes: number };

/** Une recherche `/scrim` à publier. */
export interface ScrimPost { kind: "scrim"; authorId: string; game: string; level: string; guildId: string | null }
/** Une recherche `/recrute` à publier. */
export interface RecrutePost { kind: "recrute"; authorId: string; role: string; guildId: string | null }

/** Requêtes fixes : aucun nom de table ni de colonne n'est assemblé. */
const QUERIES = {
    scrim: {
        insert: `INSERT INTO Scrim (id_author, game, level, id_guild)
                 SELECT ?, ?, ?, ?
                 WHERE NOT EXISTS (SELECT 1 FROM Scrim WHERE id_author = ? AND date > datetime('now', ?))`,
        insertUnlimited: "INSERT INTO Scrim (id_author, game, level, id_guild) VALUES (?, ?, ?, ?)",
        remaining: `SELECT (julianday(MAX(date)) - julianday('now')) * 1440 + ? AS minutes
                    FROM Scrim WHERE id_author = ?`,
    },
    recrute: {
        insert: `INSERT INTO Recrute (id_author, role, id_guild)
                 SELECT ?, ?, ?
                 WHERE NOT EXISTS (SELECT 1 FROM Recrute WHERE id_author = ? AND date > datetime('now', ?))`,
        insertUnlimited: "INSERT INTO Recrute (id_author, role, id_guild) VALUES (?, ?, ?)",
        remaining: `SELECT (julianday(MAX(date)) - julianday('now')) * 1440 + ? AS minutes
                    FROM Recrute WHERE id_author = ?`,
    },
} as const;

/**
 * Publie la recherche si son auteur n'en a pas publié d'autre (même commande)
 * dans la fenêtre.
 * @param bdd Base du bot.
 * @param post Recherche à écrire.
 * @param ownerId Titulaire du bot, exempté du quota (défaut : `OWNER_ID`).
 * @returns `posted: true` si la ligne est écrite ; sinon les minutes restantes (au moins 1).
 * @throws Si la base refuse l'écriture (l'appelant répond une erreur).
 */
export async function postSearchWithCooldown(bdd: Bdd,
                                             post: ScrimPost | RecrutePost,
                                             ownerId: string | undefined = process.env.OWNER_ID): Promise<SearchPostVerdict> {
    const queries = QUERIES[post.kind];
    const values: unknown[] = post.kind === "scrim"
        ? [post.authorId, post.game, post.level, post.guildId]
        : [post.authorId, post.role, post.guildId];
    if (ownerId && post.authorId === ownerId) {
        await bdd.write(queries.insertUnlimited, values);
        return { posted: true };
    }
    const written = await bdd.write(queries.insert, [...values, post.authorId, WINDOW]);
    if (written > 0) {
        return { posted: true };
    }
    const rows = await bdd.raw<{ minutes: number | null }>(queries.remaining, [SEARCH_COOLDOWN_MINUTES, post.authorId]);
    const minutes = rows[0]?.minutes;
    const retryAfterMinutes = typeof minutes === "number" && Number.isFinite(minutes)
        ? Math.min(SEARCH_COOLDOWN_MINUTES, Math.max(1, Math.ceil(minutes)))
        : SEARCH_COOLDOWN_MINUTES;
    return { posted: false, retryAfterMinutes };
}
