import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { makeCallDiagnostics, maskJid, sanitizeCallDiagnosticEntry } from '../../Utils/call-diagnostics'
import { makeCallSessionManager } from '../../Utils/call-session'
import type { ILogger } from '../../Utils/logger'
import type { BinaryNode } from '../../WABinary'

// SYNTHETIC stanza: shaped from attributes Baileys already reads, plus placeholder values to exercise redaction.
const CALLER = '11111111111@s.whatsapp.net'

const syntheticOffer = (callId = 'CALL-1', stanzaId = 'STANZA-1'): BinaryNode => ({
	tag: 'call',
	attrs: { from: CALLER, id: stanzaId, t: '1700000000' },
	content: [
		{
			tag: 'offer',
			attrs: { 'call-id': callId, 'call-creator': CALLER, caller_pn: CALLER },
			content: [
				{ tag: 'audio', attrs: { enc: 'opus', rate: '16000' } },
				{ tag: 'video', attrs: { orientation: '0' } },
				{ tag: 'net', attrs: { ip: '203.0.113.7', medium: '3', relay_token: 'abc123' } },
				{ tag: 'enc', attrs: { v: '2', type: 'msg', private_key: 'PLACEHOLDER' }, content: new Uint8Array([222, 173, 190, 239]) }
			]
		}
	]
})

const makeLogger = () => {
	const infos: unknown[][] = []
	const warns: unknown[][] = []
	const logger = {
		level: 'info',
		child: () => logger,
		trace: () => {},
		debug: () => {},
		info: (...args: unknown[]) => infos.push(args),
		warn: (...args: unknown[]) => warns.push(args),
		error: () => {}
	} as unknown as ILogger
	return { logger, infos, warns }
}

const observe = (node: BinaryNode) => makeCallSessionManager().observe(node)

describe('call diagnostics', () => {
	it('captures nothing when disabled', () => {
		const { logger, infos } = makeLogger()
		const diag = makeCallDiagnostics({ config: { enabled: false }, logger })
		const node = syntheticOffer()
		diag.capture(node, observe(node))

		expect(diag.entries()).toHaveLength(0)
		expect(infos).toHaveLength(0)
	})

	it('sanitized mode masks identifiers and drops payload bytes', () => {
		const { logger, infos } = makeLogger()
		const diag = makeCallDiagnostics({ config: { enabled: true }, logger })
		const node = syntheticOffer()
		diag.capture(node, observe(node))

		const [entry] = diag.entries({ sanitized: false })
		const text = JSON.stringify(entry)
		expect(entry?.sensitive).toBe(false)
		expect(entry?.callId).toBe('CALL-1')
		expect(entry?.isVideo).toBe(true)
		expect(entry?.status).toBe('offer')
		expect(text).not.toContain('11111111111')
		expect(text).toContain('*********11@s.whatsapp.net')
		expect(text).not.toContain('203.0.113.7')
		expect(text).not.toContain('abc123')
		expect(text).not.toContain('PLACEHOLDER')
		expect(text).not.toContain('deadbeef')
		expect(text).toContain('"length":4')
		expect(infos).toHaveLength(1)
	})

	it('sensitive mode keeps raw values and hex payload but still redacts key-like attributes', () => {
		const { logger, warns } = makeLogger()
		const diag = makeCallDiagnostics({ config: { enabled: true, includeSensitive: true }, logger })
		const node = syntheticOffer()
		diag.capture(node, observe(node))

		const text = JSON.stringify(diag.entries({ sanitized: false }))
		expect(warns).toHaveLength(1)
		expect(text).toContain('11111111111@s.whatsapp.net')
		expect(text).toContain('203.0.113.7')
		expect(text).toContain('deadbeef')
		expect(text).not.toContain('PLACEHOLDER')
	})

	it('exports sanitized output by default even when captured in sensitive mode', () => {
		const { logger } = makeLogger()
		const diag = makeCallDiagnostics({ config: { enabled: true, includeSensitive: true }, logger })
		const node = syntheticOffer()
		diag.capture(node, observe(node))

		const exported = diag.export()
		expect(exported).not.toContain('11111111111')
		expect(exported).not.toContain('deadbeef')
		expect(exported).not.toContain('203.0.113.7')
		expect(diag.export({ sanitized: false })).toContain('deadbeef')
	})

	it('flags duplicates', () => {
		const { logger } = makeLogger()
		const diag = makeCallDiagnostics({ config: { enabled: true }, logger })
		const calls = makeCallSessionManager()
		const node = syntheticOffer()
		diag.capture(node, calls.observe(node))
		diag.capture(node, calls.observe(node))

		const entries = diag.entries()
		expect(entries).toHaveLength(2)
		expect(entries[0]?.duplicate).toBe(false)
		expect(entries[1]?.duplicate).toBe(true)
	})

	it('keeps only the newest maxEntries and can be cleared', () => {
		const { logger } = makeLogger()
		const diag = makeCallDiagnostics({ config: { enabled: true, maxEntries: 2 }, logger })
		const calls = makeCallSessionManager()
		for (const id of ['A', 'B', 'C']) {
			const node = syntheticOffer(`CALL-${id}`, `S-${id}`)
			diag.capture(node, calls.observe(node))
		}

		expect(diag.entries().map(e => e.callId)).toEqual(['CALL-B', 'CALL-C'])
		diag.clear()
		expect(diag.entries()).toHaveLength(0)
	})

	it('sanitizeCallDiagnosticEntry is idempotent', () => {
		const { logger } = makeLogger()
		const diag = makeCallDiagnostics({ config: { enabled: true, includeSensitive: true }, logger })
		const node = syntheticOffer()
		diag.capture(node, observe(node))

		const [raw] = diag.entries({ sanitized: false })
		const once = sanitizeCallDiagnosticEntry(raw!)
		expect(sanitizeCallDiagnosticEntry(once)).toEqual(once)
	})

	it('maskJid keeps the server and device suffix and leaves non-JIDs alone', () => {
		expect(maskJid('11111111111:7@s.whatsapp.net')).toBe('*********11:7@s.whatsapp.net')
		expect(maskJid('not-a-jid')).toBe('not-a-jid')
	})

	it('appends NDJSON to filePath', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'call-diag-'))
		try {
			const filePath = join(dir, 'calls.ndjson')
			const { logger } = makeLogger()
			const diag = makeCallDiagnostics({ config: { enabled: true, filePath }, logger })
			const node = syntheticOffer()
			diag.capture(node, observe(node))
			await diag.flush()

			const lines = (await readFile(filePath, 'utf8')).trim().split('\n')
			expect(lines).toHaveLength(1)
			expect(JSON.parse(lines[0]!).callId).toBe('CALL-1')
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})
