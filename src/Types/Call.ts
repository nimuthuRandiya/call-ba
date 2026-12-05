import type { BinaryNode } from '../WABinary/types'

export type WACallUpdateType =
	| 'offer'
	| 'ringing'
	| 'preaccept'
	| 'transport'
	| 'relaylatency'
	| 'timeout'
	| 'reject'
	| 'accept'
	| 'terminate'

export type WACallEvent = {
	chatId: string
	from: string
	callerPn?: string
	isGroup?: boolean
	groupJid?: string
	id: string
	date: Date
	isVideo?: boolean
	status: WACallUpdateType
	offline: boolean
	latencyMs?: number
}

export type WACallSessionState =
	| 'offered'
	| 'ringing'
	| 'preaccepted'
	| 'accepted'
	| 'rejected'
	| 'timeout'
	| 'terminated'

export type WACallSessionHistoryEntry = {
	status: WACallUpdateType
	/** the raw tag of the child node under <call>; `status` falls back to 'ringing' for unknown tags */
	tag: string
	/** local time the stanza was observed (ms) */
	at: number
	stanzaId?: string
	/** server timestamp of the stanza (seconds) */
	stanzaTime?: number
	offline: boolean
}

/** Structural summary of an offer, built without interpreting any child node */
export type WACallOfferSummary = {
	/** tag of the child under <call> that carried the offer (offer / offer_notice) */
	offerTag: string
	/** direct children of the offer node */
	childTags: string[]
	/** every distinct tag found anywhere under the offer node */
	descendantTags: string[]
	hasAudio: boolean
	hasVideo: boolean
	/** true when any node tagged `enc` or `enc_rekey` is present; the payload is never decrypted here */
	hasEnc: boolean
}

export type WACallSession = {
	id: string
	chatId: string
	from: string
	callerPn?: string
	isVideo?: boolean
	isGroup?: boolean
	groupJid?: string
	state: WACallSessionState
	/** whether the first stanza of this call was delivered as an offline notification */
	offline: boolean
	createdAt: number
	updatedAt: number
	endedAt?: number
	endReason?: string
	latencyMs?: number
	offerSummary?: WACallOfferSummary
	/**
	 * the complete, untouched <call> stanza that carried the offer.
	 * Kept in memory only (never logged) and dropped when the call ends.
	 */
	offerNode?: BinaryNode
	history: WACallSessionHistoryEntry[]
}

/** JSON-safe copy of a BinaryNode used for diagnostics */
export type WACallNodeSnapshot = {
	tag: string
	attrs: Record<string, string>
	content?: WACallNodeSnapshot[]
	text?: string
	bytes?: { length: number; hex?: string; truncated?: boolean }
}

export type WACallDiagnosticEntry = {
	/** ISO timestamp */
	at: string
	/** true when attribute values and payload bytes are included as received */
	sensitive: boolean
	duplicate: boolean
	status?: WACallUpdateType
	callId?: string
	isVideo?: boolean
	sessionState?: WACallSessionState
	stanza: WACallNodeSnapshot
}

export type WACallDiagnosticsConfig = {
	/** capture incoming call stanzas. Default false */
	enabled: boolean
	/**
	 * Include attribute values and payload bytes (hex) as received. Default false:
	 * JIDs and IPs are masked, long values and tokens are redacted and payload bytes are reduced to lengths.
	 * Credentials, private keys and anything matching secret/password/auth are redacted in both modes.
	 */
	includeSensitive?: boolean
	/** number of entries kept in memory for `exportCallDiagnostics`. Default 200 */
	maxEntries?: number
	/** append every entry (as captured) to this file as NDJSON */
	filePath?: string
}
