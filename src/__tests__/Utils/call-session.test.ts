import { makeCallSessionManager } from '../../Utils/call-session'
import type { BinaryNode } from '../../WABinary'

// All stanzas below are SYNTHETIC, built only from the attributes Baileys already reads
// (call-id, call-creator, caller_pn, reason, a `video` child). They are not captures of real WhatsApp traffic.
const CALLER = '11111111111@s.whatsapp.net'

const stanza = (
	info: BinaryNode,
	attrs: Record<string, string> = {}
): BinaryNode => ({
	tag: 'call',
	attrs: { from: CALLER, id: 'STANZA-1', t: '1700000000', ...attrs },
	content: [info]
})

const offer = (callId: string, video = false, stanzaAttrs: Record<string, string> = {}) =>
	stanza(
		{
			tag: 'offer',
			attrs: { 'call-id': callId, 'call-creator': CALLER, caller_pn: CALLER },
			content: [
				{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
				...(video ? [{ tag: 'video', attrs: { orientation: '0' } }] : []),
				{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3, 4]) }
			]
		},
		stanzaAttrs
	)

const event = (tag: string, callId: string, stanzaId: string, extra: Record<string, string> = {}) =>
	stanza({ tag, attrs: { 'call-id': callId, 'call-creator': CALLER, ...extra } }, { id: stanzaId })

describe('makeCallSessionManager', () => {
	it('detects an incoming audio call and summarizes the offer', () => {
		const calls = makeCallSessionManager()
		const { session, created, duplicate } = calls.observe(offer('CALL-A1'))

		expect(created).toBe(true)
		expect(duplicate).toBe(false)
		expect(session?.state).toBe('offered')
		expect(session?.isVideo).toBe(false)
		expect(session?.from).toBe(CALLER)
		expect(session?.chatId).toBe(CALLER)
		expect(session?.offerSummary?.childTags).toEqual(['audio', 'enc'])
		expect(session?.offerSummary?.hasAudio).toBe(true)
		expect(session?.offerSummary?.hasVideo).toBe(false)
		expect(session?.offerSummary?.hasEnc).toBe(true)
	})

	it('detects an incoming video call', () => {
		const calls = makeCallSessionManager()
		const { session } = calls.observe(offer('CALL-V1', true))

		expect(session?.isVideo).toBe(true)
		expect(session?.offerSummary?.hasVideo).toBe(true)
		expect(session?.offerSummary?.childTags).toEqual(['audio', 'video', 'enc'])
	})

	it('keeps the full untouched offer stanza in memory until the call ends', () => {
		const calls = makeCallSessionManager()
		const node = offer('CALL-A2')
		calls.observe(node)

		expect(calls.get('CALL-A2')?.offerNode).toBe(node)

		calls.observe(event('terminate', 'CALL-A2', 'S-END'))
		const ended = calls.get('CALL-A2')
		expect(ended?.offerNode).toBeUndefined()
		expect(ended?.offerSummary?.hasEnc).toBe(true)
	})

	it('ignores exact duplicate stanzas, including offline replays', () => {
		const calls = makeCallSessionManager()
		calls.observe(offer('CALL-D1'))
		const again = calls.observe(offer('CALL-D1', false, { offline: '1' }))

		expect(again.duplicate).toBe(true)
		expect(again.created).toBe(false)
		expect(calls.get('CALL-D1')?.history).toHaveLength(1)
	})

	it('tracks multiple independent sessions', () => {
		const calls = makeCallSessionManager()
		calls.observe(offer('CALL-1'))
		calls.observe(offer('CALL-2', true))
		calls.observe(event('terminate', 'CALL-1', 'S-END-1'))

		expect(calls.get('CALL-1')?.state).toBe('terminated')
		expect(calls.get('CALL-2')?.state).toBe('offered')
		expect(calls.get('CALL-2')?.isVideo).toBe(true)
		expect(calls.list()).toHaveLength(2)
	})

	it('maps terminate with reason=timeout to a timeout end state', () => {
		const calls = makeCallSessionManager()
		calls.observe(offer('CALL-T1'))
		calls.observe(event('terminate', 'CALL-T1', 'S-T', { reason: 'timeout' }))

		const session = calls.get('CALL-T1')
		expect(session?.state).toBe('timeout')
		expect(session?.endReason).toBe('timeout')
		expect(session?.endedAt).toBeDefined()
	})

	it('records a reject and keeps the first terminal state', () => {
		const calls = makeCallSessionManager()
		calls.observe(offer('CALL-R1'))
		calls.observe(event('reject', 'CALL-R1', 'S-R'))
		calls.observe(event('terminate', 'CALL-R1', 'S-T'))

		const session = calls.get('CALL-R1')
		expect(session?.state).toBe('rejected')
		expect(session?.history).toHaveLength(3)
	})

	it('never regresses state and ignores late events after the end', () => {
		const calls = makeCallSessionManager()
		calls.observe(offer('CALL-S1'))
		calls.observe(event('accept', 'CALL-S1', 'S-ACC'))
		calls.observe(event('preaccept', 'CALL-S1', 'S-PRE'))
		expect(calls.get('CALL-S1')?.state).toBe('accepted')

		calls.observe(event('terminate', 'CALL-S1', 'S-END'))
		calls.observe(event('transport', 'CALL-S1', 'S-LATE'))
		expect(calls.get('CALL-S1')?.state).toBe('terminated')
	})

	it('keeps the raw child tag when the status falls back to ringing', () => {
		const calls = makeCallSessionManager()
		calls.observe(offer('CALL-U1'))
		const { session } = calls.observe(event('some_unknown_tag', 'CALL-U1', 'S-U'))

		const last = session?.history[session.history.length - 1]
		expect(last?.status).toBe('ringing')
		expect(last?.tag).toBe('some_unknown_tag')
		expect(session?.state).toBe('offered')
	})

	it('reads relay latency', () => {
		const calls = makeCallSessionManager()
		calls.observe(offer('CALL-L1'))
		calls.observe(event('relaylatency', 'CALL-L1', 'S-L', { latency: '42' }))

		expect(calls.get('CALL-L1')?.latencyMs).toBe(42)
	})

	it('creates a session from a non-offer stanza when the offer was never seen', () => {
		const calls = makeCallSessionManager()
		const { session, created } = calls.observe(event('terminate', 'CALL-X1', 'S-X'))

		expect(created).toBe(true)
		expect(session?.state).toBe('terminated')
		expect(session?.isVideo).toBeUndefined()
	})

	it('does not track stanzas without a call id or child', () => {
		const calls = makeCallSessionManager()

		expect(calls.observe({ tag: 'call', attrs: { from: CALLER } }).session).toBeUndefined()
		expect(calls.observe(stanza({ tag: 'offer', attrs: {} })).session).toBeUndefined()
		expect(calls.size).toBe(0)
	})

	it('drops ended sessions after the ttl', () => {
		let clock = 1_000
		const calls = makeCallSessionManager({ endedTtlMs: 5_000, now: () => clock })
		calls.observe(offer('CALL-E1'))
		calls.observe(offer('CALL-E2'))
		calls.observe(event('terminate', 'CALL-E1', 'S-E1'))

		clock += 4_000
		expect(calls.get('CALL-E1')).toBeDefined()

		clock += 2_000
		expect(calls.get('CALL-E1')).toBeUndefined()
		expect(calls.get('CALL-E2')).toBeDefined()
	})

	it('caps tracked sessions and evicts ended ones first', () => {
		let clock = 1
		const calls = makeCallSessionManager({ maxSessions: 2, now: () => clock++ })
		calls.observe(offer('CALL-C1'))
		calls.observe(event('terminate', 'CALL-C1', 'S-C1'))
		calls.observe(offer('CALL-C2'))
		calls.observe(offer('CALL-C3'))

		expect(calls.get('CALL-C1')).toBeUndefined()
		expect(calls.get('CALL-C2')).toBeDefined()
		expect(calls.get('CALL-C3')).toBeDefined()
	})

	it('caps history per session', () => {
		const calls = makeCallSessionManager({ maxHistory: 3 })
		calls.observe(offer('CALL-H1'))
		for (let i = 0; i < 6; i++) {
			calls.observe(event('relaylatency', 'CALL-H1', `S-H${i}`, { latency: String(i) }))
		}

		expect(calls.get('CALL-H1')?.history).toHaveLength(3)
	})

	it('clear() removes everything', () => {
		const calls = makeCallSessionManager()
		calls.observe(offer('CALL-Z1'))
		calls.clear()

		expect(calls.size).toBe(0)
	})
})
