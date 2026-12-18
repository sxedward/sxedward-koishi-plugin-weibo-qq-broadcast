# @sxedward/koishi-plugin-weibo-qq-broadcast

微博动态播报插件，面向 Koishi v4 的 QQ 官方机器人适配器。

GitHub 仓库：https://github.com/sxedward/sxedward-koishi-plugin-weibo-qq-broadcast
问题反馈：https://github.com/sxedward/sxedward-koishi-plugin-weibo-qq-broadcast/issues · QQ 827679511

与常见的 OneBot 微博监控插件不同，本插件不写死 `onebot:QQ号`，而是按平台名和机器人 ID 自动选取 Koishi 中在线的官方 Bot，因此可以直接用于：

- `@koishijs/plugin-adapter-qq` 的 `qq` 平台：QQ 官方群机器人，目标 ID 是 `group_openid`，不是传统 QQ 群号。
- `@koishijs/plugin-adapter-qq` 的 `qqguild` 平台：QQ 频道机器人，目标 ID 是子频道 ID。

> **重要：官方 QQ 机器人一律填 OpenID，不是 QQ 号 / QQ 群号。** 本插件只面向官方机器人（`qq` / `qqguild`），不读取 OneBot 的数字 QQ 号。订阅目标、管理员和机器人 ID 都必须用 Koishi 的 `inspect` 指令在官方机器人处取得的 ID；把 QQ 号或 QQ 群号填进去会无法推送。详见「[官方 QQ 机器人的 ID 怎么填](#官方-qq-机器人的-id-怎么填)」。

## 参考项目

实现思路参考了以下 GitHub 项目：

- `moehuhu/weibo-monitor`：使用微博移动端 AJAX 接口拉取最新微博并定时轮询。
- `YyyCoco/koishi-weibo-post-monitor`：订阅项结构与推送流程。
- `WhiteBr1ck/koishi-plugin-weibo-fetcher`：订阅配置、图文拆分、去重与调试设计。
- `MingxiaGuo/koishi-plugin-weibo-notify`：控制台扫码登录、二维码提取与 Cookie 保存流程。

## 功能

- 定时拉取指定微博用户的最新动态，推送到多个群或频道。
- 同时支持 `qq` 与 `qqguild`，可为每个订阅单独指定平台和机器人 ID。
- 默认使用微博 PC 网页版 ajax 接口，可播报**粉丝可见微博**和**超话帖子**；并会自动展开长微博全文。
- 使用数据库保存每个订阅的最后一条微博 MID，重启后不会重复推送。
- 支持文本、原微博链接、图片下载后发送，并可附加**微博官方页面截图**（与手机客户端的单条微博界面一致，失败自动回退自绘卡片）。
- 支持关键词白名单、屏蔽词黑名单、跳过转发微博。
- 在 Koishi 控制台的插件配置页登录微博，支持**扫码登录**和**短信验证码登录**，自动获取并保存 Cookie。
- 控制台实时显示 Cookie 状态：未登录 / 有效 / 已失效 / 检测失败，并显示账号昵称、UID、上次检测与更新时间。
- **Cookie 自动续期**：登录保存的 Cookie 会按间隔（默认每 3 小时）自动刷新并保存新 Cookie；检测到失效时也会先尝试续期，续期失败才通知。可随时在登录面板点「立即续期」手动刷新。
- Cookie 续期失败或彻底失效时，自动通知配置的群/频道，并可额外私聊通知管理员。
- 首次运行默认只记录最新微博，不推送历史内容，可通过配置开启。
- 提供 `weiboqq.cookie`、`weiboqq.refresh`、`weiboqq.test`、`weiboqq.list` 管理指令。

## 安装

1. 安装并启用 Koishi 官方 QQ 适配器：

   ```bash
   npm i @koishijs/plugin-adapter-qq
   ```

2. 确保已启用数据库服务，例如：

   ```bash
   npm i koishi-plugin-database-sqlite
   ```

3. 如需使用扫码登录、短信登录或微博网页截图，安装并启用 Puppeteer 服务：

   ```bash
   npm i koishi-plugin-puppeteer
   ```

4. 从 Koishi 市场安装本插件（或使用命令行）：

   ```bash
   koishi add sxedward/weibo-qq-broadcast
   ```

   安装后在 Koishi 控制台启用即可。本插件的控制台前端已预构建在 `dist/` 目录。若修改了 `client/` 下的源码，可运行：

   ```bash
   npm install
   npm run build:console
   ```

## 控制台扫码登录

启用插件后，打开 Koishi 控制台的「插件配置」，找到本插件。配置页顶部会出现「微博 Cookie 登录」面板。**登录入口整合在同一个卡片里**：顶部两个标签为「扫码登录」和「短信登录 / 手动 Cookie」，手动填写 Cookie 作为一块常驻区域放在短信登录下方，无需切第三个标签；卡片顶部集中显示 OpenID 填写提示、Cookie 状态、当前账号、来源和更新时间。

扫码登录步骤：

1. 在「扫码登录」标签页点击「扫码登录 / 刷新二维码」。
2. 插件会通过 Puppeteer 打开微博登录页，自动切换到扫码登录并提取二维码。
3. 使用微博 App 扫码并确认登录。
4. 登录成功后 Cookie 会先经有效性实测，通过才保存到数据库，面板显示账号昵称、UID 和 Cookie 状态「有效」。

说明：每次点击「扫码登录 / 刷新二维码」都会先清除浏览器里残留的微博登录态，再重新提取新二维码，因此即使之前登录过、或想更换账号，也总能拿到一张可扫的新码。清理覆盖全域 Cookie（含 `.weibo.cn` 的 `SUB`、`.sina.com.cn` 的 SSO 登录态等跨域残留），避免换账号时被旧登录态带回；登录页自身的 XSRF 令牌会保留。登录成功后二维码区会显示「扫码登录成功」及当前账号；若未成功会显示具体原因。开启 `debug: true` 可在日志中看到每次清理的 Cookie 条数与域名。

公共按钮：

- `立即检查`：手动触发一次 Cookie 有效性检测。
- `立即续期`：用已保存的 Cookie 立即刷新并保存新 Cookie（扫码、短信、手动粘贴的 Cookie 都支持，需安装 koishi-plugin-puppeteer）。
- `清除 Cookie`：删除已保存的 Cookie。

Cookie 状态判断使用 `https://m.weibo.cn/api/config`，以 `data.login === true` 为有效依据（用户信息能取到就显示账号昵称，取不到也不影响有效性——微博该接口有时只返回 `uid`）。检测不到有效登录态时显示「已失效」。

## Cookie 自动续期

微博的登录 Cookie（`SUB` 等）有有效期，过期就会失效。插件会对**所有登录方式保存的 Cookie**自动续期：用 Puppeteer 打开微博、让服务端刷新登录态，取回新 Cookie，**先实测有效性，通过才覆盖保存到数据库**，并自动用于后续播报，全程无需人工干预。

- 触发时机：每 `autoRenewInterval` 分钟（默认 180，即 3 小时）主动续期一次；另外在「有效性检查」（默认每 30 分钟）中若发现失效，也会先尝试续期，成功则不发失效通知，失败才通知。
- 开关与间隔：在配置页「Cookie 与失效通知」中调整 `autoRenew`（是否开启，默认开）和 `autoRenewInterval`（续期间隔分钟数）。
- 面板显示：登录卡片顶部状态栏会显示「自动续期：已开启（每 N 分钟）」及「上次续期」时间，续期失败会显示具体原因。
- **三种登录方式都支持**：扫码登录、短信登录、手动粘贴整串 Cookie 都能静默续期。手动粘贴时，插件会把整串文本还原成带 `.weibo.com` 主域的 Cookie 对象（核心登录态 `SUB/SUBP` 就在该域下）用于注入浏览器；老版本保存的手动 Cookie 会在加载时自动补齐，无需重新粘贴。
- **限制**：自动续期依赖 Puppeteer（需安装并启用 `koishi-plugin-puppeteer`）；且只能在 Cookie **仍然有效**时刷新有效期——若 Cookie 已彻底失效、微博不再认，则无法续回，需重新扫码/短信登录或粘贴新的 Cookie。

三种登录方式拿到的 Cookie 在保存前都会**实测有效性**：只有验证有效才保存，无效会提示原因且不会覆盖已有的有效 Cookie。

> **Cookie 优先级**：通过登录面板（扫码 / 短信 / 手动验证）保存的 Cookie 优先；配置页「Cookie 与失效通知」里的 `cookie` 字段仅作兼容兜底，只有未登录时才生效。因此若曾在该字段填过旧 Cookie，也不会再覆盖你扫码登录的结果。面板的「来源」一栏会显示当前实际生效的是哪个。

> 若点击刷新后一直提示「当前还没有可用二维码」，多为微博登录页改版导致二维码元素识别失败。可在高级设置里开启 `debug: true` 并重新点一次扫码登录，Koishi 日志会打印当前登录页的 URL、标题和正文摘要，便于定位；同时也可改用「短信登录」标签页。

## 短信验证码登录

在控制台登录面板的「短信登录」标签页：

1. 输入手机号，点击「获取验证码」。
2. 插件会通过 Puppeteer 打开微博登录页，切到短信登录、填入手机号并请求验证码。
3. 收到短信后，在「短信验证码」输入框填入验证码，点击「登录」。
4. 登录成功后会实测 Cookie 有效性，验证有效才保存到数据库，面板显示「Cookie 已验证有效」与当前账号昵称；若验证未通过会提示原因，且不会覆盖已有 Cookie。

注意事项：

- 需要安装并启用 `koishi-plugin-puppeteer`。
- 短信登录会话只保存在内存中，默认 10 分钟内有效；超时需重新获取验证码。重新点击「获取验证码」会开启新会话。
- 未注册手机号验证通过后会由微博自动注册，请以微博平台实际规则为准。
- 手机号登录同样受微博风控影响；若请求频繁被拦截，可改用扫码登录。

## 手动填写 Cookie

在登录面板「短信登录 / 手动 Cookie」标签页下方的「手动填写 Cookie」区域粘贴 weibo.com 的完整 Cookie，点击「验证并保存」：

- 插件会立即请求微博接口验证，只有验证有效才保存，并显示对应账号昵称。
- 验证无效会提示具体原因（如 Cookie 已失效、不完整），不会覆盖已保存的有效 Cookie。
- 支持带 `Cookie:` 前缀粘贴，也会自动识别其中的 `XSRF-TOKEN`。
- 面板保存的 Cookie 优先于配置页 `cookie` 字段，登录成功后会自动生效，无需清空配置页。

## 微博截图

开启 `screenshot: true`（或在单个订阅里单独开启）后，每条播报会额外附带一张微博截图，**外观与微博官方手机客户端的单条微博页面一致**：真实头像、昵称与认证、发布时间与来源客户端、超话/地区标签、正文、配图、转发内容和底部互动数据。

截图方式分两级，自动切换：

1. **官方详情页截图（优先）**：用 Puppeteer 打开微博官方单条微博页 `m.weibo.cn/detail/{mid}`，注入已保存的登录 Cookie 后精确截取这条微博的卡片本体。因为是微博自己渲染的，样式与原帖完全一致，超话、粉丝可见内容也能正常显示。截图只保留正文、配图与底部互动数据（转发 / 评论数 / 点赞数），**不含评论正文**，也不会把评论区一起截进去。
2. **自绘卡片兜底**：若官方详情页被风控拦截、页面改版或 Cookie 无法识别登录态，会自动回退到插件本地渲染的卡片——按微博原版还原了真实头像、认证 V / 皇冠、昵称配色、时间来源、官方表情图与原版底部图标，观感与真实页面一致，保证不会什么都不发。

**截图样式（`screenshotStyle`）**：可选 `mobile`（手机客户端窄卡片，默认，宽 430）或 `desktop`（电脑网页版宽卡片，宽 900），同一套布局，可在全局或单个订阅里设置。单图保持原图宽高比完整显示并设高度上限，不会因竖图被拉得过长；多图按九宫格正方形缩略。图片优先取微博原图（`original / mw2000`），以 2 倍像素密度渲染，保证清晰度。

- 需要安装并启用 `koishi-plugin-puppeteer`；未安装时会自动跳过截图，不影响文字和图片播报。
- 官方详情页截图依赖有效的登录 Cookie：请先在登录面板扫码/短信登录（或填入有效 Cookie），否则会回退到自绘卡片。
- `screenshotWidth` 控制截图宽度（默认 430 像素，手机宽度），高度按内容自适应；设为更大值接近平板排版。
- 截图与原图可能同时发送；若只想保留截图，可把 `sendImages` 设为 `false`。

## 超话帖子与粉丝可见微博

插件默认使用微博 PC 网页版的 `ajax/statuses/mymblog` 接口抓取（配置项 `apiMode: pc`）。相比旧的移动端接口，它能拿到受限博主的完整内容，是播报这两类微博的关键：

- **超话帖子**：微博用户在超话内发的帖子同样出现在其时间线里，带 `region_name` 字段。插件会识别该字段并在播报标题上标注 `超话：#超话名#`。超话帖子通常是长文本，插件会自动拉取全文。
- **粉丝可见微博**：前提条件是**扫码登录的微博账号必须是该博主的粉丝**。满足此条件时，PC 接口会返回完整正文并正常播报。若登录账号不是粉丝，微博只会返回「因用户隐私设置你看不到」的占位内容，插件会识别并跳过，不会播报错乱提示。
- **长文本展开**：时间线接口给的 `text` 会被截断，插件默认按 MID 调用全文接口补全正文（移动端 `statuses/extend` 失败会自动回退到 PC 端 `statuses/longtext`）。可通过 `expandLongText: false` 关闭。

如果没有通过控制台登录（或只手动填了不完整的 Cookie），PC 接口会返回 `ok=-100`，此时不会有任何播报。建议使用控制台扫码登录或短信登录，保证 Cookie 完整且包含 `XSRF-TOKEN`。

接口可用 `apiMode` 切换：

| 值 | 说明 |
| --- | --- |
| `pc` | 默认值。仅用 PC 接口，能播报粉丝可见与超话长文，需要登录 Cookie。 |
| `auto` | 先试 PC 接口，失败时自动回退到旧移动端接口。 |
| `mobile` | 仅用旧移动端接口，不需要登录，但看不到粉丝可见微博和长文全文。 |

## 插件设置页

在 Koishi 控制台的插件配置页里，设置项按以下分组展示：

- **微博 Cookie 登录**：页面顶部的登录卡片，扫码登录 / 短信登录、Cookie 状态与账号信息都在这里（需安装 `koishi-plugin-puppeteer`）。
- **订阅与轮询**：默认展开，包含订阅列表和轮询间隔。
- **推送内容**：默认折叠，链接、图片、截图、@全体成员等。
- **Cookie 与失效通知**：默认折叠，手动 Cookie、检查间隔、通知目标等。
- **高级设置**：默认折叠，平台、机器人 ID、抓取接口、长文展开、调试日志。

分组只改变展示方式，不改动配置结构，已有配置无需迁移。订阅项里的 `platform` / `selfId` / `showLink` / `sendImages` / `maxImages` / `mentionAll` / `screenshot` / `screenshotStyle` 是可选的覆盖项：**留空即使用全局设置**（旧版本即使留空也会被订阅项默认值盖住，导致全局设置不生效，本版本已修正）。

## 配置示例

```yaml
plugins:
  weibo-qq-broadcast:
    cookie: ''
    platform: qq
    selfId: ''
    updateInterval: 5
    apiMode: pc
    expandLongText: true
    screenshot: false
    screenshotStyle: mobile
    screenshotWidth: 430
    cookieCheckInterval: 30
    expiryNotify: true
    expiryNotifyChannels: []
    adminUsers: []
    expiryNoticeText: ''
    expiryNotifyCooldown: 720
    pushOnFirstPoll: false
    showLink: true
    sendImages: true
    maxImages: 4
    mentionAll: false
    debug: false
    subscriptions:
      - uid: '2803301701'
        name: 人民日报
        channels:
          - 'YOUR_GROUP_OPENID'
        platform: qq
        keywords: []
        blockwords: []
        skipForward: false
```

其中 `channels` 的 `YOUR_GROUP_OPENID` 用 `@机器人 inspect` 返回的 **Guild ID（群 OpenID）** 替换——是那串字母数字，不是 QQ 群号；`adminUsers` 填 User ID，`selfId` 填 Self ID（AppID），详见「[官方 QQ 机器人的 ID 怎么填](#官方-qq-机器人的-id-怎么填)」。

如果要推送到 QQ 频道，把 `platform` 改为 `qqguild`，`channels` 填子频道 ID。也可以在单个订阅里覆盖全局 `platform` 和 `selfId`，实现多个机器人、多个平台混合推送。

## 配置项说明

*订阅与轮询*

| 配置项 | 说明 |
| --- | --- |
| `subscriptions` | 订阅列表。必填项 `uid`（微博 UID）、`channels`（**群 OpenID**，不是 QQ 群号）；可选 `name`、`keywords`、`blockwords`、`skipForward`，以及覆盖全局的 `platform` / `selfId` / `showLink` / `sendImages` / `maxImages` / `mentionAll` / `screenshot` / `screenshotStyle`（留空即用全局值）。 |
| `updateInterval` | 轮询间隔，单位分钟，范围 1 到 1440，默认 5。 |

*推送内容*

| 配置项 | 说明 |
| --- | --- |
| `pushOnFirstPoll` | 首次运行或新增订阅时是否推送当前最新微博。默认关闭。 |
| `showLink` | 是否在文本末尾附上 `m.weibo.cn` 原微博链接。 |
| `sendImages` | 是否下载并发送图片。 |
| `maxImages` | 每条微博最多发送几张图片，范围 0 到 9，默认 4。 |
| `mentionAll` | 是否 @全体成员。仅 `qqguild` 会生成真正的 @；`qq` 官方群会降级为纯文本提示。 |
| `screenshot` | 播报时是否附加微博截图，默认关闭；需 Puppeteer。优先截取官方手机详情页，失败回退自绘卡片。 |
| `screenshotStyle` | 截图样式：`mobile`=手机客户端版（默认，窄卡片宽 430），`desktop`=电脑网页版（宽卡片宽 900）。只显示转发/评论/点赞数量，不含评论正文。 |
| `screenshotWidth` | 截图宽度（像素），默认 430（手机宽度），高度自适应。 |

*Cookie 与失效通知*

| 配置项 | 说明 |
| --- | --- |
| `cookie` | 手动 Cookie（兼容旧配置，可选）。仅当未通过登录面板登录时才使用；登录面板（扫码 / 短信 / 手动验证）保存的 Cookie 优先于此项，不会被它覆盖。推荐直接在登录面板的「手动填写 Cookie」区域粘贴并验证。 |
| `cookieCheckInterval` | Cookie 有效性检查间隔，单位分钟，默认 30。 |
| `expiryNotify` | Cookie 失效时是否发送通知。 |
| `expiryNotifyChannels` | 失效通知目标。留空则通知所有订阅的群/频道。 |
| `adminUsers` | 额外私聊通知的管理员列表，填 inspect 的用户 OpenID（User ID），不是 QQ 号。 |
| `expiryNoticeText` | 自定义失效通知文本。 |
| `expiryNotifyCooldown` | Cookie 持续失效时重复提醒的最小间隔，单位分钟，默认 720。 |

*高级设置*

| 配置项 | 说明 |
| --- | --- |
| `platform` | 默认平台，`qq` 或 `qqguild`。 |
| `selfId` | 默认机器人 ID，填 inspect 的 Self ID（AppID），不是机器人 QQ 号。留空则自动选择该平台下第一个在线 Bot。 |
| `apiMode` | 抓取接口：`pc`（默认，支持粉丝可见/超话长文，需登录）、`auto`（PC 失败回退移动端）、`mobile`（旧移动端接口）。 |
| `expandLongText` | 是否自动展开长微博全文，默认开启。 |
| `debug` | 是否输出详细调试日志。 |

## 指令

| 指令 | 权限 | 说明 |
| --- | --- | --- |
| `weiboqq.cookie` | 2 | 检查并播报当前 Cookie 状态。 |
| `weiboqq.list` | 1 | 查看当前订阅列表。 |
| `weiboqq.refresh` | 2 | 立即按正常去重逻辑检查一次更新。 |
| `weiboqq.test` | 2 | 强制把每个订阅的最新一条微博推送到目标，用于调试，不改变去重状态。 |

## 官方 QQ 机器人的 ID 怎么填

**一句话：全部填 OpenID，不要填 QQ 号，也不要填 QQ 群号。** 官方机器人（adapter-qq）与 OneBot/NapCat 是两套不同的用户与群身份体系：同一个 QQ 号在 `onebot` 和 `qq` 平台下是两条独立记录，QQ 号在官方平台这边认不出来。

在**官方机器人**所在群里 `@机器人 inspect`（需安装 `inspect` 插件），把返回的字段按下表填入设置页：

| inspect 字段 | 填到哪个配置项 | 说明 |
| --- | --- | --- |
| `Guild ID`（即 `group_openid` / 群 OpenID） | 订阅项 `channels`、`expiryNotifyChannels` | 一串字母数字，**不是** QQ 群号。qq 平台下 Channel ID 与 Guild ID 相同，填一个即可 |
| `User ID`（用户 OpenID） | `adminUsers`（管理员，多行填写） | **不是** QQ 号 |
| `Self ID`（即 AppID） | 高级设置 `selfId`（机器人 ID） | 开放平台「开发设置」里的 AppID，**不是**机器人 QQ 号；也可以留空自动选择在线 Bot |
| `Platform` | 高级设置 `platform` | 官方群机器人为 `qq`，频道机器人为 `qqguild` |

要点：

- 这些 ID 因机器人而异，**在 NapCat / OneBot 那边拿到的 QQ 号、QQ 群号在这里无效**。
- `selfId` 留空时插件会自动选用该平台下第一个在线 Bot，只有一个机器人时推荐留空。
- 若 `@机器人 inspect` 没有返回，先确认官方机器人在群里、且你 @ 了它（官方群机器人默认只处理 @ 它的消息）。
- 填错时典型现象：管理命令正常但推送失败，日志出现「未找到在线机器人」或发送失败。设置页顶部的提示和日志面板可辅助核对。

## QQ 官方机器人注意事项

- QQ 官方群机器人使用的是 `group_openid`（OpenID），不是 QQ 群号。用 `inspect` 在官方机器人处获取，见上一节。
- 官方机器人默认只处理群里 `@它` 的消息；管理指令需要 @ 机器人，且执行者要有足够的 Koishi 权限（`authority`，与 QQ 群里的头衔无关，需在 Koishi 数据库或 `changeauth` 类插件中授予）。
- QQ 官方机器人发送主动消息受官方平台规则和频率限制约束（认证 Bot 60 条/分、未认证 30 条/分，单群每天上限 1000 条）。推送失败时请查看 Koishi 控制台日志里的完整错误（含 `code` / `retcode`），确认是否被限流或超出回复次数。
- 微博接口属于非官方公开接口，字段和访问策略可能变化。出现 `ok != 1`、418 或内容为空时，可尝试重新扫码登录或增大轮询间隔。
- 扫码登录依赖 Puppeteer。服务器无图形环境也可使用，二维码会直接显示在 Koishi 控制台。若长时间提取不到二维码，多为微博登录页改版或风控拦截，可开启 `debug: true` 查看页面诊断，或改用短信登录。
- Cookie 和登录态属于敏感信息，仅保存在 Koishi 数据库中，请勿把导出的数据库或配置提交到公开仓库。
- 本插件仅供学习和个人使用，请遵守微博和 QQ 平台的相关协议，控制轮询频率。

## 许可证

MIT
