include $(TOPDIR)/rules.mk

PKG_NAME:=luci-app-hevsocks5
PKG_VERSION:=1.0.0
PKG_RELEASE:=5
PKG_LICENSE:=MIT
PKG_LICENSE_FILES:=LICENSE
PKG_MAINTAINER:=NetForgeCN

LUCI_TITLE:=LuCI support for hev-socks5-server
LUCI_DESCRIPTION:=Manage hev-socks5-server: service control, random credentials and full YAML options.
LUCI_DEPENDS:=+hev-socks5-server +luci-base
LUCI_PKGARCH:=all
LUCI_MAINTAINER:=NetForgeCN

# apk treats /etc/init.d/* as protected: on upgrade the new script is written
# next to the old one as <file>.apk-new while the old copy keeps running, so the
# START=98 ordering (and every other fix in this script) would never reach an
# already installed system. This package owns the file, there is nothing for the
# administrator to merge, so take the new copy and refresh the rc.d link.
# Has to be defined before luci.mk evaluates BuildPackage.
define Package/luci-app-hevsocks5/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] || {
	f=/etc/init.d/hevsocks5-sync
	if [ -f "$$f.apk-new" ]; then
		mv -f "$$f.apk-new" "$$f" || exit 0
		chmod 0755 "$$f"
		# rc.common's enable() only adds the current link, it never removes a
		# stale S?? one, and the priority changed to START=98.
		rm -f /etc/rc.d/S??hevsocks5-sync
		"$$f" enable >/dev/null 2>&1 || :
	fi
	rm -f /tmp/luci-indexcache.*
}
exit 0
endef

include $(TOPDIR)/feeds/luci/luci.mk

# call BuildPackage - OpenWrt buildroot signature
