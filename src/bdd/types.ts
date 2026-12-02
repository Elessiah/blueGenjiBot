export type Ban = {
    id_user: string,
    id_moderator: string,
    id_reason: string,
    date: Date,
    /** Motif envoyé en message privé au propriétaire ; `null` avant la colonne. */
    id_reason_owner?: string | null,
    /** Avis « un joueur a été exclu » au salon du staff ; `null` avant la colonne. */
    id_notice_admin?: string | null,
    /** Dernier avis d'exclusion remis en message privé à l'exclu ; `null` sans avis. */
    id_notice_user?: string | null,
    /** Instant (ms) du dernier essai d'avis à l'exclu ; `null` sans essai. */
    notice_user_at?: number | null,
};

export type ChannelPartner = {
    id_channel: string,
    id_guild: string,
    region: number,
};

export type ChannelPartnerRank = {
    id_channel: string,
    id_rank: number,
};

export type ChannelPartnerService = {
    id_channel: string,
    id_service: number,
};

export type DPMsg = {
    id_msg: string,
    id_channel: string,
    id_og: string,
    date: Date,
};

export type MessageService = {
    id_msg: string,
    id_service: number,
};

export type OGMsg = {
    id_msg: string,
    id_author: string,
    date: Date,
};

export type Ranks = {
    id_rank: number,
    name: string,
};

export type Service = {
    id_service: number,
    name: string,
};

export type ServerInvite = {
    id_guild: string,
    invite_url: string,
    set_by: string | null,
    updated_at: Date,
};

export type RefereeRole = {
    id_guild: string,
    id_role: string,
    set_by: string | null,
    updated_at: Date,
};

export type Absence = {
    id: number,
    id_user: string,
    id_guild: string,
    /** Premier jour d'absence, `AAAA-MM-JJ`. */
    start_date: string,
    /** Dernier jour d'absence inclus, `AAAA-MM-JJ`. */
    end_date: string,
    /** Message publié au salon « Absences » ; `null` si la publication a échoué. */
    id_message: string | null,
    created_at: Date,
};

export type joinOptions = Record<string, string>;
export type whereConditions = {
    query: string,
    values: unknown[],
};