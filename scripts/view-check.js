#!/usr/bin/env node
'use strict';

// Behavioural check for htdocs/luci-static/resources/view/hevsocks5.js.
//
// The status label once froze on "Collecting data..." because poll.add()
// invokes its callback once synchronously - before LuCI attaches the rendered
// map to the document - and the callback unregistered itself when it could not
// find its own section. Reading the code does not prove that, so this harness
// runs the real view file against a faithful copy of LuCI's Poll class and
// asserts what the user sees.
//
// It needs no browser, no OpenWrt and no network: node scripts/view-check.js
//
// Pass --sabotage to replace the mount guard with the old behaviour and watch
// the assertions fail; a test that cannot fail proves nothing.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const VIEW = path.join(ROOT, 'htdocs/luci-static/resources/view/hevsocks5.js');
const SABOTAGE = process.argv.indexOf('--sabotage') !== -1;

/* ---------------------------------------------------------------- helpers */

let failures = 0;
let checks = 0;

function ok(cond, message) {
	checks++;
	if (cond) {
		console.log('ok   ' + message);
		return true;
	}
	console.log('FAIL ' + message);
	failures++;
	return false;
}

function eq(actual, expected, message) {
	return ok(actual === expected, message + ' (got ' + JSON.stringify(actual) +
		', want ' + JSON.stringify(expected) + ')');
}

if (typeof String.prototype.format !== 'function')
	String.prototype.format = function() {
		let i = 0;
		const args = arguments;
		return String(this).replace(/%[ds]/g, (m) => (m === '%d' ? Number(args[i++]) : String(args[i++])));
	};

/* ------------------------------------------------------------- fake clock */

let now = 0;
let nextId = 1;
const timers = new Map();

const clock = {
	setTimeout(fn, ms) {
		const id = nextId++;
		timers.set(id, { fn, at: now + (ms || 0), interval: null });
		return id;
	},
	setInterval(fn, ms) {
		const id = nextId++;
		timers.set(id, { fn, at: now + (ms || 1), interval: Math.max(ms || 1, 1) });
		return id;
	},
	clear(id) {
		timers.delete(id);
	},
	advance(ms) {
		const until = now + ms;
		for (;;) {
			let due = null;
			for (const [id, t] of timers)
				if (t.at <= until && (due === null || t.at < due[1].at))
					due = [id, t];
			if (!due)
				break;
			const [id, t] = due;
			now = t.at;
			if (t.interval) t.at += t.interval;
			else timers.delete(id);
			t.fn();
		}
		now = until;
	}
};

/* --------------------------------------------------------------- fake DOM */

// Nodes only become findable through document.getElementById() once they are
// attached, exactly like the real DOM: a detached node has no document.
const byId = new Map();
const attached = new Set();

function makeNode(tag, attrs, children) {
	const node = {
		tagName: String(tag || 'div').toUpperCase(),
		attrs: Object.assign({}, attrs || {}),
		classList: null,
		dataset: {},
		children: [],
		textContent: '',
		className: (attrs && attrs['class']) || '',
		disabled: false,
		title: (attrs && attrs.title) || '',
		style: {},
		type: (attrs && attrs.type) || '',
		value: '',
		handlers: {},
		isConnected: false,
		parentNode: null,
		appendChild(child) {
			if (child == null)
				return child;
			child.parentNode = this;
			this.children.push(child);
			if (this.isConnected) attach(child);
			return child;
		},
		querySelector() { return null; },
		querySelectorAll() { return []; },
		addEventListener() {},
		setAttribute(k, v) { this.attrs[k] = v; },
		getAttribute(k) { return this.attrs[k]; },
		dispatchEvent() { return true; }
	};

	if (attrs && attrs.id)
		byId.set(attrs.id, node);

	const list = [].concat(children === undefined ? [] : children);

	for (const child of list) {
		if (child == null || child === '')
			continue;
		if (typeof child === 'string') {
			node.children.push(child);
			continue;
		}
		child.parentNode = node;
		node.children.push(child);
	}

	if (list.length && list.every((c) => typeof c === 'string'))
		node.textContent = list.join('');

	return node;
}

function attach(node) {
	if (!node || typeof node !== 'object')
		return;
	node.isConnected = true;
	attached.add(node);
	for (const child of node.children || [])
		if (child && typeof child === 'object')
			attach(child);
}

const document_ = {
	getElementById(id) {
		const node = byId.get(id);
		return (node && node.isConnected) ? node : null;
	},
	querySelectorAll() { return []; },
	addEventListener() {},
	dispatchEvent() { return true; },
	createElement(tag) { return makeNode(tag); }
};

const window_ = {
	setTimeout: clock.setTimeout,
	setInterval: clock.setInterval,
	clearTimeout: clock.clear,
	clearInterval: clock.clear,
	location: { reload() { window_.reloads++; }, href: 'http://router/cgi-bin/luci/admin/services/hevsocks5' },
	reloads: 0
};

/* ------------------------------------------------ faithful LuCI Poll class */
// Mirrors modules/luci-base/htdocs/luci-static/resources/luci.js: add() starts
// the loop implicitly when it was idle, and start() invokes step() right away.

const Poll = {
	queue: [],
	timer: null,
	tick: null,

	active() { return this.timer != null; },

	add(fn, interval) {
		if (interval == null || interval <= 0)
			interval = 5;

		for (const entry of this.queue)
			if (entry.fn === fn)
				return false;

		const entry = { r: true, i: interval >>> 0, fn };
		this.queue.push(entry);

		if (this.tick != null && !this.active())
			this.start();

		return true;
	},

	remove(fn) {
		const before = this.queue.length;
		this.queue = this.queue.filter((e) => e.fn !== fn);
		if (!this.queue.length && this.stop())
			this.tick = 0;
		return this.queue.length !== before;
	},

	start() {
		if (this.active())
			return false;

		this.tick = 0;

		if (this.queue.length) {
			this.timer = clock.setInterval(this.step, 1000);
			this.step();
		}

		return true;
	},

	stop() {
		if (!this.active())
			return false;
		clock.clear(this.timer);
		delete this.timer;
		delete this.tick;
		return true;
	},

	step() {
		for (const entry of Poll.queue) {
			if ((Poll.tick % entry.i) !== 0)
				continue;
			if (!entry.r)
				continue;
			entry.r = false;
			Promise.resolve(entry.fn()).finally(() => { entry.r = true; });
		}
		Poll.tick = (Poll.tick + 1) % Math.pow(2, 32);
	}
};

/* ------------------------------------------------------- fake LuCI modules */

class FormOption {
	constructor() {
		this.default = null;
		this.placeholder = null;
		this.datatype = null;
		this.rmempty = false;
		this.readonly = false;
		this.validate = null;
	}
	value() {}
}

class FormValue extends FormOption {
	render() { return makeNode('input'); }
}

// LuCI's class helper allows extending an already derived class (PasswordValue
// extends RandomValue), so extend() must be available on derived classes too.
function extendClass(Base, proto) {
	function Derived() { FormOption.call(this); }
	Derived.prototype = Object.create(Base.prototype);
	Derived.prototype.constructor = Derived;
	Object.assign(Derived.prototype, proto || {});
	Derived.extend = (more) => extendClass(Derived, more);
	return Derived;
}

FormValue.extend = (proto) => extendClass(FormValue, proto);

class BaseSection {
	constructor() {
		this.anonymous = false;
		this.addremove = false;
		this.selected_tab = null;
		this.sectiontype = null;
	}
	tab() {}
	taboption() { return new FormOption(); }
	render() { return makeNode('div'); }
}

class TypedSection extends BaseSection {}
class NamedSection extends BaseSection {}

const form = {
	Map: class {
		constructor(conf, title, desc) {
			this.conf = conf;
			this.title = title;
			this.desc = desc;
			this.sections = [];
		}
		section(Type) {
			const section = new Type();
			this.sections.push(section);
			return section;
		}
		render() {
			const root = makeNode('div', { 'class': 'cbi-map' });
			for (const section of this.sections) {
				// Only sections whose render() was replaced (the status block)
				// produce view output in this harness; real form sections need
				// the whole cbi plumbing and are irrelevant here.
				if (section.render === TypedSection.prototype.render)
					continue;
				root.appendChild(section.render());
			}
			return Promise.resolve(root);
		}
	},
	TypedSection,
	NamedSection,
	Value: FormValue,
	Flag: class extends FormOption {},
	ListValue: class extends FormOption {}
};

const execLog = [];
let serviceListImpl = null;

const fs_module = {
	exec(cmd, args) {
		execLog.push([ cmd ].concat(args || []).join(' '));
		return Promise.resolve({ code: 0, stdout: 'service-state', stderr: '' });
	}
};

const serviceList = (name) => serviceListImpl(name);

const rpc_module = {
	declare() { return serviceList; }
};

const uci_module = {
	callApply(timeout, rollback) {
		execLog.push('uci.apply(' + timeout + ',' + rollback + ')');
		return Promise.resolve(0);
	}
};

const ui_module = {
	showModal(title, children) { ui_module.lastModal = { title, children }; },
	hideModal() {}
};

// The base view provides handleSave(); LuCI's version saves every .cbi-map in
// the page, which is a no-op here (no real form sections in the harness).
const viewBase = {
	handleSave() {
		execLog.push('view.handleSave');
		return Promise.all([]);
	}
};

/* -------------------------------------------------------- load the module */

function loadView() {
	let source = fs.readFileSync(VIEW, 'utf8');

	source = source.split('\n').map((line) => {
		const trimmed = line.trim();
		if (trimmed === "'use strict';" || trimmed.startsWith("'require "))
			return '';
		return line;
	}).join('\n');

	if (SABOTAGE) {
		// The pre-fix guard: unregister as soon as the section is not found,
		// including on the very first call, before the map is attached.
		const before = source;
		source = source.replace('if (!section.isConnected) {',
			'if (true) {\n\t\t\t\t\tpoll.remove(statusPoll);\n\t\t\t\t\treturn Promise.resolve();\n' +
			'\t\t\t\t}\n\t\t\t\tif (false) {');
		if (source === before) {
			console.log('FAIL sabotage mode could not rewrite the guard');
			process.exit(1);
		}
		console.log('note sabotage mode: pre-fix guard restored (unregister on first call)');
	}

	const factory = new Function('form', 'fs', 'poll', 'rpc', 'uci', 'ui', 'view',
		'E', '_', 'document', 'window', 'Event', source);

	return factory(form, fs_module, Poll, rpc_module, uci_module, ui_module,
		{ extend: (obj) => Object.assign(Object.create(viewBase), obj) },
		makeNode, (s) => s, document_, window_, function Event() {});
}

/* -------------------------------------------------------------- scenarios */

function findLabel(node) {
	if (!node || typeof node !== 'object')
		return null;
	if (node.attrs && node.attrs.id === 'hevsocks5-status')
		return node;
	for (const child of node.children || []) {
		const hit = findLabel(child);
		if (hit)
			return hit;
	}
	return null;
}

async function flush() {
	// Let queued promise callbacks run without moving the fake clock.
	for (let i = 0; i < 20; i++)
		await Promise.resolve();
}

async function scenario() {
	const view = loadView();

	// Page load: LuCI starts the poll loop with an empty queue (initDOM),
	// so Poll.tick is set but no timer runs yet.
	Poll.start();

	serviceListImpl = () => Promise.resolve({
		'hev-socks5-server': { instances: { instance1: { running: true } } }
	});

	const root = await view.render();
	const label = findLabel(root);

	if (!ok(!!label, 'the status label is rendered'))
		return;

	eq(label.textContent, 'Collecting data...', 'the label starts on "Collecting data..."');

	// add() runs the callback once, synchronously, while the map is detached.
	eq(Poll.queue.length, 1,
		'the poll survives the immediate pre-mount callback (it used to unregister itself)');

	clock.advance(1000);
	await flush();
	eq(Poll.queue.length, 1, 'the poll is still registered one tick later');

	attach(root);

	// The next interval must resolve the status and replace the label.
	clock.advance(5000);
	await flush();
	eq(label.textContent, 'Running', 'the label shows "Running" once the section is mounted');
	eq(label.className, 'alert-success', 'the label carries the success class');

	// A hung ubus call must not poison the poll entry: the deadline fires,
	// the label says so, and the following interval recovers.
	let hang = true;
	serviceListImpl = () => hang
		? new Promise(() => {})
		: Promise.resolve({ 'hev-socks5-server': { instances: { instance1: { running: false } } } });

	clock.advance(5000);
	await flush();
	clock.advance(8000);           // STATUS_TIMEOUT
	await flush();
	eq(label.textContent, 'Status unavailable', 'a hung status request times out instead of freezing');

	hang = false;
	clock.advance(5000);
	await flush();
	eq(label.textContent, 'Not running', 'the next interval recovers after a timeout');

	// Save & Apply: commit, render the YAML + restart, then reload the page.
	execLog.length = 0;
	await view.handleSaveApply({}, '0');
	await flush();

	ok(execLog.indexOf('view.handleSave') === 0, 'Save & Apply saves the form before committing');
	ok(execLog.indexOf('uci.apply(30,false)') !== -1, 'Save & Apply commits the staged UCI values');
	ok(execLog.indexOf('/usr/bin/hevsocks5-ctl apply') !== -1,
		'Save & Apply regenerates the YAML and restarts the service itself');
	eq(window_.reloads, 1, 'the page is reloaded once the server side is really applied');
}

scenario().then(() => {
	console.log('');
	if (failures) {
		console.log('view-check: ' + failures + ' of ' + checks + ' assertions failed');
		process.exit(1);
	}
	console.log('view-check: all ' + checks + ' assertions passed');
}).catch((e) => {
	console.log('view-check: crashed: ' + (e && e.stack || e));
	process.exit(1);
});
