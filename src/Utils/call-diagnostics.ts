import { appendFile } from 'fs/promises'
import type { WACallDiagnosticEntry, WACallDiagnosticsConfig, WACallNodeSnapshot } from '../Types/Call'
import type { BinaryNode } from '../WABinary/types'
import type { CallObservation } from './call-session'
import type { ILogger } from './logger'

const DEFAULT_MAX_ENTRIES = 200
const DEFAULT_MAX_BYTES = 4096
const MAX_SANITIZED_VALUE_LENGTH = 64
const REDACTED = '<redacted>'

/** never emitted, in any mode */
const ALWAYS_REDACT_ATTR = /priv|secret|passw|pwd|creds?\b|auth/i
/** extra redactions for sanitized output */
const SANITIZED_REDACT_ATTR = /token|key|addr|hash|sig|(^|[-_])ips?([-_]|$)/i

const JID_RE = /^([^@:.]+)((?:\.\d+)?(?::\d+)?)@([\w.-]+)$/
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g
const IPV6_RE = /\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi

export const maskJid = (value: string) => {
	const match = JID_RE.exec(value)
	if (!match) return value
	const [, user = '', suffix = '', server = ''] = match
	const masked = user.length > 2 ? '*'.repeat(user.length - 2) + user.slice(-2) : '*'.repeat(user.length)
	return `${masked}${suffix}@${server}`
}

export const maskIps = (value: string) => value.replace(IPV4_RE, 'x.x.x.x').replace(IPV6_RE, 'x:x:x:x')

const maskValue = (value: string) => {
	const masked = maskIps(maskJid(value))
	return masked.length > MAX_SANITIZED_VALUE_LENGTH ? `<redacted:${masked.length} chars>` : masked
}

const toHex = (bytes: Uint8Array, max: number) => {
	const slice = bytes.length > max ? bytes.subarray(0, max) : bytes
	let out = ''
	for (const byte of slice) {
		out += byte.toString(16).padStart(2, '0')
	}

	return out
}

/** Plain JSON-safe copy of a node. With `includeBytes` payloads are hex-encoded (capped), otherwise only their length is kept. */
export const snapshotBinaryNode = (
	node: BinaryNode,
	opts: { includeBytes: boolean; maxBytes?: number }
): WACallNodeSnapshot => {
	const snapshot: WACallNodeSnapshot = { tag: node.tag, attrs: { ...node.attrs } }
	const { content } = node
	if (Array.isArray(content)) {
		snapshot.content = content.map(child => snapshotBinaryNode(child, opts))
	} else if (typeof content === 'string') {
		snapshot.text = content
	} else if (content instanceof Uint8Array) {
		const max = opts.maxBytes ?? DEFAULT_MAX_BYTES
		snapshot.bytes = { length: content.length }
		if (opts.includeBytes) {
			snapshot.bytes.hex = toHex(content, max)
			snapshot.bytes.truncated = content.length > max
		}
	}

	return snapshot
}

/** Applies redaction rules to a snapshot. `sanitized` additionally masks JIDs/IPs, redacts tokens/keys and drops payload contents. */
export const scrubCallNodeSnapshot = (snapshot: WACallNodeSnapshot, sanitized: boolean): WACallNodeSnapshot => {
	const attrs: Record<string, string> = {}
	for (const [name, value] of Object.entries(snapshot.attrs)) {
		if (ALWAYS_REDACT_ATTR.test(name) || (sanitized && SANITIZED_REDACT_ATTR.test(name))) {
			attrs[name] = REDACTED
		} else {
			attrs[name] = sanitized ? maskValue(value) : value
		}
	}

	const out: WACallNodeSnapshot = { tag: snapshot.tag, attrs }
	if (snapshot.content) {
		out.content = snapshot.content.map(child => scrubCallNodeSnapshot(child, sanitized))
	}

	if (snapshot.text !== undefined) {
		out.text = sanitized ? `<redacted:${snapshot.text.length} chars>` : snapshot.text
	}

	if (snapshot.bytes) {
		out.bytes = sanitized ? { length: snapshot.bytes.length } : { ...snapshot.bytes }
	}

	return out
}

/** Produces a shareable copy of an entry. Safe to apply more than once. */
export const sanitizeCallDiagnosticEntry = (entry: WACallDiagnosticEntry): WACallDiagnosticEntry => ({
	...entry,
	sensitive: false,
	stanza: scrubCallNodeSnapshot(entry.stanza, true)
})

export type CallDiagnosticsOptions = {
	config?: WACallDiagnosticsConfig
	logger: ILogger
	now?: () => Date
}

export const makeCallDiagnostics = ({ config, logger, now = () => new Date() }: CallDiagnosticsOptions) => {
	const enabled = !!config?.enabled
	const includeSensitive = enabled && !!config?.includeSensitive
	const maxEntries = Math.max(1, config?.maxEntries ?? DEFAULT_MAX_ENTRIES)
	const filePath = enabled ? config?.filePath : undefined
	const entries: WACallDiagnosticEntry[] = []
	const pendingWrites = new Set<Promise<void>>()

	if (includeSensitive) {
		logger.warn(
			'call diagnostics: SENSITIVE mode is on, raw attribute values and encrypted payload bytes will be logged. Do not share these logs.'
		)
	}

	const capture = (node: BinaryNode, observation?: Pick<CallObservation, 'status' | 'session' | 'duplicate'>) => {
		if (!enabled) return

		const stanza = scrubCallNodeSnapshot(snapshotBinaryNode(node, { includeBytes: includeSensitive }), !includeSensitive)
		const entry: WACallDiagnosticEntry = {
			at: now().toISOString(),
			sensitive: includeSensitive,
			duplicate: !!observation?.duplicate,
			status: observation?.status,
			callId: observation?.session?.id,
			isVideo: observation?.session?.isVideo,
			sessionState: observation?.session?.state,
			stanza
		}

		entries.push(entry)
		if (entries.length > maxEntries) {
			entries.splice(0, entries.length - maxEntries)
		}

		logger.info({ callDiagnostic: entry }, 'call diagnostic')

		if (filePath) {
			const write = appendFile(filePath, JSON.stringify(entry) + '\n')
				.catch((error: unknown) => logger.warn({ error }, 'call diagnostics: failed to write to file'))
				.finally(() => pendingWrites.delete(write))
			pendingWrites.add(write)
		}
	}

	/** `sanitized` defaults to true so exports are shareable even when captured in sensitive mode */
	const getEntries = ({ sanitized = true }: { sanitized?: boolean } = {}) =>
		entries.map(entry => (sanitized ? sanitizeCallDiagnosticEntry(entry) : entry))

	return {
		enabled,
		includeSensitive,
		capture,
		entries: getEntries,
		export: (opts?: { sanitized?: boolean }) => getEntries(opts).map(e => JSON.stringify(e)).join('\n'),
		clear: () => {
			entries.length = 0
		},
		/** resolves when all pending file writes have settled */
		flush: async () => {
			await Promise.all([...pendingWrites])
		}
	}
}

export type CallDiagnostics = ReturnType<typeof makeCallDiagnostics>
