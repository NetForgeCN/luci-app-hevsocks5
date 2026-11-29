#!/bin/sh
# Offline static checks for luci-app-hevsocks5 (used by CI and developers).
# Requires only sh, node and python3; nothing is installed into the package.
set -eu

cd "$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"

fail=0
missing=0

check_sh() {
	for f do
		if sh -n "$f"; then
			echo "ok   sh -n $f"
		else
			echo "FAIL sh -n $f" >&2
			fail=1
		fi
	done
}

check_js() {
	command -v node >/dev/null 2>&1 || { echo "SKIP node checks: node not found (install nodejs)" >&2; missing=1; return 0; }
	for f do
		if node --check "$f"; then
			echo "ok   node --check $f"
		else
			echo "FAIL node --check $f" >&2
			fail=1
		fi
	done
}

check_json() {
	command -v python3 >/dev/null 2>&1 || { echo "SKIP json checks: python3 not found" >&2; missing=1; return 0; }
	for f do
		if python3 -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$f"; then
			echo "ok   python3 json $f"
		else
			echo "FAIL python3 json $f" >&2
			fail=1
		fi
	done
}

check_yaml() {
	command -v python3 >/dev/null 2>&1 || { echo "SKIP yaml checks: python3 not found" >&2; missing=1; return 0; }
	python3 -c 'import yaml' >/dev/null 2>&1 || { echo "skip YAML parse (PyYAML unavailable)"; return 0; }
	for f do
		if [ ! -f "$f" ]; then
			echo "skip yaml $f (not present in this checkout)"
			continue
		fi
		if python3 -c 'import sys,yaml; yaml.safe_load(open(sys.argv[1], encoding="utf-8"))' "$f"; then
			echo "ok   python3 yaml $f"
		else
			echo "FAIL python3 yaml $f" >&2
			fail=1
		fi
	done
}

check_sh \
	scripts/check.sh \
	root/etc/init.d/hevsocks5-sync \
	root/etc/uci-defaults/luci-hevsocks5 \
	root/usr/bin/hevsocks5-ctl

check_js htdocs/luci-static/resources/view/hevsocks5.js

# Behavioural check: runs the real view file against a copy of LuCI's poll
# implementation. Static greps below cannot tell whether the status label
# actually leaves "Collecting data...", which is exactly what broke.
if command -v node >/dev/null 2>&1; then
	if node scripts/view-check.js; then
		echo "ok   node scripts/view-check.js"
	else
		echo "FAIL node scripts/view-check.js" >&2
		fail=1
	fi
else
	echo "SKIP view behaviour check: node not found" >&2
	missing=1
fi

check_json \
	root/usr/share/luci/menu.d/luci-app-hevsocks5.json \
	root/usr/share/rpcd/acl.d/luci-app-hevsocks5.json \
	root/usr/share/ucitrack/luci-app-hevsocks5.json

check_yaml .github/workflows/ci.yml

# The default listen must stay on loopback and no-auth must be rejected on a
# routable address; both are open-proxy footguns if ever reverted.
if ! grep -q "set_default listen_address '127.0.0.1'" root/etc/uci-defaults/luci-hevsocks5; then
	echo "uci-defaults must default listen_address to loopback" >&2
	fail=1
fi
if ! grep -q "allow-no-auth is only permitted on a loopback" root/usr/bin/hevsocks5-ctl; then
	echo "hevsocks5-ctl must reject no-auth on a routable listen address" >&2
	fail=1
fi

# The status label used to stay on "Collecting data..." forever: poll.add()
# invokes its callback once synchronously, before the map is attached, and the
# callback unregistered itself upon seeing no section in the document.
if ! grep -q 'poll.add(statusPoll, POLL_INTERVAL)' htdocs/luci-static/resources/view/hevsocks5.js; then
	echo "the status poll must be registered with an explicit interval" >&2
	fail=1
fi
if ! grep -q 'section.isConnected' htdocs/luci-static/resources/view/hevsocks5.js; then
	echo "the status poll must only unregister after its section was mounted" >&2
	fail=1
fi

# Save & Apply must render the YAML and restart the service on its own: the
# ucitrack trigger table is only built at boot, so a package installed on a
# running system otherwise needs a reboot for a changed listen to take effect.
if ! grep -q "callCtl('apply', \[\], ACTION_TIMEOUT)" htdocs/luci-static/resources/view/hevsocks5.js; then
	echo "Save & Apply must regenerate the YAML and restart the service" >&2
	fail=1
fi

[ "$fail" -eq 0 ] || { echo "static checks failed" >&2; exit 1; }
# Distinct exit code so a missing optional tool is not mistaken for a pass or
# for a broken assertion.
if [ "$missing" -ne 0 ]; then
	echo "static checks incomplete: some assertions were skipped (exit 2)" >&2
	exit 2
fi
echo "all static checks passed"
