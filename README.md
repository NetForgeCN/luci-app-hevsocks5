# luci-app-hevsocks5

LuCI 控制页面，用于管理 OpenWrt 上的 [hev-socks5-server](https://github.com/heiher/hev-socks5-server)。

上游 OpenWrt 包的 UCI 配置只有 `enabled` 和 `conffile` 两项，真正生效的是
`/etc/hev-socks5-server/main.yml`。本应用把全部配置放进 UCI，再由自带脚本渲染成 YAML，
因此既能在网页上改，也能直接用 `uci` 命令改。

## 功能

- 服务状态轮询，启动 / 停止 / 重启 / 重新生成配置并应用
- 开机自启动开关（同时操作 procd 启动链接和 UCI `enabled`）
- 基础页：用户名和密码，各带随机生成按钮；随机值由服务端 `/dev/urandom` 生成（浏览器 Web Crypto 在部分 WebView 中不可用或被 mock 成全 0，故不依赖它）；密码默认掩码，右侧小眼睛可切换明文方便复制；首次安装自动生成一组随机凭据
- 每个操作按钮都有忙碌态和结果提示（成功/失败），避免点击后没有任何可见反馈
- 高级页：以标签页形式展开上游全部 YAML 配置项，每项都有作用说明、默认值和填写示例
- 生成脚本做原子替换（`tmp` + `mv`），避免 procd 在写入中途读到半个 YAML
- 不覆盖上游的 `/etc/init.d/hev-socks5-server`，不会与包管理器的文件清单冲突

## 安装

OpenWrt 25.12 起包管理器换成了 apk：

```sh
apk update
apk add luci-app-hevsocks5 luci-i18n-hevsocks5-zh-cn
```

23.05 / 24.10 仍是 opkg：

```sh
opkg update
opkg install luci-app-hevsocks5 luci-i18n-hevsocks5-zh-cn
```

依赖：`hev-socks5-server`（社区 `packages` 源的 `net/hev-socks5-server`，25.12.6 对应上游 2.13.1）、`luci-base`。

升级提示：apk 会把 `/etc/init.d/*` 当受保护文件，新脚本只落到 `*.apk-new`。本包的 postinst 会自动合并并重建 `S98` 链接，因此直接 `apk add` 升级即可；装完不必重启路由器。

从源码编译：把本仓库放到 `package/` 或 `feeds/luci/applications/` 下，然后：

```sh
./scripts/feeds update -a && ./scripts/feeds install -a
make menuconfig   # LuCI -> Applications -> luci-app-hevsocks5
make package/luci-app-hevsocks5/compile V=s
```

## 工作原理

```text
LuCI「保存并应用」   ->  uci apply（提交 UCI）
                   ->  /usr/bin/hevsocks5-ctl apply（页面显式调用）
                   ->  /usr/bin/hevsocks5-ctl generate
                   ->  /etc/hev-socks5-server/main.yml（0600，原子替换）
                   ->  /etc/init.d/hev-socks5-server restart

命令行改 UCI       ->  uci commit hev-socks5-server
                   ->  /etc/init.d/hevsocks5-sync reload（需手动执行一次）

开机（启用时）      ->  /etc/init.d/hevsocks5-sync（START=98）generate
                   ->  /etc/init.d/hev-socks5-server（START=99）读取新 YAML 启动
                   ->  /usr/bin/hev-socks5-server
（禁用时）          ->  仅停止服务，不重渲染 YAML，保留手工编辑和 mtime
```

**为什么页面的「保存并应用」要自己调一次 `hevsocks5-ctl apply`**：无论新旧版本，`config.change` 都不会重新渲染 YAML——procd 只知道自己的服务实例的触发器，而上游 `hev-socks5-server` 的 reload 只是重启进程、读取**已存在**的 `main.yml`。旧版 OpenWrt 靠 `/etc/init.d/ucitrack` 把 UCI 变更接到 `hevsocks5-sync` 上，但 **25.12 已经彻底删掉了 ucitrack**（base-files 里既没有 `/etc/init.d/ucitrack` 也没有 `/usr/share/ucitrack`），所以页面必须自己提交后立即渲染并重启，否则现象就是"改了监听保存并应用没反应，必须重启路由器"。命令行改配置时同理：`uci commit hev-socks5-server && /etc/init.d/hevsocks5-sync reload`。

状态区的「服务状态」每 5 秒查询一次 `service list`，单次查询 8 秒超时后显示「状态不可用」，下个周期自动重试——不会因为一次请求卡住而永久停在「正在收集数据…」。渲染/重启类操作 30 秒超时。排查时可用 `logread -e hevsocks5-sync` 看每次重载是否真的执行。

安装的文件：

| 路径 | 作用 |
|---|---|
| `/usr/bin/hevsocks5-ctl` | UCI → YAML 渲染器、服务控制及 `rand` 随机值生成入口 |
| `/etc/init.d/hevsocks5-sync` | 开机（START=98）渲染 YAML；`reload` 供命令行改配置后手动调用 |
| `/etc/uci-defaults/luci-hevsocks5` | 首次安装写入默认值与随机凭据 |
| `/usr/share/luci/menu.d/luci-app-hevsocks5.json` | 菜单项 |
| `/usr/share/rpcd/acl.d/luci-app-hevsocks5.json` | 权限 |
| `/www/luci-static/resources/view/hevsocks5.js` | 页面 |

## 配置项对应关系

UCI 段为 `hev-socks5-server.config`。UCI 选项名使用下划线（rpcd 的 `uci/set` 不接受连字符），渲染成 YAML 时会转回上游的连字符键名：

| 页签 | 选项 |
|---|---|
| 基础 | `enabled`、`username`、`password` |
| 高级 - 监听 | `workers`、`port`、`listen_address`、`udp_port`、`udp_listen_address`、`udp_public_address_v4`、`udp_public_address_v6`、`listen_ipv6_only`、`tcp_fastopen` |
| 高级 - 路由 | `bind_address`、`bind_address_v4`、`bind_address_v6`、`bind_interface`、`domain_address_type`、`mark` |
| 高级 - 认证 | `auth_file`、`allow_no_auth` |
| 高级 - 调优与日志 | `task_stack_size`、`udp_recv_buffer_size`、`udp_copy_buffer_nums`、`connect_timeout`、`tcp_read_write_timeout`、`udp_read_write_timeout`、`read_write_timeout`、`log_file`、`log_level`、`limit_nofile`、`pid_file` |

两个特殊选项：

- `auth_file` 对应 YAML 的 `auth.file`。设置后优先于内联的 `username/password`，认证文件内容格式为每行 `USER PASS [MARK]`，修改后可用 `SIGUSR1` 热重载。
- `allow_no_auth` 是本应用增加的安全开关。凭据和认证文件都为空时只有打开它才会生成无认证配置，避免误操作把路由器变成开放代理。渲染器进一步限制：无认证**只允许回环监听**（`127.0.0.1` 或 `::1`），在 `::` / `0.0.0.0` 等非回环地址上启用会直接拒绝生成并报错，防止开放代理暴露到 LAN/WAN。
- `read_write_timeout` 是旧版兼容项：设置后渲染器不再写 TCP/UDP 专用的 `tcp_read_write_timeout` / `udp_read_write_timeout`，上游会把该值同时应用到两者；留空则使用这两个专用超时。

`pid_file` 仅作展示，生成 YAML 时会被忽略：上游在设置它后会调用 `daemon()` 自行脱壳，与 procd 监管冲突。
`limit_nofile` 默认写 1000000，与上游 init 脚本向 procd 申请的值保持一致，否则程序启动时会把上限降回默认的 65535。
`mark` 支持十进制、`0x` 十六进制和前导 0 的八进制写法（与上游 `strtoul(..., 0)` 一致，例如 `017` = 15）；渲染器会换算成十进制整数写入 YAML，因此 `08`、`09` 这类会被上游静默截成 0 的歧义值，以及超出 32 位无符号范围的值，都会被直接拒绝。

## 自检

```sh
sh scripts/check.sh          # sh 语法、JS 语法、JSON、YAML、安全断言、页面行为
node scripts/view-check.js   # 只跑页面行为检查（可加 --sabotage 复现旧 bug）

# 拿目标版本 LuCI 的真实前端跑整页（需要 jsdom）
npm install --prefix /tmp/luci-check jsdom
LUCI_RES=/path/to/openwrt/feeds/luci/modules/luci-base/htdocs/luci-static/resources \
NODE_PATH=/tmp/luci-check/node_modules node scripts/luci-client-check.mjs
```

`scripts/view-check.js` 用 LuCI 的 `poll` 实现驱动真实页面代码，断言「状态标签会离开正在收集数据」「单次查询卡住后仍能恢复」「保存并应用会渲染 YAML 并重启服务」。加 `--sabotage` 会还原修复前的判断，用来确认这些断言确实会失败。

`scripts/luci-client-check.mjs` 更进一步：把目标版本的 `luci.js`、`form.js`、`uci.js`、`ui.js`、`rpc.js`、`fs.js` 原样加载进 jsdom，只伪造 ubus 传输层，然后走 `View.__init__()` 的真实渲染与页脚流程，验证 38 条断言（选项渲染、凭据按钮、状态轮询、保存并应用的提交/渲染/重启顺序、非法输入被拦下）。`scripts/check.sh` 在设置了 `LUCI_RES` 且装了 jsdom 时会自动跑它。

CI 也会跑这 38 条：`.github/workflows/ci.yml` 按 `.github/luci-pin` 里的 commit 浅取目标 LuCI 客户端、装同文件钉住版本的 jsdom，再以 `LUCI_REQUIRE=1` 调 `check.sh`。这个变量是给 CI 用的——本地没有 jsdom 时脚本 exit 2 表示"跳过"，而在 CI 里同样的情况会直接判失败，因为没有理由装不上；否则会出现"CI 绿灯但 DOM 断言一条没跑"。升级目标 OpenWrt 版本时改 `.github/luci-pin` 一处即可（三个 LuCI 包共用同一个 LuCI commit）。

## OpenWrt 25.12 兼容性

本包最初是按 OpenWrt main 分支写的，25.12 换成了 apk 包管理器、LuCI 前端也重写过一轮。下表是逐项实测结论（真实 25.12.6 rootfs + 真实 luci-base 前端跑整页 + 真实 SOCKS5 握手/转发）：

| 功能 | 25.12 结论 |
|---|---|
| apk 打包、依赖、i18n 子包 | 正常；`apk add` 即可，`luci-i18n-hevsocks5-zh-cn` 由 luci.mk 生成 |
| 页面渲染（4 页签 19 项、默认值、`datatype`/`validate`、只读项） | 正常；`form.NamedSection` / `taboption()` / `render(option_index, …)` 签名一致 |
| 随机用户名 / 密码（服务端 `/dev/urandom`） | 正常；`fs.exec` + ACL `file exec` 有效 |
| 状态轮询（5 s，单次 8 s 超时） | 正常；25.12 的 `poll.add()` 仍会在 `map.render()` 返回前同步执行一次，必须用 `section.isConnected` 判断而不是查 DOM |
| 保存并应用 → 渲染 YAML → 重启 | 正常；**25.12 删除了 ucitrack**，没有别的机制会重渲染 `main.yml`，所以页面必须自己调用 `hevsocks5-ctl apply` |
| 开机先渲染再启动（START=98） | 正常，避免"用旧 YAML 启动再被重启" |
| 命令行 `uci commit` 后自动生效 | 不会（ucitrack 已移除），需 `/etc/init.d/hevsocks5-sync reload` |
| 无 `od` / `base64` 的 busybox | 已修：首次安装的随机凭据改用 `tr -dc`，不再依赖 `od` |
| `/etc/config/hev-socks5-server` 缺失 | 已修：uci 不能凭空建配置文件（一路 `Entry not found`），现在先建空文件再写默认值 |
| 升级时 `/etc/init.d/*` 被 apk 保护成 `*.apk-new` | 已修：postinst 合并新脚本、删掉旧的 `S99` 链接并重建 `S98` |
| YAML 键名与上游 2.13.1 的解析器 | 全部匹配（含 `read-write-timeout` 兼容项、`log-file: null`）；`mark` 支持十进制 / `0x` 十六进制 / 前导 0 八进制，渲染时归一化为十进制整数（如 `017` → `15`），不再依赖上游 `strtoul(base=0)` 行为 |

已知但未改动的两点（非 25.12 引起，属功能边界）：

- 不自动放行防火墙；`port` 与 UDP 端口/范围需要用户自己加规则，页面里有提示。
- `listen_address` / `auth_file` / `bind_*` 只做非空与控制字符校验，写错地址时是上游程序启动失败后由 procd 反复重拉，页面本身不校验 IP 语法。


## 安全提醒

- `listen_address` 默认 `127.0.0.1`（仅本机）。`::1` 是 IPv6 回环；`0.0.0.0` / `::`（含 IPv4-mapped）会监听所有接口，包括 WAN，必须显式设置并配合认证与防火墙。
- 无认证（`allow_no_auth=1`）只能在回环监听上使用；渲染器会拒绝"非回环 + 无认证"的配置，避免变成开放代理。
- 用户名、密码明文保存在 UCI 和生成的 YAML 中；生成的 YAML 权限为 `0600`，UCI 文件权限由系统控制。
- 随机值只由服务端 `/dev/urandom` 生成；服务端生成失败时按钮会报错，不会退回浏览器 `Math.random`，避免弱随机凭据。写入 YAML 的字符串禁止控制字符，`conffile` 必须是无 `..` 的绝对路径且不能是符号链接。
- rpcd 中只有具备写权限的会话才能执行 `/usr/bin/hevsocks5-ctl`；读权限仅可查询服务状态和 UCI。
- 记得在防火墙中放行 TCP 端口以及选定的 UDP 端口/端口范围。
- 不要把服务直接暴露到公网，除非确认认证和防火墙策略都正确。

## License

MIT，见 [LICENSE](LICENSE)。上游 hev-socks5-server 亦为 MIT 许可。
