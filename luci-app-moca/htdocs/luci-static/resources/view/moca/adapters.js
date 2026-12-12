'use strict';
'require view';
'require form';
'require ui';
'require uci';
'require rpc';

/*
 * Adapters — manage standalone MoCA adapters (Frontier FC252/FCA251, Verizon
 * ASK-MAE340, GoCoax ...) over each adapter's HTTP /ms parameter API.  The rpcd
 * object "moca" proxies the requests using credentials in /etc/config/moca_other;
 * passwords stay on the router.  See docs/MOCA-OTHER-API.md.
 */

var callList = rpc.declare({ object: 'moca', method: 'list', expect: { adapters: [] } });
var callRequest = rpc.declare({ object: 'moca', method: 'request',
	params: [ 'id', 'path', 'body' ], expect: {} });
var callGet = rpc.declare({ object: 'moca', method: 'get',
	params: [ 'id', 'path', 'body' ], expect: {} });
var callMget = rpc.declare({ object: 'moca', method: 'mget',
	params: [ 'id', 'reqs' ], expect: {} });
var callScan = rpc.declare({ object: 'moca', method: 'scan', params: [ 'deep' ], expect: {} });
var callScanStatus = rpc.declare({ object: 'moca', method: 'scan_status', expect: {} });
var callReaddress = rpc.declare({ object: 'moca', method: 'readdress',
	params: [ 'ip', 'mac', 'newip', 'netmask', 'gateway', 'dhcp' ], expect: {} });
var callAdopt = rpc.declare({ object: 'moca', method: 'adopt',
	params: [ 'mac', 'ip', 'name', 'vendor', 'username', 'password', 'reserve' ], expect: {} });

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
function readCfg(id, bank, pid) {
	return ms(id, bank + '/' + pid + '/GET').then(function(r) {
		return (r.data && r.data.length) ? parseInt(r.data[0], 16) : null;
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

/* IPv4 <-> single 32-bit word */
function ip2word(s) {
	var p = String(s).split('.');
	if (p.length !== 4) return null;
	var v = 0;
	for (var i = 0; i < 4; i++) { var b = parseInt(p[i], 10); if (isNaN(b) || b < 0 || b > 255) return null; v = (v * 256) + b; }
	return v >>> 0;
}
function word2ip(v) { return (v>>>24 & 0xff)+'.'+(v>>16 & 0xff)+'.'+(v>>8 & 0xff)+'.'+(v & 0xff); }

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
function words2str(arr) {
	var s = '';
	(arr || []).forEach(function(hx) {
		var v = parseInt(hx, 16) >>> 0;
		for (var sh = 24; sh >= 0; sh -= 8) {
			var c = (v >> sh) & 0xff;
			if (c === 0xff || c === 0) continue;
			s += String.fromCharCode(c);
		}
	});
	return s;
}
function hex2mac(hi, lo) {
	function b(v, s) { return ('0' + ((v >> s) & 0xff).toString(16)).slice(-2); }
	return [ b(hi,24), b(hi,16), b(hi,8), b(hi,0), b(lo,24), b(lo,16) ].join(':');
}
function mocaVerStr(v) { return ((v >> 4) & 0xf) + '.' + (v & 0xf); }

/* ---- live device panel ---- */
function statusRow(label, value) {
	return E('tr', { 'class': 'tr' }, [
		E('td', { 'class': 'td left', 'width': '33%' }, label),
		E('td', { 'class': 'td left' }, value)
	]);
}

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
function maskNodes(mask) {
	var ids = [];
	for (var n = 0; n < 16; n++) if (mask & (1 << n)) ids.push(n);
	return ids;
}
function errBox(target, msg) {
	target.innerHTML = '';
	target.appendChild(E('p', { 'class': 'alert-message warning' }, msg));
}

/* Status: what the adapter says about itself.  Bank 0 status requests are the
 * adapter's own SoC commands: 0x15 local info, 0x1 SoC status, 0x13 Ethernet
 * side counters, 0x93 bridge counters, 0x24 beacon channel. */
function renderStatus(id, target) {
	target.innerHTML = '';
	target.appendChild(E('em', {}, _('Querying adapter…')));
	mget(id, [ '0/0x15', '0/0x1', '0/0x13|0', '0/0x93|0', '0/0x24',
	           '1/0x303/GET', '1/0x20b/GET', '0/0x1003/GET' ]).then(function(r) {
		var li = r[0], soc = r[1], eph = r[2], ecb = r[3], misc = r[4];
		if (li.error && r[5].error)
			return errBox(target, _('The adapter did not answer: ') + (li.error || r[5].error));
		var chip = (r[5].data && r[5].data.length) ? W(r[5].data, 0) : null;
		var rows = [];
		rows.push([ _('Chip'), chip == null ? '–' : (CHIPS[chip - 0x15] || ('chip 0x' + chip.toString(16))) ]);
		if (li.data && li.data.length > 22) {
			var d = li.data, self = W(d, 0), nc = W(d, 1), mask = W(d, 12), ver = W(d, 11);
			rows.push([ _('Firmware'), wordsAscii(d, 21) || '–' ]);
			rows.push([ _('Node ID'), self + (self === nc ? ' (' + _('network coordinator') + ')' : '') ]);
			rows.push([ _('Network coordinator'), _('node %d').format(nc) + ', ' +
				_('next node %d, backup node %d').format(W(d, 2), W(d, 3)) ]);
			rows.push([ _('MoCA version'), mocaVerStr(ver) ]);
			rows.push([ _('Link'), W(d, 5) ? _('up') : _('down') ]);
			rows.push([ _('Nodes on the coax'), maskNodes(mask).join(', ') +
				' (' + _('mask') + ' 0x' + mask.toString(16) + ')' ]);
		} else {
			rows.push([ _('Coax state'), li.error || _('not reported') ]);
		}
		if (r[6].data && r[6].data.length) rows.push([ _('Management IP'), word2ip(W(r[6].data, 0)) ]);
		if (misc.data && misc.data.length > 1) rows.push([ _('Beacon channel'), W(misc.data, 1) + ' MHz' ]);
		else if (r[7].data && r[7].data.length) rows.push([ _('Last operating freq'), W(r[7].data, 0) + ' MHz' ]);
		if (soc.data && soc.data.length > 5)
			rows.push([ _('SoC health'), (W(soc.data, 0) === 1 ? _('ok') : _('FAULT, code 0x%x').format(W(soc.data, 1))) +
				', ' + _('baseband %d °C, RF %d °C').format(W(soc.data, 4), W(soc.data, 5)) ]);
		if (eph.data && eph.data.length > 11)
			rows.push([ _('Ethernet port'), _('%d frames in, %d out, %d lost').format(
				W(eph.data, 3) * 4294967296 + W(eph.data, 2), W(eph.data, 9) * 4294967296 + W(eph.data, 8),
				W(eph.data, 11) * 4294967296 + W(eph.data, 10)) ]);
		if (ecb.data && ecb.data.length > 16)
			rows.push([ _('Coax receive CRC errors'), String(W(ecb.data, 15) + W(ecb.data, 16)) ]);
		target.innerHTML = '';
		target.appendChild(E('table', { 'class': 'table' },
			rows.map(function(x) { return statusRow(x[0], x[1]); })));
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
		out.guid = hex2mac(W(info, 0), W(info, 1));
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
	target.appendChild(E('em', {}, _('Reading the node table from the adapter…')));
	mget(id, [ '0/0x15' ]).then(function(r) {
		var d = r[0].data;
		if (r[0].error || !d || d.length < 13)
			return errBox(target, _('The adapter did not report its coax state: ') + (r[0].error || _('short answer')));
		var self = W(d, 0), nc = W(d, 1), ids = maskNodes(W(d, 12)).filter(function(n) { return n !== self; });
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
					E('th', { 'class': 'th' }, _('MoCA')), E('th', { 'class': 'th' }, _('RX / TX Mbit/s')),
					E('th', { 'class': 'th' }, _('RX power')), E('th', { 'class': 'th' }, _('SNR')),
					E('th', { 'class': 'th' }, _('TX power')), E('th', { 'class': 'th' }, _('RX frames good / bad'))
				])
			]);
			rows.forEach(function(x) {
				tbl.appendChild(E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td' }, x.node + (x.node === nc ? ' (NC)' : '')),
					E('td', { 'class': 'td' }, x.err ? x.err : x.guid),
					E('td', { 'class': 'td' }, x.ver ? mocaVerStr(x.ver) : '–'),
					E('td', { 'class': 'td' }, (x.rx || x.tx)
						? Math.round(x.rx / 1e6) + ' / ' + Math.round(x.tx / 1e6) : '–'),
					E('td', { 'class': 'td' }, span(x.pw, 'dBm')),
					E('td', { 'class': 'td' }, span(x.snr, 'dB')),
					E('td', { 'class': 'td' }, x.txp == null ? '–' : x.txp + ' dBm'),
					E('td', { 'class': 'td' }, x.bad == null ? '–' : x.good + ' / ' + x.bad)
				]));
			});
			target.innerHTML = '';
			target.appendChild(E('p', { 'class': 'cbi-value-description' },
				_('The coax as this adapter (node %d) sees it: RX is what it receives from the node, TX what it sends to it.').format(self)));
			target.appendChild(tbl);
		});
	}).catch(function(e) {
		errBox(target, _('Network read failed: ') + (e.message || e));
	});
}

function readCfgRaw(id, bank, pid) {
	return ms(id, bank + '/' + pid + '/GET').then(function(r) { return r.data || []; });
}

var CFG_GROUPS = [
	{ title: _('MoCA / PHY'), params: [
		{ pid: '0x1003', bank: '0', label: _('Last operating freq (MHz)'), type: 'int', min: 0, max: 1600 },
		{ pid: '0x1009', bank: '0', label: _('Band mask (hex)'), type: 'hex' },
		{ pid: '0x100e', bank: '0', label: _('Beacon power'), type: 'int', min: 0, max: 60 },
		{ pid: '0x10a8', bank: '0', label: _('TX power'), type: 'int', min: 0, max: 60 },
		{ pid: '0x1002', bank: '0', label: _('Preferred NC (0/1)'), type: 'int', min: 0, max: 1 },
		{ pid: '0x1001', bank: '0', label: _('Network search (0/1)'), type: 'int', min: 0, max: 1 }
	] },
	{ title: _('Privacy'), params: [
		{ pid: '0x1059', bank: '0', label: _('Security mode (hex)'), type: 'hex' },
		{ pid: '0x1049', bank: '0', label: _('MoCA password'), type: 'ascii', words: 5, secret: true },
		{ pid: '0x130D', bank: '0', label: _('Enhanced privacy mode (0-7)'), type: 'int', min: 0, max: 7 },
		{ pid: '0x1400', bank: '0', label: _('Enhanced privacy password'), type: 'ascii', words: 16, secret: true }
	] },
	{ title: _('Device / network'), params: [
		{ pid: '0x212', bank: '1', label: _('Adapter name (index)'), type: 'int', min: 0, max: 255 },
		{ pid: '0x20b', bank: '1', label: _('IP address'), type: 'ip' },
		{ pid: '0x210', bank: '1', label: _('Netmask'), type: 'ip' },
		{ pid: '0x211', bank: '1', label: _('Gateway'), type: 'ip' },
		{ pid: '0x217', bank: '1', label: _('DHCP (0/1)'), type: 'int', min: 0, max: 1 }
	] }
];

function renderConfig(id, target) {
	target.innerHTML = '';

	CFG_GROUPS.forEach(function(grp) {
		target.appendChild(E('h4', {}, grp.title));
		var tbl = E('table', { 'class': 'table' });
		target.appendChild(tbl);

		grp.params.forEach(function(p) {
			var input = E('input', { 'type': 'text', 'class': 'cbi-input-text',
				'style': p.type === 'ascii' ? 'width:16em' : 'width:9em' });
			var btn = E('button', { 'class': 'cbi-button cbi-button-save' }, _('Set'));
			var st = E('span', { 'style': 'margin-left:.5em' });

			if (p.secret) {
				input.type = 'password';
				input.placeholder = _('not shown; type to change');
			}
			else readCfgRaw(id, p.bank, p.pid).then(function(d) {
				if (!d.length) return;
				var v = parseInt(d[0], 16) >>> 0;
				if (p.type === 'hex') input.value = '0x' + v.toString(16);
				else if (p.type === 'ip') input.value = word2ip(v);
				else if (p.type === 'ascii') input.value = words2str(d);
				else input.value = String(v);
			});

			btn.addEventListener('click', function() {
				var raw = (input.value || '').trim(), w;
				st.style.color = '';
				if (p.type === 'ip') {
					var ipw = ip2word(raw);
					if (ipw == null) { st.textContent = _('invalid'); st.style.color = '#c00'; return; }
					w = writeCfg(id, p.bank, p.pid, '0x' + ipw.toString(16));
				} else if (p.type === 'ascii') {
					w = writeCfgWords(id, p.bank, p.pid, str2words(raw, p.words || 5));
				} else if (p.type === 'hex') {
					w = writeCfg(id, p.bank, p.pid, raw);
				} else {
					var val = parseInt(raw, 10);
					if (isNaN(val) || (p.min != null && val < p.min) || (p.max != null && val > p.max)) {
						st.textContent = _('invalid'); st.style.color = '#c00'; return;
					}
					w = writeCfg(id, p.bank, p.pid, val);
				}
				st.textContent = _('saving…');
				w.then(function(r) {
					var ok = !r.error;
					st.textContent = ok ? _('saved') : r.error;
					st.style.color = ok ? '#080' : '#c00';
				});
			});

			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '40%' }, p.label),
				E('td', { 'class': 'td left' }, [ input, ' ', btn, st ])
			]));
		});
	});
}

function renderActions(id, target) {
	target.innerHTML = '';
	function actBtn(label, path, cls, confirmMsg) {
		var b = E('button', { 'class': 'cbi-button ' + cls, 'style': 'margin-right:.5em' }, label);
		b.addEventListener('click', function() {
			if (!confirm(confirmMsg)) return;
			action(id, path).then(function(r) {
				ui.addNotification(null, E('p', {},
					!r.error ? _('Command accepted by the adapter.') : r.error));
			});
		});
		return b;
	}
	target.appendChild(actBtn(_('Reboot adapter'), '1/0xb00', 'cbi-button-reset',
		_('Reboot this MoCA adapter? The coax link will drop briefly.')));
	target.appendChild(actBtn(_('Factory restore'), '1/0xb01', 'cbi-button-negative',
		_('Factory-restore this adapter? All its settings (incl. IP) reset to defaults.')));
}

function deviceCard(a) {
	var body = E('div');
	var tabs = E('div', { 'class': 'cbi-tabmenu' });
	var panes = { status: E('div'), network: E('div'), config: E('div'), actions: E('div') };
	var renderers = { status: renderStatus, network: renderNetwork, config: renderConfig, actions: renderActions };

	function show(which) {
		Object.keys(panes).forEach(function(k) { panes[k].style.display = (k === which) ? '' : 'none'; });
		renderers[which](a.id, panes[which]);
	}
	[ ['status', _('Status')], ['network', _('Network')],
	  ['config', _('Config')], ['actions', _('Actions')] ].forEach(function(t) {
		var link = E('a', { 'href': '#' }, t[1]);
		link.addEventListener('click', function(ev) { ev.preventDefault(); show(t[0]); });
		tabs.appendChild(E('span', { 'style': 'margin-right:1em' }, link));
	});
	body.appendChild(tabs);
	Object.keys(panes).forEach(function(k) { body.appendChild(panes[k]); });
	var card = E('div', { 'class': 'cbi-section' }, [
		E('h3', {}, a.name + ' — ' + a.host + (a.enabled ? '' : ' (' + _('disabled') + ')')),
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
			_('Standalone MoCA adapters the router manages over each adapter\'s HTTP /ms ' +
			  'API. Credentials stay on the router.'));
		var s = m.section(form.GridSection, 'adapter', _('Adapters'));
		s.addremove = true;
		s.anonymous = false;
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
		o = s.option(form.Value, 'mac', _('MoCA GUID / MAC'));
		o.placeholder = 'aa:bb:cc:dd:ee:ff';
		o.modalonly = true;
		o = s.option(form.Flag, 'enabled', _('Enabled'));
		o.default = '1';

		/* discovery */
		var discResult = E('div');
		var discBtn = E('button', { 'class': 'cbi-button cbi-button-action' }, _('Scan the coax network'));
		var deepBtn = E('button', { 'class': 'cbi-button' }, _('Deep scan'));
		function chipName(v) {
			var n = parseInt(v, 16);
			return (!isNaN(n) && CHIPS[n - 0x15]) ? CHIPS[n - 0x15] : (v ? ('chip ' + v) : '–');
		}
		function waitFor(status) {
			return status().then(function(r) {
				if (r.state != 'running')
					return r;
				return new Promise(function(done) { window.setTimeout(done, 2000); })
					.then(function() { return waitFor(status); });
			});
		}
		function move(a) {
			var newip = window.prompt(_('New management address for %s (%s). Empty = DHCP. ' +
				'It reboots to take the address.').format(a.ip, a.mac));
			if (newip === null)
				return;
			var mask = newip ? window.prompt(_('Netmask'), '255.255.255.0') : '';
			if (mask === null)
				return;
			callReaddress(a.ip, a.mac, newip, mask, '', newip ? '0' : '1').then(function(r) {
				ui.addNotification(null, E('p', {}, r.error ? r.error :
					_('%s is rebooting. Scan again to confirm its new address.').format(a.mac)));
			});
		}
		function showScan(r) {
			var found = r.found || [], shared = r.shared || [], missing = r.missing || [];
			discResult.innerHTML = '';
			if (found.length) {
				var tbl = E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, _('IP')), E('th', { 'class': 'th' }, _('MAC')),
						E('th', { 'class': 'th' }, _('Chip')), E('th', { 'class': 'th' }, _('Vendor')),
						E('th', { 'class': 'th' }, _('Via')), E('th', { 'class': 'th' }, '')
					])
				]);
				found.forEach(function(a) {
					var vendor = a.vendor || 'generic';
					var vlabel = (VENDORS[vendor] || {}).label || vendor;
					var adopt = E('button', { 'class': 'cbi-button cbi-button-add' }, _('Adopt'));
					var mv = E('button', { 'class': 'cbi-button' }, _('Change address'));
					adopt.addEventListener('click', function() {
						adopt.disabled = true;
						/* carry the discovered vendor + username through; the password
						 * comes from the vendor default (blank here). */
						callAdopt(a.mac || '', a.ip, vlabel + ' (' + a.ip + ')',
							vendor, a.cred || 'admin', '', '1').then(function() {
							ui.addNotification(null, E('p', {},
								_('Adopted %s as %s — reloading.').format(a.ip, vlabel)));
							window.setTimeout(function() { location.reload(); }, 800);
						});
					});
					mv.addEventListener('click', function() { move(a); });
					/* answered on the coax but took none of the known logins */
					var withPw = E('button', { 'class': 'cbi-button' }, _('Adopt with its password'));
					withPw.addEventListener('click', function() {
						var pw = window.prompt(_('Web password of the adapter at %s (user admin). Many units print it on the label.').format(a.ip));
						if (!pw) return;
						callAdopt(a.mac || '', a.ip, 'MoCA ' + (a.mac || a.ip), 'generic', 'admin', pw, '1').then(function() {
							window.setTimeout(function() { location.reload(); }, 800);
						});
					});
					tbl.appendChild(E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td' }, a.ip + (shared.indexOf(a.ip) >= 0 ? ' ' + _('(shared)') : '')),
						E('td', { 'class': 'td' }, a.mac || '–'),
						E('td', { 'class': 'td' }, a.chip ? chipName(a.chip) : '–'),
						E('td', { 'class': 'td' }, a.chip ? vlabel : _('login not known')),
						E('td', { 'class': 'td' }, a.via),
						E('td', { 'class': 'td' }, a.chip ? [ adopt, ' ', mv ] : withPw)
					]));
				});
				discResult.appendChild(tbl);
			}
			else {
				discResult.appendChild(E('p', { 'class': 'cbi-value-description' }, _('No adapters answered.')));
			}
			if (missing.length) {
				discResult.appendChild(E('p', {}, _('On the coax, no address found: %s').format(missing.join(', '))));
			}
		}
		function scan(deep) {
			discBtn.disabled = deepBtn.disabled = true;
			discResult.innerHTML = '';
			discResult.appendChild(E('em', {}, _('Scanning…')));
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
		discBtn.addEventListener('click', function() { scan('0'); });
		deepBtn.addEventListener('click', function() { scan('1'); });

		var discovery = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Discover adapters')),
			E('div', { 'class': 'cbi-section' }, [
				E('p', { 'class': 'cbi-value-description' },
					_('Starts from the nodes on the coax and looks for each one by MAC, on any ' +
					  'subnet, even when several share an address. Adopt adds one to the ' +
					  'inventory with a DHCP reservation.')),
				discBtn, ' ', deepBtn, ' ', discResult
			])
		]);

		var live = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Devices')),
			(adapters.length
				? E('div', {}, adapters.map(deviceCard))
				: E('p', { 'class': 'cbi-value-description' },
					_('No adapters configured yet. Add one above, then Save & Apply.')))
		]);

		if (data[1] === null)
			return E('div', {}, [ live ]);
		return m.render().then(function(mapEl) {
			return E('div', {}, [ mapEl, discovery, live ]);
		});
	}
});
