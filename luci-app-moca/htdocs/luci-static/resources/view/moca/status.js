'use strict';
'require view';
'require fs';
'require poll';
'require moca.phy as phy';
'require moca.common as mc';

/* CR1000A MXL3711 MoCA PHY sysfs directory. */
var BASE = '/sys/devices/platform/soc@0/90000.mdio/mdio_bus/90000.mdio-1/90000.mdio-1:0f';

/* The driver attributes the overview is built from. */
var ATTRS = [
	'moca_link_status', 'moca_link_uptime', 'moca_link_lost', 'moca_phy_rate',
	'moca_network_state', 'moca_version', 'moca_node_id', 'moca_nc_node_id',
	'moca_active_nodes', 'moca_lof', 'moca_guid', 'moca_fw_version',
	'moca_chip_type', 'moca_security_enabled', 'moca_soc_health',
	'moca_frame_drops', 'moca_link_resets', 'moca_admission_status'
];

var LINK = { 'up': _('Up'), 'down': _('Down'), 'scanning': _('Scanning for a network') };
var NET = { 'network': _('In a network'), 'searching': _('Searching'), 'idle': _('Idle') };
/* the driver names the chip generation by its code name */
var CHIP = { 'leucadia': _('MxL3710 / MxL3711 (Leucadia)'), 'cardiff': _('Older MaxLinear chip (Cardiff)') };

/* A channel below this SNR (dB) is marked: bit loading falls off quickly there. */
var LOW_SNR = 20;

function rd(name) {
	return fs.read(BASE + '/' + name)
		.then(function(v) { return (v || '').trim(); })
		.catch(function() { return '–'; });
}

function readAll() {
	return Promise.all(ATTRS.map(rd))
		.then(function(vals) {
			var o = {};
			ATTRS.forEach(function(k, i) { o[k] = vals[i]; });
			return o;
		});
}

function readQuality() {
	return phy.linkQuality().catch(function() { return null; });
}

function sum(chs, dir) {
	return chs.reduce(function(a, c) { return a + ((c[dir] && c[dir].rate) || 0); }, 0);
}

/* "min … max" over the channels that report the field. */
function span(chs, dir, key, unit) {
	var v = chs.map(function(c) { return c[dir] ? c[dir][key] : null; })
		.filter(function(x) { return x != null; });
	if (!v.length) return '–';
	var lo = Math.min.apply(null, v), hi = Math.max.apply(null, v);
	return (lo === hi ? String(lo) : lo + ' … ' + hi) + ' ' + unit;
}

function lowSnr(chs) {
	return chs.some(function(c) { return c.rx && c.rx.snr < LOW_SNR; });
}

function cell(v, warn) {
	return E('td', { 'class': 'td', 'style': warn ? 'color:#c00;font-weight:bold' : '' }, mc.text(v));
}

function channelTable(n) {
	var rows = [ E('tr', { 'class': 'tr table-titles' }, [
		E('th', { 'class': 'th' }, _('Channel')),
		E('th', { 'class': 'th' }, _('Receive rate')),
		E('th', { 'class': 'th' }, _('Receive power')),
		E('th', { 'class': 'th' }, _('Signal to noise')),
		E('th', { 'class': 'th' }, _('Send rate')),
		E('th', { 'class': 'th' }, _('Send power'))
	]) ];
	n.ch.forEach(function(c, i) {
		rows.push(E('tr', { 'class': 'tr' }, [
			cell(c.mhz ? mc.mhz(c.mhz) : _('channel %d').format(i)),
			cell(c.rx ? mc.mbit(c.rx.rate) : '–'),
			cell(c.rx ? mc.dbm(c.rx.power) : '–'),
			cell(c.rx ? mc.db(c.rx.snr) : '–', c.rx && c.rx.snr < LOW_SNR),
			cell(c.tx ? mc.mbit(c.tx.rate) : '–'),
			cell(c.tx ? _('%d dBm (turned down %d dB)').format(c.tx.power, c.tx.reduction) : '–')
		]));
	});
	return mc.phoneTable(E('table', { 'class': 'table' }, rows));
}

function known(v) { return v != null && v !== '' && v !== '–'; }

/* [ label, value, chip term for the tooltip ] */
function overviewRows(d, q) {
	var self = known(d.moca_node_id) ? parseInt(d.moca_node_id, 10) : null;
	var nc = known(d.moca_nc_node_id) ? parseInt(d.moca_nc_node_id, 10) : null;
	var up = (d.moca_link_status === 'up');
	var who = { self: self, nc: nc, backupNc: (q && q.local) ? q.local.backupNc : null };
	var rows = [];

	function count(k) { return known(d[k]) ? mc.num(d[k]) : '–'; }

	rows.push([ _('Coax link'), LINK[d.moca_link_status] || d.moca_link_status ]);
	rows.push([ _('Link up for'), (up && known(d.moca_link_uptime)) ? mc.duration(d.moca_link_uptime) : '–' ]);
	rows.push([ _('Link drops since boot'), count('moca_link_lost') ]);
	rows.push([ _('Network state'), NET[d.moca_network_state] || d.moca_network_state ]);
	rows.push([ _('MoCA version'), d.moca_version ]);

	if (up && self != null) {
		rows.push([ _('This router'), _('node %d').format(self) +
			(self === nc ? ' (' + _('coordinator') + ')'
				: (self === who.backupNc ? ' (' + _('backup coordinator') + ')' : '')),
			_('Node ID') ]);
		rows.push([ _('Network coordinator'),
			mc.nodeRef(nc) + (nc === self ? ' (' + _('this router') + ')' : ''),
			_('NC: the node that schedules the coax') ]);
		if (q && q.local) {
			rows.push([ _('Backup coordinator'), mc.nodeRef(q.local.backupNc), _('Backup NC') ]);
			rows.push([ _('Next coordinator'), mc.nodeRef(q.local.nextNc), _('Next NC') ]);
		}
		if (known(d.moca_active_nodes))
			rows.push([ _('Nodes on the coax'), mc.nodeList(Number(d.moca_active_nodes)),
				_('Active node mask %s').format(d.moca_active_nodes) ]);
		/* the driver's headline rate: this router to the coordinator, or to the
		 * first other node when this router is the coordinator */
		rows.push([ nc === self ? _('Send rate to the first node') : _('Send rate to the coordinator'),
			known(d.moca_phy_rate) ? mc.mbps(d.moca_phy_rate) : '–', _('PHY rate') ]);
		var beacon = (known(d.moca_lof) && d.moca_lof != '0') ? d.moca_lof
			: ((q && q.chans.beacon) ? q.chans.beacon : null);
		rows.push([ _('Beacon channel'), mc.mhz(beacon), _('Last operating frequency (LOF)') ]);
		if (q && q.chans.first && q.chans.count)
			rows.push([ _('Data channels'),
				_('%d channels of 100 MHz, the first at %d MHz').format(q.chans.count, q.chans.first) ]);
	}

	rows.push([ _('Privacy (encryption)'),
		!known(d.moca_security_enabled) ? '–' : (d.moca_security_enabled == '1' ? _('On') : _('Off')) ]);

	var lost = known(d.moca_frame_drops) ? Number(d.moca_frame_drops) : null;
	var lostText = (lost == null) ? '–' : mc.num(lost);
	if (lost != null && q && q.ephy) {
		var p = mc.pct(lost, lost + q.ephy.out);
		if (p)
			lostText += ' (' + _('%s of the frames received').format(p) + ')';
	}
	rows.push([ _('Frames lost on receive (CRC)'), lostText ]);
	rows.push([ _('Link resets'), count('moca_link_resets') ]);
	rows.push([ _('Last admission status'),
		known(d.moca_admission_status) ? _('code %s').format(d.moca_admission_status) : '–',
		_('The chip\'s admission status number; its values are not documented') ]);

	rows.push([ _('GUID (coax MAC address)'), d.moca_guid ]);
	rows.push([ _('Chip'), CHIP[d.moca_chip_type] || d.moca_chip_type, d.moca_chip_type ]);
	rows.push([ _('Chip firmware'), d.moca_fw_version ]);
	rows.push([ _('Chip health'), d.moca_soc_health === 'ok' ? _('OK')
		: d.moca_soc_health === 'off' ? _('Off: the MoCA port is down, so the router is not on the coax')
		: String(d.moca_soc_health || '–').replace(/^fault \((\d+) fails\)$/, function(m, n) {
			return _('Fault (%d failed checks)').format(n);
		}), _('SoC health') ]);

	return rows;
}

/* What the page was built from, unformatted. */
function rawText(d, q) {
	var out = ATTRS.map(function(k) { return k + ' = ' + d[k]; });
	if (q && q.raw)
		[ [ 'GetLocalInfo 0x1010015', q.raw.local ], [ 'GetPhyMisc 0x1010024', q.raw.misc ],
		  [ 'GetM25PhyMisc 0x101007f', q.raw.m25 ], [ 'GetEphyStats 0x1010013', q.raw.ephy ] ].forEach(function(r) {
			if (r[1])
				out.push('', r[0], mc.wordsText(r[1]));
		});
	return out.join('\n');
}

return view.extend({
	load: function() {
		return Promise.all([ readAll(), readQuality() ]);
	},

	render: function(data) {
		var open = {}, rawOpen = false, off = false;
		var container = E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('MoCA 2.5 Status')),
			E('div', { 'id': 'moca-privacy' }),
			E('div', { 'class': 'cbi-section' }, [
				E('div', { 'id': 'moca-overview' }),
				E('div', { 'id': 'moca-raw' })
			]),
			E('div', { 'class': 'cbi-section' }, [
				E('h3', {}, _('Link quality per node')),
				E('p', { 'class': 'cbi-value-description' },
					_('As this router\'s MoCA chip sees each link: what it receives from the node and what it ' +
					  'sends to it. Power and signal to noise are per channel, worst to best; send power is the ' +
					  'level after power control has turned it down from the 5 dBm maximum. Bad and dropped ' +
					  'frames are shown with their share of all frames on that link. ' +
					  'A channel with a signal to noise ratio below %d dB is marked.').format(LOW_SNR)),
				E('div', { 'id': 'moca-quality' })
			])
		]);

		/* Coax is a shared medium: without privacy, anything that reaches the cable joins the LAN. */
		function updatePrivacy(d) {
			var el = container.querySelector('#moca-privacy');
			el.innerHTML = '';
			if (d.moca_link_status !== 'up' || d.moca_security_enabled !== '0')
				return;
			el.appendChild(E('div', { 'class': 'alert-message warning' }, [
				E('strong', {}, _('MoCA privacy is off.')), ' ',
				_('Traffic on the coax is not encrypted, and any MoCA device that reaches the cable joins this ' +
				  'network. Coax can run past your home: a shared building line, or an entry point without a ' +
				  'MoCA filter (often called a PoE filter). Turn on privacy with the same password on every ' +
				  'MoCA device under '),
				E('a', { 'href': L.url('admin/network/moca/config') }, _('Configuration')),
				_(', and fit a filter where the cable enters the home.')
			]));
		}

		function updateOverview(d, q) {
			off = (d.moca_soc_health === 'off');
			updatePrivacy(d);
			var ov = container.querySelector('#moca-overview');
			ov.innerHTML = '';
			ov.appendChild(mc.kvTable(overviewRows(d, q)));

			var raw = container.querySelector('#moca-raw');
			var blk = mc.rawBlock(rawText(d, q), _('Show raw values'), rawOpen);
			blk.addEventListener('toggle', function() { rawOpen = blk.open; });
			raw.innerHTML = '';
			raw.appendChild(blk);
		}

		function updateQuality(q) {
			var el = container.querySelector('#moca-quality');
			el.innerHTML = '';
			if (off) {
				el.appendChild(E('em', {}, _('The MoCA port is down.')));
				return;
			}
			if (!q || !q.local) {
				el.appendChild(E('em', {}, _('No link data (MoCA down or the chip is not answering).')));
				return;
			}
			if (!q.nodes.length) {
				el.appendChild(E('em', {}, _('No other node on the coax.')));
				return;
			}
			var who = { self: q.local.self, nc: q.local.nc, backupNc: q.local.backupNc };
			var tbl = E('table', { 'class': 'table' }, [ E('tr', { 'class': 'tr table-titles' }, [
				E('th', { 'class': 'th' }, _('Node')),
				E('th', { 'class': 'th' }, _('State')),
				E('th', { 'class': 'th' }, _('Receive / send rate')),
				E('th', { 'class': 'th' }, _('Receive power')),
				E('th', { 'class': 'th' }, _('Signal to noise')),
				E('th', { 'class': 'th' }, _('Send power')),
				E('th', { 'class': 'th' }, _('Bad frames received')),
				E('th', { 'class': 'th' }, _('Frames dropped on send')),
				E('th', { 'class': 'th' }, '')
			]) ]);
			q.nodes.forEach(function(n) {
				var info = n.info || {};
				var btn = E('button', { 'class': 'cbi-button cbi-button-neutral' },
					open[n.id] ? _('Hide channels') : _('Channels'));
				btn.addEventListener('click', function() {
					open[n.id] = !open[n.id];
					updateQuality(q);
				});
				var rxBad = null, txBad = null;
				if (info.rxDataBad != null) {
					rxBad = info.rxDataBad + info.rxCtlBad;
					txBad = info.txDataDropped + info.txCtlErr;
				}
				tbl.appendChild(E('tr', { 'class': 'tr' }, [
					cell(mc.nodeTitle(n.id, who)),
					cell(info.state || '–'),
					cell(mc.num(sum(n.ch, 'rx') / 1e6) + ' / ' + mc.mbit(sum(n.ch, 'tx'))),
					cell(span(n.ch, 'rx', 'power', 'dBm')),
					cell(span(n.ch, 'rx', 'snr', 'dB'), lowSnr(n.ch)),
					cell(span(n.ch, 'tx', 'power', 'dBm')),
					cell(rxBad == null ? '–' : mc.badRate(rxBad, info.rxDataGood + info.rxCtlGood), rxBad > 0),
					cell(txBad == null ? '–' : mc.badRate(txBad, info.txDataGood + info.txCtlGood), txBad > 0),
					E('td', { 'class': 'td' }, btn)
				]));
				if (open[n.id])
					tbl.appendChild(E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td', 'colspan': 9 }, channelTable(n))
					]));
			});
			el.appendChild(mc.phoneTable(tbl));
		}

		updateOverview(data[0], data[1]);
		updateQuality(data[1]);
		poll.add(function() {
			return Promise.all([ readAll(), readQuality() ]).then(function(r) {
				updateOverview(r[0], r[1]);
				updateQuality(r[1]);
			});
		}, 10);

		return container;
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
