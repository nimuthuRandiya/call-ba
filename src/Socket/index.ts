import { CALL_AUDIO_PREFIX, CALL_VIDEO_PREFIX, DEFAULT_CONNECTION_CONFIG } from '../Defaults'
import type { UserFacingSocketConfig } from '../Types'
import { makeCommunitiesSocket } from './communities'

// export the last socket layer
const makeWASocket = (config: UserFacingSocketConfig) => {
	const newConfig = {
		...DEFAULT_CONNECTION_CONFIG,
		...config
	}

	const sock = makeCommunitiesSocket(newConfig)

	/**
	 * Creates a WhatsApp call link (video by default) and sends it to the chat,
	 * so the recipient can tap it and join the call from their own WhatsApp.
	 *
	 * Baileys has no media stack (WebRTC/SRTP), so it cannot carry live audio/video itself;
	 * the call happens in the official WhatsApp client through the link.
	 */
	const sendCallLink = async (
		jid: string,
		type: 'audio' | 'video' = 'video',
		options: { text?: string; timeoutMs?: number } = {}
	) => {
		const token = await sock.createCallLink(type, undefined, options.timeoutMs)
		if (!token) {
			throw new Error('WhatsApp did not return a call link token')
		}

		const link = (type === 'video' ? CALL_VIDEO_PREFIX : CALL_AUDIO_PREFIX) + token
		const text = options.text ? `${options.text}\n${link}` : link
		const message = await sock.sendMessage(jid, { text })
		return { link, message }
	}

	/** Shortcut for `sendCallLink(jid, 'video')` */
	const sendVideoCall = (jid: string, options?: { text?: string; timeoutMs?: number }) =>
		sendCallLink(jid, 'video', options)

	return {
		...sock,
		sendCallLink,
		sendVideoCall
	}
}

export default makeWASocket
