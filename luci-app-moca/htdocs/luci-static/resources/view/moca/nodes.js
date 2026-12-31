'use strict';
'require view';
'require ui';
'require rpc';
'require poll';
'require moca.phy as phy';
'require moca.common as mc';
'require moca.chart as chart';

/*
 * Coax nodes — the whole MoCA network as seen by the router's own chip over
 * L2ME (rpcd object "moca", census method).  One row per node: role, GUID,
 * MoCA version, PHY rates.  Every node can be driven through the L2ME command
 * console (Details); a node whose GUID matches a configured adapter also gets
 * a "Manage (web)" link to that adapter's HTTP control on the Adapters tab.
 */

var callCensus = rpc.declare({ object: 'moca', method: 'census', nobatch: true, expect: {} });
var callNodeReset = rpc.declare({ object: 'moca', method: 'node_reset', nobatch: true,
	params: [ 'nodemask', 'seconds' ], expect: {} });
var callNodeCmd = rpc.declare({ object: 'moca', method: 'node_cmd', nobatch: true,
	params: [ 'cmd' ], expect: {} });
var callStat = rpc.declare({ object: 'moca', method: 'stat', nobatch: true,
	params: [ 'cmds' ], expect: { resp: [] } });
var callList = rpc.declare({ object: 'moca', method: 'list', expect: { adapters: [] } });

/* reads go through "stat"; everything else needs write access */
var canWrite = L.hasViewPermission();

/* ---- per-node chip command console ---------------------------------------
 *
 * Every command is shown decoded: a decoder turns the reply words into
 * [ label, value ] rows with units.  A reply without a decoder is shown as
 * its words.
 */
function mwHex(n) { return '0x' + (n >>> 0).toString(16); }
function mocaParse(r) {
	if (!r || !r.resp) return { err: (r && r.error) || _('no response') };
	var p = String(r.resp).trim().split(/\s+/);
	return { bytes: parseInt(p[0], 10) || 0,
		 words: p.slice(1).map(function(x) { return parseInt(x, 16) >>> 0; }) };
}

/* "151,204 good, 12 bad (0.008 %)" */
function goodBad(good, bad) {
	return _('%s good, %s bad').format(mc.num(good), mc.badRate(bad, good));
}
/* "12 (0.5 %)": n as a share of total */
function share(n, total) {
	return mc.badRate(n, Math.max(total - n, 0));
}

function decNetInfo(w) {
	if (w.length < 5) return null;
	var i = phy.decNetInfo(w);
	if (!i)
		return [ [ _('GUID'), mc.mac(w[0], w[1]) ], [ _('MoCA version'), mc.mocaVersion(w[4]) ] ];
	return [
		[ _('GUID'), i.guid ],
		[ _('MoCA version'), i.version ],
		[ _('State'), i.state ],
		[ _('Data frames received'), goodBad(i.rxDataGood, i.rxDataBad) ],
		[ _('Data frames sent'), _('%s good, %s dropped').format(mc.num(i.txDataGood), mc.badRate(i.txDataDropped, i.txDataGood)) ],
		[ _('Control frames received'), goodBad(i.rxCtlGood, i.rxCtlBad) ],
		[ _('Control frames sent'), goodBad(i.txCtlGood, i.txCtlErr) ]
	];
}
function decBeacon(w) {
	if (w.length < 2) return null;
	return [ [ _('Power level'), String(w[0]) ], [ _('Backoff'), String(w[1]) ] ];
}
function decPhyNode(w) {
	if (w.length < 5 || !w[0]) return null;
	var delay = phy.s32(w[3]);
	return [
		[ _('Frequency offset'), _('%d (chip units)').format(phy.s32(w[1])) ],
		[ _('Propagation delay'), delay < 0 ? _('not measured yet') : _('%d (chip units)').format(delay) ],
		[ _('Valid transmit profiles'), _('mask 0x%x').format(w[4]) ]
	];
}
function decFmr(w) {
	var rates = mc.fmrRates(w), rows = [];
	rates.forEach(function(r, to) {
		if (r) rows.push([ _('To node %d').format(to), mc.mbps(r) ]);
	});
	return rows.length ? rows : null;
}
function decTxProf(w) {
	var t = phy.decTx(w);
	if (!t || !t.rate) return null;
	return [
		[ _('Send rate'), mc.mbit(t.rate) ],
		[ _('Send power'), _('%d dBm (turned down %d dB)').format(t.power, t.reduction) ]
	];
}
function decRxProf(w) {
	var r = phy.decRx(w);
	if (!r || !r.rate) return null;
	return [
		[ _('Receive rate'), mc.mbit(r.rate) ],
		[ _('Receive power'), mc.dbm(r.power) ],
		[ _('Signal to noise'), mc.db(r.snr) ]
	];
}
function decPhyMisc(w) { return (w.length >= 2) ? [ [ _('Beacon channel'), mc.mhz(w[1]) ] ] : null; }
/* Frame stats: 6 blocks (TX, TX err, ?, RX, RX err, RX dropped) of 9 u64 counters
 * (MAP, RR, LCF, beacon, ACF, probe, Eth, OFDMA RR, OFDMA EVM). */
function decFrames(w) {
	if (w.length < 108) return null;
	function c(k, t) { return phy.u64(w, 2 * (9 * k + t)); }
	function tot(k) { var s = 0; for (var t = 0; t < 9; t++) s += c(k, t); return s; }
	return [
		[ _('Frames sent'), mc.num(tot(0)) ],
		[ _('Send errors'), mc.badRate(tot(1), tot(0)) ],
		[ _('Frames received'), mc.num(tot(3)) ],
		[ _('Receive errors'), mc.badRate(tot(4), tot(3)) ],
		[ _('Dropped on receive'), mc.badRate(tot(5), tot(3)) ]
	];
}
function decMacData(w) {
	var rows = [];
	for (var n = 0; n < 16 && n < w.length; n++)
		if (w[n]) rows.push([ _('To node %d').format(n), _('%s packets').format(mc.num(w[n])) ]);
	return rows.length ? rows : [ [ _('Packets sent'), _('none') ] ];
}
/* Aggregation histograms: word i = frames carrying i+1 packets, TX 0..159, RX 160..319. */
function decAggr(w) {
	if (w.length < 320) return null;
	var tf = 0, tp = 0, rf = 0, rp = 0;
	for (var i = 0; i < 160; i++) { tf += w[i]; tp += (i + 1) * w[i]; rf += w[160 + i]; rp += (i + 1) * w[160 + i]; }
	function line(p, f) {
		return _('%s packets in %s frames').format(mc.num(p), mc.num(f)) +
			(f ? ', ' + _('%s per frame').format((p / f).toFixed(1)) : '');
	}
	return [ [ _('Sent'), line(tp, tf) ], [ _('Received'), line(rp, rf) ] ];
}
/* Device discovery: the node's own answer.  w1 >> 24 = nodes in the reply, then
 * per node a header word and attribute words, id in the top byte: 1 = MoCA 2.0
 * PDUs per aggregate (bits 8-15), 4 = MoCA 2.5 PDUs per aggregate. */
function decDd(w) {
	if (w.length < 8 || w[0] !== 0) return null;
	var rows = [], seen = {};
	for (var i = 3; i < 8 && i < w.length; i++) {
		var id = w[i] >>> 24, num = (w[i] >>> 8) & 0xff;
		if (seen[id]) continue;		/* an unused attribute word is all zero, which reads as id 0 again */
		seen[id] = true;
		if (id === 0) rows.push([ _('Prioritised flows, in / out'), ((w[i] >>> 8) & 0xff) + ' / ' + (w[i] & 0xff) ]);
		else if (id === 1) rows.push([ _('Packets per frame, MoCA 2.0'), String(num) ]);
		else if (id === 4) rows.push([ _('Packets per frame, MoCA 2.5'), String(num) ]);
	}
	return rows.length ? rows : null;
}
function decWord0(w) {
	return (w.length >= 1) ? [ [ _('Reply'), '%d (0x%x)'.format(w[0], w[0]) ] ] : null;
}
function decMps(w) {
	return (w.length >= 1) ? [ [ _('Pairing'), w[0] ? _('paired') : _('not paired') ] ] : null;
}
function decSoc(w) {
	var s = mc.decSoc(w);
	if (!s) return null;
	return [
		[ _('Health'), s.healthy ? _('OK') : _('FAULT, code 0x%x').format(s.fatal) ],
		[ _('Baseband temperature'), mc.degC(s.bbTemp) ],
		[ _('RF temperature'), mc.degC(s.rfTemp) ]
	];
}
function decDataStats(w) {
	if (w.length < 148) return null;
	function line(p, b) { return _('%s packets, %s bytes').format(mc.num(p), mc.num(b)); }
	return [
		[ _('Sent'), line(phy.u64(w, 0), phy.u64(w, 2)) ],
		[ _('Dropped on send'), mc.badRate(phy.u64(w, 4), phy.u64(w, 0)) ],
		[ _('Received'), line(phy.u64(w, 142), phy.u64(w, 144)) ],
		[ _('Dropped on receive'), mc.badRate(phy.u64(w, 146), phy.u64(w, 142)) ]
	];
}
function decL2me(w) {
	if (w.length < 4) return null;
	return [
		[ _('Started'), mc.num(w[0]) ],
		[ _('Completed'), mc.num(w[1]) ],
		[ _('Timed out'), share(w[2], w[0]) ],
		[ _('Failed'), share(w[3], w[0]) ]
	];
}
/* MMK = MAC management key, PMK = privacy management key, TEK = traffic encryption key */
function decSec(w) {
	if (w.length < 9) return null;
	return [
		[ _('Unencrypted'), mc.num(w[0]) ],
		[ _('Management key (MMK)'), mc.num(w[2]) ],
		[ _('Privacy management key (PMK)'), mc.num(w[3]) ],
		[ _('Traffic key (TEK)'), mc.num(w[4]) ],
		[ _('Authenticated, MMK / PMK / TEK'), mc.num(w[6]) + ' / ' + mc.num(w[7]) + ' / ' + mc.num(w[8]) ]
	];
}
function decFrag(w) {
	return [ [ _('Fragments received'), mc.num(w[0] || 0) ], [ _('Fragments sent'), mc.num(w[1] || 0) ] ];
}
/* Only the two coax CRC counters are certain; the rest is not shown. */
function decEcb(w) {
	var c = mc.decCrc(w);
	if (!c) return null;
	return [
		[ _('Receive CRC failures, aggregated frames'), mc.num(c.aggregate) ],
		[ _('Receive CRC failures, single frames'), mc.num(c.frame) ]
	];
}
function decEphy(w) {
	var e = mc.decEphy(w);
	if (!e) return null;
	return [
		[ _('In from the Ethernet side'), mc.frames(e.in) ],
		[ _('Out to the Ethernet side'), mc.frames(e.out) ],
		[ _('Lost on the way out'), mc.badRate(e.lost, e.out) ]
	];
}
function decRetx(w) {
	var rows = [];
	for (var n = 0; n < 16 && (n * 2 + 1) < w.length; n++)
		if (w[n*2] || w[n*2+1])
			rows.push([ _('Node %d').format(n),
				_('%s retransmitted, %s timed out').format(mc.num(w[n*2]), mc.num(w[n*2+1])) ]);
	return rows.length ? rows : [ [ _('Retransmissions'), _('none') ] ];
}

var MOCA_GROUPS = {
	phy: _('Link'), stats: _('Statistics'), power: _('Power'),
	manage: _('Management'), security: _('Security'), bridge: _('Switch / bridge')
};

/*
 * name = what it shows, t = the chip's name for the command (tooltip),
 * w = needs write access: it changes something, or the read-only method does
 * not know it as a safe read, alt = the request for a link without a MoCA 2.5
 * profile
 */
var MOCA_CMDS = [
	{ g: 'phy', ov: 1, name: _('Identity and frame counters'), t: 'GetNetInfo', d: decNetInfo, b: function(n) { return ['0x1010016', mwHex(n)]; } },
	{ g: 'phy', ov: 1, name: _('Link timing'), t: 'GetPhyNode', d: decPhyNode, b: function(n) { return ['0x1010022', mwHex(n)]; } },
	{ g: 'phy', ov: 1, name: _('Rates from this node'), t: 'GetFmrInfo (FMR)', d: decFmr, b: function(n) { return ['0x101001d', mwHex(1 << n), '0x2']; } },
	{ g: 'phy', ov: 1, name: _('Aggregation limits'), t: 'GetDdInfo', d: decDd, b: function(n) { return ['0x101001e', mwHex(1 << n)]; } },
	{ g: 'phy', name: _('Beacon channel'), t: 'GetPhyMisc', d: decPhyMisc, b: function() { return ['0x1010024']; } },
	{ g: 'phy', ov: 1, name: _('Send profile, first channel'), t: 'GetPhyTxProfile', d: decTxProf, b: function(n) { return ['0x1010020', mwHex(n), '0x21', '0x0']; },
	  alt: function(n) { return ['0x1010020', mwHex(n), '0x11', '0x0']; } },
	{ g: 'phy', ov: 1, name: _('Receive profile, first channel'), t: 'GetPhyRxProfile', d: decRxProf, b: function(n) { return ['0x1010021', mwHex(n), '0x21', '0x0']; },
	  alt: function(n) { return ['0x1010021', mwHex(n), '0x11', '0x0']; } },
	{ g: 'stats', ov: 1, name: _('Data packets'), t: 'GetDataStats', d: decDataStats, b: function(n) { return ['0x101000b', mwHex(n)]; } },
	{ g: 'stats', ov: 1, name: _('Management transactions'), t: 'GetL2meStats', d: decL2me, b: function() { return ['0x1010056', '0x0']; } },
	{ g: 'stats', name: _('Packets sent per node'), t: 'GetMacDataStats', d: decMacData, b: function() { return ['0x101007e', '0x0']; } },
	{ g: 'stats', name: _('Packets per frame'), t: 'GetAggrStats', d: decAggr, b: function() { return ['0x1010010', '0x0']; } },
	{ g: 'stats', name: _('Coax frames'), t: 'GetFrameStats', d: decFrames, b: function() { return ['0x1010014', '0x0']; } },
	{ g: 'stats', name: _('Retransmissions'), t: 'GetRetxStats', d: decRetx, b: function() { return ['0x1010026', '0x0']; } },
	{ g: 'stats', name: _('Fragmentation'), t: 'GetFragStats', d: decFrag, b: function() { return ['0x1010054', '0x0']; } },
	{ g: 'stats', name: _('Coax CRC failures'), t: 'GetEcbStats', d: decEcb, b: function() { return ['0x1010093', '0x0']; } },
	{ g: 'stats', name: _('Ethernet side frames'), t: 'GetEphyStats', d: decEphy, b: function() { return ['0x1010013', '0x0']; } },
	{ g: 'power', ov: 1, name: _('Beacon power'), t: 'GetBeaconPower', d: decBeacon, b: function() { return ['0x1010009']; } },
	{ g: 'power', name: _('Set beacon power'), w: 1, t: 'SetBeaconPower', danger: 1,
	  i: [ { k: 'p', l: _('Power level'), def: '10' }, { k: 'q', l: _('Backoff'), def: '0' } ],
	  b: function(n, v) { return ['0x1010008', mwHex(+v.p), mwHex(+v.q)]; } },
	{ g: 'power', name: _('Power-saving capabilities'), t: 'GetPmCaps', d: decWord0, b: function() { return ['0x1010032']; } },
	{ g: 'power', name: _('Power-saving state'), t: 'QueryPmState', d: decWord0, b: function(n) { return ['0x1010033', mwHex(n)]; } },
	{ g: 'power', name: _('Push-button pairing state'), t: 'GetMpsState', d: decMps, b: function() { return ['0x1010092']; } },
	{ g: 'power', name: _('Sleep'), w: 1, t: 'Sleep', danger: 1, i: [ { k: 'd', l: _('State (1-3)'), def: '1' } ],
	  b: function(n, v) { return ['0x1010030', mwHex(+v.d)]; } },
	{ g: 'power', name: _('Wake'), w: 1, t: 'Wake', b: function() { return ['0x1010031', '0x0']; } },
	{ g: 'manage', ov: 1, name: _('Chip health'), t: 'GetSocStatus', d: decSoc, b: function() { return ['0x1010001']; } },
	{ g: 'manage', name: _('Reset node'), w: 1, t: 'IssueMocaReset', danger: 1, special: 'reset', i: [ { k: 's', l: _('Delay (seconds)'), def: '0' } ] },
	{ g: 'manage', name: _('Hand the coordinator role over'), w: 1, t: 'RequestHandoff', danger: 1, b: function(n) { return ['0x1010019', mwHex(n), '0x0']; } },
	{ g: 'manage', name: _('Request NMS'), w: 1, t: 'RequestNms', danger: 1, b: function(n) { return ['0x101001b', mwHex(n)]; } },
	{ g: 'security', name: _('Encryption counters'), t: 'GetSecStats', d: decSec, b: function() { return ['0x1010052', '0x0']; } },
	{ g: 'security', name: _('Energy detect'), w: 1, t: 'GetEndetStatus', b: function() { return ['0x1010059']; } },
	{ g: 'bridge', name: _('Switch table'), w: 1, t: 'GetSwitchTable', b: function(n) { return ['0x1010071', mwHex(n), '0x0']; } },
	{ g: 'bridge', name: _('Switch counters'), t: 'GetSwitchStats', b: function() { return ['0x1010072', '0x0']; } },
	{ g: 'bridge', name: _('Switch settings'), w: 1, t: 'GetSwitchConfig', b: function(n) { return ['0x1010073', mwHex(n)]; } },
	{ g: 'bridge', name: _('Bridge counters'), t: 'GetBridgeStats', b: function() { return ['0x1010011', '0x0']; } },
	{ g: 'bridge', name: _('Bridge table'), w: 1, t: 'GetBridgeTable', b: function(n) { return ['0x1010012', mwHex(n), '0x0']; } },
	{ g: 'bridge', name: _('Multicast filter mode'), t: 'GetMcastFilterMode', d: decWord0, b: function() { return ['0x1010027']; } },
	{ g: 'bridge', name: _('Prioritised flows'), w: 1, t: 'ListFlows', b: function() { return ['0x1010043', '0x0', '0x0', '0x0', '0x0']; } }
];

/* the chip's own name for the command and its number, for the tooltip */
function cmdTerm(c) {
	return c.t + (c.b ? ' ' + c.b(0, { p: 0, q: 0, d: 0 })[0] : '');
}

/* A command that takes no node is about this router's own chip. */
function cmdLabel(c) {
	var label = E('span', { 'title': cmdTerm(c) }, c.name);
	return (c.special || (c.b && c.b.length >= 1)) ? label
		: [ label, E('span', { 'style': mc.DIM }, ' (' + _('this router') + ')') ];
}

/* Resolves to { err } | { text } | { rows, words, bytes }. */
function mocaRun(c, node, vals) {
	if (c.special === 'reset')
		return callNodeReset('0x' + (1 << node).toString(16), (vals && vals.s) || '0').then(function(r) {
			return (r && r.ok) ? { text: _('reset issued') } : { err: (r && r.error) || '?' };
		});
	var req = c.b(node, vals || {}).join(' ');
	return (c.w ? callNodeCmd(req) : callStat(req).then(function(r) {
		return (r && r[0]) ? { resp: r[0] } : { error: _('no answer from the chip') };
	})).then(function(r) {
		var p = mocaParse(r);
		if (p.err) return { err: p.err };
		var rows = c.d ? c.d(p.words) : (p.words.length === 1 ? decWord0(p.words) : null);
		if (!rows && c.alt)
			return mocaRun(Object.assign({}, c, { b: c.alt, alt: null }), node, vals);
		return { rows: rows, words: p.words, bytes: p.bytes };
	});
}

function wordsNode(w) {
	return E('pre', { 'style': 'white-space:pre-wrap;word-break:break-all;margin:.3em 0;font-size:90%' },
		[ mc.wordsText(w) ]);
}

/* The decoded rows, or the words of a reply that has no decoder. */
function resultNode(res) {
	if (res.err)
		return mc.bad(_('error: ') + res.err);
	if (res.text)
		return E('span', {}, [ res.text ]);
	var out = [];
	if (res.rows && res.rows.length)
		out.push(mc.kvLines(res.rows));
	else if (!res.words.length)
		out.push(E('em', {}, _('empty reply')));
	else
		out.push(E('div', { 'style': mc.DIM + ';font-size:90%' }, _('Not decoded, %d bytes:').format(res.bytes)),
			wordsNode(res.words));
	return E('div', {}, out);
}

/*
 * The coax passwords are write-only: the three commands that read them back
 * from the chip (privacy password, security info, enhanced security info)
 * are not sent from this page.  The chip looks only at the low 16 bits.
 */
var SECRET_READS = [ 0x50, 0x51, 0x5f ];

function isSecretRead(cmd) {
	var id = parseInt(String(cmd).trim().split(/\s+/)[0], 16);
	return !isNaN(id) && SECRET_READS.indexOf(id & 0xffff) >= 0;
}

/* Send a typed command (number, then hex words) and show the reply in el. */
function sendRaw(cmd, el) {
	el.innerHTML = '';
	if (isSecretRead(cmd)) {
		el.appendChild(mc.bad(
			_('Not sent: this command reads a coax password back, and passwords are write-only here.')));
		return;
	}
	el.textContent = '…';
	return callNodeCmd(cmd).then(function(r) { setResult(el, rawReplyNode(r)); });
}

/* A typed command's reply: byte count and the words, index first. */
function rawReplyNode(r) {
	var p = mocaParse(r);
	if (p.err)
		return mc.bad(_('error: ') + p.err);
	return E('div', {}, [
		E('div', { 'style': mc.DIM + ';font-size:90%' }, _('%d bytes').format(p.bytes)),
		wordsNode(p.words)
	]);
}

/* Bit loading of one channel, 0..10 bits per subcarrier. */
function bitChart(bits, title, width) {
	var used = bits.filter(function(b) { return b; }).length;

	return chart.render({
		title: _('%s: %d of 512 subcarriers used').format(title, used), label: _('bits'),
		start: 0, step: 1, x: { unit: _('(subcarrier)') },
		rows: bits.map(function(b) { return [ b, b || NaN ]; }),
		min: 0, max: 10, nolast: true, format: '%.1lf',
		series: [ { title: _('Used subcarriers'), color: '3b7dd8', line: 0, value: 1, area: true, width: 1 } ]
	}, width);
}

/* Spectrum, level in dB against MHz; a block that returned no data is a gap. */
function specChart(pts, title, width) {
	var step = 100 / 512, start = pts[0][0], rows = [];

	pts.forEach(function(p) { rows[Math.round((p[0] - start) / step)] = [ p[1] ]; });
	for (var i = 0; i < rows.length; i++)
		rows[i] = rows[i] || [ NaN ];

	return chart.render({
		title: title, label: 'dB', start: start, step: step, x: { unit: 'MHz', digits: 1 },
		rows: rows, tight: true, nolast: true, format: '%.0lf dB',
		series: [ { title: _('Level'), color: '3b7dd8', line: 0, value: 0, width: 1.2 } ]
	}, width);
}

function setResult(el, res) {
	el.innerHTML = '';
	el.appendChild(res);
}

function mocaNodeDialog(node, guid, who) {
	var content = E('div');
	var tabBar = E('ul', { 'class': 'cbi-tabmenu' });
	var panes = {}, links = {};

	function addTab(key, label) {
		var pane = E('div', { 'style': 'display:none' });
		panes[key] = pane;
		content.appendChild(pane);
		var a = E('a', { 'href': '#' }, label);
		var li = E('li', {}, a);
		links[key] = li;
		a.addEventListener('click', function(ev) {
			ev.preventDefault();
			Object.keys(panes).forEach(function(k) {
				panes[k].style.display = (k === key) ? '' : 'none';
				links[k].classList.toggle('cbi-tab', k === key);
			});
		});
		tabBar.appendChild(li);
	}

	addTab('ov', _('Overview'));
	var ovTbl = E('table', { 'class': 'table' });
	function loadOv() {
		ovTbl.innerHTML = '';
		return Promise.all(MOCA_CMDS.filter(function(c) { return c.ov; }).map(function(c) {
			var v = E('td', { 'class': 'td left' }, '…');
			ovTbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '28%' }, cmdLabel(c)), v ]));
			return mocaRun(c, node, {}).then(function(res) { setResult(v, resultNode(res)); });
		}));
	}
	var refetch = mc.button(_('Re-fetch'), 'action', loadOv);
	panes.ov.appendChild(E('div', {}, [
		E('p', { 'class': 'cbi-value-description' },
			_('This is the router\'s MoCA chip talking: its view of the link to this node, and rows ' +
			  'marked "this router" about itself. Only "Rates from this node" and "Aggregation limits" ' +
			  'are answered by the node. What an adapter says about itself is on the Adapters page. ' +
			  'Hover over a name for the chip\'s own term.')),
		refetch, ovTbl ]));

	var byg = {};
	MOCA_CMDS.forEach(function(c) {
		if (canWrite || !c.w)
			(byg[c.g] = byg[c.g] || []).push(c);
	});
	Object.keys(MOCA_GROUPS).forEach(function(g) {
		if (!byg[g])
			return;
		addTab(g, MOCA_GROUPS[g]);
		var tbl = E('table', { 'class': 'table' });
		(byg[g] || []).forEach(function(c) {
			var inputs = {}, ctrls = [];
			(c.i || []).forEach(function(inp) {
				var el = E('input', { 'type': 'text', 'class': 'cbi-input-text',
					'style': 'width:5em', 'value': inp.def || '' });
				inputs[inp.k] = el;
				ctrls.push(E('span', { 'style': 'margin-right:.6em' }, [ inp.l + ' ', el ]));
			});
			var out = E('div', { 'style': 'margin-top:.2em' });
			var btn = mc.button(c.name, c.danger ? 'negative' : 'action', function() {
				var vals = {};
				Object.keys(inputs).forEach(function(k) { vals[k] = inputs[k].value; });
				out.textContent = '…';
				return mocaRun(c, node, vals).then(function(res) { setResult(out, resultNode(res)); });
			}, { 'style': 'width:14em;max-width:100%;height:auto;white-space:normal', 'title': cmdTerm(c) });
			tbl.appendChild(E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td left', 'width': '28%', 'style': 'vertical-align:top' }, E('div', {}, btn)),
				E('td', { 'class': 'td left' }, ctrls.concat([ out ]))
			]));
		});
		panes[g].appendChild(tbl);
	});

	addTab('bits', _('Bit loading'));
	var bitsOut = E('div');
	function loadBits(dir) {
		bitsOut.innerHTML = '';
		bitsOut.appendChild(E('em', {}, _('Reading…')));
		return phy.linkBitLoading(node, dir, 5).then(function(chs) {
			bitsOut.innerHTML = '';
			var width = chart.width(bitsOut);
			var any = false;
			chs.forEach(function(bits, ch) {
				if (!bits) return;
				any = true;
				bitsOut.appendChild(bitChart(bits, _('Channel %d').format(ch), width));
			});
			if (!any)
				bitsOut.appendChild(E('em', {}, _('No profile for this link (this router, or the node is not admitted).')));
		});
	}
	var bitsRx = mc.button(_('RX from this node'), 'action', function() { return loadBits('rx'); });
	var bitsTx = mc.button(_('TX to this node'), 'action', function() { return loadBits('tx'); });
	panes.bits.appendChild(E('div', {}, [
		E('p', { 'class': 'cbi-value-description' },
			_('Bits per subcarrier on each 100 MHz channel (512 subcarriers, up to 10 bits). Gaps at 0 are ' +
			  'unused or notched subcarriers; a dip across many subcarriers points at noise or a reflection ' +
			  'at those frequencies.')),
		bitsRx, ' ', bitsTx, bitsOut ]));

	if (canWrite) {
	addTab('spec', _('Spectrum'));
	var specOut = E('div');
	var specFrom = E('input', { 'type': 'number', 'class': 'cbi-input-text', 'style': 'width:6em', 'value': '1100', 'min': '400', 'max': '1750' });
	var specTo = E('input', { 'type': 'number', 'class': 'cbi-input-text', 'style': 'width:6em', 'value': '1700', 'min': '400', 'max': '1750' });
	var specBtns = [];
	function loadSpec(src) {
		var a = parseInt(specFrom.value, 10), b = parseInt(specTo.value, 10);
		specOut.innerHTML = '';
		if (!(a >= 400 && b <= 1750 && a < b && b - a <= 1200)) {
			specOut.appendChild(E('em', {}, _('Pick a range inside 400-1750 MHz, at most 1200 MHz wide.')));
			return;
		}
		specBtns.forEach(function(x) { x.disabled = true; });
		specOut.appendChild(E('em', {}, _('Measuring, about one second per 100 MHz…')));
		return phy.spectrum(src, a, b).then(function(r) {
			specOut.innerHTML = '';
			if (r.error) { specOut.appendChild(E('em', {}, r.error)); return; }
			if (!r.points.length) { specOut.appendChild(E('em', {}, _('No data in this range.'))); return; }
			specOut.appendChild(specChart(r.points, src == null
				? _('Noise floor at this router, no node sending')
				: _('Received at this router while node %d sends a probe').format(src), chart.width(specOut)));
			if (r.missing.length)
				specOut.appendChild(E('div', { 'class': 'cbi-value-description' },
					_('No data from the blocks starting at %s MHz.').format(r.missing.join(', '))));
		}).finally(function() { specBtns.forEach(function(x) { x.disabled = false; }); });
	}
	var specNode = mc.button(_('Probe from this node'), 'action', function() { return loadSpec(node); });
	var specNoise = mc.button(_('Noise floor'), 'action', function() { return loadSpec(null); });
	specBtns = [ specNode, specNoise ];
	panes.spec.appendChild(E('div', {}, [
		E('p', { 'class': 'cbi-value-description' },
			_('What this router receives across the band, 195 kHz per point. "Probe from this node" has that node ' +
			  'send a test signal, which shows the coax response between the two; "Noise floor" measures with ' +
			  'nobody sending, which shows interference. Each 100 MHz block is a short coax-network ' +
			  'transaction. The absolute scale of the levels is not confirmed.')),
		E('span', {}, [ _('From') + ' ', specFrom, ' ' + _('to') + ' ', specTo, ' MHz ' ]),
		specNode, ' ', specNoise, specOut ]));

	addTab('raw', _('Raw command'));
	var rin = E('input', { 'type': 'text', 'class': 'cbi-input-text',
		'style': 'width:24em;max-width:100%', 'placeholder': '0x1010022 ' + mwHex(node) });
	var rout = E('div', { 'style': 'margin-top:.4em' });
	var rbtn = mc.button(_('Send'), 'action', function() {
		var v = (rin.value || '').trim();
		return v ? sendRaw(v, rout) : null;
	});
	panes.raw.appendChild(E('div', {}, [
		E('p', { 'class': 'cbi-value-description' },
			_('For experts: send a command number followed by its hex words to the chip as typed ' +
			  '(the node id is usually the first word). The reply is shown as 32-bit words, each ' +
			  'line led by the number of its first word.')),
		rin, ' ', rbtn, rout ]));
	}

	var closeBtn = E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Close'));

	var what = mc.roles(node, who || {});
	ui.showModal(_('Node %d — %s').format(node, guid || '') + (what.length ? ' (' + what.join(', ') + ')' : ''), [
		tabBar, content, E('div', { 'class': 'right' }, [ closeBtn ])
	]);

	panes.ov.style.display = '';
	links.ov.classList.add('cbi-tab');
	loadOv();
}

/* This router's own word on who coordinates: read access, no node involved. */
function readLocal() {
	return phy.run([ '0x1010015' ]).then(function(r) { return phy.decLocal(r[0]); })
		.catch(function() { return null; });
}

return view.extend({
	load: function() {
		return Promise.all([
			callCensus().catch(function() { return {}; }),
			callList().catch(function() { return []; })
		]);
	},

	render: function(data) {
		var adapters = data[1] || [];
		var byMac = {};
		adapters.forEach(function(a) { if (a.guid || a.mac) byMac[(a.guid || a.mac).toLowerCase()] = a; });

		var body = E('div');

		/* who is who, from the census and the chip's local info */
		function whoIs(c, local) {
			var self = parseInt(c && c.self, 10), nc = parseInt(c && c.nc, 10);
			return {
				self: isNaN(self) ? null : self,
				nc: isNaN(nc) ? null : nc,
				backupNc: local ? local.backupNc : null
			};
		}

		function loadCoax(quiet) {
			if (!quiet || !body.firstChild) {
				body.innerHTML = '';
				body.appendChild(mc.inset(E('em', {}, _('Reading coax node table…'))));
			}
			return Promise.all([ callCensus(), readLocal() ]).then(function(res) {
				var c = res[0];
				var nodes = (c && c.nodes) || [];
				var who = whoIs(c, res[1]);
				body.innerHTML = '';
				if (!nodes.length) {
					body.appendChild(E('p', { 'class': 'cbi-value-description' },
						(c && c.active) ? _('Not on a coax network: the MoCA port is down, or the chip is still joining.')
							: _('No local MoCA chip reported (is this the CR1000A?).')));
					return;
				}
				var tbl = E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, _('Node')),
						E('th', { 'class': 'th' }, _('Role')),
						E('th', { 'class': 'th' }, _('MoCA version')),
						E('th', { 'class': 'th' }, _('Rate to / from the node')),
						E('th', { 'class': 'th' }, _('GUID')),
						E('th', { 'class': 'th' }, _('Device')),
						E('th', { 'class': 'th' }, _('Actions'))
					])
				]);
				nodes.forEach(function(n) {
					var id = parseInt(n.node, 10);
					var cell = [];
					var adapter = n.guid ? byMac[String(n.guid).toLowerCase()] : null;

					cell.push(mc.button(_('Details'), 'action', function() { mocaNodeDialog(id, n.guid, who); }), ' ');
					if (adapter)
						cell.push(E('a', {
							'class': 'btn cbi-button cbi-button-action',
							'href': L.url('admin/network/moca/adapters'),
							'title': adapter.name + ' @ ' + adapter.host
						}, _('Adapter page')));

					/* device behind the node: adapter name, else DHCP host/ip */
					var devName = adapter ? adapter.name
						: (n.host || (id === who.self ? _('this router') : ''));
					var devCell = [ E('span', {}, [ devName || '–' ]) ];
					if (n.ip) devCell.push(E('span', { 'style': mc.DIM }, [ ' (' + n.ip + ')' ]));

					/* the driver's own word (self / nc / peer) when the ids are not known */
					var role = mc.roles(id, who);
					if (!role.length && n.role === 'nc')
						role.push(_('coordinator'));
					if (!role.length && n.role === 'self')
						role.push(_('this router'));

					tbl.appendChild(E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td' }, String(id)),
						E('td', { 'class': 'td' }, role.length ? role.join(', ') : _('node')),
						E('td', { 'class': 'td' }, [ n.moca ]),
						E('td', { 'class': 'td' }, id === who.self ? '–'
							: mc.num(n.tx || 0) + ' / ' + mc.mbps(n.rx || 0)),
						E('td', { 'class': 'td', 'style': 'font-family:monospace' }, [ n.guid ]),
						E('td', { 'class': 'td' }, devCell),
						E('td', { 'class': 'td' }, E('div', {}, cell))
					]));
				});
				body.appendChild(mc.phoneTable(tbl));
			}).catch(function(e) {
				body.innerHTML = '';
				body.appendChild(E('p', { 'class': 'alert-message warning' },
					_('Census failed: ') + (e.message || e)));
			});
		}

		var refreshBtn = mc.button(_('Refresh'), 'action', function() { return loadCoax(); });

		var cmdIn = E('input', { 'type': 'text', 'class': 'cbi-input-text',
			'style': 'width:24em;max-width:100%', 'placeholder': '0x1010022 0x00000001' });
		var cmdOut = E('div', { 'style': 'margin-top:.4em' });
		var cmdBtn = mc.button(_('Send'), 'action', function() {
			var v = (cmdIn.value || '').trim();
			return v ? sendRaw(v, cmdOut) : null;
		});

		/* ---- full per-node rate matrix (one rate report per node) ---- */
		var matrixBody = E('div');
		function loadMatrix() {
			matrixBody.innerHTML = '';
			matrixBody.appendChild(mc.inset(E('em', {}, _('Building rate matrix…'))));
			return Promise.all([ callCensus(), readLocal() ]).then(function(res) {
				var c = res[0], who = whoIs(c, res[1]);
				var ns = (c && c.nodes || []).map(function(n) { return parseInt(n.node, 10); });
				return phy.run(ns.map(function(n) {
					return '0x101001d 0x' + (1 << n).toString(16) + ' 0x2';
				})).then(function(w) {
					var rows = ns.map(function(n, i) {
						return { node: n, rates: w[i] ? mc.fmrRates(w[i]) : [] };
					});
					function name(n) { return _('node %s').format(mc.nodeTitle(n, who)); }
					var hdr = [ E('th', { 'class': 'th' }, _('From \\ to')) ];
					ns.forEach(function(n) { hdr.push(E('th', { 'class': 'th' }, name(n))); });
					var tbl = E('table', { 'class': 'table' }, [ E('tr', { 'class': 'tr table-titles' }, hdr) ]);
					rows.forEach(function(row) {
						var cells = [ E('td', { 'class': 'td', 'style': 'font-weight:bold' }, name(row.node)) ];
						ns.forEach(function(to) {
							cells.push(E('td', { 'class': 'td' },
								(row.node === to) ? '—' : mc.num(row.rates[to] || 0)));
						});
						tbl.appendChild(E('tr', { 'class': 'tr' }, cells));
					});
					matrixBody.innerHTML = '';
					matrixBody.appendChild(mc.phoneTable(tbl));
				});
			}).catch(function(e) {
				matrixBody.innerHTML = '';
				matrixBody.appendChild(E('p', { 'class': 'alert-message warning' },
					_('Matrix failed: ') + (e.message || e)));
			});
		}
		var matrixBtn = mc.button(_('Show rate matrix'), 'action', loadMatrix);

		loadCoax();
		poll.add(function() { return loadCoax(true); }, 8);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('Coax nodes')),
			E('div', { 'class': 'cbi-section' }, [
				E('p', { 'class': 'cbi-value-description' },
					_('Every node on the coax as the router\'s own MoCA chip sees it, by GUID (the node\'s ' +
					  'coax MAC address). The rate is what this router sends to the node and receives ' +
					  'from it. Details opens the router\'s view of that link, decoded; a node that is in ' +
					  'the adapter inventory links to its own page.')),
				mc.inset(refreshBtn), body,
				E('h3', {}, _('Rate between every pair of nodes (Mbit/s)')),
				E('p', { 'class': 'cbi-value-description' },
					_('Row = sending node, column = receiving node, as each node reports it.')),
				mc.inset(matrixBtn), matrixBody,
				!canWrite ? '' : E('details', { 'style': 'margin-top:1em;padding:.5em var(--section-inset, 0)' }, [
					E('summary', { 'style': 'cursor:pointer' }, _('Raw chip command (expert)')),
					E('p', { 'class': 'cbi-value-description' },
						_('Send a command number followed by its hex words to the router\'s MoCA chip as typed, ' +
						  'for example 0x1010022 0x1 (link timing of node 1) or 0x1010009 (beacon power). The ' +
						  'reply is shown as 32-bit words. The Details dialog shows the same commands decoded.')),
					cmdIn, ' ', cmdBtn, cmdOut
				])
			])
		]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
