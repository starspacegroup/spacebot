// A stand-in for a speech-to-text engine. Prints one word half a second into the chunk
// and one more at the end, and echoes the language it was asked for.
import fs from 'node:fs';

const args = process.argv.slice(2);
const get = (name) => args[args.indexOf(name) + 1];
const audio = get('--audio');
const language = get('--language');
const bytes = fs.statSync(audio).size;
// 16 kHz mono 16-bit wav: 32000 bytes per second after a 44 byte header.
const seconds = (bytes - 44) / 32000;
console.log(
	JSON.stringify({
		words: [
			{ word: 'marker', start: 0.5, end: 0.9 },
			{
				word: `end-${language}`,
				start: Math.max(1, seconds - 0.4),
				end: Math.max(1.2, seconds - 0.1),
			},
		],
		text: `marker end-${language}`,
	})
);
