import { type ChildProcess, spawn } from 'child_process'

export type CallStreamOptions = {
	/** video file path, or a camera device (e.g. /dev/video0) when `isCamera` is true */
	source: string
	isCamera?: boolean
	/** loop a video file forever (default true) */
	loop?: boolean
	/** v4l2loopback device that WhatsApp will see as its camera (default /dev/video10) */
	videoDevice?: string
	/** PulseAudio null-sink created by setup-linux.sh (default wa_virtual_mic) */
	audioSink?: string
	width?: number
	height?: number
	fps?: number
	ffmpegPath?: string
}

export const buildFfmpegArgs = (opts: CallStreamOptions) => {
	const {
		source,
		isCamera = false,
		loop = true,
		videoDevice = '/dev/video10',
		audioSink = 'wa_virtual_mic',
		width = 640,
		height = 480,
		fps = 30
	} = opts

	const input = isCamera ? ['-f', 'v4l2', '-i', source] : [...(loop ? ['-stream_loop', '-1'] : []), '-re', '-i', source]

	// video -> virtual camera, audio -> virtual microphone
	const videoOut = [
		'-map',
		'0:v:0',
		'-vf',
		`scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps}`,
		'-pix_fmt',
		'yuv420p',
		'-f',
		'v4l2',
		videoDevice
	]
	const audioOut = isCamera ? [] : ['-map', '0:a:0?', '-ar', '48000', '-ac', '1', '-f', 'pulse', audioSink]

	return ['-hide_banner', '-loglevel', 'warning', ...input, ...videoOut, ...audioOut]
}

let current: ChildProcess | undefined

export const startCallStream = (opts: CallStreamOptions) => {
	if (current) {
		throw new Error('a call stream is already running, stop it first')
	}

	const proc = spawn(opts.ffmpegPath || 'ffmpeg', buildFfmpegArgs(opts), { stdio: ['ignore', 'inherit', 'inherit'] })
	current = proc
	proc.once('exit', () => {
		if (current === proc) {
			current = undefined
		}
	})
	return proc
}

export const stopCallStream = () => {
	current?.kill('SIGINT')
	current = undefined
}

export const isCallStreamRunning = () => !!current
