'use strict';
'require view';
'require form';
'require ui';
'require uci';
'require rpc';
'require moca.common as mc';

/*
 * Adapters — manage standalone MoCA adapters (Frontier FC252/FCA251, Verizon
 * ASK-MAE340, GoCoax ...) over each adapter's HTTP /ms parameter API.  The rpcd
 * object "moca" proxies the requests using credentials in /etc/config/moca_other;
 * passwords stay on the router.  See docs/MOCA-OTHER-API.md.
 */

var callList = rpc.declare({ object: 'moca', method: 'list', expect: { adapters: [] } });
var callRequest = rpc.declare({ object: 'moca', method: 'request', nobatch: true,
	params: [ 'id', 'path', 'body' ], expect: {} });
var callGet = rpc.declare({ object: 'moca', method: 'get', nobatch: true,
	params: [ 'id', 'path', 'body' ], expect: {} });
var callMget = rpc.declare({ object: 'moca', method: 'mget', nobatch: true,
	params: [ 'id', 'reqs' ], expect: {} });
var callScan = rpc.declare({ object: 'moca', method: 'scan', params: [ 'deep' ], expect: {} });
var callScanStatus = rpc.declare({ object: 'moca', method: 'scan_status', expect: {} });
var callReaddress = rpc.declare({ object: 'moca', method: 'readdress', nobatch: true,
	params: [ 'ip', 'mac', 'newip', 'netmask', 'gateway', 'dhcp' ], expect: {} });
var callAdopt = rpc.declare({ object: 'moca', method: 'adopt', nobatch: true,
	params: [ 'mac', 'ip', 'name', 'vendor', 'username', 'password', 'reserve', 'guid' ], expect: {} });

var VENDORS = {
	frontier: { label: 'Frontier (FC252/FCA251)', user: 'admin', pass: 'cambridge', ip: '192.168.188.251' },
	verizon:  { label: 'Verizon (ASK-MAE340)',    user: 'admin', pass: 'admin',     ip: '192.168.1.1' },
	gocoax:   { label: 'GoCoax (MA2500D)',        user: 'admin', pass: 'gocoaxx',   ip: '192.168.144.200' },
	generic:  { label: 'Generic MaxLinear',       user: 'admin', pass: '',          ip: '' }
};

var CHIPS = [ 'MXL370x', 'MXL371x', 'MXL372x', 'MXL373x' ];

/* ---- /ms helpers (all knowledge of the param store lives here) ---- */
/* reads go through `get` / `mget` (read access: config GETs and status
 * requests), writes and actions through `request` (write access) */
function unpack(r) {
	r = r || {};
	var data = null;
	if (r.raw) {
		try { data = JSON.parse(r.raw).data; } catch (e) { data = null; }
	}
	var err = r.error || null;
	if (!err && !(r.code >= 200 && r.code < 300))
		err = _('HTTP %d from the adapter').format(r.code || 0);
	return { code: r.code || 0, data: data, raw: r.raw || '', error: err };
}
function ms(id, path, body) {
	var call = /\/GET$/.test(path) ? callGet : callRequest;
	return call(id, path, body || '{"data":[]}').then(unpack);
}
/* several reads in one call: reqs = [ 'path' | 'path|n,n,n', ... ] */
function mget(id, reqs) {
	return callMget(id, reqs.join(';')).then(function(r) {
		var out = ((r || {}).resp || []).map(unpack);
		while (out.length < reqs.length) out.push(unpack({ error: _('no answer') }));
		return out;
	});
}
function writeCfg(id, bank, pid, value) {
	return ms(id, bank + '/' + pid + '/PUT', '{"data":[' + value + ']}');
}
/* write several 32-bit words (e.g. an ASCII string field) */
function writeCfgWords(id, bank, pid, words) {
	return ms(id, bank + '/' + pid + '/PUT', '{"data":[' + words.join(',') + ']}');
}
function action(id, path) { return callRequest(id, path, '{"data":[]}').then(unpack); }

/* IPv4 -> single 32-bit word (the other way is mc.ip) */
function ip2word(s) {
	var p = String(s).split('.');
	if (p.length !== 4) return null;
	var v = 0;
	for (var i = 0; i < 4; i++) {
		if (!/^\d+$/.test(p[i])) return null;
		var b = parseInt(p[i], 10);
		if (b > 255) return null;
		v = (v * 256) + b;
	}
	return v >>> 0;
}

/* ASCII string <-> big-endian 32-bit words, 0xFF padded (the /ms string format) */
function str2words(s, nwords) {
	var w = [];
	for (var i = 0; i < nwords; i++) {
		var x = 0;
		for (var j = 0; j < 4; j++) {
			var k = i * 4 + j;
			var c = (k < s.length) ? (s.charCodeAt(k) & 0xff) : 0xff;
			x = (x * 256) + c;
		}
		w.push('0x' + ('00000000' + (x >>> 0).toString(16)).slice(-8));
	}
	return w;
}
/* ---- live device panel ---- */

/* word helpers: the adapter answers with "0x%08x" strings */
function W(d, i) { return (d && i < d.length) ? (parseInt(d[i], 16) >>> 0) : 0; }
function S32(v) { return (v & 0x80000000) ? v - 0x100000000 : v; }
function U64(d, i) { return W(d, i) * 4294967296 + W(d, i + 1); }
function wordsAscii(d, from) {
	var s = '';
	for (var i = from; d && i < d.length; i++) {
		var v = W(d, i);
		for (var sh = 24; sh >= 0; sh -= 8) {
			var c = (v >>> sh) & 0xff;
			if (c === 0) return s;
			if (c < 0x20 || c > 0x7e) return s;
			s += String.fromCharCode(c);
		}
	}
	return s;
}
function errBox(target, msg) {
	target.innerHTML = '';
	target.appendChild(E('p', { 'class': 'alert-message warning' }, [ msg ]));
}

/* Status: what the adapter says about itself.  Bank 0 status requests are the
 * adapter's own SoC commands: 0x15 local info, 0x1 SoC status, 0x13 Ethernet
 * side counters, 0x93 bridge counters, 0x24 beacon channel. */
var STATUS_REQS = [
	[ '0/0x15', _('local info') ], [ '0/0x1', _('chip health') ],
	[ '0/0x13|0', _('Ethernet side counters') ], [ '0/0x93|0', _('bridge counters') ],
	[ '0/0x24', _('beacon channel') ], [ '1/0x303/GET', _('chip type') ],
	[ '1/0x20b/GET', _('management address') ], [ '0/0x1003/GET', _('channel frequency') ]
];

function chipText(v) {
	return (v == null || isNaN(v)) ? '–' : (CHIPS[v - 0x15] || _('chip type 0x%x').format(v));
}

function renderStatus(id, target) {
	target.innerHTML = '';
	target.appendChild(mc.inset(E('em', { 'class': 'spinning' }, _('Querying adapter…'))));
	mget(id, STATUS_REQS.map(function(q) { return q[0]; })).then(function(r) {
		var li = r[0], soc = mc.decSoc(mc.words(r[1].data)), eph = mc.decEphy(mc.words(r[2].data)),
		    crc = mc.decCrc(mc.words(r[3].data)), misc = r[4];
		if (li.error && r[5].error)
			return errBox(target, _('The adapter did not answer: ') + (li.error || r[5].error));
		var chip = (r[5].data && r[5].data.length) ? W(r[5].data, 0) : null;
		var rows = [];
		rows.push([ _('Chip'), chipText(chip) ]);
		if (li.data && li.data.length > 22) {
			var d = li.data, self = W(d, 0), nc = W(d, 1), backup = W(d, 3);
			rows.push([ _('Firmware'), wordsAscii(d, 21) || '–' ]);
			rows.push([ _('This adapter'), _('node %d').format(self) +
				(self === nc ? ' (' + _('coordinator') + ')'
					: (self === backup ? ' (' + _('backup coordinator') + ')' : '')), _('Node ID') ]);
			rows.push([ _('Network coordinator'), mc.nodeRef(nc), _('NC: the node that schedules the coax') ]);
			rows.push([ _('Backup coordinator'), mc.nodeRef(backup), _('Backup NC') ]);
			rows.push([ _('Next coordinator'), mc.nodeRef(W(d, 2)), _('Next NC') ]);
			rows.push([ _('MoCA version'), mc.mocaVersion(W(d, 11)) ]);
			rows.push([ _('Coax link'), W(d, 5) ? _('Up') : _('Down') ]);
			rows.push([ _('Nodes on the coax'), mc.nodeList(W(d, 12)),
				_('Active node mask 0x%x').format(W(d, 12)) ]);
		} else {
			rows.push([ _('Coax state'), li.error || _('not reported') ]);
		}
		if (r[6].data && r[6].data.length) rows.push([ _('Management address'), mc.ip(W(r[6].data, 0)) ]);
		if (misc.data && misc.data.length > 1) rows.push([ _('Beacon channel'), mc.mhz(W(misc.data, 1)) ]);
		else if (r[7].data && r[7].data.length)
			rows.push([ _('Channel frequency (configured)'), mc.mhz(W(r[7].data, 0)),
				_('Last operating frequency (LOF)') ]);
		if (soc)
			rows.push([ _('Chip health'), (soc.healthy ? _('OK') : _('FAULT, code 0x%x').format(soc.fatal)) +
				', ' + _('baseband %d °C, RF %d °C').format(soc.bbTemp, soc.rfTemp), _('SoC status') ]);
		if (eph)
			rows.push([ _('Ethernet port'), _('%s frames in, %s out, %s lost').format(
				mc.num(eph.in), mc.num(eph.out), mc.badRate(eph.lost, eph.out)) ]);
		if (crc)
			rows.push([ _('Coax receive CRC failures'),
				_('%s (aggregated frames %s, single frames %s)').format(mc.num(crc.aggregate + crc.frame),
					mc.num(crc.aggregate), mc.num(crc.frame)) ]);

		target.innerHTML = '';
		target.appendChild(mc.kvTable(rows));
	}).catch(function(e) {
		errBox(target, _('Adapter unreachable or rejected the request: ') + (e.message || e));
	});
}

/* Network: every node as THIS ADAPTER sees it.  Per node: 0x16 node info and
 * the MoCA 2.5 receive / transmit profile of each of the five channels. */
function nodeReqs(n) {
	var reqs = [ '0/0x16|' + n ];
	for (var ch = 0; ch < 5; ch++) {
		reqs.push('0/0x21|' + n + ',' + (0x21 + ch * 65536) + ',0');
		reqs.push('0/0x20|' + n + ',' + (0x21 + ch * 65536) + ',0');
	}
	return reqs;
}
function decodeNode(n, r) {
	var info = r[0].data, out = { node: n, guid: '–', ver: 0, rx: 0, tx: 0, pw: [], snr: [], txp: null, bad: null, err: r[0].error };
	if (info && info.length > 25) {
		out.guid = mc.mac(W(info, 0), W(info, 1));
		out.ver = W(info, 4) & 0xff;
		out.good = U64(info, 22); out.bad = U64(info, 24);
	}
	for (var ch = 0; ch < 5; ch++) {
		var rx = r[1 + ch * 2].data, tx = r[2 + ch * 2].data;
		if (rx && rx.length > 16 && W(rx, 0) === 1 && W(rx, 15)) {
			out.rx += W(rx, 15);
			out.pw.push(S32(W(rx, 16)));
			if (rx.length > 82) out.snr.push(W(rx, 82));
		}
		if (tx && tx.length > 12 && W(tx, 0) === 1 && W(tx, 12)) {
			out.tx += W(tx, 12);
			var t = 5 - Math.min(W(tx, 10), 30);
			out.txp = (out.txp == null) ? t : Math.max(out.txp, t);
		}
	}
	return out;
}
function span(a, unit) {
	if (!a.length) return '–';
	var lo = Math.min.apply(null, a), hi = Math.max.apply(null, a);
	return (lo === hi ? String(lo) : (lo + ' … ' + hi)) + ' ' + unit;
}
function renderNetwork(id, target) {
	target.innerHTML = '';
	target.appendChild(mc.inset(E('em', { 'class': 'spinning' }, _('Reading the node table from the adapter…'))));
	mget(id, [ '0/0x15' ]).then(function(r) {
		var d = r[0].data;
		if (r[0].error || !d || d.length < 13)
			return errBox(target, _('The adapter did not report its coax state: ') + (r[0].error || _('short answer')));
		var self = W(d, 0), who = { self: self, nc: W(d, 1), backupNc: W(d, 3) };
		var ids = mc.maskNodes(W(d, 12)).filter(function(n) { return n !== self; });
		if (!ids.length) {
			target.innerHTML = '';
			target.appendChild(E('p', { 'class': 'cbi-value-description' },
				_('This adapter is alone on the coax (node %d).').format(self)));
			return;
		}
		var rows = [], chain = Promise.resolve();
		ids.forEach(function(n) {
			chain = chain.then(function() {
				return mget(id, nodeReqs(n)).then(function(rr) { rows.push(decodeNode(n, rr)); });
			});
		});
		return chain.then(function() {
			var tbl = E('table', { 'class': 'table' }, [
				E('tr', { 'class': 'tr table-titles' }, [
					E('th', { 'class': 'th' }, _('Node')), E('th', { 'class': 'th' }, _('GUID')),
					E('th', { 'class': 'th' }, _('MoCA version')), E('th', { 'class': 'th' }, _('Receive / send rate')),
					E('th', { 'class': 'th' }, _('Receive power')), E('th', { 'class': 'th' }, _('Signal to noise')),
					E('th', { 'class': 'th' }, _('Send power')), E('th', { 'class': 'th' }, _('Frames received')),
					E('th', { 'class': 'th' }, _('Bad frames received'))
				])
			]);
			rows.forEach(function(x) {
				tbl.appendChild(E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td' }, mc.nodeTitle(x.node, who, _('this adapter'))),
					E('td', { 'class': 'td' }, [ x.err ? x.err : x.guid ]),
					E('td', { 'class': 'td' }, mc.mocaVersion(x.ver)),
					E('td', { 'class': 'td' }, (x.rx || x.tx)
						? mc.num(x.rx / 1e6) + ' / ' + mc.mbit(x.tx) : '–'),
					E('td', { 'class': 'td' }, span(x.pw, 'dBm')),
					E('td', { 'class': 'td' }, span(x.snr, 'dB')),
					E('td', { 'class': 'td' }, x.txp == null ? '–' : mc.dbm(x.txp)),
					E('td', { 'class': 'td' }, x.bad == null ? '–' : mc.num(x.good)),
					E('td', { 'class': 'td', 'style': x.bad > 0 ? mc.BAD + ';font-weight:bold' : null },
						x.bad == null ? '–' : mc.badRate(x.bad, x.good))
				]));
			});
			target.innerHTML = '';
			target.appendChild(E('p', { 'class': 'cbi-value-description' },
				_('The coax as this adapter (node %d) sees it: what it receives from each node and what it ' +
				  'sends to it. Power and signal to noise are per channel, worst to best; bad frames are ' +
				  'shown with their share of the frames received.').format(self)));
			target.appendChild(mc.phoneTable(tbl));
		});
	}).catch(function(e) {
		errBox(target, _('Network read failed: ') + (e.message || e));
	});
}

/*
 * The adapter's settings, one row each.  type:
 *   int     a number, with unit / min / max
 *   choice  named values (a value the list does not have is shown as itself)
 *   bands   a band mask, as the named tick boxes of the router's own page;
 *           hw = the parameter whose top bits say which bands the adapter's
 *           hardware allows (bit 31 = the first band)
 *   hex     a mask kept as hex, with says(value) -> what it means
 *   ip      dotted address in one word
 *   ascii   text packed into words; secret = never read back
 * term = the adapter's own name for it (tooltip, with the parameter number).
 */
var ONOFF = [ [ 0, _('Off') ], [ 1, _('On') ] ];

var CFG_GROUPS = [
	{ title: _('Coax'), params: [
		{ pid: '0x1009', bank: '0', label: _('Frequency bands'), type: 'bands', hw: '0x10f5', term: 'bandMask',
		  help: _('The bands this adapter may run in.') },
		{ pid: '0x1003', bank: '0', label: _('Channel frequency'), type: 'int', unit: 'MHz', min: 0, max: 1600,
		  term: 'LOF (last operating frequency)',
		  help: _('Frequency of the channel the adapter starts on, 0 to 1600 MHz.') },
		{ pid: '0x1002', bank: '0', label: _('Prefer to be the coordinator'), type: 'choice',
		  choices: [ [ 0, _('No') ], [ 1, _('Yes') ] ], term: 'preferredNC' },
		{ pid: '0x1001', bank: '0', label: _('Search for a network'), type: 'choice', choices: ONOFF,
		  term: 'networkSearch' },
		{ pid: '0x100e', bank: '0', label: _('Beacon power level'), type: 'int', min: 0, max: 60, term: 'beaconPwrLevel',
		  help: _('A chip number, 0 to 60; its unit is not documented.') },
		{ pid: '0x10a8', bank: '0', label: _('Transmit power level'), type: 'int', min: 0, max: 60, term: 'txPower',
		  help: _('A chip number, 0 to 60; its unit is not documented.') }
	] },
	{ title: _('Privacy'), params: [
		{ pid: '0x1059', bank: '0', label: _('Privacy mask'), type: 'hex', term: 'securityModeMask',
		  says: function(v) { return v ? _('privacy on') : _('privacy off'); },
		  help: _('Hex. 0 = the coax link is not encrypted.') },
		{ pid: '0x1049', bank: '0', label: _('Privacy password'), type: 'ascii', words: 5, secret: true,
		  term: 'mocaPassword' },
		{ pid: '0x130D', bank: '0', label: _('Enhanced privacy mode'), type: 'choice', term: 'enhPrivacyMode',
		  choices: [ [ 0, _('Off') ] ].concat([ 1, 2, 3, 4, 5, 6, 7 ].map(function(n) {
			return [ n, _('Mode %d').format(n) ]; })),
		  help: _('What each mode stands for is not documented: use the value the other nodes use.') },
		{ pid: '0x1400', bank: '0', label: _('Enhanced privacy password'), type: 'ascii', words: 16, secret: true,
		  term: 'enhPrivacyPassword' }
	] },
	{ title: _('Device and address'), params: [
		{ pid: '0x212', bank: '1', label: _('Adapter name number'), type: 'int', min: 0, max: 255, term: 'adapterName',
		  help: _('The adapter keeps its own list of names; this is the position in that list.') },
		{ pid: '0x217', bank: '1', label: _('Address from DHCP'), type: 'choice', term: 'DHCP',
		  choices: [ [ 0, _('No, use the address below') ], [ 1, _('Yes') ] ] },
		{ pid: '0x20b', bank: '1', label: _('IP address'), type: 'ip' },
		{ pid: '0x210', bank: '1', label: _('Netmask'), type: 'ip' },
		{ pid: '0x211', bank: '1', label: _('Gateway'), type: 'ip' }
	] }
];

/* the bands the hardware word allows in the scan: bit 31 is the first band, bit 30 the next */
function hwBands(v) {
	var mask = 0;
	for (var i = 0; i < 8; i++)
		if ((v >>> (31 - i)) & 1)
			mask |= (1 << i);
	return mask;
}

/*
 * One setting: its control, how to show a value read from the adapter and
 * how to turn the control back into what is written ({ value } or { words },
 * or { error }).
 */
function cfgControl(p) {
	var c = { extra: [] };

	if (p.type === 'bands') {
		c.picker = new mc.BandPicker('', { allowNone: false });
		c.node = c.picker.render();
		c.show = function(v) { c.picker.setValue(String(v)); };
		c.read = function() {
			var m = mc.parseMask(c.picker.getValue());
			if (m == null) return { error: _('not read yet') };
			if (!c.picker.isValid()) return { error: c.picker.getValidationError() };
			return { value: '0x' + m.toString(16) };
		};
	}
	else if (p.type === 'choice') {
		var choices = { '': _('not read yet') };
		p.choices.forEach(function(ch) { choices[ch[0]] = ch[1]; });
		c.w = new ui.Select('', choices, { sort: p.choices.map(function(ch) { return String(ch[0]); }) });
		c.node = c.w.render();
		c.show = function(v) {
			var sel = c.node.querySelector('select');
			if (!p.choices.some(function(ch) { return ch[0] === v; }))
				sel.appendChild(E('option', { 'value': v }, _('%d (not a known value)').format(v)));
			sel.value = String(v);
		};
		c.read = function() {
			var v = c.node.querySelector('select').value;
			return (v === '') ? { error: _('not read yet') } : { value: parseInt(v, 10) };
		};
	}
	else {
		c.w = new ui.Textfield('', {
			password: p.secret,
			placeholder: p.secret ? _('not shown; type to change') : null,
			datatype: p.type === 'ip' ? 'ip4addr("nomask")'
				: (p.type === 'int' ? 'range(%d,%d)'.format(p.min, p.max) : null)
		});
		c.node = c.w.render();
		if (p.unit)
			c.extra.push(E('span', {}, p.unit));
		if (p.says) {
			c.said = E('span', { 'style': mc.DIM });
			c.extra.push(c.said);
			c.node.addEventListener('input', function() {
				var m = mc.parseMask(c.w.getValue());
				c.said.textContent = (m == null) ? '' : p.says(m);
			});
		}
		c.show = function(v) {
			c.w.setValue(p.type === 'hex' ? '0x' + v.toString(16) : (p.type === 'ip' ? mc.ip(v) : String(v)));
			c.w.triggerValidation();
			if (c.said) c.said.textContent = p.says(v);
		};
		c.read = function() {
			var raw = c.w.getValue().trim();
			if (p.type === 'ip') {
				var ipw = ip2word(raw);
				return (ipw == null) ? { error: _('not an IPv4 address') } : { value: '0x' + ipw.toString(16) };
			}
			if (p.type === 'ascii') {
				if (p.secret && raw === '')
					return { error: _('type the new value first') };
				return { words: str2words(raw, p.words || 5) };
			}
			if (p.type === 'hex') {
				var m = mc.parseMask(raw);
				return (m == null) ? { error: _('not a number') } : { value: '0x' + m.toString(16) };
			}
			if (!/^\d+$/.test(raw))
				return { error: _('not a number') };
			var val = parseInt(raw, 10);
			if ((p.min != null && val < p.min) || (p.max != null && val > p.max))
				return { error: _('allowed: %d to %d').format(p.min, p.max) };
			return { value: val };
		};
	}
	return c;
}

function renderConfig(id, target) {
	target.innerHTML = '';
	target.appendChild(E('p', { 'class': 'cbi-value-description' },
		_('The adapter\'s own settings, read from it now. "Set" writes that one value to the adapter; ' +
		  'a new address is taken when the adapter restarts (Actions). Passwords are never read ' +
		  'back: type one to change it. Hover over a name for the adapter\'s own term.')));

	/* all of it in one call: these adapters drop requests that arrive together */
	var reads = [];
	function want(bank, pid, done) { reads.push({ path: bank + '/' + pid + '/GET', done: done }); }
	var failed = E('div');
	target.appendChild(failed);

	CFG_GROUPS.forEach(function(grp) {
		target.appendChild(E('h4', {}, grp.title));
		var list = E('div', { 'class': 'cbi-section-node' });
		target.appendChild(list);

		grp.params.forEach(function(p) {
			var c = cfgControl(p);
			var st = E('span');
			var note = E('div', { 'class': 'cbi-value-description' }, p.help || '');

			if (!p.secret)
				want(p.bank, p.pid, function(d) {
					if (d.length) c.show(parseInt(d[0], 16) >>> 0);
				});
			if (p.hw)
				want(p.bank, p.hw, function(d) {
					if (!d.length) return;
					note.textContent = (p.help ? p.help + ' ' : '') +
						_('Bands this adapter is built to scan: %s.').format(mc.bandText(hwBands(parseInt(d[0], 16) >>> 0)));
				});

			var btn = mc.button(_('Set'), 'save', function() {
				var v = c.read();
				st.replaceChildren(v.error ? mc.bad(v.error) : '');
				if (v.error) return;
				return (v.words ? writeCfgWords(id, p.bank, p.pid, v.words) : writeCfg(id, p.bank, p.pid, v.value)).then(function(r) {
					st.replaceChildren(r.error ? mc.bad(r.error) : E('span', { 'style': mc.GOOD }, _('saved')));
				});
			});

			list.appendChild(E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title',
					'title': (p.term ? p.term + ', ' : '') + _('parameter %s/%s').format(p.bank, p.pid) }, [ p.label ]),
				E('div', { 'class': 'cbi-value-field' }, [
					E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:.5em;align-items:' + (p.type === 'bands' ? 'flex-end' : 'center') },
						[ c.node ].concat(c.extra, [ btn, st ])),
					note
				])
			]));
		});
	});

	mget(id, reads.map(function(q) { return q.path; })).then(function(r) {
		var bad = r.filter(function(x) { return x.error; });
		r.forEach(function(x, i) {
			if (!x.error) reads[i].done(x.data || []);
		});
		if (bad.length)
			errBox(failed, _('%d of %d settings could not be read: %s').format(bad.length, r.length, bad[0].error));
	}).catch(function(e) { errBox(failed, e.message || String(e)); });
}

function renderActions(id, target) {
	target.innerHTML = '';
	/* goneOk: the adapter restarts before it answers, so no answer is the
	 * expected result of that command. */
	function actBtn(label, path, cls, confirmMsg, okMsg, goneOk) {
		return mc.button(label, cls, function() {
			mc.dialog(label, confirmMsg, label, cls, function() {
				return action(id, path).then(function(r) {
					var ok = !r.error || (goneOk && r.code === 0);
					ui.addNotification(null, E('p', {}, [ ok ? okMsg : r.error ]), ok ? null : 'warning');
				});
			});
		});
	}
	var btns = mc.inset([]);
	target.appendChild(btns);
	btns.appendChild(actBtn(_('Reboot adapter'), '1/0xb00', 'reset',
		_('Reboot this MoCA adapter? The coax link will drop briefly.'),
		_('The adapter is restarting. It is back on the coax in about a minute.'), true));
	btns.appendChild(document.createTextNode(' '));
	btns.appendChild(actBtn(_('Factory restore'), '1/0xb01', 'negative',
		_('Factory-restore this adapter? All its settings, its address included, go back to the defaults.'),
		_('Factory settings restored. They take effect when the adapter restarts; it then answers on its factory address and has to be found again with a scan.'), false));
}

function deviceCard(a) {
	var body = E('div');
	var tabs = E('ul', { 'class': 'cbi-tabmenu' }), tabEls = {};
	var panes = { status: E('div'), network: E('div'), config: E('div'), actions: E('div') };
	var renderers = { status: renderStatus, network: renderNetwork, config: renderConfig, actions: renderActions };

	function show(which) {
		Object.keys(panes).forEach(function(k) {
			panes[k].style.display = (k === which) ? '' : 'none';
			tabEls[k].className = (k === which) ? 'cbi-tab' : 'cbi-tab-disabled';
		});
		renderers[which](a.id, panes[which]);
	}
	[ ['status', _('Status')], ['network', _('Network')],
	  ['config', _('Config')], ['actions', _('Actions')] ].forEach(function(t) {
		var link = E('a', { 'href': '#' }, t[1]);
		link.addEventListener('click', function(ev) { ev.preventDefault(); show(t[0]); });
		tabs.appendChild(tabEls[t[0]] = E('li', { 'class': 'cbi-tab-disabled' }, link));
	});
	body.appendChild(tabs);
	Object.keys(panes).forEach(function(k) { body.appendChild(panes[k]); });
	var card = E('div', { 'class': 'cbi-section', 'style': 'margin-bottom:1rem' }, [
		E('h3', {}, [ a.name + ' — ' + a.host + (a.enabled ? '' : ' (' + _('disabled') + ')') ]),
		body
	]);
	/* #network, #config or #actions in the address opens that tab */
	var first = (window.location.hash || '').replace(/^#/, '');
	if (a.enabled) show(panes[first] ? first : 'status');
	else body.style.display = 'none';
	return card;
}

return view.extend({
	load: function() {
		return Promise.all([
			callList().catch(function() { return []; }),
			/* the inventory (with the passwords) is readable only with write access */
			L.resolveDefault(uci.load('moca_other'), null)
		]);
	},

	render: function(data) {
		var adapters = data[0] || [];

		var m = new form.Map('moca_other', _('Adapter inventory'),
			_('Standalone MoCA adapters the router manages through each adapter\'s own web ' +
			  'interface. Credentials stay on the router.'));
		var s = m.section(form.GridSection, 'adapter', _('Adapters'));
		s.addremove = true;
		s.anonymous = true;
		s.nodescriptions = true;
		var o;
		o = s.option(form.Value, 'name', _('Name'));
		o.placeholder = 'Living Room';
		o = s.option(form.Value, 'host', _('Management IP'));
		o.datatype = 'host';
		o.placeholder = '192.168.1.238';
		o = s.option(form.ListValue, 'vendor', _('Vendor'));
		Object.keys(VENDORS).forEach(function(k) { o.value(k, VENDORS[k].label); });
		o.default = 'frontier';
		o = s.option(form.Value, 'username', _('Web user'));
		o.placeholder = 'admin';
		o.description = _('Leave blank to use the selected vendor\'s default.');
		o.modalonly = true;
		o = s.option(form.Value, 'password', _('Web password'));
		o.password = true;
		o.placeholder = _('(vendor default)');
		o.description = _('Override only if this adapter\'s web password differs from ' +
			'the manufacturer default (Frontier=cambridge, GoCoax=gocoaxx, Verizon=admin).');
		o.modalonly = true;
		o = s.option(form.Value, 'mac', _('MAC address'));
		o.placeholder = 'aa:bb:cc:dd:ee:ff';
		o.modalonly = true;
		o = s.option(form.Value, 'guid', _('Coax GUID'));
		o.description = _('Only when it is not the MAC above.');
		o.placeholder = 'aa:bb:cc:dd:ee:ff';
		o.modalonly = true;
		o = s.option(form.Flag, 'enabled', _('Enabled'));
		o.default = '1';

		/* discovery */
		var discResult = E('div');
		var discBtn = mc.button(_('Scan the coax network'), 'action', function() { return scan('0'); });
		var deepBtn = mc.button(_('Deep scan'), null, function() { return scan('1'); });
		function chipName(v) {
			var n = parseInt(v, 16);
			return (v && !isNaN(n)) ? chipText(n) : '–';
		}
		/* how the scan came by the address */
		var VIA = { scan: _('coax scan'), arp: _('address only'), dhcp: _('DHCP lease'), 'static': _('factory address') };
		function waitFor(status) {
			return status().then(function(r) {
				if (r.state != 'running')
					return r;
				return new Promise(function(done) { window.setTimeout(done, 2000); })
					.then(function() { return waitFor(status); });
			});
		}
		function move(a) {
			mc.dialog(_('Change address'), _('New management address for %s (%s). Empty = DHCP. ' +
				'It reboots to take the address.').format(a.ip, a.mac), _('Change address'), 'action', function(v) {
				return callReaddress(a.ip, a.mac, v.ip, v.ip ? v.mask : '', '', v.ip ? '0' : '1').then(function(r) {
					ui.addNotification(null, E('p', {}, [ r.error ? r.error :
						_('%s is rebooting. Scan again to confirm its new address.').format(a.mac) ]));
				});
			}, [
				{ key: 'ip', label: _('IP address'), datatype: 'ip4addr("nomask")', placeholder: _('DHCP') },
				{ key: 'mask', label: _('Netmask'), datatype: 'ip4addr("nomask")', value: '255.255.255.0', optional: false }
			]);
		}
		/* the inventory changed: read it again and redraw the form and the cards */
		function reload() {
			uci.unload('moca_other');
			return Promise.all([ callList().catch(function() { return []; }), m.load() ]).then(function(r) {
				cards.replaceChildren(deviceCards(r[0]));
				return m.reset();
			});
		}
		/* user and password: '' = the vendor's own */
		function adoptAs(a, name, vendor, user, pw, reserve) {
			return callAdopt(a.mac || '', a.ip, name, vendor, user, pw, reserve, a.guid || '').then(function(r) {
				if (r && r.error)
					throw new Error(r.error);
				ui.addNotification(null, E('p', {}, [ _('Adopted %s as %s.').format(a.ip, name) ]));
				return reload().then(function() { if (lastScan) showScan(lastScan); });
			}).catch(function(e) {
				ui.addNotification(null, E('p', {}, [ e.message || String(e) ]), 'warning');
			});
		}
		var lastScan = null, lastDeep = false;
		/* the inventory's entry for a scanned adapter, if it has one */
		function known(a, shared) {
			var mac = String(a.mac || '').toLowerCase(), guid = String(a.guid || '').toLowerCase();
			return uci.sections('moca_other', 'adapter').filter(function(s) {
				var m = String(s.mac || '').toLowerCase(), g = String(s.guid || '').toLowerCase();
				if (!m && !g)
					return s.host === a.ip && shared.indexOf(a.ip) < 0;
				return (m && (m === mac || m === guid)) || (g && g === guid);
			})[0];
		}
		function showScan(r) {
			var found = r.found || [], shared = r.shared || [], missing = r.missing || [];
			lastScan = r;
			discResult.innerHTML = '';
			if (found.length) {
				var tbl = E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, _('IP')), E('th', { 'class': 'th' }, _('MAC')),
						E('th', { 'class': 'th' }, _('Chip')), E('th', { 'class': 'th' }, _('Vendor')),
						E('th', { 'class': 'th' }, _('Found by')), E('th', { 'class': 'th' }, '')
					])
				]);
				found.forEach(function(a) {
					/* in the list already: only its address can be news */
					var have = known(a, shared);
					var vendor = (have && have.vendor) || a.vendor || 'generic';
					var vlabel = (VENDORS[vendor] || {}).label || vendor;
					/* a reservation means something only for an address our DHCP server gave out */
					var keep = E('input', { 'type': 'checkbox', 'class': 'cbi-input-checkbox',
						'style': 'margin:0', 'checked': a.lease ? '' : null });
					function reserve() { return (a.lease && keep.checked) ? '1' : '0'; }
					var adopt = mc.button(_('Adopt'), 'add', function() {
						return adoptAs(a, vlabel + ' (' + a.ip + ')', vendor, a.cred || 'admin', '', reserve());
					});
					var update = have && mc.button(_('Use this address'), 'add', function() {
						return adoptAs(a, have.name || a.ip, vendor, '', '', '0');
					});
					var mv = mc.button(_('Change address'), null, function() { move(a); });
					/* answered on the coax but took none of the known logins */
					var withPw = mc.button(_('Adopt with its password'), null, function() {
						mc.dialog(_('Adopt with its password'),
							_('Web password of the adapter at %s (user admin). Many units print it on the label.').format(a.ip),
							_('Adopt'), 'add', function(v) {
								return adoptAs(a, vendor === 'generic' ? 'MoCA ' + (a.mac || a.ip) : vlabel + ' (' + a.ip + ')', vendor, 'admin', v.pw, reserve());
							}, [ { key: 'pw', label: _('Web password'), password: true, optional: false } ]);
					});
					tbl.appendChild(E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td' }, a.ip + (shared.indexOf(a.ip) >= 0 ? ' ' + _('(shared)') : '')),
						E('td', { 'class': 'td' }, a.mac || '–'),
						E('td', { 'class': 'td' }, a.chip ? chipName(a.chip) : '–'),
						E('td', { 'class': 'td' }, a.chip ? vlabel : (vendor === 'generic' ? _('login not known')
							: _('%s, login not known').format(vlabel))),
						E('td', { 'class': 'td' }, VIA[a.via] || a.via),
						/* on a phone the row is a flex box: a line of its own */
						E('td', { 'class': 'td', 'style': 'flex:1 1 100%' }, E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:.4em' },
							(have ? (have.host === a.ip ? [] : [ update ]).concat(a.chip ? [ mv ] : [],
								E('span', { 'style': 'align-self:center;' + mc.DIM }, [ _('In the list as %s').format(have.name || have.host) ]))
							: (a.chip ? [ adopt, mv ] : [ withPw ])).concat(!have && a.lease ? [
							E('div', { 'style': 'display:flex;align-items:center;gap:.4em' },
								[ keep, _('Reserve this address in DHCP') ]) ] : [])))
					]));
				});
				discResult.appendChild(mc.phoneTable(tbl));
			}
			else {
				discResult.appendChild(E('p', { 'class': 'cbi-value-description' }, _('No adapters answered.')));
			}
			if (missing.length) {
				/* a router's coax port has no address of its own; nor has an adapter
				 * the scan's subnets do not cover, which the deep scan may find */
				discResult.appendChild(E('p', {}, [
					_('Also on the coax, with no web page found: %s.').format(missing.join(', ')), ' ',
					E('span', { 'style': mc.DIM }, [ lastDeep
						? _('These are usually routers, which are managed on their own pages.')
						: _('These are usually routers, which are managed on their own pages. If one is an adapter, try the deep scan.') ])
				]));
			}
		}
		function scan(deep) {
			discBtn.disabled = deepBtn.disabled = true;
			discResult.innerHTML = '';
			lastDeep = (deep === '1');
			return callScan(deep).then(function(r) {
				if (r.error)
					throw new Error(r.error);
				return waitFor(callScanStatus);
			}).then(showScan).catch(function(e) {
				discResult.innerHTML = '';
				discResult.appendChild(E('p', { 'class': 'alert-message warning' },
					_('Discovery failed: ') + (e.message || e)));
			}).then(function() {
				discBtn.disabled = deepBtn.disabled = false;
			});
		}

		var discovery = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Discover adapters')),
			E('div', { 'class': 'cbi-section' }, [
				E('p', { 'class': 'cbi-value-description' },
					_('Starts from the nodes on the coax and looks for each one by MAC, on any ' +
					  'subnet, even when several share an address. Adopt adds one to the ' +
					  'inventory; an address from this router\'s DHCP server can be reserved for it ' +
					  'at the same time.')),
				mc.inset(E('div', { 'style': 'display:flex;flex-wrap:wrap;gap:.5em' }, [ discBtn, deepBtn ])), discResult
			])
		]);

		function deviceCards(list) {
			return list.length
				? E('div', {}, list.map(deviceCard))
				: E('p', { 'class': 'cbi-value-description' },
					_('No adapters configured yet. Add one above, then Save & Apply.'));
		}
		var cards = E('div', {}, deviceCards(adapters));

		var live = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Devices')),
			cards
		]);

		if (data[1] === null)
			return E('div', {}, [ live ]);
		return m.render().then(function(mapEl) {
			return E('div', {}, [ mapEl, discovery, live ]);
		});
	}
});
