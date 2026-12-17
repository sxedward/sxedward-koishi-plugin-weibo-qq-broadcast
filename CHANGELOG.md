# 更新日志

## 1.6.0 (2026-12-17)

- **微博截图改为官方详情页真实截图，外观与原帖手机客户端页面一致**：此前 `screenshot` 只用一段自绘 HTML 模板渲染卡片（首字母占位头像、写死的「微博用户」、无时间/来源/互动数），观感朴素。本次改为优先截取微博官方渲染的页面。
  - 新增 `buildDetailUrl()`：构造移动端单条微博详情页 `m.weibo.cn/detail/{mid}`（mid / idstr / bid 多字段兜底）。
  - 新增 `injectCookiesForMobile()`：把已保存的完整 Cookie 原样注入浏览器，并把 `SUB/SUBP/ALF/XSRF-TOKEN` 等关键登录态额外复制到 `.weibo.cn` 域（手机站与 weibo.com 不同域，登录态独立），确保粉丝可见 / 超话内容也能正常显示；未识别登录态时补注入后自动重试一次。
  - 新增 `renderDetailScreenshot()`：复用 `prepareLoginPage()` 的真实 UA + 去 `navigator.webdriver` 反风控，手机视口（默认 430px）打开详情页，等正文渲染 + 滚动触发图片懒加载后，从正文文本向上定位主微博卡片元素并截图（自动排除评论与推荐，只截这条微博）。
  - 保留原模板为兜底 `renderTemplateScreenshot()`：官方详情页被风控拦截 / 页面改版 / Cookie 失效时自动回退，保证不会什么都不发。
  - `renderPostScreenshot()` 改为先试官方详情页、失败再回退模板。
  - 配置项调整：`screenshotWidth` 默认从 720 改为 430（手机宽度，范围放宽到 360），`screenshot` 与订阅覆盖项的描述更新为「优先官方详情页，失败回退自绘卡片」；README 截图章节重写。

## 1.5.12 (2026-12-16)

- **手动粘贴的 Cookie 现也支持静默续期**：此前只有扫码/短信登录保存的完整 Cookie 能续期，手动粘贴的整串 Cookie 因缺少域名信息（`state.cookies` 为空）被判定 `canAutoRenew=false`，无法刷新。
  - 新增 `parseCookieStringToArray()`：把整串 `name=value; ...` 文本还原成带域名的 cookie 对象（统一补 `.weibo.com` 主域 + `path=/`，核心登录态 `SUB/SUBP` 就在该域），同名重复项按「更长值优先」去重，兼容带 `=` 的值与 `Cookie:` 前缀。
  - 手动保存 Cookie 时同步写入解析出的 cookie 数组；加载旧数据时若「有 Cookie 字符串但数组为空」也即时补齐，**升级后无需重新粘贴**即可获得续期能力。
  - 全链路复用 1.5.11 的续期逻辑（定时续期、失效先续期、保存前实测有效性、「立即续期」按钮），`canAutoRenew` 随数组补齐自动变 true。
  - 限制不变：需 `koishi-plugin-puppeteer`，且仅在 Cookie 仍有效时可续；彻底失效仍需重新登录。设置页/说明文档已同步更新，不再显示「手动 Cookie 无法续期」。

## 1.5.11 (2026-12-15)

- **Cookie 自动续期**：此前 `renewCookieSilently()` 已实现却从未被调用，Cookie 失效只能通知、无法自动恢复。现正式接通并完善：
  - 每 `autoRenewInterval` 分钟（默认 180）用 Puppeteer 打开微博刷新登录态，取回新 Cookie **先实测有效性，通过才覆盖保存**，并自动用于后续播报；
  - 有效性检查发现失效时先尝试续期，成功则不发失效通知，失败才通知；
  - 加并发锁（`renewing`），避免与登录/检查同时开页面互相污染 Cookie；续期用 CDP 全域采样（复用扫码登录同款 `collectLoginCookies`），避免跨域 SUB 漏取。
  - 新增配置 `autoRenew`（默认开）、`autoRenewInterval`（默认 180 分钟）；设置页状态栏显示「自动续期」状态与「上次续期」时间，并新增「立即续期」按钮；新增 `/renew` 接口。
  - 限制：自动续期需 koishi-plugin-puppeteer，且仅扫码/短信登录保存的完整 Cookie 可用；手动填写的整串 Cookie 无域名信息，无法静默续期，失效后需重新登录或重新填写。

## 1.5.10 (2026-12-15)

- **修复推送失败日志吞掉真实错误（关键）**：`@satorijs/core` 的 `MessageEncoder.send()` 会把发送失败聚合成自定义 `AggregateError`——其 `name` 仍是 `Error`、`message` 为空，真正的错误（错误码 / traceid / 返回体）全在 `error.errors[]` 数组里。此前 `formatSendError()` 没展开该数组，兜底逻辑又把它转成 `[object]`，导致日志只剩「Error: Error | {"errors":"[object]"}」，无法判断失败原因。现改为递归展开 `errors[]`（限深 3 层），逐个打印子错误详情，中文错误码提示也能正常命中。下次重测即可看到真实原因（如主动消息无权限、图片上传被拒、频控等）。

## 1.5.9 (2026-12-15)

- **推送失败日志补强**：1.5.8 的 `formatSendError()` 只覆盖了 `response.data.code` 等少数路径，遇到不同包装层级的错误仍会退化成 `Error: Error`，无法定位。现改为逐层查找 `code / errCode / qqCode / ret / retcode / message`，并兼容 `error.data`、`error.response.data`、HTTP 状态码、`x-tps-trace-id` 追踪 ID 与完整返回体；空 Error 也会打印堆栈前几行，至少能看出是哪一层抛的。
- **QQ 官方机器人错误码中文提示**：新增 `sendErrorHint()`，命中常见错误码时给出可操作提示：`40034105` 主动消息无权限（群主需在手机 QQ 开启「允许主动在群聊内发言」，定时播报属于主动消息）、`40034100`/`40073001` 主动消息超频控、`304023` 审核中非失败、`304018`/`40054016` 机器人离线、`40034101`/`40054003` 机器人不在群、`40054002` 禁言、`40054010` 链接被拒、`40054007` 消息过长等。
- **设置页「插件日志」面板增强**：日志正文改为保留原始换行（`white-space: pre-wrap`），多行错误堆栈不再挤成一行；时间精确到毫秒；新增「全部 / 仅错误 / 仅警告 / 仅信息 / 仅调试」级别筛选；新增「复制日志」按钮可一键导出全部日志文本，方便发出来排障；级别显示中文标签；日志框加高并在查看历史时不再强制滚动到底部。
- 说明：日志里其他插件（如 `bcjh-weibomonitor`）的「Cookie 验证失败」与本插件无关；本插件显示「手动 cookie 已验证有效」即代表登录态正常。

## 1.5.8 (2026-12-15)

- **修复扫码登录提取不到二维码**：微博登录页再次改版（`passport.weibo.com` 跳转到 `/sso/signin` 的全新 Vue SPA），二维码图片由 `/sso/v2/qrcode/image` 异步写入，`src` 变成远程图 `https://v2.qr.weibo.cn/inf/gen?...`，不再是内嵌 `data:image`，旧识别规则因此匹配不到。现按 `src` 特征（含 `qr.weibo.cn` / `inf/gen` / `output_type=img`）精确定位，并通过服务端 HTTP 下载原图转 `dataUrl` 返回，避免截图截到二维码失效时覆盖的「已失效/请刷新」遮罩层；保留 `data:image` 与文案容器 + 几何兜底。
- **增强登录页反风控**：新版登录页加载了有盾 / `wbBotDetector`，Puppeteer 默认特征易被判为自动化导致二维码不渲染。打开登录相关页面前统一设置真实桌面 UA、1280×900 视口，并抹掉 `navigator.webdriver` 等自动化标记；扫码、Cookie 续期、短信登录三条链路均生效。
- **修复推送失败日志为空白**：`broadcast` 此前只打印 `error.message`，而 QQ adapter 的错误常把信息放在 `data` / `response.data` 里、message 为空，导致日志只有「失败：」没有原因。现新增 `formatSendError()` 汇总 message、code、retcode、接口返回体等信息；开启 `debug` 还会打印错误堆栈，便于定位限流 / 权限 / 消息格式问题。
- **三处写明官方 QQ 机器人填 OpenID**：GitHub README、npm 包说明（同一份 `readme.md`，新增「官方 QQ 机器人的 ID 怎么填」小节与对照表）、插件设置界面（登录卡片顶部提示 + 配置字段说明）均明确：订阅 `channels` = 群 OpenID（Guild ID）、`adminUsers` = 用户 OpenID（User ID）、`selfId` = Self ID（AppID），用 `@机器人 inspect` 获取，**不是 QQ 号也不是 QQ 群号**。

## 1.5.7 (2026-12-14)

- **修复扫码 / 手动 Cookie 报「未获取到用户信息」导致无法登录**：微博 `/api/config` 在登录时只保证返回 `data.login === true`，不再总是带 `data.user`（有时只有 `data.uid`）。此前把「存在 `user` 字段」当成 Cookie 有效的必要条件，导致明明已登录却判为无效。现有效性只以 `login === true` 为准；用户信息优先取 `data.user`，缺失时退而取 `data.uid` 等字段，取不到也不影响有效性判定。扫码与手动填写两条验证链路同步修复。

## 1.5.6 (2026-12-14)

- **修复点击「短信登录 / 手动 Cookie」等标签后 Koishi 跳到欢迎页、跳回后登录内容消失**：登录面板与日志面板里的原生 `<button>` 未声明 `type="button"`，嵌入 Koishi 配置表单后点击会被当作表单提交，触发配置重载与页面跳转。现给所有按钮补上 `type="button"` 并在点击时 `preventDefault()`，点击标签只在面板内部切换，不再触发 Koishi 页面跳转。
- **修复扫码成功却报「Cookie 未通过有效性检测：微博未识别该登录态」**：1.5.5 改用 CDP 全域取样后，`Network.getAllCookies()` 会返回同一名称在多个域下的副本（例如 `SUB` 同时存在于 `.weibo.com` 与 `passport.weibo.com`，值一旧一新），`buildCookieString()` 不去重，拼出 `SUB=旧值; SUB=新值`，验证请求带上两份 `SUB` 时微博可能取到失效的旧值，返回 `login:false`。现按名称去重，优先级为主域 `.weibo.com`/`.weibo.cn` > 子域 > sina 域，同级取更长的值；并支持 `sina.com.cn` 域的登录态字段。开启 `debug: true` 会打印被去重的同名字段与条数（不打印值）。
- 前端产物已重建，登录面板标题显示 `v1.5.6`。

## 1.5.5 (2026-12-13)

- **修复扫码成功仍报「Cookie 为空」**：1.5.3 修复了空 `SUB` 的误判，但扫码成功后微博会连续重定向，代码在检测到登录后又单独取一次 `page.cookies()`，正好撞上 Cookie 写入的中间态（此时 `SUB` 又变空），且 `page.cookies()` 看不到 `.weibo.com` 等跨域域下的 Cookie。现改为登录后等待页面稳定，再用 CDP `Network.getAllCookies()` 做全域多次采样，取到含非空 `SUB` 的完整 Cookie 串才继续；始终取不到会给出明确提示而不是空串。
- 登录面板标题显示**服务端版本号**（如 `v1.5.5`）。如果你看到的版本低于实际安装版本，说明浏览器缓存了旧前端界面，按 `Ctrl+F5` 强制刷新即可看到更新后的登录面板和「插件日志」面板。
- **手动填写 Cookie 挪到短信登录下方**：登录面板由「扫码 / 短信 / 手动 Cookie」三个标签改为「扫码登录」「短信登录 / 手动 Cookie」两个标签，手动填写 Cookie 作为短信登录面板下方的独立区域常驻显示，不再需要单独切换标签。
- 开启 `debug: true` 时，登录 Cookie 的每次采样会打印条数、串长度与 `SUB` 长度，便于定位取样问题。

## 1.5.4 (2026-12-13)

- **插件设置页新增「插件日志」面板**：与登录面板一起显示在「微博 Cookie 登录」配置组内，每 2 秒自动刷新，展示最近 200 条日志（时间、级别、内容），支持暂停/继续、立即刷新与清空。面板会提示是否需要到「高级设置」开启详细调试日志。
- 新增 `GET /weibo-qq-broadcast/api/logs` 与 `POST /weibo-qq-broadcast/api/logs/clear`；日志缓冲区上限 200 条，只记录本插件日志且不打印 Cookie 值，原有 Koishi 控制台输出不受影响。
- **手动 Cookie 入口统一**：配置页「Cookie 与失效通知」中重复的 Cookie 输入框改为隐藏（旧配置里的值仍兼容生效，登录面板保存的值依旧优先），手动填写统一到登录面板的「手动填写 Cookie」标签页。

## 1.5.3 (2026-12-13)

- **修复扫码完成后报「Cookie 为空」**：微博登录过程中会先写入一个**值为空**的 `SUB` Cookie，旧 `isLoggedIn()` 只判断是否存在名为 `SUB` 的 Cookie，就把这个中间态当成登录成功，导致提前结束扫码等待；而 `buildCookieString()` 会过滤空值 Cookie，最终拿到的 Cookie 串为空，验证时报「Cookie 为空」。现 `isLoggedIn()` 要求 `SUB` 同时具有非空值，空值会继续等待扫码完成。
- 短信登录的登录态判断同样受益于此修复，不会再因空 `SUB` 提前结束验证码等待。
- 开启 `debug: true` 时，扫码与短信登录在验证前会打印 Cookie 串总长度、Cookie 条数以及 `SUB` / `SUBP` / `ALF` / `XSRF-TOKEN` / `SSOLoginState` 的字段长度（不打印值本身），便于定位后续微博登录页改版导致的取值为空问题。
- 「Cookie 为空」的报错补充排查提示。

## 1.5.2 (2026-12-13)

- **清理浏览器残留登录态时覆盖跨域 SSO Cookie**：原 `clearResidualWeiboLogin()` 用 `page.cookies()` 取待删列表，只能看到当前页面可见的 Cookie，删不到 `.weibo.cn` 的 `SUB` 和 `.sina.com.cn` 的 `SSOLoginState` 等跨域残留；且仅在 `isLoggedIn()` 为真时才清理，跨域残留因此完全漏网。现改用 CDP `Network.getAllCookies()` 获取全域 Cookie 后统一删除，并改为**每次扫码登录都无条件清理**（否则换账号时残留的跨域 SSO Cookie 会把旧登录态带回，导致扫新号却存成旧号）。
- 清理时保留 `X-CSRF-TOKEN` 等 XSRF 令牌（登录页自身需要，误删虽会自动重建但无谓）；CDP 接口不可用时回退到旧的 `page.cookies()` 清理，保证兼容。
- 开启 `debug: true` 时日志会打印清理条数与逐条 Cookie 域名，便于核对。
- 本次经真实 Chrome 注入跨域残留端到端验证：全域残留清除干净、XSRF 令牌保留、reload 后二维码正常渲染。

## 1.5.1 (2026-12-13)

- **修复「扫码登录成功但面板一直显示『没有可用二维码』」**：根因是 `koishi-plugin-puppeteer` 的浏览器会保留上次扫码成功后的微博 Cookie，再次点扫码时 `isLoggedIn()` 因残留的 `SUB` 直接走成功分支返回，**从不提取二维码**，前端便一直显示「没有可用二维码」，与日志里的「扫码成功」自相矛盾。现每次登录先检测并清除浏览器里残留的微博 Cookie 再刷新登录页，强制渲染并提取新二维码。
- 二维码提取循环中不再因残留登录态提前退出，避免在拿到二维码前就跳到成功分支。
- **前端二维码区新增状态显示**：登录成功时显示「扫码登录成功，Cookie 已验证并保存」及账号，失败时显示具体错误，不再一律显示「没有可用二维码」误导用户。
- 本次经真实 Chrome（复刻 `koishi-plugin-puppeteer` 默认配置）端到端验证：残留登录态清除后二维码正常渲染、dataUrl 有效。

## 1.5.0 (2026-12-09)

- **修复「扫码登录成功却仍显示 Cookie 失效」**：根因是 `getCookie()` 里配置页的 `cookie` 字段优先级高于登录保存的 Cookie。只要配置页曾经填过 Cookie（哪怕早已失效），扫码/短信登录保存的新 Cookie 都会被忽略，检测和播报仍用旧值。现改为**登录面板保存的 Cookie 优先**，配置页 `cookie` 降级为兼容兜底（仅未登录时使用）。
- **扫码登录也做有效性实测**：与短信/手动填写一致，扫码拿到的 Cookie 先经 `/api/config` 验证，有效才落库并标记成功；无效会明确提示原因。
- **三种登录方式整合**：扫码登录、短信登录、手动 Cookie 改为同一卡片内的标签页，顶部集中显示 Cookie 状态/账号/来源/更新时间，不再铺满整个设置页。「立即检查 / 清除 Cookie」为公共操作。
- 面板新增 Cookie 来源显示（登录面板保存 / 配置页手动填写 / 无），并同步修正过时提示与文档。

## 1.4.2 (2026-12-08)

- **短信登录增加 Cookie 有效性验证**：此前只要页面显示「已登录」就判定成功并保存 Cookie，即便拿到的 Cookie 实际无效也显示「短信登录成功」。现拿到 Cookie 后先实测 `/api/config`，只有验证有效才保存并标记成功；无效则明确报错并提示原因，不会覆盖已有 Cookie。
- **手动填写 Cookie 增加即时验证入口**：登录面板新增「手动填写 Cookie」输入框与「验证并保存」按钮。粘贴 Cookie 后即时验证，有效才保存并显示对应账号昵称；无效则提示原因且不覆盖已保存的 Cookie。
- **新增通用 `verifyCookieString`**：支持带 `Cookie:` 前缀的输入、自动提取并解码 `XSRF-TOKEN`，供短信登录与手动填写两条链路复用；验证结果会返回失效原因或账号信息。
- 已提示配置页 `cookie` 字段优先级高于登录面板保存的 Cookie，避免用户误以为面板里填的已生效。

## 1.4.1 (2026-12-08)

- **修复刷新二维码后一直提示「没有可用二维码」**：微博登录页已改版为 Vue SPA，二维码不再是 `canvas` / 含 `qr` 类名的元素，而是 `<img class="w-full h-full" src="data:image/png;base64,...">`（来自 `/sso/v2/qrcode/image`）。旧的选择器全部落空。现改为：按「扫描二维码登录」标题定位容器并直接读取 `img.src` 的图片数据，不再依赖截图，避免截到「已失效」遮罩层。
- **修复扫码入口误点**：旧的 tab 切换会点到第一个含「二维码」文字的容器（甚至是标题 div），导致扫码页面切不过去。现改为精确匹配「扫码登录」文字 + `scan.png` 图标的入口元素。
- **修复「刷新二维码」无效**：`force` 参数此前被接收但从未使用，旧登录任务（含 180 秒扫码等待循环）会一直占用会话，刷新只是返回旧任务。现刷新会递增会话序号、关闭旧页面、清除轮询定时器并中断等待循环，再重新登录。
- **修复短信登录在「密码优先」时卡死**：旧逻辑先找手机号输入框再切短信 tab，若微博服务端 `first_show` 返回密码登录就找不到输入框。现先切到短信 tab 再查找。按钮匹配改为精确优先，避免「登录」误点到 tab；补充 debug 页面诊断与错误提示读取。
- **清除 Cookie 更彻底**：清除时同时终止进行中的扫码 / 短信会话，防止旧页面继续回写 Cookie。手动填写的 Cookie 仍按设计不受影响。
- **增强排障能力**：开启 `debug: true` 时，二维码识别失败会打印当前页面 URL / 标题 / 正文摘要，便于在微博再次改版时快速定位。

## 1.4.0 (2026-12-04)

- **修复扫码登录面板不显示**：控制台前端入口与服务端 API 路由此前只在插件加载时注册，若 console / server 服务晚于插件就绪就不会注册，导致设置页看不到扫码登录卡片。现增加 `ready` 时兜底注册（幂等），并保留 `internal/service` 监听。
- **精简插件设置页**：配置按「订阅与轮询 / 推送内容 / Cookie 与失效通知 / 高级设置」分组，后三组默认折叠；数据结构与字段不变，已有配置无需迁移。
- **修复全局设置被订阅项覆盖的 bug**：订阅项里用于覆盖全局的 `platform`、`selfId`、`showLink`、`sendImages`、`maxImages`、`mentionAll`、`screenshot` 不再设默认值，留空时正确回退到全局设置；旧配置里已保存的值仍生效。
- 更新 README 的设置页说明与配置项分类。

## 1.3.0 (2026-11-27)

- 控制台登录面板新增**短信验证码登录**：输入手机号获取验证码后填入即可登录，自动保存 Cookie（需 Puppeteer；会话内存保存，10 分钟有效）。
- 新增**微博网页截图**：开启 `screenshot` 后播报附带本地渲染的微博卡片截图，含作者、正文、超话来源、转发与图片；`screenshotWidth` 控制宽度，订阅项可单独覆盖。
- 安装 Puppeteer 的用途扩展为扫码登录、短信登录与截图三项。

## 1.2.0 (2026-11-26)

- 抓取接口默认切换为微博 PC 网页版 `ajax/statuses/mymblog`，新增 `apiMode`（pc / auto / mobile）配置。
- 支持播报**粉丝可见微博**：登录 Cookie 所属账号为博主粉丝时可拿到完整正文；非粉丝时识别占位卡片并跳过。
- 支持播报**超话帖子**：识别 `region_name`，在播报标题标注来源超话。
- 新增长微博全文展开（默认开启，`expandLongText` 可关闭）：移动端 `statuses/extend` 失败自动回退 PC 端 `statuses/longtext`。
- 归一化 PC / 移动端两套字段（`text_raw` / `raw_text`、`pic_infos` / `pics`），图片下载兼容两种来源。
- PC 接口请求携带 `x-xsrf-token`（从 Cookie 的 `XSRF-TOKEN` 提取），避免被判为未登录。

## 1.1.0 (2026-11-26)

- npm 包更名为作用域包 `@sxedward/koishi-plugin-weibo-qq-broadcast`，GitHub 仓库迁移至 `sxedward/sxedward-koishi-plugin-weibo-qq-broadcast`。
- 新增控制台扫码登录：在 Koishi 插件配置页通过 Puppeteer 打开微博登录页、提取二维码，扫码后自动保存 Cookie 到数据库。
- 新增 Cookie 状态实时显示：未登录 / 有效 / 已失效 / 检测失败，含账号昵称、UID、上次检测与更新时间。
- 新增 Cookie 失效自动通知：可通知订阅群/频道，并可额外私聊通知管理员，支持自定义文本与提醒冷却。
- 新增指令 `weiboqq.cookie`。

## 1.0.0

- 首次发布：面向 Koishi v4 QQ 官方机器人（`qq` / `qqguild`）的微博播报插件。
- 支持按平台名和 Bot ID 自动选择在线机器人，数据库保存每条订阅的最后微博 MID 去重。
- 支持图文推送、关键词白名单 / 屏蔽词黑名单、跳过转发、首次运行不推历史。
- 提供 `weiboqq.list` / `weiboqq.refresh` / `weiboqq.test` 调试指令。
