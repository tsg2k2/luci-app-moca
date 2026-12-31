'use strict';
'require baseclass';

/*
 * Line and area charts drawn in the browser, in the look of the realtime graphs.
 *
 * Text and grid use currentColor, so a chart follows the theme, a switch
 * between light and dark included.
 *
 * chart = {
 *   title, label      heading and unit of the vertical axis
 *   start, step       time of the first sample and distance, in seconds
 *   x: { unit, digits }   the horizontal axis is a plain number, not a time
 *   rows              one array of values per sample, NaN = no data
 *   min, max          the axis covers at least this range
 *   tight             fit the axis to the data, do not extend it to zero
 *   log               logarithmic axis
 *   si                axis labels may use k, M, G (default true)
 *   limits: [ { title, color, value } ]   dashed lines, drawn when in range
 *   nolast            leave the last value out of the legend
 *   format            printf style format of a value, %s = SI prefix
 *   series: [ {
 *     title, color (rrggbb), width
 *     line            column to draw
 *     base            column the area rises from, null = the axis
 *     area            fill the area below the line
 *     negate          draw below zero
 *     value           column with the plain value, for legend and pointer
 *     noavg           leave the average out of the legend
 *     total, totalFormat   column with a running total, shown in the legend
 *   } ]
 * }
 */

const NS = 'http://www.w3.org/2000/svg';
const HEIGHT = 200;
const MINUTE = 60, HOUR = 3600, DAY = 86400;
const TIME_STEPS = [
	MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE,
	HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR,
	DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 61 * DAY, 91 * DAY, 182 * DAY, 365 * DAY
];

function S(name, attrs, children) {
	const el = document.createElementNS(NS, name);

	for (let k in attrs)
		if (attrs[k] != null)
			el.setAttribute(k, attrs[k]);

	for (let c of L.toArray(children))
		el.appendChild(typeof(c) == 'object' ? c : document.createTextNode(c));

	return el;
}

/* scale a value to 1..999 and return it with its SI prefix */
function prefixed(v) {
	const units = [ 'p', 'n', 'u', 'm', '', 'k', 'M', 'G', 'T', 'P' ];
	let i = 4;

	if (v == 0 || !isFinite(v))
		return [ v, '' ];

	while (Math.abs(v) >= 1000 && i < units.length - 1) {
		v /= 1000;
		i++;
	}

	while (Math.abs(v) < 1 && i > 0) {
		v *= 1000;
		i--;
	}

	return [ v, units[i] ];
}

function format(fmt, v) {
	if (v == null || !isFinite(v))
		return '–';

	let unit = '';

	if (/%[sS]/.test(fmt))
		[ v, unit ] = prefixed(v);

	return fmt.replace(/%%|%[sS]|%[-+ 0-9]*(?:\.(\d+))?l?[feg]/g, function(m, prec) {
		if (m == '%%')
			return '%';

		if (m == '%s' || m == '%S')
			return unit;

		return v.toFixed(prec != null ? +prec : 6);
	}).replace(/\s+/g, ' ').trim();
}

/* keep a color readable on a light and on a dark background */
function readable(hex) {
	let c = [ 0, 2, 4 ].map(function(i) { return parseInt(hex.substr(i, 2), 16) / 255 });

	function luminance(c) {
		const l = c.map(function(v) { return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4) });
		return 0.2126 * l[0] + 0.7152 * l[1] + 0.0722 * l[2];
	}

	for (let i = 0; i < 40 && luminance(c) < 0.14; i++)
		c = c.map(function(v) { return v + (1 - v) * 0.06 });

	for (let i = 0; i < 40 && luminance(c) > 0.42; i++)
		c = c.map(function(v) { return v * 0.96 });

	return 'rgb(%s)'.format(c.map(function(v) { return Math.round(v * 255) }).join(','));
}

function niceStep(range, count) {
	const raw = range / count;
	const mag = Math.pow(10, Math.floor(Math.log10(raw)));

	for (let m of [ 1, 2, 5 ])
		if (m * mag >= raw)
			return m * mag;

	return 10 * mag;
}

/* seconds to add to an UTC time to get the local time shown */
function zoneOffset(t) {
	return new Date(t * 1000).getTimezoneOffset() * -60;
}

function timeTicks(start, end, count) {
	const span = end - start;
	let step = TIME_STEPS[TIME_STEPS.length - 1];

	for (let s of TIME_STEPS) {
		if (span / s <= count) {
			step = s;
			break;
		}
	}

	const ticks = [];
	let last = -Infinity;

	for (let n = Math.floor((start + zoneOffset(start)) / step); ; n++) {
		let t = n * step;
		t -= zoneOffset(t);

		if (t > end)
			break;

		/* the hour before a change of the clock would repeat */
		if (t >= start && t > last)
			ticks.push(last = t);
	}

	const opts = (step < DAY)
		? { hour: 'numeric', minute: '2-digit' }
		: (step < 28 * DAY ? { month: 'short', day: 'numeric' } : { month: 'short', year: '2-digit' });

	return ticks.map(function(t) { return [ t, new Date(t * 1000).toLocaleString([], opts) ] });
}

/* ticks of a plain number axis */
function numberTicks(start, end, count) {
	const step = niceStep(end - start, count);
	const ticks = [];

	for (let n = Math.ceil(start / step - 1e-9); n * step <= end + step * 1e-9; n++)
		ticks.push([ n * step, String(+(n * step).toFixed(6)) ]);

	return ticks;
}

function valueTicks(lo, hi, log) {
	const ticks = [];

	if (log) {
		for (let e = Math.ceil(Math.log10(lo)); e <= Math.floor(Math.log10(hi) + 1e-9); e++)
			ticks.push(Math.pow(10, e));

		return ticks;
	}

	const step = niceStep(hi - lo, 4);

	for (let n = Math.ceil(lo / step - 1e-9); n * step <= hi + step * 1e-9; n++)
		ticks.push(n * step);

	return ticks;
}

function tickLabels(ticks, si) {
	const top = Math.max.apply(null, ticks.map(Math.abs));
	let div = 1, unit = '';

	if (si && top > 0 && (top >= 10000 || top < 0.01)) {
		const p = prefixed(top);
		div = top / p[0];
		unit = p[1];
	}

	const gap = ticks.length > 1 ? Math.abs(ticks[1] - ticks[0]) / div : 1;
	const prec = Math.min(6, Math.max(0, -Math.floor(Math.log10(gap) + 1e-9)));

	return ticks.map(function(t) { return (t / div).toFixed(prec) + unit });
}

/* the range of the vertical axis */
function valueRange(chart) {
	let lo = Infinity, hi = -Infinity;

	for (let s of chart.series) {
		for (let row of chart.rows) {
			const v = row[s.line] * (s.negate ? -1 : 1);

			if (!isFinite(v) || (chart.log && v <= 0))
				continue;

			lo = Math.min(lo, v);
			hi = Math.max(hi, v);
		}
	}

	if (lo > hi)
		return null;

	if (chart.log) {
		lo = Math.pow(10, Math.floor(Math.log10(chart.min > 0 ? Math.min(lo, chart.min) : lo)));
		hi = Math.pow(10, Math.ceil(Math.log10(chart.max > 0 ? Math.max(hi, chart.max) : hi)));

		return [ lo, hi > lo ? hi : lo * 10 ];
	}

	if (chart.min != null)
		lo = Math.min(lo, chart.min);

	if (chart.max != null)
		hi = Math.max(hi, chart.max);

	/* values near zero compared to their spread are shown from zero */
	if (!chart.tight && lo > 0 && hi - lo > 0.25 * hi)
		lo = 0;

	if (!chart.tight && hi < 0 && hi - lo > -0.25 * lo)
		hi = 0;

	/* a flat line needs some room */
	if (hi - lo < Math.max(Math.abs(hi), 1e-9) * 1e-3) {
		const pad = Math.abs(hi) * 0.05 || 1;

		if (hi != 0 || lo != 0)
			lo = (lo > 0) ? Math.max(0, lo - pad) : lo - pad;

		hi += pad;
	}

	const step = niceStep(hi - lo, 4);

	return [
		Math.floor(lo / step + 1e-9) * step,
		Math.ceil(hi / step - 1e-9) * step
	];
}

function summary(chart, s) {
	const r = { min: Infinity, max: -Infinity, sum: 0, n: 0, last: NaN, total: NaN };

	for (let row of chart.rows) {
		const v = row[s.value];

		if (isFinite(v)) {
			r.min = Math.min(r.min, v);
			r.max = Math.max(r.max, v);
			r.sum += v;
			r.n++;
			r.last = v;
		}

		if (s.total != null && isFinite(row[s.total]))
			r.total = row[s.total];
	}

	r.avg = r.n ? r.sum / r.n : NaN;

	return r;
}

/* the column of the smallest or largest value where it was recorded */
function extreme(chart, col, fn, fallback) {
	if (col == null)
		return fallback;

	return chart.rows.reduce(function(a, row) { return isFinite(row[col]) ? fn(a, row[col]) : a }, fallback);
}

function legend(chart, width) {
	let fmt = chart.format || '%.1lf';

	/* a long unit leaves no room for the names on a phone; the heading has it */
	if (width < 500)
		fmt = fmt.replace(/^(%[-+ 0-9.]*l?[feg](?:\s*%[sS])?)(.*)$/, function(m, num, unit) {
			return unit.replace('%%', '%').trim().length > 2 ? num : m;
		});

	const cells = [];
	const cell = function(text, head) {
		return E('div', {
			'style': 'text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums' + (head ? ';opacity:.7' : '')
		}, [ text ]);
	};

	const name = function(title, color) {
		return E('div', { 'style': 'display:flex;gap:.5em;min-width:0' }, [
			E('span', { 'style': 'flex:none;width:.75em;height:.75em;margin-top:.35em;border-radius:2px;background:' + readable(color) }),
			E('span', { 'style': 'min-width:0;overflow-wrap:anywhere' }, [ title ])
		]);
	};

	cells.push(E('div'), cell(_('Min'), true), cell(_('Avg'), true), cell(_('Max'), true),
		cell(chart.nolast ? '' : (chart.series.some(function(s) { return s.total != null }) ? _('Total') : _('Last')), true));

	for (let s of chart.series) {
		const r = summary(chart, s);

		cells.push(
			name(s.title, s.color),
			cell(format(fmt, extreme(chart, s.min, Math.min, r.min))),
			cell(s.noavg ? '' : format(fmt, r.avg)),
			cell(format(fmt, extreme(chart, s.max, Math.max, r.max))),
			cell(chart.nolast ? '' : (s.total != null ? format(s.totalFormat || '%.1lf%s', r.total) : format(fmt, r.last)))
		);
	}

	for (let l of chart.limits || [])
		cells.push(name(l.title, l.color), cell(''), cell(''), cell(''), cell(format(fmt, l.value)));

	return E('div', {
		'style': 'display:grid;grid-template-columns:minmax(0,1fr) repeat(4,auto);gap:.15em .9em;font-size:.8rem;line-height:1.45;margin-top:.4em'
	}, cells);
}

function heading(chart) {
	return E('div', { 'style': 'display:flex;justify-content:space-between;align-items:baseline;gap:1em;margin-bottom:.3em' }, [
		E('strong', { 'style': 'min-width:0;overflow-wrap:anywhere' }, [ chart.title || '' ]),
		E('small', { 'style': 'opacity:.7;text-align:right' }, [ chart.label || '' ])
	]);
}

function frame(children) {
	return E('div', { 'class': 'statistics-chart', 'style': 'text-align:left;padding:.9em var(--section-inset, 0)' }, children);
}

/* a finger lifted off a chart leaves its values on screen until the next touch */
let touched = null;

document.addEventListener('pointerdown', function(ev) {
	if (touched && !touched.svg.contains(ev.target)) {
		touched.hide();
		touched = null;
	}
});

return baseclass.extend({
	format: format,

	summary: summary,

	/* the room for a chart inside a section's own margins */
	width(container) {
		const inset = E('div', { 'style': 'padding:0 var(--section-inset, 0)' }, E('div'));

		container.appendChild(inset);
		const width = inset.firstElementChild.offsetWidth;
		container.removeChild(inset);

		return Math.max(200, width);
	},

	/* a chart without data, or one that could not be read */
	message(chart, text) {
		return frame([ heading(chart), E('div', { 'style': 'padding:2em 0;text-align:center' }, E('em', {}, [ text ])) ]);
	},

	/* old = the chart this one replaces: values shown under a pointer stay */
	render(chart, width, old) {
		const range = valueRange(chart);

		if (range == null)
			return this.message(chart, _('No data for this time span'));

		const [ lo, hi ] = range;
		const start = chart.start;
		const end = chart.start + (chart.rows.length - 1) * chart.step;
		const scale = chart.log ? Math.log10 : function(v) { return v };
		const X = function(t) { return (t - start) / Math.max(end - start, 1) * width };
		const Y = function(v) {
			if (chart.log && v <= 0)
				return HEIGHT;

			return HEIGHT - (scale(v) - scale(lo)) / (scale(hi) - scale(lo)) * HEIGHT;
		};
		const clampY = function(v) { return Math.min(HEIGHT, Math.max(0, Y(v))) };

		const svg = S('svg', {
			'width': '100%', 'height': HEIGHT + 20, 'viewBox': '0 0 %d %d'.format(width, HEIGHT + 20),
			'preserveAspectRatio': 'none', 'role': 'img', 'aria-label': chart.title,
			'style': 'display:block;touch-action:pan-y;user-select:none'
		});

		const text = { 'fill': 'currentColor', 'fill-opacity': 0.75, 'font-size': 11, 'font-family': 'inherit' };
		const grid = { 'stroke': 'currentColor', 'stroke-width': 1, 'shape-rendering': 'crispEdges' };
		const front = S('g');

		/* series */
		for (let s of chart.series) {
			const color = readable(s.color);
			const sign = s.negate ? -1 : 1;
			let seg = [];

			const flush = function() {
				if (!seg.length)
					return;

				/* a single sample between gaps is a short dash */
				if (seg.length == 1)
					seg.push([ seg[0][0] + Math.max(1, width / chart.rows.length), seg[0][1], seg[0][2] ]);

				const line = seg.map(function(p) { return p[0].toFixed(1) + ',' + p[1].toFixed(1) });

				if (s.area)
					svg.appendChild(S('polygon', {
						'points': line.concat(seg.slice().reverse().map(function(p) { return p[0].toFixed(1) + ',' + p[2].toFixed(1) })).join(' '),
						'fill': color, 'fill-opacity': 0.4, 'stroke': 'none'
					}));

				svg.appendChild(S('polyline', {
					'points': line.join(' '), 'fill': 'none', 'stroke': color, 'stroke-width': s.width || 1.5,
					'stroke-linejoin': 'round', 'vector-effect': 'non-scaling-stroke'
				}));

				seg = [];
			};

			chart.rows.forEach(function(row, i) {
				const v = row[s.line] * sign;

				if (!isFinite(v) || (chart.log && v <= 0))
					return flush();

				const base = (s.base != null && isFinite(row[s.base])) ? row[s.base] * sign : 0;

				seg.push([ X(start + i * chart.step), Y(v), chart.log ? HEIGHT : clampY(base) ]);
			});

			flush();
		}

		/* value grid, labels inside the plot as on the realtime pages */
		const ticks = valueTicks(lo, hi, chart.log);

		tickLabels(ticks, chart.si !== false).forEach(function(label, i) {
			const y = Y(ticks[i]);

			front.appendChild(S('line', Object.assign({ 'x1': 0, 'x2': width, 'y1': y, 'y2': y,
				'stroke-opacity': (ticks[i] == 0 || y > HEIGHT - 1) ? 0.5 : 0.15 }, grid)));

			if (y > 12)
				front.appendChild(S('text', Object.assign({ 'x': 4, 'y': y - 3 }, text), label));
		});

		for (let l of chart.limits || []) {
			if (l.value < lo || l.value > hi)
				continue;

			front.appendChild(S('line', { 'x1': 0, 'x2': width, 'y1': Y(l.value), 'y2': Y(l.value),
				'stroke': readable(l.color), 'stroke-width': 1.5, 'stroke-dasharray': '6 4' }));
		}

		/* time grid */
		for (let tick of (chart.x ? numberTicks : timeTicks)(start, end, Math.max(2, Math.floor(width / 75)))) {
			const x = X(tick[0]);

			front.appendChild(S('line', Object.assign({ 'x1': x, 'x2': x, 'y1': 0, 'y2': HEIGHT + 4, 'stroke-opacity': 0.15 }, grid)));

			if (x > 22 && x < width - 22)
				front.appendChild(S('text', Object.assign({ 'x': x, 'y': HEIGHT + 16, 'text-anchor': 'middle' }, text), tick[1]));
		}

		svg.appendChild(front);

		/* the values under the pointer */
		const cursor = S('g', { 'visibility': 'hidden' });
		const rule = cursor.appendChild(S('line', Object.assign({ 'y1': 0, 'y2': HEIGHT, 'stroke-opacity': 0.6 }, grid)));
		const dots = chart.series.map(function(s) {
			return cursor.appendChild(S('circle', { 'r': 3, 'fill': readable(s.color) }));
		});
		const tip = E('div', {
			'style': 'display:none;position:absolute;top:4px;z-index:2;pointer-events:none;padding:.4em .6em;border-radius:4px;' +
				'background:rgba(30,32,40,.92);color:#fff;font-size:.75rem;line-height:1.45;white-space:nowrap'
		});
		const plot = E('div', { 'style': 'position:relative' }, [ svg, tip ]);
		const fmt = chart.format || '%.1lf';

		svg.appendChild(cursor);

		const node = frame([ heading(chart), plot, legend(chart, width) ]);

		const hide = function() {
			node.pointerAt = null;
			cursor.setAttribute('visibility', 'hidden');
			tip.style.display = 'none';
		};

		const show = function(f) {
			const box = svg.getBoundingClientRect();
			const i = Math.round(f * (chart.rows.length - 1));
			const row = chart.rows[i];
			const t = start + i * chart.step;
			const x = X(t);

			node.pointerAt = f;
			rule.setAttribute('x1', x);
			rule.setAttribute('x2', x);

			chart.series.forEach(function(s, n) {
				const v = row[s.line] * (s.negate ? -1 : 1);

				dots[n].setAttribute('visibility', isFinite(v) ? 'inherit' : 'hidden');

				if (isFinite(v)) {
					dots[n].setAttribute('cx', x);
					dots[n].setAttribute('cy', clampY(v));
				}
			});

			cursor.setAttribute('visibility', 'visible');

			tip.replaceChildren(E('div', { 'style': 'opacity:.8' }, [
				chart.x ? '%s %s'.format(t.toFixed(chart.x.digits || 0), chart.x.unit || '').trim() :
				new Date(t * 1000).toLocaleString([], Object.assign({ hour: 'numeric', minute: '2-digit' },
					chart.step < 30 ? { second: '2-digit' } : { month: 'short', day: 'numeric' }))
			]), ...chart.series.map(function(s) {
				return E('div', { 'style': 'display:flex;justify-content:space-between;gap:1em' }, [
					E('span', {}, [
						E('span', { 'style': 'display:inline-block;width:.7em;height:.7em;margin-right:.4em;border-radius:2px;background:' + readable(s.color) }),
						s.title
					]),
					E('strong', {}, [ format(fmt, row[s.value]) ])
				]);
			}));

			tip.style.display = '';

			const px = x / width * box.width;
			const left = (px > box.width / 2) ? px - tip.offsetWidth - 10 : px + 10;

			tip.style.left = Math.max(0, Math.min(left, box.width - tip.offsetWidth)) + 'px';
		};

		const point = function(ev) {
			const box = svg.getBoundingClientRect();

			show(Math.min(1, Math.max(0, (ev.clientX - box.left) / box.width)));
		};

		svg.addEventListener('pointerdown', point);
		svg.addEventListener('pointermove', point);
		svg.addEventListener('pointerleave', function(ev) {
			if (ev.pointerType == 'touch')
				touched = { svg: svg, hide: hide };
			else
				hide();
		});
		svg.addEventListener('pointercancel', hide);

		if (old && old.pointerAt != null) {
			const at = old.pointerAt;

			/* the size is known once the new chart is in the page */
			window.requestAnimationFrame(function() {
				if (!svg.isConnected)
					return;

				touched = { svg: svg, hide: hide };
				show(at);
			});
		}

		return node;
	}
});
