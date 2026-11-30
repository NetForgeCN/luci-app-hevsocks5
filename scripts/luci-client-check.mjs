#!/usr/bin/env node
// Render the view against the *real* LuCI client of the target release.
//
// scripts/view-check.js runs against a small copy of luci.js' poll loop; this
// script goes one step further and loads luci.js, form.js, uci.js, ui.js,
// rpc.js and fs.js straight out of an OpenWrt tree into jsdom, with only the
// ubus transport faked. It is the check that would have caught both 25.12
// breakages found so far: the status poll unregistering itself before the map
// was attached, and Save & Apply never re-rendering main.yml.
//
// Usage:
//   LUCI_RES=/path/to/openwrt/feeds/luci/modules/luci-base/htdocs/luci-static/resources \
//     node scripts/luci-client-check.mjs [--sabotage]
//
//   npm install --prefix /tmp/luci-check jsdom   # one-time, then
//   NODE_PATH=/tmp/luci-check/node_modules ...
//
// Without jsdom or LUCI_RES the script exits 2 (skipped, not failed) so that
// `scripts/check.sh` can report an incomplete run instead of a false pass.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VIEW_SRC = path.join(HERE, '..', 'htdocs', 'luci-static', 'resources', 'view', 'hevsocks5.js');
const RES = '/luci-static/resources';
const CONF = 'hev-socks5-server';

function skip(msg) {
	console.error(`SKIP ${msg}`);
	process.exit(2);
}

let JSDOM, VirtualConsole;
try {
	({ JSDOM, VirtualConsole } = await import('jsdom'));
}
catch (e) {
	skip('jsdom is not installed (npm install --prefix /tmp/luci-check jsdom)');
}

const LUCI_RES = process.env.LUCI_RES;
if (!LUCI_RES || !fs.existsSync(path.join(LUCI_RES, 'luci.js')))
	skip('set LUCI_RES to .../feeds/luci/modules/luci-base/htdocs/luci-static/resources');

// ------------------------------------------------------------- stage a webroot
const WEB = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-client-'));
const resDir = path.join(WEB, RES);
fs.mkdirSync(path.join(resDir, 'view'), { recursive: true });

for (const f of fs.readdirSync(LUCI_RES)) {
	if (f.endsWith('.js'))
		fs.copyFileSync(path.join(LUCI_RES, f), path.join(resDir, f));
	else if (f === 'tools')
		fs.cpSync(path.join(LUCI_RES, f), path.join(resDir, f), { recursive: true });
}
fs.copyFileSync(VIEW_SRC, path.join(resDir, 'view', 'hevsocks5.js'));

// ------------------------------------------------------------- fake ubus
let running = true;
const ctlCalls = [];
const ubusCalls = [];
const cfg = {
	enabled: '1',
	conffile: '/etc/hev-socks5-server/main.yml',
	workers: '4',
	port: '1080',
	listen_address: '0.0.0.0',
	udp_port: '10000-10100',
	listen_ipv6_only: '0',
	tcp_fastopen: '0',
	domain_address_type: 'unspec',
	mark: '0',
	username: 'user',
	password: 'pass',
	allow_no_auth: '0',
	task_stack_size: '8192',
	udp_recv_buffer_size: '524288',
	udp_copy_buffer_nums: '10',
	connect_timeout: '10000',
	tcp_read_write_timeout: '300000',
	udp_read_write_timeout: '60000',
	log_level: 'warn',
	limit_nofile: '1000000'
};

function ubusReply(obj, method, params) {
	switch (`${obj}.${method}`) {
	case 'session.access': return { access: true };
	case 'session.login': return { ubus_rpc_session: 'x', timeout: 300, expires: 9999999999 };
	case 'luci.getFeatures': return {};
	case 'uci.get':
		return { values: { config: Object.assign({ '.type': CONF, '.name': 'config' }, cfg) }, changes: {} };
	case 'uci.set': case 'uci.add': case 'uci.delete': case 'uci.commit':
	case 'uci.rename': case 'uci.order': case 'uci.revert':
		return 0;
	case 'uci.apply': return 0;
	case 'service.list':
		return { [CONF]: { instances: running ? { config: { running: true, pid: 1234 } } : {} } };
	case 'file.exec': {
		const command = params && params.command;
		const args = params && params.params;
		ctlCalls.push([command].concat(args || []));
		if (command === '/usr/bin/hevsocks5-ctl') {
			const cmd = (args || [])[0];
			if (cmd === 'rand')
				return { code: 0, stdout: 'A'.repeat(Number((args || [])[1]) || 16), stderr: '' };
			if (cmd === 'apply' || cmd === 'start' || cmd === 'restart')
				{ running = true; return { code: 0, stdout: '', stderr: '' }; }
			if (cmd === 'stop')
				{ running = false; return { code: 0, stdout: '', stderr: '' }; }
			return { code: 0, stdout: '', stderr: '' };
		}
		return { code: 0, stdout: '', stderr: '' };
	}
	default: return 0;
	}
}

function route(url, body) {
	const u = new URL(url, 'http://127.0.0.1');

	if (u.pathname.startsWith(RES)) {
		const rel = u.pathname.slice(RES.length).replace(/^\//, '');
		const file = path.join(resDir, rel);
		return fs.existsSync(file)
			? { status: 200, text: fs.readFileSync(file, 'utf8') }
			: { status: 404, text: '' };
	}

	if (u.pathname.indexOf('/ubus') !== -1) {
		const req = JSON.parse(body);
		const one = r => {
			const p = r.params || [];
			ubusCalls.push([p[1], p[2]]);
			return { jsonrpc: '2.0', id: r.id, result: [0, ubusReply(p[1], p[2], p[3])] };
		};
		return { status: 200, text: JSON.stringify(Array.isArray(req) ? req.map(one) : one(req)) };
	}

	return { status: 404, text: '' };
}

class FakeXHR {
	constructor() {
		this.readyState = 0;
		this.status = 0;
		this.statusText = '';
		this.responseText = '';
		this.response = null;
		this.responseType = '';
		this.timeout = 0;
		this._listeners = {};
	}
	addEventListener(t, fn) { (this._listeners[t] ||= []).push(fn); }
	removeEventListener(t, fn) { this._listeners[t] = (this._listeners[t] || []).filter(f => f !== fn); }
	open(m, url) { this._method = m; this._url = url; this.readyState = 1; }
	setRequestHeader() {}
	getAllResponseHeaders() { return 'content-type: application/json\r\n'; }
	getResponseHeader() { return null; }
	overrideMimeType() {}
	abort() {}
	send(body) {
		let r;
		try { r = route(this._url, body || ''); }
		catch (e) { r = { status: 500, text: String(e) }; }
		setTimeout(() => {
			this.readyState = 4;
			this.status = r.status;
			this.statusText = r.status === 200 ? 'OK' : 'Error';
			this.responseText = r.text;
			this.response = (this.responseType === 'json') ? JSON.parse(r.text || 'null') : r.text;
			const ev = { target: this, type: 'readystatechange' };
			if (typeof this.onreadystatechange === 'function') this.onreadystatechange(ev);
			for (const fn of (this._listeners.readystatechange || [])) fn(ev);
			if (typeof this.onload === 'function') this.onload({ target: this, type: 'load' });
			for (const fn of (this._listeners.load || [])) fn({ target: this, type: 'load' });
		}, 0);
	}
}

// --------------------------------------------------------------- run the page
const results = [];
const check = (name, ok, detail) => {
	results.push({ name, ok, detail });
	console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` :: ${detail}` : ''}`);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const virtualConsole = new VirtualConsole();
virtualConsole.on('jsdomError', e => {
	if (!/Not implemented/.test(e.message))
		console.error('jsdomError:', e.message);
});

const dom = new JSDOM(`<!DOCTYPE html><html><head>
<script src="${RES}/luci.js?v=test"></script>
</head><body><div id="maincontent"><div id="view"></div></div>
<div id="mainmenu"></div><div id="tabmenu"></div></body></html>`, {
	url: 'http://127.0.0.1/cgi-bin/luci/admin/services/hevsocks5',
	runScripts: 'dangerously',
	pretendToBeVisual: true,
	virtualConsole,
	beforeParse(window) {
		window.XMLHttpRequest = FakeXHR;
		window.matchMedia = window.matchMedia || (() => ({
			matches: false, addListener() {}, removeListener() {},
			addEventListener() {}, removeEventListener() {}
		}));
	}
});

const { window } = dom;
const { document } = window;

// The <script src> above only exists so luci.js can derive its own base URL;
// the source itself is injected directly to keep the run offline.
window.eval(fs.readFileSync(path.join(resDir, 'luci.js'), 'utf8'));
// A real page also loads the legacy cbi.js layer, which is where
// String.prototype.format() lives in 25.12.
window.eval(fs.readFileSync(path.join(resDir, 'cbi.js'), 'utf8'));

const L = new window.LuCI({
	resource: RES,
	scriptname: '/cgi-bin/luci',
	pathinfo: '/admin/services/hevsocks5',
	documentroot: '/www',
	requestpath: 'admin/services/hevsocks5',
	dispatchpath: 'admin/services/hevsocks5',
	pollinterval: 5,
	sessionid: '0123456789abcdef0123456789abcdef',
	token: 'tok',
	ubuspath: '/ubus/',
	nodespec: { path: 'admin/services/hevsocks5', module: 'hevsocks5', type: 'view' },
	apply_rollback: 90, apply_holdoff: 4, apply_timeout: 5, apply_display: 1.5
});
window.L = L;

if (typeof window.E !== 'function')
	window.E = (...a) => L.dom.create(...a);
if (typeof window._ !== 'function')
	window._ = s => s;

for (let i = 0; i < 200 && !L.loaded; i++)
	await sleep(25);

check('LuCI client booted', L.loaded === true);

const [ form, fsMod, poll, rpc, uci, ui, view ] = await Promise.all(
	[ 'form', 'fs', 'poll', 'rpc', 'uci', 'ui', 'view' ].map(n => L.require(n))
);

check('form.Map available', typeof form.Map === 'function');
check('uci.callApply available', typeof uci.callApply === 'function');
check('fs.exec available', typeof fsMod.exec === 'function');

let src = fs.readFileSync(path.join(resDir, 'view', 'hevsocks5.js'), 'utf8');
if (process.argv.includes('--sabotage')) {
	// Restore the pre-fix guard: poll.add() invokes the callback once before
	// the map is attached, that call found no section in the document and
	// removed the poll, leaving the label on "Collecting data..." forever.
	const sabotaged = src.replace(
		/if \(!section\.isConnected\) \{[\s\S]*?return Promise\.resolve\(\);\n\t{4}\}/,
		"if (!document.getElementById('hevsocks5-status-section')) {\n\t\t\t\t\tpoll.remove(statusPoll);\n\t\t\t\t\treturn Promise.resolve();\n\t\t\t\t}"
	);

	if (sabotaged === src) {
		console.error('sabotage patch did not apply - the guard in the view changed shape');
		process.exit(2);
	}

	src = sabotaged;
}

const factory = new window.Function('window', 'document', 'L', 'form', 'fs', 'poll', 'rpc', 'uci', 'ui', 'view', src);
const ViewClass = factory(window, document, L, form, fsMod, poll, rpc, uci, ui, view);

check('view module returns a class', typeof ViewClass === 'function');

// View.__init__() drives load() -> render() -> DOM.content(#view) + footer,
// exactly like the real dispatch path. It returns a promise, so the instance
// has to be built from the prototype directly.
const inst = Object.create(ViewClass.prototype);
const ready = inst.__init__();
check('View.__init__ returned a promise', !!ready && typeof ready.then === 'function');
await ready;
await sleep(100);

check('status section rendered', !!document.getElementById('hevsocks5-status-section'));
check('Save & Apply footer rendered', !!document.querySelector('#view .cbi-page-actions'));

let label = null;
for (let i = 0; i < 80 && !label; i++) {
	await sleep(100);
	const el = document.getElementById('hevsocks5-status');
	if (el && el.textContent !== 'Collecting data...')
		label = el.textContent;
}
check('status label leaves "Collecting data..."', label !== null, JSON.stringify(label));
check('status reads Running', label === 'Running', JSON.stringify(label));

for (const id of [ 'username', 'password', 'port', 'listen_address', 'udp_port', 'mark', 'log_level' ])
	check(`option ${id} rendered`, !!document.querySelector(`[data-name="${id}"]`));

// The password option must go through the stock LuCI widget: form.Value with
// password = true renders ui.Textfield, which masks the input and puts its
// reveal button immediately after it inside .control-group. Asserting the DOM
// shape (not just "a button exists") is what keeps a hand-rolled toggle from
// creeping back outside the box.
const pwInput = document.querySelector('[data-name="password"] input');
check('password input is masked', !!pwInput && pwInput.type === 'password', pwInput && pwInput.type);

const pwGroup = pwInput && pwInput.closest('.control-group');
check('password field uses the LuCI control-group', !!pwGroup);

if (pwGroup) {
	const kids = Array.from(pwGroup.children);
	check('reveal button follows the password input',
		kids[0] === pwInput && /\bcbi-button-neutral\b/.test(kids[1] && kids[1].className),
		kids.map(n => n.tagName + '.' + n.className).join(' | '));
	check('reveal button is labelled for assistive tech',
		kids[1] && kids[1].getAttribute('aria-label') === 'Reveal/hide password',
		kids[1] && kids[1].getAttribute('aria-label'));

	if (kids[1]) {
		kids[1].click();
		check('reveal button unmasks the input', pwInput.type === 'text', pwInput.type);
		kids[1].click();
		check('reveal button masks the input again', pwInput.type === 'password', pwInput.type);
	}

	// A text assertion alone would keep passing if the button were wired to a
	// different input or stopped dispatching change: the value would never reach
	// UCI and Save & Apply would silently keep the old password. Click it.
	const genPw = kids[kids.length - 1];
	check('generate button is the last child of the password row',
		kids.length === 3 && genPw.tagName === 'BUTTON' && /Generate/.test(genPw.textContent || ''),
		kids.map(n => n.tagName + '.' + n.className).join(' | '));

	if (genPw && genPw.tagName === 'BUTTON') {
		const userInput = document.querySelector('[data-name="username"] input');
		let changed = 0;
		const onChange = () => { changed++; };

		ctlCalls.length = 0;
		pwInput.addEventListener('change', onChange);
		genPw.click();
		for (let i = 0; i < 20 && changed === 0; i++) await sleep(100);
		pwInput.removeEventListener('change', onChange);

		check('generate fills the password input', pwInput.value === 'A'.repeat(24), pwInput.value);
		check('generate leaves the username input alone',
			!!userInput && userInput.value === 'user', userInput && userInput.value);
		check('generate asks the server for a 24-character value',
			ctlCalls.some(c => c[0] === '/usr/bin/hevsocks5-ctl' && c[1] === 'rand' && c[2] === '24'),
			JSON.stringify(ctlCalls));
		check('generated password is dispatched as change so it gets saved',
			changed > 0, String(changed));
		check('generated password stays masked', pwInput.type === 'password', pwInput.type);
	}
}

const input = document.querySelector('[data-name="username"] input');
check('option value loaded from uci', input && input.value === 'user', input && input.value);

const genBtn = document.querySelector('[data-name="username"] button');
check('random button injected', !!genBtn);

if (genBtn) {
	genBtn.click();
	for (let i = 0; i < 10; i++) await sleep(100);
	check('random button fills the input', input.value === 'A'.repeat(16), input.value);
	check('random button asks the server for the value',
		ctlCalls.some(c => c[0] === '/usr/bin/hevsocks5-ctl' && c[1] === 'rand'), JSON.stringify(ctlCalls));
}

ctlCalls.length = 0;
ubusCalls.length = 0;
input.value = 'changed-user';
input.dispatchEvent(new window.Event('change', { bubbles: true }));

let saveErr = null;
try { await inst.handleSaveApply(null, '1'); } catch (e) { saveErr = e; }
await sleep(200);

check('handleSaveApply did not throw', saveErr === null, saveErr && String(saveErr.message));
check('Save & Apply commits through ubus', ubusCalls.some(c => c[0] === 'uci' && c[1] === 'apply'),
	JSON.stringify(ubusCalls));
check('Save & Apply regenerates and restarts the service',
	ctlCalls.some(c => c[0] === '/usr/bin/hevsocks5-ctl' && c[1] === 'apply'), JSON.stringify(ctlCalls));

ctlCalls.length = 0;
const portInput = document.querySelector('[data-name="port"] input');
portInput.value = '99999';
portInput.dispatchEvent(new window.Event('change', { bubbles: true }));

saveErr = null;
try { await inst.handleSaveApply(null, '1'); } catch (e) { saveErr = e; }
await sleep(200);

check('invalid input is rejected gracefully', saveErr === null, saveErr && String(saveErr.message));
check('invalid input never reaches the renderer', !ctlCalls.some(c => c[1] === 'apply'), JSON.stringify(ctlCalls));

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length)
	for (const f of failed) console.log(' -', f.name, f.detail || '');

// The poll loop keeps a 1s interval alive; close the window so the process
// can exit on its own instead of being killed by the caller.
window.close();
process.exit(failed.length ? 1 : 0);
