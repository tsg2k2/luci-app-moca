'use strict';
'require view';
'require form';
'require moca.common as mc';

/*
 * MoCA configuration form (UCI-backed: /etc/config/moca).  Save & Apply commits
 * UCI and triggers /etc/init.d/moca, which stages the values into the
 * phy-mxl371x moca_cfg_* sysfs attributes and re-initialises the SoC.  The coax
 * link drops for a few seconds while the firmware reloads and the node
 * re-admits.
 *
 * The option names and the stored values are what the init script reads: a
 * band mask stays a number, a profile stays a table line.  Only the way they
 * are shown changes here.
 */

function isUint(s, max) { return /^\d+$/.test(s) && +s <= max; }

/* "index:margin" pairs after the fixed fields of a profile line */
function checkPairs(tok, maxIndex, what) {
	for (var i = 0; i < tok.length; i++) {
		var m = /^(\d+):(\d+)$/.exec(tok[i]);
		if (!m)
			return _('"%s" is not a %s:margin pair.').format(tok[i], what);
		if (+m[1] > maxIndex)
			return _('"%s": the %s goes from 0 to %d.').format(tok[i], what, maxIndex);
		if (+m[2] > 255)
			return _('"%s": the margin goes from 0 to 255.').format(tok[i]);
	}
	return true;
}

/* "<slot> <MHz> <level>:<margin> ..." */
function checkRlapm(section_id, value) {
	if (value == null || value === '')
		return true;
	var t = String(value).trim().split(/\s+/);
	if (t.length < 2 || !isUint(t[0], 5))
		return _('Start with the table number, 0 to 5.');
	if (!isUint(t[1], 65535))
		return _('The second number is the frequency in MHz (0 clears the table).');
	return checkPairs(t.slice(2), 83, _('level'));
}

/* "<slot> <MHz> <threshold> <scstart> <offset>:<margin> ..." */
function checkSapm(section_id, value) {
	if (value == null || value === '')
		return true;
	var t = String(value).trim().split(/\s+/);
	if (t.length < 4 || !isUint(t[0], 3))
		return _('Start with the table number, 0 to 3.');
	if (!isUint(t[1], 65535))
		return _('The second number is the frequency in MHz (0 clears the table).');
	if (!isUint(t[2], 255))
		return _('The third number is the threshold, 0 to 255.');
	if (!/^-?\d+$/.test(t[3]) || Math.abs(+t[3]) > 255)
		return _('The fourth number is the first subcarrier, -255 to 255.');
	return checkPairs(t.slice(4), 255, _('offset'));
}

return view.extend({
	render: function() {
		var m, s, o;

		m = new form.Map('moca', _('MoCA Configuration'),
			_('These settings are applied to the MoCA chip by re-initialising it. ' +
			  'Applying briefly drops the coax link while the node rejoins.'));

		s = m.section(form.NamedSection, 'settings', 'moca');
		s.anonymous = true;

		s.tab('basic', _('Basic'));
		s.tab('privacy', _('Privacy'));
		s.tab('tuning', _('Advanced coax tuning'),
			_('Expert settings. Leave a field empty to keep the chip\'s built-in value (shown in grey). ' +
			  '"Manage MoCA settings" on the Basic tab must be on. A number applies to every frequency band.'));
		s.tab('chip', _('Other chip settings'),
			_('Expert settings, rarely needed. Leave a field empty to keep the chip\'s built-in value (shown ' +
			  'in grey). A wrong value can slow the link or keep the node off the network.'));

		/* ---- Basic ---- */

		o = s.taboption('basic', form.Flag, 'enabled', _('Manage MoCA settings'),
			_('Push these settings to the chip on boot and whenever they are saved. ' +
			  'When disabled, the built-in values are used.'));
		o.rmempty = false;

		o = s.taboption('basic', form.Flag, 'turbo_mode', _('Turbo mode'),
			_('For a coax with exactly two MoCA nodes: less protocol overhead, ' +
			  'which the MoCA specification puts at 25% more throughput. With a ' +
			  'third node on the coax this node does not join the network.'));
		o.rmempty = false;
		o.depends('enabled', '1');

		o = s.taboption('basic', mc.BandMask, 'freq_band_mask', _('Frequency bands'),
			_('The bands this node may run in. A home network normally uses D extended alone. ' +
			  'D-low and D-high are the two parts of it: a network that runs in one part ' +
			  'leaves the other part to a second network on the same coax, at a lower rate ' +
			  'for both. This router\'s coax port carries the D bands only. ' +
			  '(Chip term: frequency band mask.)'));
		o.builtin = mc.bandText(1);
		o.allowNone = false;
		o.offer = 0x07;

		o = s.taboption('basic', mc.UnitValue, 'lof', _('Channel frequency'),
			_('Frequency of the channel the node starts on and sends its beacon on; use one inside ' +
			  'an enabled band. (Chip term: last operating frequency, LOF.)'));
		o.unit = 'MHz';
		o.datatype = 'and(uinteger,range(0,1600))';
		o.placeholder = '1150';

		o = s.taboption('basic', form.Value, 'network_name', _('Network name'),
			_('Optional MoCA network identifier (up to 32 characters).'));
		o.datatype = 'maxlength(32)';
		o.optional = true;

		o = s.taboption('basic', form.Flag, 'preferred_nc', _('Prefer to be the coordinator'),
			_('One node, the network coordinator, schedules the coax for all the others. ' +
			  'On: this router volunteers for that role. (Chip term: preferred NC.)'));
		o.rmempty = false;

		o = s.taboption('basic', form.ListValue, 'network_search', _('Search for a network'),
			_('Whether the node keeps looking for an existing MoCA network to join. ' +
			  '(Chip term: network search.)'));
		o.value('0', _('Off'));
		o.value('1', _('On'));
		/* the chip takes a 2 as well; what it does is not known, so it is not offered */
		o.load = function(section_id) {
			var v = form.ListValue.prototype.load.apply(this, arguments);
			if (v != null && v !== '0' && v !== '1' && (this.keylist || []).indexOf(v) < 0)
				this.value(v, _('%s (set by hand, not a documented value)').format(v));
			return v;
		};

		/* ---- Privacy ---- */

		o = s.taboption('privacy', form.Flag, 'security_mode', _('Encrypt the coax link'),
			_('MoCA privacy. Every node on the coax must use the same password.'));
		o.rmempty = false;

		o = s.taboption('privacy', form.Value, 'password', _('Privacy password'),
			_('12 to 17 digits. Required when the link is encrypted.'));
		o.password = true;
		o.datatype = 'and(uinteger,minlength(12),maxlength(17))';
		o.depends('security_mode', '1');

		o = s.taboption('privacy', form.ListValue, 'enhanced_privacy_mode', _('Enhanced privacy mode'),
			_('Selects the MoCA enhanced privacy variant, a number the chip takes from 0 to 7. ' +
			  'What each number stands for is not documented: use the value the other nodes use.'));
		o.value('0', _('Off'));
		[ 1, 2, 3, 4, 5, 6, 7 ].forEach(function(n) { o.value(String(n), _('Mode %d').format(n)); });
		o.depends('security_mode', '1');
		o.optional = true;

		o = s.taboption('privacy', form.Value, 'enhanced_password', _('Enhanced privacy password'),
			_('Up to 64 digits, for MoCA enhanced privacy.'));
		o.password = true;
		o.datatype = 'and(uinteger,minlength(1),maxlength(64))';
		o.depends('security_mode', '1');
		o.optional = true;

		/* ---- Advanced coax tuning ---- */

		o = s.taboption('tuning', mc.UnitValue, 'phy_margin', _('Safety margin'),
			_('Margin the receiver keeps when it chooses a bit rate. Raise it if "Frames lost on ' +
			  'receive" on the Status page climbs under load; with transmit power control on, a ' +
			  'short coax needs about 17. The other nodes re-measure the link after a change. ' +
			  '(Chip term: PHY margin.)'));
		o.unit = _('steps of about 0.2 dB');
		o.datatype = 'and(uinteger,range(0,255))';
		o.placeholder = '8';

		o = s.taboption('tuning', mc.UnitValue, 'phy_margin_nper', _('Safety margin, normal packets'),
			_('Same, for packets sent at the normal packet error rate (chip term: NPER).'));
		o.unit = _('steps of about 0.2 dB');
		o.datatype = 'and(uinteger,range(0,255))';
		o.placeholder = '8';

		o = s.taboption('tuning', mc.UnitValue, 'phy_margin_vlper', _('Safety margin, low-error packets'),
			_('Same, for packets sent at the very low packet error rate (chip term: VLPER).'));
		o.unit = _('steps of about 0.2 dB');
		o.datatype = 'and(uinteger,range(0,255))';
		o.placeholder = '8';

		o = s.taboption('tuning', form.ListValue, 'tpc_mode', _('Transmit power control'),
			_('On: a sender is turned down, by up to 30 dB, until the target rate is ' +
			  'just met. On a short coax that leaves the receiver no headroom and ' +
			  'frames are lost, unless the safety margin is raised. Mode 2 has neither ' +
			  'problem. Do not turn it off: with this router as the coordinator, an ' +
			  'adapter that uses power control then cannot join. (Chip term: TPC mode.)'));
		o.value('', _('Built-in (mode 2)'));
		o.value('0', _('Off'));
		o.value('1', _('On'));
		o.value('2', _('Mode 2'));
		o.value('3', _('Mode 3 (chip-specific, not documented)'));

		o = s.taboption('tuning', mc.UnitValue, 'tpc_rate_nper', _('Power control target, normal packets'),
			_('Link rate that power control aims for (chip term: TPC PHY rate, NPER).'));
		o.unit = 'Mbit/s';
		o.datatype = 'and(uinteger,range(0,65535))';
		o.placeholder = '680';

		o = s.taboption('tuning', mc.UnitValue, 'tpc_rate_vlper', _('Power control target, low-error packets'),
			_('Same, for the very low packet error rate (chip term: TPC PHY rate, VLPER).'));
		o.unit = 'Mbit/s';
		o.datatype = 'and(uinteger,range(0,65535))';
		o.placeholder = '680';

		o = s.taboption('tuning', mc.UnitValue, 'tpc_rate_50', _('Power control target, 50 MHz channel'),
			_('Same, for a link on a 50 MHz channel (chip term: TPC PHY rate 50).'));
		o.unit = 'Mbit/s';
		o.datatype = 'and(uinteger,range(0,65535))';
		o.placeholder = '265';

		o = s.taboption('tuning', form.Value, 'beacon_tx_power', _('Beacon power level'),
			_('Level the beacon is sent at: a chip number whose unit is not documented. ' +
			  '(Chip term: beacon TX power.)'));
		o.datatype = 'and(uinteger,range(0,255))';
		o.placeholder = '10';

		o = s.taboption('tuning', form.Value, 'max_tx_power', _('Maximum transmit power level'),
			_('Upper limit for the transmit power, in the same chip numbers. (Chip term: max TX power.)'));
		o.datatype = 'and(uinteger,range(0,255))';
		o.placeholder = '10';

		o = s.taboption('tuning', mc.BandMask, 'rlapm_band_mask', _('Receive-level margin: bands'),
			_('Bands on which extra margin is added according to the receive level, from the ' +
			  'tables below. (Chip term: RLAPM.)'));
		o.builtin = mc.bandText(24);

		o = s.taboption('tuning', form.DynamicList, 'rlapm_profile', _('Receive-level margin: tables'),
			_('One table per line: table number (0 to 5), frequency in MHz, then level:margin pairs ' +
			  '(level 0 to 83, margin 0 to 255), for example "2 1150 10:4 20:2". The built-in ' +
			  'tables 0 and 1 are for 500 and 850 MHz; band D has none built in.'));
		o.validate = checkRlapm;
		o.placeholder = '2 1150 10:4 20:2';

		o = s.taboption('tuning', mc.BandMask, 'sapm_band_mask', _('Per-subcarrier margin: bands'),
			_('Bands on which extra margin is added to single subcarriers, from the tables below. ' +
			  '(Chip term: SAPM.)'));
		o.builtin = mc.bandText(0);

		o = s.taboption('tuning', form.DynamicList, 'sapm_profile', _('Per-subcarrier margin: tables'),
			_('One table per line: table number (0 to 3), frequency in MHz, threshold (0 to 255), ' +
			  'first subcarrier, then offset:margin pairs (offset 0 to 255, margin 0 to 255; ' +
			  'margin 255 turns that subcarrier off), for example "0 1150 40 0 12:6 13:255".'));
		o.validate = checkSapm;
		o.placeholder = '0 1150 40 0 12:6 13:255';

		/* ---- Other chip settings ---- */

		o = s.taboption('chip', mc.UnitValue, 'num_channels', _('Number of data channels'),
			_('MoCA 2.5 bonds up to five channels of 100 MHz.'));
		o.unit = _('channels');
		o.datatype = 'and(uinteger,range(0,5))';
		o.placeholder = '5';

		o = s.taboption('chip', form.ListValue, 'policing_mode', _('Policing'),
			_('Chip term: policing mode.'));
		o.value('', _('Built-in (off)'));
		o.value('0', _('Off'));
		o.value('1', _('On'));

		[
			[ 'lmo_mode', _('Link maintenance mode'), '1', 255,
			  _('How the chip keeps re-measuring its links (chip term: LMO mode). The values are chip-specific.') ],
			[ 'mii_pause_pri', _('Pause priority level'), '65535', 65535,
			  _('Chip term: MII pause priority level, on the chip\'s Ethernet side.') ],
			[ 'retx_priority', _('Retransmit priority'), '0', 15,
			  _('Chip setting "retxpriority", 0 to 15.') ],
			[ 'tx_priority_per', _('TX priority PER'), '0', 15,
			  _('Chip setting "txpriorityper", 0 to 15; what it controls is not documented.') ],
			[ 'tlp_min', _('TLP minimum'), '0', 255,
			  _('Chip setting "tlpmin"; what it controls is not documented.') ],
			[ 'tlp_max', _('TLP maximum'), '95', 255,
			  _('Chip setting "tlpmax"; what it controls is not documented.') ],
			[ 'strip_vlan_tag', _('Strip VLAN tag'), '0', 65535,
			  _('Chip setting "stripvlantag"; its values are not documented.') ]
		].forEach(function(r) {
			o = s.taboption('chip', form.Value, r[0], r[1], r[4]);
			o.datatype = 'and(uinteger,range(0,' + r[3] + '))';
			o.placeholder = r[2];
		});

		return m.render();
	}
});
