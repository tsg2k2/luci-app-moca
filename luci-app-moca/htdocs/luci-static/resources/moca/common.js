'use strict';
'require baseclass';
'require ui';
'require dom';
'require form';

/*
 * What the MoCA views share: the band table, value formatting (units,
 * thousands separators, percentages, roles), a few reply decoders, and the
 * band picker used by the router's Configuration page and the adapter Config
 * tab.
 */

/*
 * Bit order of every band mask (freq_band_mask, the RLAPM / SAPM band masks,
 * the adapter's band mask).  A range is given only where it is confirmed: the
 * scan channels the chip configuration lists for the band lie inside it.
 */
var BANDS = [
	{ bit: 0, name: _('D extended'),  range: [ 1125, 1675 ] },
	{ bit: 1, name: _('D-low'),       range: [ 1125, 1225 ] },
	{ bit: 2, name: _('D-high'),      range: [ 1350, 1675 ] },
	{ bit: 3, name: _('E'),           range: [ 500, 600 ] },
	{ bit: 4, name: _('F satellite'), range: null },
	{ bit: 5, name: _('F cable'),     range: [ 675, 850 ] },
	{ bit: 6, name: _('H'),           range: null },
	{ bit: 7, name: _('Custom'),      range: null }
];
var BAND_BITS = 0xff;

function bandLabel(b) {
	return b.range ? _('%s (%d–%d MHz)').format(b.name, b.range[0], b.range[1]) : b.name;
}

/* A mask as stored (decimal or 0x hex) -> number, or null when it is not one. */
function parseMask(v) {
	if (typeof(v) === 'number')
		return v >>> 0;
	v = (v == null) ? '' : String(v).trim();
	if (/^0x[0-9a-f]+$/i.test(v))
		return parseInt(v, 16) >>> 0;
	if (/^\d+$/.test(v))
		return parseInt(v, 10) >>> 0;
	return null;
}

/* "D extended, E" for a mask; bits above the eight bands are named by number. */
function bandNames(mask, withRange) {
	var out = [];
	mask = mask >>> 0;
	BANDS.forEach(function(b) {
		if ((mask >>> b.bit) & 1)
			out.push(withRange ? bandLabel(b) : b.name);
	});
	if (mask & ~BAND_BITS)
		out.push(_('other bits 0x%x').format((mask & ~BAND_BITS) >>> 0));
	return out;
}

function bandText(mask, withRange) {
	var n = bandNames(mask, withRange);
	return n.length ? n.join(', ') : _('none');
}

/* ---- numbers with units ------------------------------------------------- */

/* 1234567 -> "1,234,567" */
function num(n) {
	if (n == null || n === '' || isNaN(n))
		return '–';
	n = Math.round(+n);
	var s = String(Math.abs(n));
	if (!/^\d+$/.test(s))
		return String(n);
	return (n < 0 ? '-' : '') + s.replace(/\B(?=(\d{3})+$)/g, ',');
}

function unit(v, u) {
	return (v == null || v === '' || v === '–') ? '–' : (v + ' ' + u);
}
function mhz(v) { return unit(v, 'MHz'); }
function dbm(v) { return unit(v, 'dBm'); }
function db(v) { return unit(v, 'dB'); }
function degC(v) { return unit(v, '°C'); }
/* a rate the chip gives in Mbit/s */
function mbps(v) { return (v == null || v === '' || isNaN(v)) ? '–' : (num(v) + ' Mbit/s'); }
/* a rate the chip gives in bit/s */
function mbit(bits) { return (bits == null || isNaN(bits)) ? '–' : mbps(bits / 1e6); }
function frames(n) { return num(n) + ' ' + _('frames'); }

/* part of whole as a percentage, or null when there is nothing to divide by */
function pct(part, whole) {
	if (!(whole > 0))
		return null;
	var p = 100 * part / whole;
	if (p === 0)
		return '0 %';
	if (p < 0.001)
		return '< 0.001 %';
	return (p < 0.1 ? p.toFixed(3) : (p < 10 ? p.toFixed(2) : p.toFixed(1))) + ' %';
}

/* "12 (0.008 %)": a bad count next to the good count it belongs to */
function badRate(bad, good) {
	if (bad == null || isNaN(bad))
		return '–';
	var p = pct(bad, bad + (good || 0));
	return num(bad) + (p ? ' (' + p + ')' : '');
}

/* seconds -> "2d 3h 4m 5s" */
function duration(v) {
	var t = parseInt(v, 10);
	if (isNaN(t))
		return v;
	var d = Math.floor(t / 86400), h = Math.floor(t / 3600) % 24, m = Math.floor(t / 60) % 60;
	return (d ? d + 'd ' : '') + (d || h ? h + 'h ' : '') + (d || h || m ? m + 'm ' : '') + (t % 60) + 's';
}

/* ---- words --------------------------------------------------------------- */

function hex32(x) { return '0x' + ('00000000' + (x >>> 0).toString(16)).slice(-8); }

/* the adapter API answers with "0x%08x" strings, the chip with bare hex */
function words(a) {
	return (a || []).map(function(x) {
		return (typeof(x) === 'number') ? (x >>> 0) : (parseInt(x, 16) >>> 0);
	});
}

function s32(x) { return (x >>> 31) ? x - 0x100000000 : x; }
/* 64-bit counter, high word first */
function u64(w, i) { return (i + 1 < w.length) ? w[i] * 4294967296 + w[i + 1] : 0; }
/* 64-bit counter, low word first */
function u64le(w, i) { return (i + 1 < w.length) ? w[i + 1] * 4294967296 + w[i] : 0; }

/* MAC / GUID from two words: all of the first, the top half of the second */
function mac(hi, lo) {
	function b(v, s) { return ('0' + ((v >>> s) & 0xff).toString(16)).slice(-2); }
	return [ b(hi, 24), b(hi, 16), b(hi, 8), b(hi, 0), b(lo, 24), b(lo, 16) ].join(':');
}

function ip(v) {
	return ((v >>> 24) & 0xff) + '.' + ((v >>> 16) & 0xff) + '.' + ((v >>> 8) & 0xff) + '.' + (v & 0xff);
}

/* version byte 0x25 -> "2.5" */
function mocaVersion(v) {
	v = v & 0xff;
	return v ? (((v >> 4) & 0xf) + '.' + (v & 0xf)) : '–';
}

/* node ids of a node mask */
function maskNodes(mask) {
	var ids = [];
	for (var n = 0; n < 16; n++)
		if ((mask >>> n) & 1)
			ids.push(n);
	return ids;
}

/* "4: nodes 0, 1, 2, 3" */
function nodeList(mask) {
	var ids = maskNodes(mask);
	if (!ids.length)
		return _('none');
	if (ids.length === 1)
		return _('1: node %d').format(ids[0]);
	return _('%d: nodes %s').format(ids.length, ids.join(', '));
}

/* a node id the chip may give as "no such node" */
function nodeRef(id) {
	return (id != null && id >= 0 && id <= 15) ? _('node %d').format(id) : _('none');
}

/*
 * What a node is, in words.  who = { self, nc, backupNc } as node ids,
 * selfText = what to call the device whose view this is.
 */
function roles(id, who, selfText) {
	var out = [];
	who = who || {};
	if (id === who.self)
		out.push(selfText || _('this router'));
	if (id === who.nc)
		out.push(_('coordinator'));
	else if (id === who.backupNc)
		out.push(_('backup coordinator'));
	return out;
}

function nodeTitle(id, who, selfText) {
	var r = roles(id, who, selfText);
	return String(id) + (r.length ? ' (' + r.join(', ') + ')' : '');
}

/* ---- reply decoders shared by the node dialog and the adapter cards ------ */

/* SoC status: w0 1 = healthy, w1 fault code, w4 / w5 temperatures */
function decSoc(w) {
	if (!w || w.length < 6)
		return null;
	return { healthy: w[0] === 1, fatal: w[1], bbTemp: w[4], rfTemp: w[5] };
}

/* Ethernet-side counters of the chip: frames in from the host, out to it, lost */
function decEphy(w) {
	if (!w || w.length < 12)
		return null;
	return { in: u64le(w, 2), out: u64le(w, 8), lost: u64le(w, 10) };
}

/* Coax receive CRC failures: aggregated frames and single frames */
function decCrc(w) {
	if (!w || w.length < 17)
		return null;
	return { aggregate: w[15], frame: w[16] };
}

/*
 * One node's rate report: the rate it sends at to each node, Mbit/s, by
 * receiving node id (0 = no link).  Bytes are big-endian within each word;
 * a link entry is 6 bytes from byte 0x28.
 */
function fmrRates(w) {
	var b = [], rates = [];
	(w || []).forEach(function(x) { b.push((x >>> 24) & 0xff, (x >>> 16) & 0xff, (x >>> 8) & 0xff, x & 0xff); });
	for (var p = 0; p < 16; p++) {
		var dp = 0x28 + p * 6;
		if (dp + 4 > b.length)
			break;
		var cp = b[dp], nbits = (b[dp + 2] << 8) | b[dp + 3];
		rates[p] = nbits ? Math.floor(nbits * 1200 / ((cp + 138) * 52)) : 0;
	}
	return rates;
}

/* ---- page pieces --------------------------------------------------------- */

/*
 * E() parses a bare string child as HTML.  Values that come from a device
 * (a firmware string, a name, an error text) go in as text instead.
 */
function text(v) {
	return (Array.isArray(v) || dom.elem(v)) ? v : [ (v == null) ? '' : String(v) ];
}

/*
 * Two-column table of [ label, value, hint ] rows; a value may be a node, the
 * optional hint (the chip's own term) is the label's tooltip.
 */
function kvTable(rows, labelWidth) {
	return E('table', { 'class': 'table' }, rows.map(function(r) {
		return E('tr', { 'class': 'tr' }, [
			E('td', { 'class': 'td left', 'width': labelWidth || '33%', 'title': r[2] || null }, text(r[0])),
			E('td', { 'class': 'td left' }, text(r[1]))
		]);
	}));
}

/*
 * Copy the column headings into the rows. On a phone the themes hide the heading
 * row, break each row into two columns and print a cell's data-title above it.
 */
function phoneTable(tbl) {
	var head = Array.prototype.map.call(tbl.rows[0].cells, function(c) { return c.textContent; });
	Array.prototype.slice.call(tbl.rows, 1).forEach(function(row) {
		Array.prototype.forEach.call(row.cells, function(c, i) {
			if (c.colSpan > 1)
				c.style.flexBasis = '100%';
			else if (head[i])
				c.setAttribute('data-title', head[i]);
		});
	});
	return tbl;
}

/*
 * Content placed straight into a section, lined up with the text around it: the
 * Argon theme insets paragraphs and tables, and nothing else.
 */
function inset(content) {
	return E('div', { 'style': 'padding:.5em var(--section-inset, 0)' }, content);
}

/* the themes' own colours; Argon and Bootstrap name them differently */
var BAD = 'color:var(--error-color-high, var(--danger, #c00))';
var GOOD = 'color:var(--success-color-high, var(--success, #080))';
var DIM = 'opacity:.7';

function bad(v) { return E('span', { 'style': BAD }, text(v)); }

/* a button that shows it is working until the promise fn returns is done */
function button(label, cls, fn, attrs) {
	return E('button', Object.assign({
		/* without a kind, Argon draws a button as pale as a disabled one */
		'class': 'btn cbi-button cbi-button-' + (cls || 'neutral'),
		'click': ui.createHandlerFn(null, fn)
	}, attrs), [ label ]);
}

/*
 * Ask before doing something.  fields = [ { key, label, value, password,
 * datatype, placeholder, optional } ] adds inputs; fn gets their values by key
 * and may return a promise, the dialog closes when it is done.
 */
function dialog(title, message, label, cls, fn, fields) {
	var inputs = (fields || []).map(function(f) {
		return { f: f, w: new ui.Textfield(f.value || '', {
			password: f.password, datatype: f.datatype, placeholder: f.placeholder,
			optional: f.optional !== false }) };
	});

	ui.showModal(title, [
		E('p', {}, [ message ])
	].concat(inputs.map(function(i) {
		return E('div', { 'class': 'cbi-value' }, [
			E('label', { 'class': 'cbi-value-title' }, [ i.f.label ]),
			E('div', { 'class': 'cbi-value-field' }, i.w.render())
		]);
	}), [
		E('div', { 'class': 'right' }, [
			E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel')), ' ',
			button(label, cls, function() {
				var values = {}, ok = true;
				inputs.forEach(function(i) {
					i.w.triggerValidation();
					ok = ok && i.w.isValid() && (i.f.optional !== false || i.w.getValue() !== '');
					values[i.f.key] = i.w.getValue().trim();
				});
				return ok ? Promise.resolve(fn(values)).finally(ui.hideModal) : null;
			})
		])
	]));
}

/* "label: value" lines for a table cell */
function kvLines(rows) {
	return E('div', {}, rows.map(function(r) {
		return E('div', {}, [ E('span', { 'style': DIM }, [ r[0] + ': ' ]) ].concat(text(r[1])));
	}));
}

/* word arrays as text, eight to a line, each line led by its first word index */
function wordsText(w) {
	var out = [];
	for (var i = 0; i < w.length; i += 8)
		out.push(('   ' + i).slice(-4) + ': ' + w.slice(i, i + 8).map(hex32).join(' '));
	return out.join('\n');
}

/* ---- band picker ---------------------------------------------------------- */

var pickerSeq = 0;

/*
 * A band mask as named tick boxes.  The value read back is the same number the
 * mask was stored as (a string, decimal), or '' for "built-in" when that is
 * allowed; an untouched picker gives back exactly what it was given.
 *
 * options: id, disabled,
 *   allowEmpty  an empty value is allowed and means the built-in bands
 *   builtin     text naming the built-in bands, shown with that choice
 *   allowNone   a selection without any band (mask 0) is valid (default true)
 *   offer       mask of the bands to offer; a band outside it is shown only
 *               while the stored value has it set (default all)
 */
var BandPicker = ui.AbstractElement.extend({
	__init__: function(value, options) {
		this.options = Object.assign({
			id: null,
			allowEmpty: false,
			builtin: null,
			allowNone: true,
			offer: 0xff,
			disabled: false
		}, options);
		this.raw = (value == null) ? '' : String(value).trim();
		this.touched = false;
	},

	render: function() {
		var self = this, o = this.options;
		var uid = o.id || ('moca-bands-' + (++pickerSeq));
		var frame = E('div', { 'id': o.id, 'class': 'moca-bandpicker', 'style': 'text-align:left' });

		this.modeEl = null;
		if (o.allowEmpty) {
			this.modeEl = E('select', { 'class': 'cbi-input-select', 'disabled': o.disabled ? '' : null }, [
				E('option', { 'value': '' },
					o.builtin ? _('Built-in: %s').format(o.builtin) : _('Built-in value')),
				E('option', { 'value': 'set' }, _('These bands:'))
			]);
			frame.appendChild(this.modeEl);
		}

		this.listEl = E('div', { 'style': 'margin:.5em 0' });
		this.boxes = BANDS.map(function(b) {
			var id = 'widget.%s.%d'.format(uid, b.bit);
			var box = E('input', {
				'id': id,
				'type': 'checkbox',
				'class': 'cbi-input-checkbox',
				'style': 'margin:0;flex:none',
				'value': b.bit,
				'disabled': o.disabled ? '' : null
			});
			/* The box beside its label, not inside it: themes shift a
			 * check box that is a child of a label.
			 */
			self.listEl.appendChild(E('span', {
				'class': 'cbi-checkbox',
				'style': 'display:flex;align-items:center;justify-content:flex-start;' +
					'height:auto;margin:0;padding:.2em 0;break-inside:avoid'
			}, [
				box,
				E('label', {
					'for': id,
					'style': 'margin:0 0 0 .5em;cursor:pointer;text-align:left'
				}, [ bandLabel(b) ])
			]));
			return box;
		});
		frame.appendChild(this.listEl);

		this.hintEl = E('div', { 'style': 'font-size:90%' });
		frame.appendChild(this.hintEl);

		return this.bind(frame);
	},

	bind: function(frame) {
		var self = this;

		this.node = frame;
		this.show();

		(this.modeEl ? [ this.modeEl ] : []).concat(this.boxes).forEach(function(el) {
			el.addEventListener('change', function() {
				self.touched = true;
				self.refresh();
			});
			self.setUpdateEvents(el, 'change');
			self.setChangeEvents(el, 'change');
		});

		dom.bindClassInstance(frame, this);
		return frame;
	},

	/* put this.raw on screen */
	show: function() {
		var mask = parseMask(this.raw);

		if (this.modeEl)
			this.modeEl.value = (this.raw === '') ? '' : 'set';
		var offer = this.options.offer;
		this.boxes.forEach(function(box, i) {
			var bit = 1 << BANDS[i].bit;
			box.checked = (mask != null) && !!(mask & bit);
			box.parentNode.style.display = ((offer & bit) || box.checked) ? 'flex' : 'none';
		});
		this.refresh();
	},

	isBuiltin: function() {
		return this.modeEl != null && this.modeEl.value === '';
	},

	/* the ticked bands, plus any bit above them the stored value carried */
	mask: function() {
		var m = 0, old = parseMask(this.raw);

		this.boxes.forEach(function(box, i) {
			if (box.checked)
				m |= (1 << BANDS[i].bit);
		});
		if (old != null)
			m |= (old & ~BAND_BITS);
		return m >>> 0;
	},

	refresh: function() {
		var builtin = this.isBuiltin(), m = this.mask(), msg, bad = false;

		this.listEl.style.display = builtin ? 'none' : '';
		if (builtin) {
			msg = '';
		}
		else if (!this.touched && this.raw !== '' && parseMask(this.raw) == null) {
			msg = _('The stored value "%s" is not a band mask.').format(this.raw);
			bad = true;
		}
		else if (m === 0 && !this.touched && this.raw === '') {
			msg = '';
		}
		else if (m === 0) {
			bad = !this.options.allowNone;
			msg = bad ? _('Tick at least one band.') : _('No band ticked: off on every band (mask value 0).');
		}
		else {
			msg = _('Mask value %d (0x%x)').format(m, m);
		}
		this.hintEl.textContent = msg;
		this.hintEl.style.cssText = 'font-size:90%;' + (bad ? BAD : DIM);
		this.hintEl.style.display = msg ? '' : 'none';
	},

	getValue: function() {
		if (!this.touched)
			return this.raw;
		if (this.isBuiltin())
			return '';
		return String(this.mask());
	},

	setValue: function(value) {
		this.raw = (value == null) ? '' : String(value).trim();
		this.touched = false;
		this.show();
	},

	isValid: function() {
		return !this.touched || this.isBuiltin() || this.options.allowNone || this.mask() !== 0;
	},

	getValidationError: function() {
		return this.isValid() ? '' : _('Tick at least one band.');
	},

	triggerValidation: function() {
		return false;
	}
});

/*
 * form option for a band mask.  The uci value stays the number the init
 * script stages; empty (when the option may be removed) means the built-in
 * bands.  Set .builtin to name those, .allowNone = false to refuse mask 0.
 */
var BandMask = form.Value.extend({
	__name__: 'CBI.MocaBandMask',

	renderWidget: function(section_id, option_index, cfgvalue) {
		var picker = new BandPicker((cfgvalue != null) ? cfgvalue : this.default, {
			id: this.cbid(section_id),
			allowEmpty: (this.optional || this.rmempty),
			builtin: this.builtin,
			allowNone: (this.allowNone !== false),
			offer: (this.offer != null) ? this.offer : 0xff,
			disabled: (this.readonly != null) ? this.readonly : this.map.readonly
		});

		return picker.render();
	},

	textvalue: function(section_id) {
		var v = this.cfgvalue(section_id), m = parseMask(v);

		if (v == null || v === '')
			return this.builtin ? _('Built-in: %s').format(this.builtin) : _('Built-in value');
		return (m != null) ? bandText(m) : '%h'.format(v);
	}
});

/* form.Value with the unit written after the input: set .unit */
var UnitValue = form.Value.extend({
	__name__: 'CBI.MocaUnitValue',

	renderWidget: function(section_id, option_index, cfgvalue) {
		var node = form.Value.prototype.renderWidget.apply(this, arguments);

		if (this.unit && node && !this.keylist && !this.password)
			node.appendChild(E('span', { 'style': 'margin-left:.5em;white-space:nowrap' }, this.unit));
		return node;
	}
});

return baseclass.extend({
	BANDS: BANDS,
	bandLabel: bandLabel,
	bandNames: bandNames,
	bandText: bandText,
	parseMask: parseMask,

	num: num,
	unit: unit,
	mhz: mhz,
	dbm: dbm,
	db: db,
	degC: degC,
	mbps: mbps,
	mbit: mbit,
	frames: frames,
	pct: pct,
	badRate: badRate,
	duration: duration,

	hex32: hex32,
	words: words,
	s32: s32,
	u64: u64,
	u64le: u64le,
	mac: mac,
	ip: ip,
	mocaVersion: mocaVersion,
	maskNodes: maskNodes,
	nodeList: nodeList,
	nodeRef: nodeRef,
	roles: roles,
	nodeTitle: nodeTitle,

	decSoc: decSoc,
	decEphy: decEphy,
	decCrc: decCrc,
	fmrRates: fmrRates,

	text: text,
	kvTable: kvTable,
	inset: inset,
	kvLines: kvLines,
	BAD: BAD,
	GOOD: GOOD,
	DIM: DIM,
	bad: bad,
	button: button,
	dialog: dialog,
	phoneTable: phoneTable,
	wordsText: wordsText,

	BandPicker: BandPicker,
	BandMask: BandMask,
	UnitValue: UnitValue
});
