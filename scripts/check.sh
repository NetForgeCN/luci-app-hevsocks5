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

# Integration check: run the view against the real LuCI client of the target
# release (needs LUCI_RES and jsdom). Exit code 2 from the script means
# "skipped", not "failed", so a machine without jsdom cannot fake a pass.
#
# LUCI_REQUIRE=1 is what CI sets. There the harness is installed by the
# workflow, so "no LuCI tree / no jsdom" can only mean the setup itself broke --
# and a green build has to mean the DOM assertions actually ran. Locally the
# variable stays unset, so a machine without the harness still passes.
if [ -n "${LUCI_RES:-}" ] && command -v node >/dev/null 2>&1; then
	# `node ...; rc=$?` would be dead code here: this script runs under `set -e`,
	# so a non-zero exit aborts before the assignment and every skip would leave
	# the suite with a bare exit code and no explanation. Capture it explicitly.
	if node scripts/luci-client-check.mjs; then
		rc=0
	else
		rc=$?
	fi
	case "$rc" in
		0) echo "ok   node scripts/luci-client-check.mjs" ;;
		2)
			if [ "${LUCI_REQUIRE:-0}" = 1 ]; then
				echo "FAIL luci-client-check: harness missing, but LUCI_REQUIRE=1" >&2
				fail=1
			else
				echo "SKIP luci-client-check: jsdom or LUCI_RES missing" >&2
				missing=1
			fi
			;;
		*) echo "FAIL node scripts/luci-client-check.mjs" >&2; fail=1 ;;
	esac
elif [ "${LUCI_REQUIRE:-0}" = 1 ]; then
	echo "FAIL luci-client-check: LUCI_RES unset or node missing, but LUCI_REQUIRE=1" >&2
	fail=1
else
	echo "skip luci-client-check (export LUCI_RES=... to run it against a real LuCI tree)"
fi

check_json \
	root/usr/share/luci/menu.d/luci-app-hevsocks5.json \
	root/usr/share/rpcd/acl.d/luci-app-hevsocks5.json
# The password option must use the stock LuCI widget. form.Value with
# password = true renders ui.Textfield, which masks the input and places its
# reveal button immediately after the box inside .control-group; a local
# reimplementation is what previously put the toggle outside the field.
VIEW=htdocs/luci-static/resources/view/hevsocks5.js
if ! grep -q 'o\.password = true' "$VIEW"; then
	echo "the password option must set o.password = true (LuCI password widget)" >&2
	fail=1
fi
if grep -q 'Show password' "$VIEW"; then
	echo "the view must not hand-roll its own password reveal control" >&2
	fail=1
fi
# The reveal button is LuCI's, so its strings come from luci-base. Keeping
# translations for the removed control only makes the catalogues drift.
if grep -q -e 'Show password' -e 'Hide password' \
	po/templates/hevsocks5.pot po/zh_Hans/hevsocks5.po; then
	echo "drop the leftover Show/Hide password msgids: the reveal button is LuCI's" >&2
	fail=1
fi
if ! grep -q "node.querySelector('.control-group')" "$VIEW"; then
	echo "the Generate button must join the password .control-group row" >&2
	fail=1
fi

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

# Save & Apply must render the YAML and restart the service on its own: no
# config.change trigger re-renders main.yml, so a saved change would otherwise
# only take effect after a reboot.
if ! grep -q "callCtl('apply', \[\], ACTION_TIMEOUT)" htdocs/luci-static/resources/view/hevsocks5.js; then
	echo "Save & Apply must regenerate the YAML and restart the service" >&2
	fail=1
fi

# ucitrack was removed from OpenWrt before 25.12 (no /etc/init.d/ucitrack and
# no /usr/share/ucitrack in base-files), so shipping a table there would only
# document a mechanism that no longer runs.
if [ -e root/usr/share/ucitrack/luci-app-hevsocks5.json ]; then
	echo "ucitrack is gone in 25.12; drop root/usr/share/ucitrack" >&2
	fail=1
fi

# The sync hook has to render the YAML before hev-socks5-server starts
# (upstream START=99), otherwise every boot starts the server with the old
# file and immediately restarts it.
if ! grep -q '^START=98' root/etc/init.d/hevsocks5-sync; then
	echo "hevsocks5-sync must run before hev-socks5-server (START=98)" >&2
	fail=1
fi

# Without the rc.common shebang the file is a plain shell script: /etc/init.d/x
# start|enable|reload would do nothing and the boot link would run the script
# with no action at all, so the YAML would never be regenerated.
if [ "$(head -n 1 root/etc/init.d/hevsocks5-sync)" != "#!/bin/sh /etc/rc.common" ]; then
	echo "hevsocks5-sync must start with the rc.common shebang" >&2
	fail=1
fi

# mark must be normalised to a canonical decimal integer before rendering:
# upstream parses main.mark with strtoul(..., 0), so leaving a quoted octal
# string in the YAML would make the effective value depend on that parser.
if ! grep -q 'mark_dec="$(parse_mark "$mark")"' root/usr/bin/hevsocks5-ctl; then
	echo "hevsocks5-ctl must normalise mark with parse_mark" >&2
	fail=1
fi
if ! grep -q 'echo "  mark: $mark_dec"' root/usr/bin/hevsocks5-ctl; then
	echo "generated YAML must carry the canonical decimal mark" >&2
	fail=1
fi

# A disabled service must not rewrite main.yml at boot (mtime bump / clobbered
# manual edits): start() has to gate generate on is_enabled, exactly once.
sync_start="$(sed -n '/^start() {/,/^}/p' root/etc/init.d/hevsocks5-sync)"
if ! printf '%s\n' "$sync_start" | awk '
	/is_enabled/ { enabled = NR }
	/"\$CTL" generate/ { generate++; at = NR }
	END { exit !(enabled && generate == 1 && enabled < at) }'; then
	echo "hevsocks5-sync start() must check is_enabled before generating YAML" >&2
	fail=1
fi

# apk keeps the old init script and installs the new one as .apk-new, so an
# upgrade only takes effect through this postinst merge.
if ! grep -q 'Package/luci-app-hevsocks5/postinst' Makefile; then
	echo "the Makefile must carry a postinst that merges the .apk-new init script" >&2
	fail=1
fi

# busybox 25.12 has no od/base64 applet, so a fallback built on `od` is dead
# code on the very release this package targets.
if grep -q 'od -An' root/etc/uci-defaults/luci-hevsocks5; then
	echo "uci-defaults must not depend on the od applet (absent in 25.12 busybox)" >&2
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
