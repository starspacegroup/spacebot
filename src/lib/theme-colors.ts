/**
 * The colours a server's accent hue gives the buttons. Plain module, so the tests can use it.
 */

/**
 * Compute relative luminance of an HSL color (for contrast checking).
 * @param {number} h - Hue (0-360)
 * @param {number} s - Saturation (0-100)
 * @param {number} l - Lightness (0-100)
 * @returns {number} Relative luminance (0-1)
 */
function getRelativeLuminance(h: number, s: number, l: number) {
	s /= 100;
	l /= 100;
	const a = s * Math.min(l, 1 - l);
	const f = (n: number) => {
		const k = (n + h / 30) % 12;
		return l - a * Math.max(Math.min(k - 3, 9 - k, 1), -1);
	};
	const r = f(0),
		g = f(8),
		b = f(4);
	const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/**
 * The button colours for a hue. Computes a safe background lightness so white text always
 * has at least 4.5:1 contrast.
 * @param {number} hue - Hue angle (0-360)
 */
export function buttonColors(hue: number) {
	// --- Compute safe button lightness for white-text contrast ---
	// WCAG AA requires contrast >= 4.5:1 with white (luminance = 1.0).
	// Contrast = 1.05 / (L + 0.05) >= 4.5  →  L <= 0.183
	// Binary-search for the highest lightness that satisfies this.
	const SAT = 85;
	let lo = 20,
		hi = 55;
	while (hi - lo > 0.5) {
		const mid = (lo + hi) / 2;
		if (getRelativeLuminance(hue, SAT, mid) <= 0.183) {
			lo = mid;
		} else {
			hi = mid;
		}
	}
	const safeLightness = Math.floor(lo);
	const safeHoverLightness = Math.max(safeLightness - 6, 18);

	return {
		btn: `hsl(${hue}, ${SAT}%, ${safeLightness}%)`,
		hover: `hsl(${hue}, ${SAT + 2}%, ${safeHoverLightness}%)`,
		lightness: safeLightness,
	};
}
