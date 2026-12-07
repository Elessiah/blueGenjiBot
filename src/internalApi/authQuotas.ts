/**
 * Bornes propres au bot sur les routes de connexion par code
 * (`/internal/auth/resolve`, `/internal/auth/send-code`).
 *
 * Le site plafonne déjà chaque demande (par réseau, par compte, sur tout le
 * site). Ces bornes-ci sont la défense en profondeur exigée « sur toute route
 * exposée » : un bogue du site ou un jeton interne fuité ne doit pas pouvoir
 * faire balayer tous les serveurs en boucle — chaque recherche par pseudo
 * consomme le budget d'envois de la passerelle Discord, partagé avec le
 * relais — ni faire écrire le bot sans fin à un même joueur.
 *
 * En mémoire seulement (`createRateLimiter`) ; aucune clé n'est journalisée.
 */
import { createRateLimiter, type RateLimiter } from "../check/rateLimit.js";

/**
 * Recherches par pseudo, tous appelants confondus, par minute. Au-dessus de
 * ce que le site peut demander : sa file d'émission des codes en lance 128 par
 * minute au plus (16 places tenues 7,5 s), plus les certifications de tag des
 * comptes connectés. Ce n'est pas la borne utile de la passerelle : une
 * recherche y coûte une requête **par serveur interrogé**, que bornent
 * {@link GATEWAY_HOME_SEARCHES_PER_MINUTE} et
 * {@link GATEWAY_PARTNER_SEARCHES_PER_MINUTE}.
 */
export const RESOLVE_PER_MINUTE = 300;

/**
 * Codes envoyés à un même identifiant Discord par quart d'heure (le site en permet moins par usage).
 * Déclaré dans la politique du bot : le site recopie la valeur
 * (`BOT_LOGIN_CODES_PER_RECIPIENT`, `lib/shared/discord-code.ts`), les deux bougent ensemble.
 */
export const SEND_CODE_PER_ACCOUNT = 10;
export const SEND_CODE_WINDOW_MS = 15 * 60 * 1000;

/**
 * Codes envoyés, tous destinataires confondus, par minute — pris **avant** le
 * quota par destinataire. Il borne aussi la mémoire de ce dernier : chaque
 * identifiant inventé y ouvre une clé pour quinze minutes, soit au plus
 * 15 × 150 clés. Au-dessus de ce que le site envoie (128 par minute au plus).
 */
export const SEND_CODE_PER_MINUTE = 150;

/**
 * Requêtes de membres (une par serveur interrogé) que les recherches par
 * pseudo peuvent envoyer à la passerelle Discord par minute, **sur les
 * serveurs BlueGenji**. La passerelle en admet 120 par minute et par shard,
 * tout le bot confondu (relais, récupération des membres d'un rôle) : au-delà,
 * discord.js les met en file sans fin, et chaque recherche, puis tout le reste
 * du bot, attend derrière. Les trois quarts au plus vont aux recherches
 * (soixante ici, trente aux serveurs partenaires) ; un serveur refusé faute de
 * budget n'est jamais compté comme « joueur absent » (`BOT_RESOLVE_BUSY`).
 *
 * Chaque recherche par pseudo réserve **d'un coup** tous les serveurs
 * BlueGenji, trouvé ou non, avant d'en interroger un : ce qu'elle coûte **sur
 * ce budget** ne dépend pas du joueur cherché. Capacité réelle : soixante
 * divisé par le nombre de serveurs BlueGenji (trente recherches par minute
 * avec les deux serveurs de l'association), bien sous ce que la file du site
 * peut demander (128) — une rafale de tags, inventés ou non, au-delà se voit
 * refuser `BOT_RESOLVE_BUSY` le reste de la minute, pour tous ; le bouton
 * Discord, et l'identifiant numérique tant que le quota de
 * {@link RESOLVE_PER_MINUTE} appels n'est pas atteint, restent ouverts. Facturés serveur par serveur sur un budget
 * commun, un tag inconnu (tous les serveurs) coûtait bien plus qu'un membre
 * (un seul) : qui épuisait le budget à quelques places près lisait au message
 * reçu, ou non, par son propre compte si le tag essayé juste avant était
 * membre ; et une poignée de tags inventés par minute, venus d'un seul
 * réseau, fermait la connexion par tag à tout le site.
 */
export const GATEWAY_HOME_SEARCHES_PER_MINUTE = 60;

/**
 * Requêtes de membres vers les **serveurs partenaires**, par minute : ne sont
 * interrogés que pour un tag que les serveurs BlueGenji n'ont pas rendu à
 * temps. Budget à part : les tags qui les balaient l'épuisent sans prendre à
 * celui des serveurs BlueGenji d'autres places que les leurs.
 *
 * Une recherche réserve **d'un coup** tous les partenaires (toutes les places
 * ou aucune, {@link takeGatewayPartnerSearches}) : une réservation serveur par
 * serveur laissait une seule recherche, le bot étant dans plus de trente
 * partenaires, vider le budget à mi-chemin — un joueur des seuls derniers
 * partenaires n'était jamais trouvé, un tag inconnu jamais « introuvable ».
 * Capacité : trente divisé par le nombre de partenaires recherches par minute
 * (une seule dès seize partenaires). Plus de partenaires que le budget : la
 * recherche passe quand la minute est vide, plutôt que jamais — et envoie
 * alors, cette minute-là, une requête par partenaire qu'elle atteint avant son
 * échéance, au-delà des trente (discord.js met en file ce qui dépasse la
 * limite de la passerelle).
 */
export const GATEWAY_PARTNER_SEARCHES_PER_MINUTE = 30;

/**
 * Longueur maximale d'un pseudo cherché : un nom d'utilisateur Discord compte
 * 32 caractères au plus, `@` et l'ancien `#1234` compris on reste sous 40.
 * Au-delà, la requête de membres dépasserait la taille admise par la
 * passerelle, qui couperait la session du bot pour tout le reste.
 */
export const MAX_HANDLE_LENGTH = 64;

/** Clé unique du quota global des recherches. */
const ALL_CALLERS = "*";

let resolveLimiter: RateLimiter = createRateLimiter(RESOLVE_PER_MINUTE, 60 * 1000);
let sendCodeLimiter: RateLimiter = createRateLimiter(SEND_CODE_PER_ACCOUNT, SEND_CODE_WINDOW_MS);
let sendCodeGlobalLimiter: RateLimiter = createRateLimiter(SEND_CODE_PER_MINUTE, 60 * 1000);
let gatewayHomeLimiter: RateLimiter = createRateLimiter(GATEWAY_HOME_SEARCHES_PER_MINUTE, 60 * 1000);
/**
 * Budget à places multiples sur une fenêtre glissante : `take(count)` réserve
 * `count` places d'un coup, ou aucune. Une demande plus grosse que la capacité
 * passe quand la fenêtre est vide (et l'occupe alors entière).
 */
export interface BulkWindowBudget {
  take(count: number, now: number): boolean;
  /** Impute `count` places sans condition (usage constaté après coup) ; la fenêtre peut alors déborder. */
  charge(count: number, now: number): void;
  /** Rend `count` places prises à `takenAt` (un envoi dont rien n'est parti). */
  refund(count: number, takenAt: number): void;
  /** Délai (ms) avant que `count` places tiennent dans la fenêtre ; 0 si elles tiennent déjà. */
  retryAfterMs(count: number, now: number): number;
}

/**
 * @param capacity Places par fenêtre.
 * @param windowMs Durée de la fenêtre glissante (ms).
 * @returns Un budget vide.
 */
export function createBulkWindowBudget(capacity: number, windowMs: number): BulkWindowBudget {
  // Un seau `(date, places)` par appel : au plus un par appel de la fenêtre,
  // jamais une date par place. Dates croissantes ; un seau « à venir » (horloge
  // reculée depuis) est oublié, sans quoi la fenêtre resterait pleine aussi
  // longtemps que le recul.
  let buckets: { at: number; n: number }[] = [];
  let used = 0;
  const prune = (now: number) => {
    if (buckets.length === 0) { return; }
    if (buckets[0].at > now - windowMs && buckets[buckets.length - 1].at <= now) { return; }
    const live = buckets.filter((b) => b.at > now - windowMs && b.at <= now);
    if (live.length === buckets.length) { return; }
    buckets = live;
    used = live.reduce((sum, b) => sum + b.n, 0);
  };
  return {
    take(count, now) {
      if (count <= 0) { return true; }
      prune(now);
      if (used > 0 && used + count > capacity) { return false; }
      const last = buckets[buckets.length - 1];
      if (last && last.at === now) { last.n += count; } else { buckets.push({ at: now, n: count }); }
      used += count;
      return true;
    },
    charge(count, now) {
      if (count <= 0) { return; }
      prune(now);
      const last = buckets[buckets.length - 1];
      if (last && last.at === now) { last.n += count; } else { buckets.push({ at: now, n: count }); }
      used += count;
    },
    refund(count, takenAt) {
      let left = count;
      for (let i = buckets.length - 1; i >= 0 && left > 0; i--) {
        if (buckets[i].at !== takenAt) { continue; }
        const give = Math.min(left, buckets[i].n);
        buckets[i].n -= give;
        used -= give;
        left -= give;
        if (buckets[i].n === 0) { buckets.splice(i, 1); }
      }
    },
    retryAfterMs(count, now) {
      prune(now);
      if (used === 0 || used + count <= capacity) { return 0; }
      // Places à libérer : les plus anciennes d'abord ; au-delà de la capacité,
      // il faut une fenêtre vide (la dernière place prise doit expirer).
      const mustFree = count > capacity ? used : used + count - capacity;
      let freed = 0;
      let last = now;
      for (const b of buckets) {
        freed += b.n;
        last = b.at;
        if (freed >= mustFree) { break; }
      }
      return Math.max(1, last + windowMs - now);
    },
  };
}

let gatewayPartnerBudget: BulkWindowBudget = createBulkWindowBudget(GATEWAY_PARTNER_SEARCHES_PER_MINUTE, 60 * 1000);

/** Réservation d'un envoi de code : à rendre si rien n'est parti. */
export type SendCodeSlot = { allowed: false } | { allowed: true; refund: () => void };

/**
 * Réserve une recherche par pseudo.
 * @param now Instant de la demande (tests).
 * @returns `true` si la recherche peut avoir lieu.
 */
export function takeResolveSlot(now?: number): boolean {
  return resolveLimiter.take(ALL_CALLERS, now).allowed;
}

/**
 * Réserve **d'un coup** `count` requêtes de membres vers les serveurs
 * BlueGenji : toutes ou aucune (les places prises sont rendues si l'une
 * manque). Synchrone, sans attente entre contrôle et réservation.
 * @param count Nombre de serveurs BlueGenji à interroger.
 * @param now Instant de la demande (tests).
 * @returns `true` si toutes les requêtes peuvent partir.
 */
export function takeGatewayHomeSearches(count: number, now: number = Date.now()): boolean {
  for (let taken = 0; taken < count; taken++) {
    if (!gatewayHomeLimiter.take(ALL_CALLERS, now).allowed) {
      for (let i = 0; i < taken; i++) { gatewayHomeLimiter.refund(ALL_CALLERS, now); }
      return false;
    }
  }
  return true;
}

/**
 * Réserve **d'un coup** `count` requêtes de membres vers les serveurs
 * partenaires : toutes ou aucune. Plus que le budget de la minute : admis
 * seulement quand la minute est vide.
 * @param count Nombre de serveurs partenaires à interroger.
 * @param now Instant de la demande (tests).
 * @returns `true` si toutes les requêtes peuvent partir.
 */
export function takeGatewayPartnerSearches(count: number, now: number = Date.now()): boolean {
  return gatewayPartnerBudget.take(count, now);
}

/** Budgets de passerelle d'une recherche par pseudo (`resolveDiscordHandle`). */
export const GATEWAY_SEARCH_BUDGET = Object.freeze({
  takeHome: (count: number) => takeGatewayHomeSearches(count),
  takePartners: (count: number) => takeGatewayPartnerSearches(count),
});

/**
 * Réserve l'envoi d'un code à `discordId` : une place du quota global, puis
 * une du quota du destinataire (la première est rendue si la seconde manque).
 * Synchrone : contrôle et réservation sans attente entre les deux.
 * @param discordId Destinataire (jamais journalisé).
 * @param now Instant de la demande (tests).
 * @returns La réservation ; `refund` rend la place **du destinataire** quand
 *   le message privé n'est pas parti. Celle du quota global reste prise : il
 *   compte les appels à Discord, et des échecs en boucle (messages privés
 *   fermés, identifiants inventés) usent le budget de requêtes invalides au
 *   même titre qu'un envoi.
 */
export function takeSendCodeSlot(discordId: string, now: number = Date.now()): SendCodeSlot {
  if (!sendCodeGlobalLimiter.take(ALL_CALLERS, now).allowed) { return { allowed: false }; }
  if (!sendCodeLimiter.take(discordId, now).allowed) {
    sendCodeGlobalLimiter.refund(ALL_CALLERS, now);
    return { allowed: false };
  }
  let refunded = false;
  return {
    allowed: true,
    refund: () => {
      if (refunded) { return; }
      refunded = true;
      sendCodeLimiter.refund(discordId, now);
    },
  };
}

/** Destinataires suivis par le quota par destinataire (tests : mémoire bornée). */
export function trackedSendCodeRecipients(): number {
  return sendCodeLimiter.size();
}

/** Remet les quotas à zéro (tests). */
export function resetAuthQuotas(): void {
  resolveLimiter = createRateLimiter(RESOLVE_PER_MINUTE, 60 * 1000);
  sendCodeLimiter = createRateLimiter(SEND_CODE_PER_ACCOUNT, SEND_CODE_WINDOW_MS);
  sendCodeGlobalLimiter = createRateLimiter(SEND_CODE_PER_MINUTE, 60 * 1000);
  gatewayHomeLimiter = createRateLimiter(GATEWAY_HOME_SEARCHES_PER_MINUTE, 60 * 1000);
  gatewayPartnerBudget = createBulkWindowBudget(GATEWAY_PARTNER_SEARCHES_PER_MINUTE, 60 * 1000);
}
