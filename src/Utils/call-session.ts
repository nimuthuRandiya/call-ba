import type {
	WACallOfferSummary,
	WACallSession,
	WACallSessionState,
	WACallUpdateType
} from '../Types/Call'
import type { BinaryNode } from '../WABinary/types'
import { getCallStatusFromNode } from './call-status'

export type CallSessionManagerOptions = {
	/** hard cap on tracked sessions, oldest ended sessions are evicted first. Default 64 */
	maxSessions?: number
	/** how long an ended session stays queryable. Default 60s */
	endedTtlMs?: number
	/** max history entries per session. Default 50 */
	maxHistory?: number
	/** clock, injectable for tests */
	now?: () => number
}

export type CallObservation = {
	/** copy of the session after applying the stanza, undefined if the stanza could not be attributed to a call */
	session?: WACallSession
	status?: WACallUpdateType
	/** true when this exact stanza was already applied */
	duplicate: boolean
	/** true when this stanza created the session */
	created: boolean
}

type TrackedSession = {
	session: WACallSession
	seen: Set<string>
}

const TERMINAL_STATES = new Set<WACallSessionState>(['rejected', 'timeout', 'terminated'])

const STATE_BY_STATUS: Partial<Record<WACallUpdateType, WACallSessionState>> = {
	offer: 'offered',
	ringing: 'ringing',
	preaccept: 'preaccepted',
	accept: 'accepted',
	reject: 'rejected',
	timeout: 'timeout',
	terminate: 'terminated'
}

const STATE_RANK: Partial<Record<WACallSessionState, number>> = {
	offered: 0,
	ringing: 1,
	preaccepted: 2,
	accepted: 3
}

const childrenOf = (node: BinaryNode): BinaryNode[] => (Array.isArray(node.content) ? node.content : [])

const collectTags = (node: BinaryNode, into: Set<string>) => {
	for (const child of childrenOf(node)) {
		into.add(child.tag)
		collectTags(child, into)
	}
}

export const summarizeCallOffer = (info: BinaryNode): WACallOfferSummary => {
	const descendants = new Set<string>()
	collectTags(info, descendants)
	const childTags = childrenOf(info).map(c => c.tag)
	return {
		offerTag: info.tag,
		childTags,
		descendantTags: [...descendants],
		hasAudio: descendants.has('audio'),
		hasVideo: descendants.has('video'),
		hasEnc: descendants.has('enc') || descendants.has('enc_rekey')
	}
}

const stableAttrs = (attrs: Record<string, string>) =>
	Object.keys(attrs)
		.sort()
		.map(k => `${k}=${attrs[k]}`)
		.join('&')

const cloneSession = (session: WACallSession): WACallSession => ({ ...session, history: [...session.history] })

export const makeCallSessionManager = (options: CallSessionManagerOptions = {}) => {
	const { maxSessions = 64, endedTtlMs = 60_000, maxHistory = 50, now = Date.now } = options
	const sessions = new Map<string, TrackedSession>()

	const purge = (at: number, keepId?: string) => {
		for (const [id, { session }] of sessions) {
			if (session.endedAt !== undefined && at - session.endedAt > endedTtlMs && id !== keepId) {
				sessions.delete(id)
			}
		}

		while (sessions.size > maxSessions) {
			let victim: string | undefined
			let victimEnded = false
			let victimAt = Infinity
			for (const [id, { session }] of sessions) {
				if (id === keepId) continue
				const ended = session.endedAt !== undefined
				if ((ended && !victimEnded) || (ended === victimEnded && session.updatedAt < victimAt)) {
					victim = id
					victimEnded = ended
					victimAt = session.updatedAt
				}
			}

			if (!victim) break
			sessions.delete(victim)
		}
	}

	const observe = (node: BinaryNode): CallObservation => {
		const at = now()
		const [info] = childrenOf(node)
		const callId = info?.attrs['call-id']
		if (!info || !callId) {
			purge(at)
			return { duplicate: false, created: false }
		}

		const status = getCallStatusFromNode(info)
		const stanzaId = node.attrs.id
		const stanzaTime = node.attrs.t ? Number(node.attrs.t) : undefined
		const offline = !!node.attrs.offline
		const dedupeKey = [node.tag, info.tag, stanzaId ?? '', node.attrs.t ?? '', stableAttrs(info.attrs)].join('|')

		let tracked = sessions.get(callId)
		let created = false
		if (!tracked) {
			created = true
			tracked = {
				seen: new Set(),
				session: {
					id: callId,
					chatId: node.attrs.from ?? '',
					from: info.attrs.from || info.attrs['call-creator'] || node.attrs.from || '',
					state: 'ringing',
					offline,
					createdAt: at,
					updatedAt: at,
					history: []
				}
			}
			sessions.set(callId, tracked)
		}

		purge(at, callId)

		if (tracked.seen.has(dedupeKey)) {
			return { session: cloneSession(tracked.session), status, duplicate: true, created: false }
		}

		tracked.seen.add(dedupeKey)
		if (tracked.seen.size > maxHistory * 2) {
			tracked.seen.delete(tracked.seen.values().next().value as string)
		}

		const { session } = tracked
		session.updatedAt = at
		if (!session.from) {
			session.from = info.attrs.from || info.attrs['call-creator'] || ''
		}

		if (info.attrs.caller_pn) {
			session.callerPn = info.attrs.caller_pn
		}

		if (status === 'offer') {
			session.isVideo = childrenOf(info).some(c => c.tag === 'video')
			session.isGroup = info.attrs.type === 'group' || !!info.attrs['group-jid']
			session.groupJid = info.attrs['group-jid']
			if (!session.offerSummary) {
				session.offerSummary = summarizeCallOffer(info)
			}

			if (!session.offerNode && session.endedAt === undefined) {
				session.offerNode = node
			}
		}

		if (status === 'relaylatency') {
			const raw = info.attrs.latency || info.attrs['latency_ms'] || info.attrs['latency-ms']
			const latency = raw ? Number(raw) : undefined
			if (latency !== undefined && Number.isFinite(latency)) {
				session.latencyMs = latency
			}
		}

		// 'ringing' is also the fallback status for unrecognised tags, so only an actual <ringing> node may set that state
		const next = status === 'ringing' && info.tag !== 'ringing' ? undefined : STATE_BY_STATUS[status]
		const alreadyEnded = TERMINAL_STATES.has(session.state)
		if (next && !alreadyEnded) {
			const isEnd = TERMINAL_STATES.has(next)
			const advances = created || (STATE_RANK[next] ?? -1) >= (STATE_RANK[session.state] ?? -1)
			if (isEnd || advances) {
				session.state = next
			}

			if (isEnd) {
				session.endedAt = at
				session.endReason = info.attrs.reason || status
				// release the raw stanza; the summary is kept
				session.offerNode = undefined
			}
		}

		session.history.push({ status, tag: info.tag, at, stanzaId, stanzaTime, offline })
		if (session.history.length > maxHistory) {
			session.history.splice(0, session.history.length - maxHistory)
		}

		return { session: cloneSession(session), status, duplicate: false, created }
	}

	return {
		observe,
		get: (callId: string) => {
			purge(now())
			const tracked = sessions.get(callId)
			return tracked ? cloneSession(tracked.session) : undefined
		},
		list: () => {
			purge(now())
			return [...sessions.values()].map(t => cloneSession(t.session))
		},
		remove: (callId: string) => sessions.delete(callId),
		clear: () => sessions.clear(),
		get size() {
			return sessions.size
		}
	}
}

export type CallSessionManager = ReturnType<typeof makeCallSessionManager>
