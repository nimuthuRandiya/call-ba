/**
 * Turns a call diagnostics NDJSON file (captured with includeSensitive) into a shareable one.
 *
 *   yarn tsx scripts/sanitize-call-diagnostics.ts calls.ndjson > calls.sanitized.ndjson
 */
import { readFileSync } from 'fs'
import { sanitizeCallDiagnosticEntry } from '../src/Utils/call-diagnostics'
import type { WACallDiagnosticEntry } from '../src/Types/Call'

const input = process.argv[2]
if (!input) {
	console.error('usage: tsx scripts/sanitize-call-diagnostics.ts <file.ndjson>')
	process.exit(1)
}

for (const line of readFileSync(input, 'utf8').split('\n')) {
	if (!line.trim()) continue
	const entry = JSON.parse(line) as WACallDiagnosticEntry
	process.stdout.write(JSON.stringify(sanitizeCallDiagnosticEntry(entry)) + '\n')
}
