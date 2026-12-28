'use strict'

// koishi-plugin-weibo-qq-broadcast
// 参考实现：
// - moehuhu/weibo-monitor：m.weibo.cn 移动端 AJAX 拉取 + 定时轮询思路
// - YyyCoco/koishi-weibo-post-monitor：订阅项与推送流程
// - WhiteBr1ck/koishi-plugin-weibo-fetcher：订阅配置、图文拆分、去重与调试思路
// - MingxiaGuo/koishi-plugin-weibo-notify：控制台扫码登录、二维码提取与 Cookie 保存流程
//
// 与 OneBot 插件的关键区别：
// - 不写死 onebot:<QQ号>，而是按 platform / selfId 自动挑选 Koishi 中在线的 QQ 官方 Bot
// - 同时支持 qq（QQ 群，目标是 group_openid）和 qqguild（QQ 频道，目标是频道 ID）
// - Cookie 可在 Koishi 控制台插件配置页扫码登录后自动获取，并保存到数据库
// - 使用数据库保存每个订阅的 last mid，避免重启后重复推送

const path = require('node:path')
const { Logger, Schema, h, sleep } = require('koishi')
const { WEIBO_EMOTION_BASE, WEIBO_EMOTIONS } = require('./emotions')

const name = 'weibo-qq-broadcast'
const PKG_VERSION = require('../package.json').version
const logger = new Logger(name)

// 控制台设置页的「插件日志」面板读取这里的历史记录。只保留最近若干条，避免长时间运行后无限增长。
const LOG_HISTORY_LIMIT = 200
const logHistory = []

const stringifyLogArg = (value) => {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack || value.message
  try { return JSON.stringify(value) } catch { return String(value) }
}

// 把本插件的日志同时写入内存缓冲区，不影响原本输出到 Koishi 控制台的行为。
for (const level of ['info', 'warn', 'error', 'debug']) {
  const original = typeof logger[level] === 'function' ? logger[level].bind(logger) : null
  if (!original) continue
  logger[level] = (...args) => {
    logHistory.push({ time: Date.now(), level, message: args.map(stringifyLogArg).join(' ') })
    if (logHistory.length > LOG_HISTORY_LIMIT) {
      logHistory.splice(0, logHistory.length - LOG_HISTORY_LIMIT)
    }
    original(...args)
  }
}

const LOGIN_SCHEMA_ROLE = 'weibo-qq-broadcast-login'
const API_PREFIX = '/weibo-qq-broadcast/api'
const LOGIN_URL = 'https://passport.weibo.com/'
const WEIBO_CONFIG_API = 'https://m.weibo.cn/api/config'
const WEIBO_CONTAINER_API = 'https://m.weibo.cn/api/container/getIndex'
// PC 端 ajax 接口：带完整 Cookie 才能看到「仅粉丝可见」等受限微博，字段也更全（text_raw / pic_infos / region_name）
const WEIBO_PC_API = 'https://www.weibo.com/ajax/statuses/mymblog'
// 长文本展开接口：时间线里的 text 会被截断，需按 mid 拉取完整正文
const WEIBO_EXTEND_API = 'https://m.weibo.cn/statuses/extend'
const WEIBO_LONGTEXT_API = 'https://www.weibo.com/ajax/statuses/longtext'
const COOKIE_TABLE = 'weibo_qq_broadcast_cookie'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'

// 微博登录页接入了有盾 / wbBotDetector 风控，Puppeteer 默认特征（HeadlessChrome UA、
// navigator.webdriver=true、无 plugins/languages）容易被判为自动化，导致二维码不渲染或弹验证码。
// 打开登录相关页面前统一设置：真实 UA + 桌面视口 + 抹掉常见自动化标记。
async function prepareLoginPage(page) {
  try {
    await page.setUserAgent(UA)
  } catch {}
  try {
    await page.setViewport({ width: 1280, height: 900, deviceScaleFactor: 1 })
  } catch {}
  try {
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
      Object.defineProperty(navigator, 'languages', { get: () => ['zh-CN', 'zh', 'en'] })
      Object.defineProperty(navigator, 'platform', { get: () => 'Win32' })
      if (!window.chrome) window.chrome = {}
    })
  } catch {}
}

module.exports.name = name
module.exports.inject = {
  required: ['http', 'database'],
  optional: ['console', 'server', 'puppeteer'],
}

const LoginPanel = Schema.object({}).role(LOGIN_SCHEMA_ROLE).description('微博 Cookie 登录')

// 订阅项：覆盖全局的字段一律不设 default，未填写时回退到全局设置。
// 旧配置里已保存的值仍然生效，因此完全向后兼容。
const SubscriptionSchema = Schema.object({
  uid: Schema.string()
    .required()
    .description('微博用户 UID，即 weibo.com/u/ 后面的数字。'),

  name: Schema.string()
    .default('')
    .description('备注名，仅用于日志和列表显示。'),

  channels: Schema.array(Schema.string())
    .role('table')
    .description('接收推送的目标列表。官方 QQ 机器人请填 inspect 返回的群 OpenID（Guild ID，一串字母数字），不是 QQ 号也不是 QQ 群号；qqguild 平台填子频道 ID。'),

  keywords: Schema.array(Schema.string())
    .default([])
    .description('关键词白名单。留空表示不按关键词过滤。'),

  blockwords: Schema.array(Schema.string())
    .default([])
    .description('屏蔽词黑名单，命中则不推送。'),

  skipForward: Schema.boolean()
    .default(false)
    .description('是否跳过转发微博。'),

  platform: Schema.union(['qq', 'qqguild'])
    .description('覆盖全局：该订阅使用的平台，留空则用全局设置。'),

  selfId: Schema.string()
    .description('覆盖全局：机器人 ID，填 inspect 的 Self ID（即 AppID），不是机器人 QQ 号；留空则用全局设置或自动选择。'),

  showLink: Schema.boolean()
    .description('覆盖全局：是否附带原微博链接。'),

  sendImages: Schema.boolean()
    .description('覆盖全局：是否发送图片。'),

  maxImages: Schema.natural()
    .min(0)
    .max(9)
    .description('覆盖全局：最多发送几张图片。'),

  mentionAll: Schema.boolean()
    .description('覆盖全局：是否 @全体成员。'),

  screenshot: Schema.boolean()
    .description('覆盖全局：该订阅播报时是否附加微博截图（需 Puppeteer，优先官方详情页）。'),

  screenshotStyle: Schema.union(['mobile', 'desktop'])
    .description('覆盖全局：截图样式。mobile=手机客户端窄卡片，desktop=电脑网页版宽卡片；留空用全局设置。'),
}).description('订阅项')

// 配置分组：数据结构保持扁平（intersect 会合并各分组字段），
// 仅把次要选项折叠起来，减少设置页的默认视觉复杂度。已有配置完全兼容。
const CoreGroup = Schema.object({
  subscriptions: Schema.array(SubscriptionSchema).role('table').description('微博订阅列表'),
  updateInterval: Schema.number().min(1).max(1440).default(5)
    .description('轮询间隔，单位：分钟。'),
}).description('订阅与轮询')

const ContentGroup = Schema.object({
  pushOnFirstPoll: Schema.boolean().default(false)
    .description('首次运行或新增订阅时是否推送当前最新微博。默认只记录，不推送，避免刷屏。'),
  showLink: Schema.boolean().default(true)
    .description('是否在文本末尾附上原微博链接。'),
  sendImages: Schema.boolean().default(true)
    .description('是否下载并发送微博图片。'),
  maxImages: Schema.natural().min(0).max(9).default(4)
    .description('单条微博最多发送几张图片。'),
  mentionAll: Schema.boolean().default(false)
    .description('是否 @全体成员。仅 qqguild 平台会真正 @；qq 官方群会降级为纯文本提示。'),
  screenshot: Schema.boolean().default(false)
    .description('播报时附加微博截图（需 koishi-plugin-puppeteer）：优先截取微博官方手机详情页（与原帖界面一致），失败时回退为插件自绘卡片。'),
  screenshotStyle: Schema.union(['mobile', 'desktop']).default('mobile')
    .description('截图样式：mobile=手机客户端版（窄卡片，头像+昵称+时间+正文+配图+底部转发/评论/点赞数）；desktop=电脑网页版（宽卡片，同款布局）。只显示转发评论点赞数量，不含评论正文。'),
  screenshotWidth: Schema.number().min(360).max(1200).default(430)
    .description('截图宽度（像素），高度按内容自适应。手机客户端版建议 430，电脑网页版建议 900。'),
}).description('推送内容').collapse()

const CookieGroup = Schema.object({
  // 旧配置里的 cookie 仍然生效（getCookie 兜底读取），但界面入口统一到登录面板，
  // 用 hidden 保留字段值、不再重复显示一个输入框。
  cookie: Schema.string().role('hidden').default('')
    .description('旧配置兼容字段，已隐藏。手动填写 Cookie 请在「微博 Cookie 登录」面板的「手动填写 Cookie」标签页操作。'),
  cookieCheckInterval: Schema.number().min(1).max(1440).default(30)
    .description('Cookie 有效性检查间隔，单位：分钟。'),
  autoRenew: Schema.boolean().default(true)
    .description('自动续期：用已保存的登录 Cookie 定期刷新并自动保存新 Cookie（需 koishi-plugin-puppeteer，且 Cookie 由扫码/短信登录获取）。仅手动填写的整串 Cookie 无法静默续期。'),
  autoRenewInterval: Schema.number().min(1).max(720).default(180)
    .description('自动续期间隔，单位：分钟（默认 180 = 每 3 小时）。续期成功会保存到数据库并自动用于后续播报。'),
  expiryNotify: Schema.boolean().default(true)
    .description('Cookie 失效时是否发送通知。'),
  expiryNotifyChannels: Schema.array(Schema.string()).default([])
    .description('Cookie 失效通知目标，填群 OpenID（不是 QQ 群号）。留空则通知所有订阅的频道/群。'),
  adminUsers: Schema.array(Schema.string()).default([])
    .description('Cookie 失效时额外私聊通知的管理员列表，填 inspect 返回的用户 OpenID（User ID），不是 QQ 号。'),
  expiryNoticeText: Schema.string().role('textarea').default('')
    .description('自定义失效通知文本。留空则使用内置文本。'),
  expiryNotifyCooldown: Schema.number().min(1).max(10080).default(720)
    .description('Cookie 持续失效时重复提醒的最小间隔，单位：分钟。'),
}).description('Cookie 与失效通知').collapse()

const AdvancedGroup = Schema.object({
  platform: Schema.union(['qq', 'qqguild']).default('qq')
    .description('默认推送平台。qq = QQ 官方群机器人（目标填 inspect 的群 OpenID / Guild ID，不是 QQ 群号）；qqguild = QQ 频道机器人（填频道 ID）。'),
  selfId: Schema.string().default('')
    .description('默认机器人 ID，填 inspect 的 Self ID（AppID），不是机器人 QQ 号；留空则自动选择该平台下第一个在线 Bot。'),
  apiMode: Schema.union(['pc', 'mobile', 'auto']).default('pc')
    .description('微博接口：pc = PC 网页 ajax 接口（推荐，可播报粉丝可见微博与超话长文）；mobile = 旧移动端接口；auto = 先 PC 失败再回退移动端。'),
  expandLongText: Schema.boolean().default(true)
    .description('自动展开长微博全文（超话长文常见）。'),
  debug: Schema.boolean().default(false)
    .description('是否输出详细调试日志。'),
}).description('高级设置').collapse()

module.exports.Config = Schema.intersect([
  LoginPanel,
  CoreGroup,
  ContentGroup,
  CookieGroup,
  AdvancedGroup,
]).description('微博播报（QQ 官方机器人）配置')

function getCookie(config, state) {
  // 登录面板（扫码 / 短信 / 手动验证）成功保存的 Cookie 优先。
  // 配置页的 cookie 字段仅作兜底：它在早期版本里是唯一入口，现在推荐用登录面板；
  // 若两者并存，以最近一次登录操作保存的为准，避免"扫码成功却仍显示旧 Cookie 失效"。
  return String(state.cookie || '').trim() || String(config.cookie || '').trim()
}

function extractXsrfToken(payload) {
  if (!payload) return ''
  if (Array.isArray(payload)) {
    const token = payload.find((item) => item?.name === 'XSRF-TOKEN' || item?.name === 'XSRF')
    return String(token?.value || '')
  }
  const match = String(payload).match(/(?:^|;\s*)XSRF-TOKEN=([^;]+)/i)
  return match ? decodeURIComponent(match[1]) : ''
}

function buildHeaders(config, state, referer, options = {}) {
  const headers = {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Referer: referer || 'https://m.weibo.cn/',
    'User-Agent': UA,
  }
  if (options.mobile) headers['mweibo-pwa'] = '1'
  if (options.xhr) headers['X-Requested-With'] = 'XMLHttpRequest'

  const cookie = getCookie(config, state)
  if (cookie) {
    headers.Cookie = cookie
    // PC ajax 接口要求 XSRF token，否则可能被判为未登录（ok=-100）
    // 扫码保存的 cookie 对象里带 XSRF-TOKEN；手动填写的整串 Cookie 里也可能含它
    const xsrf = extractXsrfToken(options.mobile || options.xhr ? state.cookies : null) || extractXsrfToken(cookie)
    if (xsrf) headers['x-xsrf-token'] = xsrf
  }
  return headers
}

// 把 PC / 移动端两套字段归一化到统一结构，方便后续处理
function normalizePost(raw, source) {
  if (!raw || typeof raw !== 'object') return null
  const mid = getMid(raw)
  if (!mid) return null

  const user = raw.user || {}
  const regionName = String(raw.region_name || raw.regionName || '').trim()
  // PC 用 text_raw，移动端用 raw_text；两者都缺失时再退回 HTML 的 text
  const fullText = String(source === 'pc'
    ? (raw.text_raw ?? raw.text ?? '')
    : (raw.raw_text ?? raw.text ?? ''))
  const text = fullText.trim() || stripHtml(raw.text ?? '')
  const isLong = raw.isLongText === true || raw.isLongText === 1 || /全文|展开/.test(String(raw.text || ''))

  return {
    mid,
    source,
    raw,
    user,
    author: String(user.screen_name || user.name || '微博用户').trim(),
    text,
    isLong,
    regionName,
    visible: raw.visible || null,
    createdAt: String(raw.created_at || ''),
    retweeted: raw.retweeted_status ? normalizePost(raw.retweeted_status, source) : null,
    picIds: Array.isArray(raw.pic_ids) ? raw.pic_ids.map(String) : [],
    picInfos: raw.pic_infos || {},
    pics: Array.isArray(raw.pics) ? raw.pics : [],
  }
}

// m.weibo.cn 时间线在未登录/非粉丝时，会把受限微博替换成占位卡片，必须过滤掉
function isPlaceholderPost(post) {
  if (!post) return true
  const text = String(post.text || '')
  const user = post.user || {}
  const hasAuthor = Boolean(user.id ?? user.idstr ?? user.screen_name)
  if (!post.picIds.length && !post.pics.length && !Object.keys(post.picInfos).length && !hasAuthor) return true
  // 只匹配微博系统生成的完整提示句式，避免把正文里提到「粉丝可见」的正常微博误判为占位
  return [
    '因用户隐私设置，你看不到这条微博',
    '由于用户隐私设置，你看不到这条微博',
    '你当前无法查看这条微博',
    '该微博因用户设置为仅粉丝可见',
    '这条微博仅粉丝可见',
    '该微博已被作者删除',
    '很抱歉，你看不到这条微博',
  ].some((marker) => text.includes(marker))
}

async function expandLongText(ctx, config, state, post) {
  if (!config.expandLongText || !post.isLong) return post.text

  // 先试移动端 extend，再试 PC longtext；两者取先成功的完整正文
  const attempts = [
    {
      url: WEIBO_EXTEND_API,
      headers: buildHeaders(config, state, `https://m.weibo.cn/status/${post.mid}`, { mobile: true, xhr: true }),
      pick: (payload) => payload?.data?.longTextContent,
    },
    {
      url: WEIBO_LONGTEXT_API,
      headers: buildHeaders(config, state, `https://weibo.com/${post.user?.id ?? ''}/${post.mid}`, { xhr: true }),
      pick: (payload) => payload?.data?.longTextContent || payload?.longTextContent,
    },
  ]

  for (const attempt of attempts) {
    try {
      const response = await ctx.http(attempt.url, {
        method: 'GET',
        params: { id: post.mid },
        headers: attempt.headers,
        responseType: 'json',
        timeout: 15000,
      })
      const payload = parseLooseJson(response.data)
      const html = attempt.pick(payload)
      if (html) {
        const expanded = stripHtml(html)
        if (expanded) return expanded
      }
    } catch (error) {
      if (config.debug) logger.info(`展开长文本失败（${post.mid}，${attempt.url}）：${error.message}`)
    }
  }
  return post.text
}

async function fetchPcPosts(ctx, config, state, uid) {
  if (!getCookie(config, state)) {
    throw new Error('PC 接口需要登录 Cookie，请先在插件配置页扫码登录')
  }
  const response = await ctx.http(WEIBO_PC_API, {
    method: 'GET',
    params: { uid, page: 1, feature: 0 },
    headers: buildHeaders(config, state, `https://weibo.com/u/${uid}`, { xhr: true }),
    responseType: 'json',
    timeout: 20000,
  })
  const payload = parseLooseJson(response.data)
  if (payload.ok !== 1) {
    throw new Error(`PC 微博接口返回异常：ok=${payload.ok ?? 'unknown'}${payload.msg ? ` msg=${payload.msg}` : ''}`)
  }
  const list = payload.data?.list
  if (!Array.isArray(list)) return []
  return list.map((item) => normalizePost(item, 'pc')).filter(Boolean)
}

async function fetchMobilePosts(ctx, config, state, uid) {
  const response = await ctx.http(WEIBO_CONTAINER_API, {
    method: 'GET',
    params: {
      type: 'uid',
      value: uid,
      containerid: `107603${uid}`,
    },
    headers: buildHeaders(config, state, `https://weibo.com/u/${uid}`, { mobile: true, xhr: true }),
    responseType: 'json',
    timeout: 20000,
  })

  const payload = parseLooseJson(response.data)
  if (payload.ok !== 1) {
    throw new Error(`微博接口返回异常：ok=${payload.ok ?? 'unknown'}`)
  }

  const cards = payload.data?.cards
  if (!Array.isArray(cards)) return []
  return cards
    .map((card) => normalizePost(card?.mblog, 'mobile'))
    .filter(Boolean)
}

function parseLooseJson(payload) {
  if (payload && typeof payload === 'object') return payload
  const text = String(payload ?? '')
  const start = text.indexOf('{')
  if (start < 0) throw new Error('微博接口响应中未找到 JSON 数据')
  return JSON.parse(text.slice(start))
}

function decodeEntities(input) {
  return String(input ?? '').replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, entity) => {
    if (entity[0] === '#') {
      const hex = entity[1]?.toLowerCase() === 'x'
      const code = parseInt(hex ? entity.slice(2) : entity.slice(1), hex ? 16 : 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : match
    }
    const map = {
      amp: '&',
      apos: "'",
      gt: '>',
      hellip: '…',
      lt: '<',
      mdash: '—',
      nbsp: ' ',
      ndash: '–',
      quot: '"',
    }
    return map[entity.toLowerCase()] ?? match
  })
}

function stripHtml(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(?:p|div|li)>/gi, '\n')
      .replace(/<img[^>]*alt=["']([^"']*)["'][^>]*>/gi, '$1')
      .replace(/<[^>]*>/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n'),
  ).trim()
}

function getMid(post) {
  return String(post?.mid ?? post?.id ?? post?.bid ?? '').trim()
}

function isPinned(post) {
  const source = post?.raw || post || {}
  return Number(source.is_top ?? 0) === 1 || Boolean(source.isTop)
}

function getPostText(post) {
  if (!post) return ''
  // 归一化后的对象用 text（已是全文）；原始对象仍兼容 raw_text / text
  if (post.text != null && post.raw != null) return String(post.text || '').trim()
  return String(post.raw_text ?? post.text_raw ?? '').trim() || stripHtml(post.text ?? '')
}

function getRetweeted(post) {
  return post?.retweeted || post?.retweeted_status || null
}

function getSearchText(post) {
  if (!post) return ''
  const parts = [getPostText(post)]
  const retweeted = getRetweeted(post)
  if (retweeted) {
    parts.push(getPostText(retweeted))
    parts.push(String(retweeted.author || retweeted.user?.screen_name || ''))
  }
  if (post.regionName) parts.push(post.regionName)
  return parts.filter(Boolean).join('\n')
}

function matchesFilters(sub, post) {
  if (sub.skipForward && getRetweeted(post)) return false

  const text = getSearchText(post)
  const blockwords = (sub.blockwords || []).map((word) => String(word).trim()).filter(Boolean)
  if (blockwords.some((word) => text.includes(word))) return false

  const keywords = (sub.keywords || []).map((word) => String(word).trim()).filter(Boolean)
  if (keywords.length && !keywords.some((word) => text.includes(word))) return false

  return true
}

function normalizeUrl(rawUrl) {
  if (!rawUrl) return ''
  const url = String(rawUrl).trim()
  if (!url || url === 'false' || url === 'true' || url === 'null' || url.startsWith('javascript:')) return ''
  try {
    return new URL(url.startsWith('//') ? `https:${url}` : url, 'https://m.weibo.cn/').toString()
  } catch {
    return ''
  }
}

function getImageUrls(post) {
  const result = []

  // PC 接口：pic_infos 是以 pic_id 为键的对象，pic_ids 决定顺序
  const picInfos = post?.picInfos || post?.pic_infos || {}
  const picIds = post?.picIds || (Array.isArray(post?.pic_ids) ? post.pic_ids.map(String) : [])
  if (Object.keys(picInfos).length) {
    const ids = picIds.length ? picIds : Object.keys(picInfos)
    for (const pid of ids) {
      const info = picInfos[pid] || {}
      // 优先原图：original/mw2000 分辨率最高，其次 large，最后退回缩略图
      const url = normalizeUrl(info?.original?.url || info?.mw2000?.url || info?.large?.url || info?.url || info?.thumbnail)
      if (url) result.push(url)
    }
  }

  // 移动端接口：pics 数组
  const pics = Array.isArray(post?.pics) ? post.pics : []
  if (!result.length) {
    if (Array.isArray(post?.pic_ids) && post.pic_ids.length) {
      for (const pid of post.pic_ids) {
        const pic = pics.find((item) => String(item?.pid ?? item?.id) === String(pid))
          || pics[result.length]
        const url = normalizeUrl(pic?.original?.url || pic?.mw2000?.url || pic?.large?.url || pic?.url || pic?.thumbnail)
        if (url) result.push(url)
      }
    } else {
      for (const pic of pics) {
        const url = normalizeUrl(pic?.original?.url || pic?.mw2000?.url || pic?.large?.url || pic?.url || pic?.thumbnail)
        if (url) result.push(url)
      }
    }
  }

  return [...new Set(result)]
}

async function fetchPosts(ctx, config, state, uid) {
  const mode = config.apiMode || 'pc'
  const usePc = mode === 'pc' || mode === 'auto'

  let posts = []
  let pcError = null
  if (usePc) {
    try {
      posts = await fetchPcPosts(ctx, config, state, uid)
    } catch (error) {
      pcError = error
      if (mode === 'pc') throw error
      if (config.debug) logger.info(`PC 接口失败，回退移动端：${error.message}`)
    }
  }

  if (!usePc || (mode === 'auto' && (pcError || !posts.length))) {
    try {
      posts = await fetchMobilePosts(ctx, config, state, uid)
    } catch (error) {
      if (pcError) throw pcError
      throw error
    }
  }

  const result = []
  for (const post of posts) {
    if (isPlaceholderPost(post)) {
      if (config.debug) logger.info(`跳过受限/占位微博：${post.mid}（${post.text.slice(0, 30)}）`)
      continue
    }
    post.text = await expandLongText(ctx, config, state, post)
    if (post.retweeted) post.retweeted.text = await expandLongText(ctx, config, state, post.retweeted)
    result.push(post)
  }
  return result
}

function subscriptionKey(sub) {
  const channels = [...new Set((sub.channels || []).map(String))].sort().join(',')
  return `${sub.uid}|${channels}`
}

async function saveState(ctx, key, post) {
  const mid = getMid(post)
  if (!mid) return
  await ctx.database.upsert('weibo_qq_broadcast', [{
    key,
    mid,
    updatedAt: Date.now(),
  }])
}

function formatPost(config, sub, post) {
  const author = post.author || String(post.user?.screen_name || post.user?.name || '微博用户').trim()
  const text = getPostText(post)
  const showLink = sub.showLink ?? config.showLink ?? true

  // 超话帖子在标题上标注来源超话，便于区分普通微博
  const topic = post.regionName ? `\n超话：#${post.regionName}#` : ''
  let content = `${author} 发布了微博：${topic}\n${text}`.trim()

  const retweeted = getRetweeted(post)
  if (retweeted) {
    const rtAuthor = retweeted.author || String(retweeted.user?.screen_name || '微博用户').trim()
    const rtText = getPostText(retweeted)
    if (rtText) content += `\n\n转发 ${rtAuthor}：\n${rtText}`
  }

  if (showLink) {
    const mid = getMid(post)
    if (mid) content += `\n\n原微博：https://m.weibo.cn/status/${mid}`
  }

  return content
}

function escapeHtml(input) {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// 把正文里的 [xx] 微博表情占位符还原成微博官方表情图（与客户端原版一致）。
// 未收录的表情名保留原文，避免吞掉用户内容。
function formatEmotions(text) {
  return String(text ?? '').replace(/\[([^\[\]]{1,12})\]/g, (match, name) => {
    const emojiPath = WEIBO_EMOTIONS[`[${name}]`]
    return emojiPath ? `<img class="emoji" src="${WEIBO_EMOTION_BASE}${emojiPath}" alt="${match}">` : match
  })
}

// 把正文里的纯文本换行转成 <br>；链接转成可点击锚点（截图里只是视觉呈现）；
// [xx] 表情还原为微博官方表情图。
// 顺序：先转义 → 链接 → 换行 → 最后替换表情。若先替换表情，链接正则会把表情图 URL
// 也套进 <span>，破坏 img 标签。
function textToHtml(text) {
  const linked = escapeHtml(text)
    .replace(/(https?:\/\/[^\s<]+)/g, '<span class="link">$1</span>')
    .replace(/\n/g, '<br>')
  return formatEmotions(linked)
}

// 把微博时间（如 "Thu Dec 17 21:46:59 +0800 2026" / "12-17 21:46"）格式化为 "26-12-17 21:46"
function formatPostTime(createdAt) {
  const raw = String(createdAt || '').trim()
  if (!raw) return ''
  const m = raw.match(/(?:[A-Za-z]{3}\s+)?([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+[+-]\d{4}\s+(\d{4})/)
  if (m) {
    const months = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 }
    const mon = months[m[1]] || 1
    return `${m[6].slice(2)}-${String(mon).padStart(2, '0')}-${String(m[2]).padStart(2, '0')} ${m[3]}:${m[4]}`
  }
  const short = raw.match(/(\d{2})-(\d{2})\s+(\d{2}):(\d{2})/)
  if (short) return `${short[1]}-${short[2]} ${short[3]}:${short[4]}`
  return raw
}

// 取转发/评论/点赞数（原始数据字段，归一化对象保留在 post.raw）
function getInteractionCounts(post) {
  const raw = post?.raw || post || {}
  const num = (v) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : 0
  }
  const fmt = (n) => n >= 10000 ? `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万` : String(n)
  return {
    reposts: fmt(num(raw.reposts_count ?? raw.reposts)),
    comments: fmt(num(raw.comments_count ?? raw.comments)),
    likes: fmt(num(raw.attitudes_count ?? raw.attitudes ?? raw.like_count)),
  }
}

// 微博认证信息：verified_type 2/3 为机构蓝V，其余为黄V；0 为个人黄V。
// 原版表现：黄V 昵称橙色、蓝V 昵称蓝色，头像右下角圆形 V 角标，昵称后金色皇冠（会员）。
function getVerifiedInfo(post) {
  const u = post?.user || post?.raw?.user || {}
  const verified = Boolean(u.verified) || Number(u.verified_type ?? u.verifiedType ?? -1) >= 0
  if (!verified) return { verified: false, blue: false }
  const type = Number(u.verified_type ?? u.verifiedType ?? 0)
  return { verified: true, blue: type === 2 || type === 3 }
}

// 微博原版认证 V 图标：圆形底 + 白色对勾。kind: 'yellow' 黄V / 'blue' 蓝V。
function vBadgeSvg(kind, size) {
  const color = kind === 'blue' ? '#3d8ded' : '#f5a623'
  return `<svg class="vbadge" viewBox="0 0 24 24" width="${size}" height="${size}" aria-label="微博认证"><circle cx="12" cy="12" r="11" fill="${color}"/><path fill="#fff" d="M10.2 16.6l-3.6-3.5 1.5-1.5 2.1 2 5.1-5 1.5 1.5z"/></svg>`
}

// 微博会员皇冠图标（原版金色皇冠，昵称后）。
function crownSvg(size) {
  return `<svg class="crown" viewBox="0 0 24 24" width="${size}" height="${size}" aria-label="会员"><path fill="#f7b52c" d="M2 8l4.2 3.2L12 4l5.8 7.2L22 8l-1.6 10H3.6L2 8z"/><path fill="#ffd45c" d="M12 4l5.8 7.2L22 8l-1.6 10H12z"/></svg>`
}

// 构建自绘详情页卡片 HTML。style: 'mobile' 手机客户端窄卡片 / 'desktop' 电脑网页版宽卡片。
// 只渲染正文与转发原文，绝不渲染评论列表；互动区仅显示转发/评论数/点赞数。
function buildPostHtml(post, images, avatarDataUrl, style) {
  const isDesktop = style === 'desktop'
  const author = escapeHtml(post.author || post.user?.screen_name || '微博用户')
  const text = textToHtml(getPostText(post))
  const time = formatPostTime(post.createdAt || post.raw?.created_at)
  const source = post.regionName ? escapeHtml(post.regionName) : ''
  const metaLine = [time, source].filter(Boolean).join('  ')
  const vi = getVerifiedInfo(post)
  // 原版：黄V 昵称橙色 (#eb5908)、蓝V 昵称蓝色 (#3d8ded)、未认证深灰。
  const nameColor = vi.verified ? (vi.blue ? '#3d8ded' : '#eb5908') : (isDesktop ? '#1a1a1a' : '#333')
  // 昵称后：认证 V + 会员皇冠（认证用户才有皇冠，参考图里黄V昵称后带金色皇冠）
  const nameBadges = vi.verified
    ? `${vBadgeSvg(vi.blue ? 'blue' : 'yellow', 15)}${crownSvg(15)}`
    : ''
  const counts = getInteractionCounts(post)

  const retweeted = getRetweeted(post)
  let retweetHtml = ''
  if (retweeted) {
    const rtAuthor = escapeHtml(retweeted.author || retweeted.user?.screen_name || '微博用户')
    const rtText = textToHtml(getPostText(retweeted))
    retweetHtml = `<div class="retweet"><div class="rt-author">@${rtAuthor}：</div><div class="body">${rtText}</div></div>`
  }

  const imageHtml = images.length
    ? `<div class="images ${images.length === 1 ? 'single' : ''}">${images.map((src) => `<img src="${escapeHtml(src)}">`).join('')}</div>`
    : ''
  // 头像右下角 V 角标（参考图里黄V用户头像右下有圆形 V 标）
  const avatarCorner = vi.verified ? `<span class="avatar-corner">${vBadgeSvg(vi.blue ? 'blue' : 'yellow', 16)}</span>` : ''
  const avatarHtml = `<span class="avatar-wrap">${avatarDataUrl
    ? `<img class="avatar" src="${escapeHtml(avatarDataUrl)}">`
    : `<span class="avatar avatar-fallback">${author.slice(0, 1)}</span>`}${avatarCorner}</span>`

  // 微博原版底部图标：转发=方框+向上箭头（分享），评论=对话气泡+三点，点赞=大拇指。均为灰色描边。
  const iconShare = '<svg class="act-icon" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8.5 6.5V4.2c0-.6.5-1.1 1.1-1.1h9.1c.6 0 1.1.5 1.1 1.1v9.1c0 .6-.5 1.1-1.1 1.1H18"/><path d="M4 10.2c0-.6.5-1.1 1.1-1.1h8.6c.6 0 1.1.5 1.1 1.1v8.6c0 .6-.5 1.1-1.1 1.1H5.1c-.6 0-1.1-.5-1.1-1.1z"/><path d="M9.5 14.5l4-4M10.4 10.6h3.1v3.1"/></svg>'
  const iconComment = '<svg class="act-icon" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 11.6c0 4.2-3.8 7.6-8.5 7.6-1 0-2-.1-2.9-.4L4.2 20.4l1.3-3.6C4.2 15.6 3.6 13.7 3.6 11.6 3.6 7.4 7.4 4 12.1 4s8.4 3.4 8.4 7.6z"/><circle cx="8.4" cy="11.6" r="1" fill="currentColor" stroke="none"/><circle cx="12.1" cy="11.6" r="1" fill="currentColor" stroke="none"/><circle cx="15.8" cy="11.6" r="1" fill="currentColor" stroke="none"/></svg>'
  const iconLike = '<svg class="act-icon" viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10.5v9H4.2c-.7 0-1.2-.5-1.2-1.2v-6.6c0-.7.5-1.2 1.2-1.2H7z"/><path d="M7 10.5l4.6-7.4c.2-.3.5-.5.9-.5.8 0 1.4.6 1.3 1.4l-.5 4.4h5c1 0 1.8.8 1.6 1.8l-1.4 7.3c-.2.9-1 1.5-1.9 1.5H7"/></svg>'

  const navHtml = isDesktop
    ? `<div class="topbar"><span class="back">‹ 返回</span><span class="title">${author}</span><span class="public">公开</span></div>`
    : `<div class="topbar"><span class="back">‹</span><span class="title">微博正文</span><span class="dots">···</span></div>`

  const w = isDesktop ? 900 : 430
  const pad = isDesktop ? '26px 30px' : '18px 18px'
  const avatarSize = isDesktop ? 52 : 46
  const nameSize = isDesktop ? 18 : 16

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 0; background: ${isDesktop ? '#f2f3f5' : '#fff'}; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; color: #1a1a1a; }
    .sheet { width: ${w}px; background: #fff; ${isDesktop ? 'border-radius: 16px; margin: 20px; box-shadow: 0 2px 16px rgba(0,0,0,0.06);' : ''} }
    .topbar { display: flex; align-items: center; height: ${isDesktop ? 54 : 48}px; padding: 0 16px; border-bottom: 1px solid #f0f0f0; font-size: ${isDesktop ? 16 : 15}px; }
    .topbar .back { min-width: 48px; color: #333; font-size: ${isDesktop ? 15 : 22}px; }
    .topbar .title { flex: 1; text-align: center; font-weight: 500; color: #333; }
    .topbar .dots, .topbar .public { min-width: 48px; text-align: right; color: #939393; font-size: ${isDesktop ? 13 : 20}px; }
    .card { padding: ${pad}; }
    .head { display: flex; align-items: center; gap: 12px; margin-bottom: 14px; }
    .avatar-wrap { position: relative; width: ${avatarSize}px; height: ${avatarSize}px; flex: none; display: inline-block; }
    .avatar { width: ${avatarSize}px; height: ${avatarSize}px; border-radius: 50%; object-fit: cover; display: block; background: linear-gradient(135deg,#ffb3c1,#ff8200); }
    .avatar-fallback { display: flex; align-items: center; justify-content: center; color: #fff; font-size: ${avatarSize / 2}px; font-weight: 700; }
    .avatar-corner { position: absolute; right: -2px; bottom: -2px; width: 16px; height: 16px; line-height: 0; border-radius: 50%; background: #fff; }
    .name { font-size: ${nameSize}px; font-weight: 700; color: ${nameColor}; display: flex; align-items: center; gap: 4px; }
    .name .vbadge, .name .crown { flex: none; vertical-align: middle; }
    .sub { font-size: ${isDesktop ? 13 : 12}px; color: #939393; margin-top: 4px; }
    .body { font-size: ${isDesktop ? 17 : 17}px; line-height: 1.7; word-break: break-word; white-space: normal; margin-top: 4px; }
    .link { color: #eb5908; }
    .emoji { width: 20px; height: 20px; vertical-align: -4px; margin: 0 1px; }
    .retweet { margin-top: 14px; background: #f7f7f7; border-radius: 8px; padding: 12px 14px; }
    .rt-author { font-size: ${isDesktop ? 15 : 14}px; color: #eb5908; margin-bottom: 6px; }
    .retweet .body { font-size: ${isDesktop ? 15 : 14}px; }
    .images { display: grid; grid-template-columns: repeat(2, 1fr); gap: 6px; margin-top: 14px; }
    /* 多图：微博原版九宫格为正方形缩略（1:1 裁切），避免各图高低不齐 */
    .images img { width: 100%; aspect-ratio: 1 / 1; object-fit: cover; border-radius: 8px; background: #f5f5f5; image-rendering: auto; }
    /* 单图：保持原图宽高比完整显示、左对齐；高度封顶，避免长图/大屏下尺寸偏差过大 */
    .images.single { display: flex; justify-content: flex-start; }
    .images.single img { width: auto; max-width: 100%; height: auto; max-height: ${isDesktop ? 620 : 560}px; aspect-ratio: auto; object-fit: contain; border-radius: 8px; background: #f5f5f5; }
    .actions { display: flex; margin-top: ${isDesktop ? 20 : 18}px; padding-top: 14px; border-top: 1px solid #f0f0f0; }
    .actions .act { flex: 1; display: flex; align-items: center; justify-content: center; gap: 7px; color: #707070; font-size: ${isDesktop ? 15 : 14}px; }
    .actions .act .act-icon { flex: none; }
  </style></head><body><div class="sheet">
    ${navHtml}
    <div class="card">
      <div class="head">${avatarHtml}<div><div class="name">${author}${nameBadges}</div><div class="sub">${escapeHtml(metaLine)}</div></div></div>
      <div class="body">${text}</div>
      ${retweetHtml}
      ${imageHtml}
      <div class="actions">
        <div class="act">${iconShare}<span>转发</span></div>
        <div class="act">${iconComment}<span>${counts.comments}</span></div>
        <div class="act">${iconLike}<span>${counts.likes}</span></div>
      </div>
    </div>
  </div></body></html>`
}

// 确定截图样式：订阅项覆盖全局，默认手机客户端版。
function getScreenshotStyle(config, sub, post) {
  return String(sub?.screenshotStyle ?? config?.screenshotStyle ?? 'mobile') === 'desktop' ? 'desktop' : 'mobile'
}

// 下载图片并转成 dataUrl（供头像与配图复用）；失败返回 null。
async function fetchImageDataUrl(ctx, config, state, url, maxBytes = 30 * 1024 * 1024) {
  if (!url) return null
  try {
    const response = await ctx.http(url, {
      method: 'GET',
      responseType: 'arraybuffer',
      headers: buildHeaders(config, state, 'https://weibo.com/'),
      timeout: 20000,
    })
    const bytes = response.data
    const length = bytes?.byteLength ?? bytes?.length ?? 0
    if (!length || length > maxBytes) return null
    const contentType = response.headers.get('content-type') || 'image/jpeg'
    const mime = contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/jpeg'
    return `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
  } catch {
    return null
  }
}

// 取头像地址：优先高清 avatar_hd，退回 profile_image_url（把 // 补成 https:）。
function getAvatarUrl(post) {
  const u = post?.user || post?.raw?.user || {}
  const raw = String(u.avatar_hd || u.profile_image_url || u.avatar_large || '').trim()
  if (!raw) return ''
  return raw.startsWith('//') ? `https:${raw}` : raw
}

// 构造单条微博的移动端详情页地址。post.mid 是数字 mid，详情页同时接受数字 mid 与 base62 短码。
function buildDetailUrl(post) {
  const mid = String(post?.mid ?? post?.raw?.idstr ?? post?.raw?.id ?? post?.raw?.bid ?? '').trim()
  if (!mid) return ''
  return `https://m.weibo.cn/detail/${encodeURIComponent(mid)}`
}

// 手机站(m.weibo.cn)与 weibo.com 不同域，登录 Cookie 在各域下独立。
// 把已保存的完整 Cookie 原样注入，再把关键登录态复制到 .weibo.cn，确保粉丝可见/超话内容也能看到。
async function injectCookiesForMobile(page, config, state) {
  const cookies = Array.isArray(state.cookies) ? state.cookies.filter((c) => c?.name && c?.value) : []
  if (cookies.length) {
    try {
      await page.setCookie(...cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain || '.weibo.com',
        path: c.path || '/',
      })))
    } catch {}
  }
  const keyNames = new Set(['SUB', 'SUBP', 'SSOLoginState', 'ALF', 'XSRF-TOKEN', 'XSRFToken', '_T_WM', 'MLOGIN'])
  const merged = new Map()
  for (const c of cookies) if (keyNames.has(c.name)) merged.set(c.name, c.value)
  for (const p of parseCookieStringToArray(getCookie(config, state))) {
    if (keyNames.has(p.name) && !merged.has(p.name)) merged.set(p.name, p.value)
  }
  const mobile = Array.from(merged, ([name, value]) => ({ name, value, domain: '.weibo.cn', path: '/' }))
  if (mobile.length) {
    try { await page.setCookie(...mobile) } catch {}
  }
}

// 真实详情页截图：用手机视口打开 m.weibo.cn 的单条微博页，注入登录态后截主微博卡片。
// 失败（风控 / 页面改版 / 无 Puppeteer）时返回 null，由 renderPostScreenshot 回退到自绘模板。
async function renderDetailScreenshot(ctx, config, state, sub, post) {
  if (!ctx.puppeteer?.page) return null
  if (!ctx.puppeteer.browser && typeof ctx.puppeteer.start === 'function') {
    await ctx.puppeteer.start()
  }
  const url = buildDetailUrl(post)
  if (!url) return null
  const style = getScreenshotStyle(config, sub, post)
  // 手机客户端版用窄视口模拟手机；电脑网页版用宽视口。
  // 但 m.weibo.cn 详情页在宽屏下仍是移动排版，所以 desktop 的真实截图宽度受限，
  // 真正的宽卡片外观由自绘模板保证；这里只按配置给一个更宽的视口上限。
  const configuredWidth = Number(config.screenshotWidth || (style === 'desktop' ? 900 : 430))
  const width = style === 'desktop'
    ? Math.max(430, Math.min(configuredWidth, 1200))
    : Math.max(360, Math.min(configuredWidth, 430))
  const snippet = getPostText(post).replace(/\s+/g, '').slice(0, 8)
  const page = await ctx.puppeteer.page()
  try {
    await prepareLoginPage(page)
    try {
      await page.setViewport({
        width,
        height: 1000,
        deviceScaleFactor: 2,
        isMobile: style !== 'desktop',
        hasTouch: style !== 'desktop',
      })
    } catch {}
    await injectCookiesForMobile(page, config, state)
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 })
    // 若手机站因域上下文未建立而未识别登录态，补注入后再试一次
    const firstText = await page.evaluate(() => document.body?.innerText || '').catch(() => '')
    if (snippet && /登录|密码登录|二维码/.test(firstText.slice(0, 300)) && !firstText.includes(snippet)) {
      await page.goto('https://m.weibo.cn/', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {})
      await injectCookiesForMobile(page, config, state)
      await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 })
    }
    if (snippet) {
      await page.waitForFunction((s) => {
        const body = (document.body?.innerText || '').replace(/\s+/g, '')
        return body.includes(s)
      }, { timeout: 15000, polling: 500 }, snippet).catch(() => {})
    } else {
      await wait(1500)
    }
    const finalText = await page.evaluate(() => document.body?.innerText || '').catch(() => '')
    if (/访问受限|页面不存在|该微博已被删除|账号异常|因用户隐私设置/.test(finalText.slice(0, 500))) return null
    // 滚动到底再回顶，触发懒加载图片
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {})
    await wait(800)
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {})
    await wait(500)
    // 等主卡片内的配图与头像解码完成，避免截到空白图
    await page.evaluate(() => Promise.race([
      Promise.all(Array.from(document.images).map((img) => img.complete
        ? Promise.resolve()
        : new Promise((r) => { img.onload = img.onerror = r }))),
      new Promise((r) => setTimeout(r, 4000)),
    ])).catch(() => {})

    // 精确定位整条主微博卡片：m.weibo.cn 详情页为 div.card.m-panel.card9.f-weibo，
    // 同时包含 header.weibo-top（头像/昵称/时间）、.weibo-text（正文）、媒体区与底部转发/评论/点赞。
    // 注意：绝对不能只取第一个"宽度够大"的祖先 —— 那会命中 .weibo-text，只剩正文。
    // 也不能用 fullPage —— 那会把评论正文一起截进去。定位不到就返回 null 回退自绘模板。
    const clip = snippet ? await page.evaluate((s) => {
      const norm = (t) => (t || '').replace(/\s+/g, '')
      const isComment = (el) => /comment|comments|reply|cmt|lite-page-list|m-avatar-box/i.test(String(el.className || ''))
        || /comment|reply/i.test(String(el.id || ''))
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
      let node
      while ((node = walker.nextNode())) {
        if (!norm(node.textContent).includes(s)) continue
        let el = node.parentElement
        let card = null
        // 优先找完整主卡片（带 card 类名且含博主头部）
        for (let i = 0; i < 12 && el && !card; i++) {
          if (isComment(el)) break
          const cls = String(el.className || '')
          if (el.classList && el.classList.contains('card')
            && !/card2|m-avatar-box|lite-page-list/.test(cls)
            && norm(el.innerText).includes(s)
            && el.querySelector('.weibo-top, header')) {
            card = el
            break
          }
          el = el.parentElement
        }
        // 兜底：页面结构微调时，取同时含正文与博主头部的最近祖先
        if (!card) {
          el = node.parentElement
          for (let i = 0; i < 10 && el; i++) {
            if (isComment(el)) break
            if (el !== document.body && el.querySelector('.weibo-top, header') && norm(el.innerText).includes(s)) {
              card = el
              break
            }
            el = el.parentElement
          }
        }
        if (!card) return null
        const box = card.getBoundingClientRect()
        if (box.width < 100 || box.height < 100) return null
        // m.weibo.cn 详情页的转发/评论/点赞栏是主卡片的兄弟节点 .lite-page-tab，
        // 一并纳入裁剪，但止于其后的评论正文。
        let bottom = box.y + box.height
        const tab = card.parentElement?.querySelector('.lite-page-tab')
          || document.querySelector('.lite-page-tab')
        if (tab && /lite-page-tab|weibo-bottom|card-footer/.test(String(tab.className || ''))
          && /转发|评论|赞/.test(tab.innerText || '')) {
          const tb = tab.getBoundingClientRect()
          if (tb.height > 0 && tb.height < 120 && tb.y >= bottom - 20 && tb.y < bottom + 40) {
            bottom = tb.y + tb.height
          }
        }
        return {
          x: Math.max(0, Math.floor(box.x)),
          y: Math.max(0, Math.floor(box.y)),
          width: Math.round(Math.min(box.width, window.innerWidth)),
          height: Math.round(bottom - box.y),
        }
      }
      return null
    }, snippet).catch(() => null) : null

    if (!clip) {
      if (config.debug) logger.warn('真实详情页未能定位到主微博卡片，回退自绘模板（避免评论入镜）')
      return null
    }
    const buffer = await page.screenshot({ type: 'png', clip })
    return buffer
  } catch (error) {
    if (config.debug) logger.warn(`真实详情页截图失败，将回退模板：${error.message}`)
    return null
  } finally {
    await page.close().catch(() => {})
  }
}

// 自绘模板兜底：微博详情页截图不可用时仍给出一张规整卡片，不至于什么都不发。
async function renderTemplateScreenshot(ctx, config, state, sub, post) {
  if (!ctx.puppeteer?.page) return null
  const style = getScreenshotStyle(config, sub, post)
  const maxImages = Number(sub.maxImages ?? config.maxImages ?? 4)
  const urls = getImageUrls(post).slice(0, Math.max(0, Math.min(maxImages, 9)))
  const dataUrls = []
  for (const url of urls) {
    const dataUrl = await fetchImageDataUrl(ctx, config, state, url)
    if (dataUrl) dataUrls.push(dataUrl)
  }
  const avatarDataUrl = await fetchImageDataUrl(ctx, config, state, getAvatarUrl(post), 10 * 1024 * 1024)

  const page = await ctx.puppeteer.page()
  try {
    const width = style === 'desktop'
      ? Math.max(600, Math.min(Number(config.screenshotWidth || 900), 1200))
      : Math.max(360, Math.min(Number(config.screenshotWidth || 430), 600))
    // 2 倍像素密度（Retina），避免图片和文字发虚；与真实详情页截图保持一致
    await page.setViewport({ width: width + 60, height: 1200, deviceScaleFactor: 2 })
    await page.setContent(buildPostHtml(post, dataUrls, avatarDataUrl, style), { waitUntil: 'domcontentloaded', timeout: 30000 })
    // 等图片加载完成，避免截到未解码的空白图
    await page.evaluate(() => Promise.all(
      Array.from(document.images).map((img) => img.complete ? Promise.resolve() : new Promise((r) => {
        img.onload = img.onerror = r
      }))
    )).catch(() => {})
    // 精确裁剪卡片本体：fullPage 的高度不会小于视口高度（这里视口 1200），
    // 内容较矮时底部会被截出大片空白。改为测量 .sheet 实际尺寸后按真实高度裁剪。
    const metrics = await page.evaluate(() => {
      const sheet = document.querySelector('.sheet')
      if (!sheet) return null
      const rect = sheet.getBoundingClientRect()
      return {
        x: Math.max(0, Math.floor(rect.x)),
        y: Math.max(0, Math.floor(rect.y)),
        width: Math.ceil(rect.width),
        height: Math.ceil(rect.height),
      }
    }).catch(() => null)

    if (metrics && metrics.width > 100 && metrics.height > 100) {
      // 内容可能高于视口（多图/长文），先调高视口以容纳整张卡片，避免被截断
      if (metrics.y + metrics.height > 1200) {
        await page.setViewport({
          width: width + 60,
          height: Math.ceil(metrics.y + metrics.height) + 40,
          deviceScaleFactor: 2,
        })
      }
      const buffer = await page.screenshot({ type: 'png', clip: metrics, captureBeyondViewport: true })
      return buffer
    }
    // 测量失败才退回整页截图
    const buffer = await page.screenshot({ type: 'png', fullPage: true })
    return buffer
  } catch (error) {
    logger.warn(`生成微博截图失败：${error.message}`)
    return null
  } finally {
    await page.close().catch(() => {})
  }
}

async function renderPostScreenshot(ctx, config, state, sub, post) {
  // 优先真实详情页截图（已严格裁剪到主卡片，不含评论）；失败回退自绘详情页卡片。
  const detail = await renderDetailScreenshot(ctx, config, state, sub, post)
  if (detail) return detail
  return renderTemplateScreenshot(ctx, config, state, sub, post)
}

async function buildElements(ctx, config, state, sub, post, channelId) {
  const bot = resolveBot(ctx, config, sub, channelId)
  const elements = []

  const mentionAll = sub.mentionAll ?? config.mentionAll ?? false
  if (mentionAll) {
    if (bot?.platform === 'qqguild') elements.push(h('at', { type: 'all' }))
    else elements.push(h.text('@全体成员 '))
  }

  elements.push(h.text(formatPost(config, sub, post)))

  const wantScreenshot = sub.screenshot ?? config.screenshot ?? false
  if (wantScreenshot) {
    const image = await renderPostScreenshot(ctx, config, state, sub, post)
    if (image) elements.push(h.image(image, 'image/png'))
  }

  const sendImages = sub.sendImages ?? config.sendImages ?? true
  if (sendImages) {
    const maxImages = Number(sub.maxImages ?? config.maxImages ?? 4)
    const urls = getImageUrls(post).slice(0, Math.max(0, maxImages))

    for (const url of urls) {
      try {
        const response = await ctx.http(url, {
          method: 'GET',
          responseType: 'arraybuffer',
          headers: buildHeaders(config, state, 'https://weibo.com/'),
          timeout: 20000,
        })

        const data = response.data
        const byteLength = data?.byteLength ?? data?.length ?? 0
        if (!byteLength) continue
        if (byteLength > 10 * 1024 * 1024) {
          if (config.debug) logger.info(`图片过大，已跳过：${url}`)
          continue
        }

        const contentType = response.headers.get('content-type') || ''
        const mime = contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/jpeg'
        elements.push(h.image(data, mime))
      } catch (error) {
        logger.warn(`下载微博图片失败（${url}）：${error.message}`)
      }
    }
  }

  return elements
}

function resolveBot(ctx, config, sub, channelId) {
  const platform = sub.platform || config.platform || 'qq'
  const preferredSelfId = String(sub.selfId || config.selfId || '').trim()

  if (preferredSelfId) {
    const bot = ctx.bots[`${platform}:${preferredSelfId}`]
    if (bot && bot.isActive) return bot
  }

  const candidates = [...ctx.bots.values()].filter((bot) => (
    bot.platform === platform && bot.isActive
  ))

  if (config.debug && !candidates.length) {
    logger.info(`未找到在线 Bot：platform=${platform}，channel=${channelId}`)
  }

  return candidates[0]
}

// QQ adapter 抛出的错误未必有 message（KoishiError / HTTPError 常把信息放在 data / response 里），
// 之前只取 error.message 导致日志出现「失败：」后空白，无法定位。这里把所有常见字段拼出来。
function formatSendError(error, depth = 0) {
  if (!error) return '未知错误'
  if (typeof error === 'string') return error

  // @satorijs/core 的 MessageEncoder.send() 会把所有发送失败聚合成一个自定义
  // AggregateError：它的 name 仍是 "Error"、message 为空，真正的 adapter 错误
  // （含 code / response.data / trace）全在 error.errors[] 里。必须先递归展开，
  // 否则兜底逻辑会把数组转成 "[object]"，日志就只剩「Error: Error」。
  // 限制递归深度，防止异常的循环结构导致死循环。
  if (Array.isArray(error.errors) && error.errors.length && depth < 3) {
    const details = error.errors.map((item, i) => `[${i + 1}] ${formatSendError(item, depth + 1)}`)
    const head = error.message ? `${error.message} => ` : ''
    return `${head}${error.errors.length} 个发送错误：${details.join(' ; ')}`
  }

  const parts = []
  if (error.message) parts.push(String(error.message))

  // QQ 官方 adapter 基于 Koishi HTTP（got），真实错误码藏在 response.data，
  // 例如 { code: 40034105, message: '主动消息发送失败，无权限' }。
  // 不同 adapter 包装层级不同，逐层找一遍，并兼容 qqCode / errCode / ret 等别名。
  const code = error.code ?? error.errCode ?? error.qqCode
    ?? error.data?.code ?? error.data?.ret ?? error.data?.errcode
    ?? error.response?.data?.code ?? error.response?.data?.ret
  if (code != null && !parts.some((p) => p.includes(String(code)))) parts.push(`code=${code}`)

  const retcode = error.data?.retcode ?? error.response?.data?.retcode
  if (retcode != null) parts.push(`retcode=${retcode}`)

  const apiMessage = error.data?.message ?? error.data?.msg
    ?? error.response?.data?.message ?? error.response?.data?.msg
  if (apiMessage && !parts.some((p) => p.includes(String(apiMessage)))) parts.push(String(apiMessage))

  const status = error.response?.status ?? error.status
  if (status) parts.push(`HTTP ${status}`)

  // trace id 是向 QQ 开放平台报障的关键凭据
  const trace = error.traceId ?? error.trace_id
    ?? error.response?.headers?.get?.('x-tps-trace-id')
  if (trace) parts.push(`trace=${trace}`)

  // 整个返回体打出来，避免遗漏官方新增的错误字段
  try {
    const payload = error.response?.data ?? error.data
    if (payload) {
      const json = typeof payload === 'string' ? payload : JSON.stringify(payload)
      if (json && json !== '{}' && !parts.some((p) => p.includes(json))) parts.push(`payload=${json}`)
    }
  } catch {}

  // 连 message / data 都没有的空 Error：把自有属性和堆栈首行兜出来，
  // 至少能看出是哪一层抛的（adapter / 消息编码 / 图片上传）。
  if (!parts.length) {
    let extra = ''
    try {
      const rest = {}
      for (const key of Object.keys(error)) {
        if (key === 'stack' || key === 'name' || key === 'message') continue
        const value = error[key]
        if (value == null || typeof value === 'function') continue
        // 不要把对象/数组粗暴转成 "[object]"（这正是之前吞掉 AggregateError.errors 的原因）。
        // 用 JSON 序列化保留内容，失败再退回类型标记。
        if (typeof value === 'object') {
          try { rest[key] = JSON.parse(JSON.stringify(value)) }
          catch { rest[key] = Array.isArray(value) ? `Array(${value.length})` : `[${value.constructor?.name || 'object'}]` }
        } else {
          rest[key] = value
        }
      }
      extra = JSON.stringify(rest)
      if (extra === '{}') extra = ''
    } catch {}
    const head = String(error.stack || '').split('\n').slice(1, 3).join(' ').trim()
    parts.push(`Error: ${error.name || 'Error'}${extra ? ' | ' + extra : ''}${head ? ' | 来源 ' + head : ''}`)
  }

  return parts.join(' | ')
}

// 把 QQ 官方机器人的常见错误码翻译成可操作的排查提示。
function sendErrorHint(detail) {
  const text = String(detail)
  const has = (code) => text.includes(String(code))
  if (has(40034105) || /无权限|not.*permission/i.test(text)) {
    return '主动消息无权限：本插件定时播报属于「主动消息」，需群主在手机 QQ 群设置里点开机器人，开启「允许主动在群聊内发言 / 主动推送消息」开关（默认关闭）。'
  }
  if (has(40034100) || has(40073001) || /频控|频率限制/i.test(text)) {
    return '主动消息超频控：单群每分钟最多 20 条、每天 1000 条，请调大播报间隔或关闭截图/多图（每张图算一条消息）。'
  }
  if (has(304018) || has(40054016) || /离线|下线|not.*online/i.test(text)) {
    return '机器人不在线：QQ 官方机器人需在 WebSocket 保持在线才能发送，请检查 adapter 连接状态。'
  }
  if (has(304023)) {
    return '消息已进入人工审核（304023 非失败）：稍后会在群里出现，无需重试。'
  }
  if (has(40034101) || has(40054003) || /非群成员|不是群成员/i.test(text)) {
    return '机器人不在该群：请确认群 OpenID 对应的是当前机器人，且机器人已在群内。'
  }
  if (has(40054002) || /禁言/i.test(text)) {
    return '机器人被禁言：请在群设置里解除禁言后重试。'
  }
  if (has(40054010) || /url.*not.*allow|不允许发送.*链接/i.test(text)) {
    return '消息含链接被拒：可在订阅设置里关闭「显示链接」后重试。'
  }
  if (has(40054007) || /长度超限|too long/i.test(text)) {
    return '消息过长：请减少图片数量或关闭长文本展开。'
  }
  if (has(40034128) || has(40054005)) {
    return '被动回复次数/去重限制：同一条消息的回复次数已用尽，定时播报会转为主动消息发送。'
  }
  return ''
}

async function broadcast(ctx, config, state, sub, post) {
  const mid = getMid(post)

  for (const rawChannelId of sub.channels || []) {
    const channelId = String(rawChannelId).trim()
    if (!channelId) continue

    const bot = resolveBot(ctx, config, sub, channelId)
    if (!bot) {
      logger.warn(`无法推送微博 ${mid}：未找到在线的 ${sub.platform || config.platform} 机器人，目标 ${channelId}`)
      continue
    }

    try {
      const elements = await buildElements(ctx, config, state, sub, post, channelId)
      await bot.sendMessage(channelId, elements)
      if (config.debug) {
        logger.info(`已推送 ${mid} -> ${bot.platform}:${bot.selfId} / ${channelId}`)
      }
    } catch (error) {
      const detail = formatSendError(error)
      logger.warn(`推送微博 ${mid} 到 ${channelId} 失败：${detail}`)
      // 即使未开启 debug 也记录错误来源，避免只有「Error: Error」无从排查。
      const stack = String(error?.stack || '')
      if (stack) logger.warn(`推送错误堆栈：${stack.split('\n').slice(0, 5).join('\n')}`)
      // 针对 QQ 官方机器人常见失败原因给出可操作的中文提示。
      const hint = sendErrorHint(detail)
      if (hint) logger.warn(`推送失败排查提示：${hint}`)
    }
  }
}

/* --------------------------- 扫码登录与 Cookie 状态 --------------------------- */

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// 拼接 Cookie 串时按名称去重。
// 关键点：CDP 的 Network.getAllCookies() 返回全域 Cookie，同一个名字（尤其 SUB）可能
// 在 .weibo.com、.weibo.cn、passport.weibo.com 等多个域下各有一份，且值可能一旧一新。
// 若原样拼接会得到「SUB=旧值; SUB=新值」，请求时带上两份 SUB，微博服务端取到哪份不确定，
// 取到失效的旧值就会返回 login:false，于是扫码明明成功却报「Cookie 未通过有效性检测」。
// 同名只保留一个值，优先级：主域 .weibo.com/.weibo.cn > 子域 > sina 域；同级取更长者。
function cookieDomainPriority(domain) {
  const d = String(domain || '').replace(/^\./, '').toLowerCase()
  if (/^weibo\.(com|cn)$/.test(d)) return 3
  if (d.includes('weibo.com') || d.includes('weibo.cn')) return 2
  if (d.includes('sina.com.cn') || d.includes('sina.cn')) return 1
  return d ? 0 : 2
}

function buildCookieString(cookies) {
  const isWeiboRelated = (domain) => {
    if (!domain) return true
    const d = String(domain)
    return d.includes('weibo.com') || d.includes('weibo.cn')
      || d.includes('sina.com.cn') || d.includes('sina.cn')
  }
  const merged = new Map()
  for (const cookie of cookies || []) {
    if (!cookie?.name || !cookie?.value) continue
    if (!isWeiboRelated(cookie.domain)) continue
    const name = String(cookie.name)
    const value = String(cookie.value)
    const candidate = { value, priority: cookieDomainPriority(cookie.domain) }
    const prev = merged.get(name)
    if (!prev
      || candidate.priority > prev.priority
      || (candidate.priority === prev.priority && value.length >= prev.value.length)) {
      merged.set(name, candidate)
    }
  }
  return Array.from(merged, ([name, entry]) => `${name}=${entry.value}`).join('; ')
}

// 把整串 Cookie 文本还原成带域名的 cookie 对象数组，供手动粘贴的 Cookie 也能静默续期。
// 用户粘贴的整串只有 name=value，没有 domain/path，无法直接注入浏览器；微博登录态核心
// SUB/SUBP 固定在 .weibo.com 主域下，统一补 domain='.weibo.com'、path='/' 即可注入刷新。
// 同名重复项按「更长值优先」去重，避免注入 SUB=旧 与 SUB=新 两份造成登录态不确定。
function parseCookieStringToArray(raw) {
  const text = String(raw || '').replace(/^Cookie\s*:\s*/i, '').trim()
  if (!text) return []
  const merged = new Map()
  for (const part of text.split(';')) {
    const item = part.trim()
    if (!item) continue
    const eq = item.indexOf('=')
    if (eq <= 0) continue
    const name = item.slice(0, eq).trim()
    const value = item.slice(eq + 1).trim()
    if (!name || !value) continue
    const prev = merged.get(name)
    if (!prev || value.length >= prev.length) merged.set(name, value)
  }
  return Array.from(merged, ([name, value]) => ({
    name,
    value,
    domain: '.weibo.com',
    path: '/',
  }))
}

function normalizeProfile(user) {
  if (!user) return null
  const screenName = String(user.screen_name || user.screenName || user.name || '').trim()
  const uid = String(user.id ?? user.uid ?? user.user_id ?? '').trim()
  let avatarUrl = String(user.profile_image_url || user.avatar_hd || user.avatar_large || '').trim()
  if (avatarUrl.startsWith('//')) avatarUrl = `https:${avatarUrl}`
  if (!screenName && !uid && !avatarUrl) return null
  return { screenName: screenName || null, uid: uid || null, avatarUrl: avatarUrl || null }
}

// 从 /api/config 的 payload 判定登录态并尽力提取用户信息。
// 微博该接口在登录时只保证 data.login === true，并不总是返回 data.user（有时只有 data.uid），
// 因此有效性只能以 login 为准；用户信息拿不到就置空，绝不能据此判定 Cookie 无效。
function readLoginPayload(payload) {
  const data = payload?.data || {}
  const valid = data.login === true
  let profile = null
  if (data.user) {
    profile = normalizeProfile(data.user)
  }
  if (!profile) {
    // 兼容只返回 uid 的情况：至少让面板能显示一个账号标识
    const uid = String(data.uid ?? data.user_id ?? data.id ?? '').trim()
    if (uid) profile = { screenName: null, uid, avatarUrl: null }
  }
  return { valid, profile }
}

async function loadCookieRecord(ctx) {
  try {
    const rows = await ctx.database.get(COOKIE_TABLE, 'default')
    return rows[0] || null
  } catch {
    return null
  }
}

async function saveCookieRecord(ctx, cookieString, cookies) {
  await ctx.database.upsert(COOKIE_TABLE, [{
    id: 'default',
    value: cookieString,
    cookies: JSON.stringify(cookies || []),
    updatedAt: Date.now(),
  }])
}

async function loadCookie(ctx, config, state) {
  const record = await loadCookieRecord(ctx)
  state.cookie = String(record?.value || '')
  try {
    state.cookies = record?.cookies ? JSON.parse(record.cookies) : []
  } catch {
    state.cookies = []
  }
  if (!Array.isArray(state.cookies)) state.cookies = []
  // 兼容旧数据：手动粘贴保存的 Cookie 历史记录里 cookies 为空数组，这里即时补齐，
  // 让用户升级后无需重新粘贴即可获得静默续期能力。
  if (!state.cookies.length && state.cookie) state.cookies = parseCookieStringToArray(state.cookie)
  state.lastCookieRefreshAt = record?.updatedAt || null
  if (!state.cookie) return false
  await checkCookieValidity(ctx, config, state, { notify: false })
  return true
}

async function checkCookieValidity(ctx, config, state, options = {}) {
  const previous = state.validity
  const cookie = getCookie(config, state)

  if (!cookie) {
    state.validity = 'none'
    state.cookieStatusText = '未登录，请在插件配置页扫码'
    state.profile = null
    state.lastError = null
    state.lastCheckedAt = Date.now()
    return false
  }

  try {
    const response = await ctx.http(WEIBO_CONFIG_API, {
      method: 'GET',
      headers: buildHeaders(config, state, 'https://m.weibo.cn/'),
      responseType: 'json',
      timeout: 15000,
    })
    const payload = parseLooseJson(response.data)
    let { valid, profile } = readLoginPayload(payload)

    // 检测到失效时，先尝试静默续期（仅在登录保存了完整 Cookie、且开启自动续期时）
    if (!valid && options.tryRenew !== false && config.autoRenew !== false && state.cookies.length) {
      const renewed = await renewCookieSilently(ctx, config, state)
      if (renewed.success) {
        // 续期成功：用新 Cookie 重新读取登录态，避免把"已失效"状态写回面板
        const retry = await ctx.http(WEIBO_CONFIG_API, {
          method: 'GET',
          headers: buildHeaders(config, state, 'https://m.weibo.cn/'),
          responseType: 'json',
          timeout: 15000,
        })
        const recheck = readLoginPayload(parseLooseJson(retry.data))
        valid = recheck.valid
        profile = recheck.profile || profile
      }
    }

    state.validity = valid ? 'valid' : 'invalid'
    state.cookieStatusText = valid ? '有效' : '已失效，请在登录面板重新扫码/短信登录'
    state.profile = profile
    state.lastError = null
  } catch (error) {
    const status = error?.response?.status
    if ([401, 403, 418].includes(status)) {
      state.validity = 'invalid'
      state.cookieStatusText = '已失效，请重新扫码登录'
    } else {
      state.validity = 'unknown'
      state.cookieStatusText = '检测失败，请稍后重试'
    }
    state.profile = null
    state.lastError = error.message || String(error)
  }

  state.lastCheckedAt = Date.now()

  if (options.notify) {
    const justExpired = previous === 'valid' && state.validity === 'invalid'
    const cooldown = Number(config.expiryNotifyCooldown || 720) * 60 * 1000
    const shouldRepeat = state.validity === 'invalid' && Date.now() - state.lastExpiryNotifyAt > cooldown
    if (justExpired || shouldRepeat) {
      await notifyExpiry(ctx, config, state)
    }
  }

  return state.validity === 'valid'
}

// 直接验证任意 Cookie 字符串，不改动 state。
// 短信登录与手动填写 Cookie 共用：必须验证有效才算成功，避免"页面已登录但 Cookie 无效"被误判。
async function verifyCookieString(ctx, cookieString) {
  const cookie = String(cookieString || '').trim().replace(/^Cookie\s*:\s*/i, '').trim()
  if (!cookie) return { valid: false, error: 'Cookie 为空（未从登录页取到有效 Cookie，或粘贴内容为空；可开启 debug 查看字段长度）' }

  const headers = {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Referer: 'https://m.weibo.cn/',
    'User-Agent': UA,
    Cookie: cookie,
  }
  const xsrf = extractXsrfToken(cookie)
  if (xsrf) headers['x-xsrf-token'] = xsrf

  try {
    const response = await ctx.http(WEIBO_CONFIG_API, {
      method: 'GET',
      headers,
      responseType: 'json',
      timeout: 15000,
    })
    const payload = parseLooseJson(response.data)
    const { valid, profile } = readLoginPayload(payload)
    return {
      valid,
      profile,
      error: valid ? null : '微博未识别该登录态，Cookie 可能已失效或不完整',
    }
  } catch (error) {
    const status = error?.response?.status
    return {
      valid: false,
      error: status ? `检测请求失败（HTTP ${status}）` : (error.message || String(error)),
    }
  }
}

async function notifyExpiry(ctx, config, state) {
  if (config.expiryNotify === false) return

  const text = String(config.expiryNoticeText || '').trim()
    || '微博 Cookie 已失效，播报可能停止。请在 Koishi 控制台的「微博 Cookie 登录」面板重新扫码登录。'

  const targets = []
  const seen = new Set()

  if (Array.isArray(config.expiryNotifyChannels) && config.expiryNotifyChannels.length) {
    for (const channel of config.expiryNotifyChannels) {
      targets.push({ sub: { platform: config.platform, selfId: config.selfId }, channel: String(channel) })
    }
  } else {
    for (const sub of config.subscriptions || []) {
      for (const channel of sub.channels || []) {
        targets.push({ sub, channel: String(channel) })
      }
    }
  }

  for (const target of targets) {
    const platform = target.sub.platform || config.platform || 'qq'
    const key = `${platform}:${target.channel}`
    if (seen.has(key)) continue
    seen.add(key)

    const bot = resolveBot(ctx, config, target.sub, target.channel)
    if (!bot) continue
    try {
      await bot.sendMessage(target.channel, [h.text(text)])
    } catch (error) {
      logger.warn(`发送 Cookie 失效通知到 ${target.channel} 失败：${error.message}`)
    }
  }

  for (const rawUserId of config.adminUsers || []) {
    const userId = String(rawUserId).trim()
    if (!userId) continue
    const bot = resolveBot(ctx, config, { platform: config.platform, selfId: config.selfId }, userId)
    if (!bot?.sendPrivateMessage) continue
    try {
      await bot.sendPrivateMessage(userId, [h.text(text)])
    } catch (error) {
      logger.warn(`私聊 Cookie 失效通知给 ${userId} 失败：${error.message}`)
    }
  }

  state.lastExpiryNotifyAt = Date.now()
  logger.warn('微博 Cookie 已失效，已尝试通知群/频道与管理员。')
}

async function isLoggedIn(page) {
  try {
    const cookies = await page.cookies()
    // 微博登录中间态会先写入一个值为空的 SUB。只判断 Cookie 名会把这种状态误判为
    // 已登录，进而拿空值生成 Cookie 串（buildCookieString 会过滤空值），最终报「Cookie 为空」。
    return cookies.some((cookie) => (
      cookie?.name === 'SUB' && String(cookie?.value ?? '').trim().length > 0
    ))
  } catch {
    return false
  }
}

// 只在 debug 下打印关键字段长度，不打印 Cookie 值本身，便于定位「Cookie 为空」是哪一步造成的。
function debugCookieFields(config, label, cookieString, cookies) {
  if (!config?.debug) return
  const fields = ['SUB', 'SUBP', 'ALF', 'XSRF-TOKEN', 'SSOLoginState']
  const values = new Map((Array.isArray(cookies) ? cookies : [])
    .filter((cookie) => cookie?.name)
    .map((cookie) => [String(cookie.name), String(cookie.value ?? '')]))
  const lengths = fields.map((name) => {
    const fromCookieObject = values.get(name)
    if (fromCookieObject != null) return `${name}=${fromCookieObject.length}`
    const match = String(cookieString || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))
    return `${name}=${match ? match[1].length : 0}`
  })
  logger.info(`${label}：Cookie 串长度 ${String(cookieString || '').length}，Cookie 对象 ${values.size} 条，关键字段长度 ${lengths.join(', ')}`)
}

// 清掉浏览器里残留的微博登录态（含跨域 SSO Cookie）。
// koishi-plugin-puppeteer 会跨登录复用浏览器上下文，残留登录态带来两类问题：
//   1) 当前页可见的 SUB 让 isLoggedIn() 误判为已登录，跳过二维码提取；
//   2) 跨域的 .weibo.cn / .sina.com.cn SSO Cookie 当前页看不到，却会在换账号时把旧登录态带回。
// page.cookies() 只返回当前页面可见的 Cookie，删不到跨域残留，因此优先走 CDP 全域接口。
async function clearResidualWeiboLogin(page, config = {}) {
  const isWeiboDomain = (domain) => /weibo\.(com|cn)|sina\.(com|cn)/i.test(domain || '')
  const isXsrf = (name) => /^(X-CSRF-TOKEN|XSRF-TOKEN|XSRF)$/i.test(name || '')
  let client = null
  try {
    client = await page.createCDPSession()
    await client.send('Network.enable')
    const { cookies } = await client.send('Network.getAllCookies')
    const stale = (cookies || []).filter((c) => isWeiboDomain(c.domain) && !isXsrf(c.name))
    if (!stale.length) return false
    for (const c of stale) {
      await client.send('Network.deleteCookies', { name: c.name, domain: c.domain, path: c.path })
    }
    if (config.debug) {
      logger.info(`已清理浏览器残留微博 Cookie（${stale.length} 条）：${stale.map((c) => `${c.name}@${c.domain}`).join(', ')}`)
    }
    return true
  } catch (error) {
    if (config.debug) logger.warn(`全域 Cookie 清理失败，回退到当前页清理：${error.message || error}`)
    // 回退：只能清当前页可见的 Cookie（旧行为，仍好过不清理）
    try {
      const cookies = await page.cookies()
      const stale = cookies.filter((c) => isWeiboDomain(c.domain) && !isXsrf(c.name))
      if (!stale.length) return false
      await page.deleteCookie(...stale.map((c) => ({ name: c.name, domain: c.domain, path: c.path })))
      return true
    } catch {
      return false
    }
  } finally {
    if (client) await client.detach().catch(() => {})
  }
}

// 新版微博登录页（passport.weibo.com -> h5.sinaimg.cn/m/login）是 Vue SPA：
// - 桌面视口（Puppeteer 默认）下二维码组件直接渲染，无需点击任何 tab；
// - 移动端才有一个「扫码登录」入口 span（内含 scan.png + 文字「扫码登录」）。
// 旧版按「包含二维码文字的第一个元素」点击，会误点到外层容器甚至标题，反而破坏了页面。
// 这里只在真正找到扫码入口时点击，并且用 elementHandle.click 而不是 DOM click()。
async function clickQrTabIfNeeded(page) {
  try {
    const entries = await page.$$('span, a, button')
    for (const entry of entries) {
      const text = await entry.evaluate((el) => (el.innerText || el.textContent || '').trim()).catch(() => '')
      if (text !== '扫码登录' && text !== '扫一扫登录') continue
      const hasIcon = await entry.evaluate((el) => Boolean(el.querySelector('img[src*="scan.png"]'))).catch(() => false)
      if (!hasIcon) continue
      await entry.click().catch(() => {})
      return true
    }
  } catch {}
  return false
}

// 新版二维码是一个 <img class="w-full h-full" src="data:image/png;base64,...">，
// src 来自 /sso/v2/qrcode/image；不再有 canvas，class / alt / src 里也不含 qr 字样。
// 识别策略（按优先级）：
// 1. 页面内 JS 直接读 img.src 的 data:image（最干净，避免截到遮罩层 / 过期提示）；
// 2. 按新版 DOM 特征定位（扫描二维码登录标题 + 固定尺寸容器 + 正方形 img）；
// 3. 旧版选择器兜底，兼容尚未改版的登录页。
async function getQrElement(page) {
  // 新版登录页（passport.weibo.com -> /sso/signin，h5.sinaimg.cn/m/login）的二维码来自
  // /sso/v2/qrcode/image，src 是远程图 https://v2.qr.weibo.cn/inf/gen?...&output_type=img，
  // 由 JS 异步写入，既不是 data:image，class / alt 里也没有 qr 字样。
  // 因此按 src 特征优先精确定位，再退回 data:image，最后才是文案容器 + 几何兜底。
  const found = await page.evaluate(() => {
    const isRemoteQr = (src) => /v2\.qr\.weibo\.cn|inf\/gen|output_type=img|qrcode/i.test(src || '')
    const visible = (el) => {
      const box = el.getBoundingClientRect()
      return box.width >= 80 && box.height >= 80
    }
    const imgs = Array.from(document.querySelectorAll('img'))
    // 1) 当前新版：远程二维码图
    const remote = imgs.find((el) => isRemoteQr(el.getAttribute('src') || '') && visible(el))
    if (remote) {
      remote.setAttribute('data-weibo-qq-broadcast-qr', 'new')
      return 'remote'
    }
    // 2) 上一版：内嵌 data:image
    const inline = imgs.find((el) => /^data:image\//i.test(el.getAttribute('src') || '') && visible(el))
    if (inline) {
      inline.setAttribute('data-weibo-qq-broadcast-qr', 'new')
      return 'inline'
    }
    // 3) 更早版本：含二维码文案的容器里的第一张可见图片
    const texts = ['扫描二维码登录', '打开微博手机APP', '扫一扫', 'Scan QR Code']
    const containers = Array.from(document.querySelectorAll('div, section, article, form, main'))
    for (const container of containers) {
      const inner = container.innerText || ''
      if (!texts.some((text) => inner.includes(text))) continue
      const target = Array.from(container.querySelectorAll('img, canvas'))
        .find((el) => el.tagName !== 'svg' && visible(el))
      if (!target) continue
      target.setAttribute('data-weibo-qq-broadcast-qr', 'new')
      return 'container'
    }
    return false
  }).catch(() => false)

  if (found) {
    const marked = await page.$('[data-weibo-qq-broadcast-qr="new"]')
    if (marked) return marked
  }

  // 2) 旧版选择器兜底
  const selectors = [
    'img[src*="qr"]',
    'img[src*="qrcode"]',
    'img[alt*="二维码"]',
    'img[alt*="QR"]',
    '.qrcode img',
    '[class*="qr"] img',
    '[class*="qrcode"] img',
    'canvas',
    '.qrcode',
    '[class*="qrcode"]',
    '[data-role="qrcode"]',
  ]

  for (const selector of selectors) {
    const element = await page.$(selector)
    if (!element) continue
    const box = await element.boundingBox()
    if (box && box.width > 100 && box.height > 100) return element
  }

  // 3) 最后的几何兜底：页面里第一张接近正方形的中等以上图片
  for (const image of await page.$$('img, canvas')) {
    const box = await image.boundingBox()
    if (!box || box.width <= 100 || box.height <= 100) continue
    const ratio = box.width / box.height
    if (ratio > 0.8 && ratio < 1.2) return image
  }

  return null
}

async function captureQrFromPage(page, timeout = 1500, config = {}, ctx = null) {
  try {
    const start = Date.now()
    let element = null
    while (Date.now() - start < timeout) {
      element = await getQrElement(page)
      if (element) break
      await wait(500)
    }
    if (!element) return { detected: false, dataUrl: null }

    // 优先取原始图片，而不是对页面截图：二维码过期时微博会在上面盖一层「已失效/请刷新」遮罩，
    // 截图会把遮罩一起截进去，用户扫到的是废码。
    const src = await element.evaluate((el) => el.getAttribute('src') || '').catch(() => '')
    if (src && /^data:image\//i.test(src)) {
      if (config.debug) logger.info('从微博登录页直接读取到二维码图片数据')
      return { detected: true, dataUrl: src }
    }

    // 当前新版：src 是 v2.qr.weibo.cn 的远程图，下载后转成 dataUrl 返回给前端。
    // 用 ctx.http（服务端请求）而不是浏览器 fetch，避免跨域与风控拦截。
    if (src && /^https?:\/\//i.test(src) && ctx?.http) {
      try {
        const response = await ctx.http(src, {
          method: 'GET',
          responseType: 'arraybuffer',
          timeout: 20000,
          headers: { 'User-Agent': UA, Referer: 'https://passport.weibo.com/' },
        })
        const bytes = response?.data
        if (bytes && (bytes.byteLength ?? bytes.length ?? 0) > 0) {
          const contentType = String(response.headers?.get?.('content-type') || 'image/png')
          const mime = contentType.startsWith('image/') ? contentType.split(';')[0] : 'image/png'
          const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString('base64')}`
          if (config.debug) logger.info(`已下载新版二维码图片（${mime}，${bytes.byteLength ?? bytes.length} 字节）`)
          return { detected: true, dataUrl }
        }
      } catch (error) {
        if (config.debug) logger.warn(`下载远程二维码失败，改用截图：${error.message}`)
      }
    }

    // 兜底：对元素截图（可能含遮罩，但至少能显示）
    const base64 = await element.screenshot({ encoding: 'base64' })
    return { detected: true, dataUrl: `data:image/png;base64,${String(base64)}` }
  } catch (error) {
    if (config.debug) logger.warn(`提取二维码失败：${error.message}`)
    return { detected: false, dataUrl: null }
  }
}

// 扫码成功后微博会连续重定向，Cookie 在跳转中间态可能为空或只写了一半。
// 单点 page.cookies() 既容易撞上这个中间态，又只能看到当前页可见的 Cookie；
// 而 SUB 常常写在 .weibo.com 等跨域域下，当前页（passport / 回调页）未必可见。
// 这里用 CDP 全域接口取样，并多次采样，直到拿到包含非空 SUB 的 Cookie 串。
async function collectLoginCookies(page, config = {}) {
  const snapshot = async () => {
    try {
      const client = await page.createCDPSession()
      try {
        await client.send('Network.enable')
        const { cookies } = await client.send('Network.getAllCookies')
        if (Array.isArray(cookies)) return cookies
      } finally {
        await client.detach().catch(() => {})
      }
    } catch {}
    return await page.cookies()
  }

  // 统计同名重复项，便于确认「一旧一新」的 SUB 是否已被去重（只记录名字与条数，不记值）。
  const reportDuplicates = (cookies) => {
    if (!config?.debug) return
    const counts = new Map()
    for (const c of cookies || []) {
      if (!c?.name) continue
      counts.set(c.name, (counts.get(c.name) || 0) + 1)
    }
    const dup = Array.from(counts, ([name, n]) => [name, n]).filter(([, n]) => n > 1)
    logger.info(`登录 Cookie 去重：原始 ${(cookies || []).length} 条，重复字段 ${dup.length ? dup.map(([name, n]) => `${name}x${n}`).join(', ') : '无'}`)
  }

  let best = { cookies: [], cookieString: '' }
  for (let attempt = 0; attempt < 8; attempt++) {
    let cookies = []
    try {
      cookies = await snapshot()
    } catch {}
    if (attempt === 0) reportDuplicates(cookies)
    const cookieString = buildCookieString(cookies)
    const match = /(?:^|;\s*)SUB=([^;]*)/i.exec(cookieString)
    const subLength = match ? match[1].trim().length : 0
    if (config.debug) {
      logger.info(`登录 Cookie 采样 ${attempt + 1}：${cookies.length} 条，Cookie 串长度 ${cookieString.length}，SUB 长度 ${subLength}`)
    }
    if (subLength > 0 && cookieString.length > best.cookieString.length) {
      best = { cookies, cookieString }
    }
    // 至少采样两次：让 SSO 跳转的后续 Cookie 写完，取最完整的一次
    if (subLength > 0 && attempt >= 1) break
    await wait(1000)
  }
  return best
}

async function loginWithQr(ctx, config, state, options = {}) {
  if (!ctx.puppeteer?.page) throw new Error('未检测到可用的 Puppeteer 服务')
  if (!ctx.puppeteer.browser && typeof ctx.puppeteer.start === 'function') {
    await ctx.puppeteer.start()
  }

  const page = await ctx.puppeteer.page()
  await prepareLoginPage(page)
  try {
    await options.onPageCreated?.(page)
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 120000 })

    // 关键：浏览器可能残留上次扫码后的登录态。当前页可见的 SUB 会让 isLoggedIn() 误判为已登录、
    // 跳过二维码提取；跨域的 .weibo.cn / .sina.com.cn SSO Cookie 则会在换账号时把旧登录态带回。
    // 登录本就是为了重新拿 Cookie，所以每次都无条件清理全域残留并刷新，强制渲染新二维码。
    // 注意不能只在 isLoggedIn() 为真时清理——跨域残留不被它检测到，会漏网。
    {
      const cleared = await clearResidualWeiboLogin(page, config)
      if (cleared) {
        if (config.debug) logger.info('已清理浏览器残留微博登录态，重新加载登录页')
        await page.reload({ waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {})
        await wait(1000)
      }
    }

    // 桌面视口下二维码组件会自动渲染；移动端布局才需要点「扫码登录」入口。
    // 先尝试一次，避免对已渲染的页面做多余点击。
    let qr = await captureQrFromPage(page, 3000, config, ctx)
    for (let i = 0; i < 3 && !qr.detected; i++) {
      if (options.shouldAbort?.()) return null
      // 不要在没拿到二维码时因残留登录态提前退出——那会让前端二维码一直是空的。
      // 残留登录态已在上方清理；这里只把 isLoggedIn 作为"已扫码完成"的兜底判断，
      // 且即便如此也先尝试抓一次二维码供前端展示。
      if (await isLoggedIn(page)) {
        qr = await captureQrFromPage(page, 3000, config, ctx)
        if (qr.detected) break
      }
      await clickQrTabIfNeeded(page)
      await wait(1200)
      qr = await captureQrFromPage(page, 5000, config, ctx)
    }

    if (await isLoggedIn(page)) {
      // 不要在检测到登录后立刻取一次 page.cookies()：此时可能正处于跳转中间态。
      // 用全域多次采样，确保拿到非空 SUB 的完整 Cookie。
      await wait(1500)
      return await collectLoginCookies(page, config)
    }

    if (!qr?.detected) qr = await captureQrFromPage(page, 15000, config, ctx)
    if (!qr?.detected) {
      if (config.debug) {
        const hint = await page.evaluate(() => ({
          url: location.href,
          title: document.title,
          text: (document.body?.innerText || '').slice(0, 400),
        })).catch(() => ({}))
        logger.warn(`未识别到二维码，页面诊断：${JSON.stringify(hint)}`)
      }
      throw new Error('未识别到微博二维码，登录页结构可能已变化（可开启 debug 查看页面诊断）')
    }

    await options.onQrCaptured?.(qr.dataUrl)

    const start = Date.now()
    while (Date.now() - start < 180000) {
      // 用户点了「刷新二维码」时要立即退出，避免旧页面一直占着 Puppeteer 会话
      if (options.shouldAbort?.()) return null
      if (await isLoggedIn(page)) break
      await wait(2000)
    }
    if (options.shouldAbort?.()) return null
    if (!(await isLoggedIn(page))) throw new Error('扫码登录超时')

    // 扫码完成后微博会连续重定向写入 Cookie，等待页面稳定后做全域多次采样，
    // 避免单点取样撞上 SUB 空值中间态或漏掉当前页不可见的跨域 Cookie。
    await wait(1500)
    const collected = await collectLoginCookies(page, config)
    if (!collected.cookieString) {
      throw new Error(`扫码已完成但未取到有效 Cookie（可开启 debug 查看各次采样长度）。请确认微博 App 已登录并重试`)
    }
    return collected
  } finally {
    await page.close().catch(() => {})
  }
}

async function renewCookies(ctx, config, cookies) {
  if (!ctx.puppeteer?.page) throw new Error('未检测到可用的 Puppeteer 服务')
  if (!ctx.puppeteer.browser && typeof ctx.puppeteer.start === 'function') {
    await ctx.puppeteer.start()
  }

  const page = await ctx.puppeteer.page()
  await prepareLoginPage(page)
  try {
    const validCookies = (cookies || []).filter((cookie) => cookie?.name && cookie?.value && cookie?.domain)
    if (!validCookies.length) throw new Error('没有可用于续期的完整 Cookie 数据（手动填写的整串 Cookie 无法静默续期）')
    await page.setCookie(...validCookies)
    // 访问 weibo.com 时微博会刷新 SUB 等登录态 Cookie 的有效期；走真实 UA 页面避免风控拦到登录页。
    await page.goto('https://weibo.com/', { waitUntil: 'networkidle2', timeout: 60000 })
    await wait(3000)
    if (!(await isLoggedIn(page))) throw new Error('Cookie 续期失败：微博已退出登录，需要重新扫码/短信登录')
    // 复用扫码登录的同款 CDP 全域采样：SUB 常写在 .weibo.com 等跨域域下，
    // page.cookies() 只看当前页会漏，导致续期拿到的 Cookie 不完整、反而覆盖掉还能用的旧 Cookie。
    const collected = await collectLoginCookies(page, config)
    if (!collected.cookieString) throw new Error('续期后未取到有效 Cookie')
    // 关键：保存前实测。新 Cookie 无效就绝不覆盖数据库里可能仍可用的旧 Cookie。
    const verification = await verifyCookieString(ctx, collected.cookieString)
    if (!verification.valid) throw new Error(`续期得到的 Cookie 未通过有效性验证：${verification.error || '微博未识别该登录态'}`)
    return { ...collected, profile: verification.profile }
  } finally {
    await page.close().catch(() => {})
  }
}

function getLoginPanelState(ctx, config, state) {
  const hasSavedCookie = Boolean(String(state.cookie || '').trim())
  const hasConfigCookie = Boolean(String(config.cookie || '').trim())
  return {
    // 供前端显示实际加载的服务端版本，用于区分「浏览器缓存了旧前端」与「服务端未更新」
    version: PKG_VERSION,
    status: state.loginState,
    message: state.loginMessage,
    lastError: state.lastError,
    hasCookie: Boolean(getCookie(config, state)),
    // 只有「没有登录保存的 Cookie、且配置页填了 cookie」时，配置页的值才真正生效
    usingManualCookie: !hasSavedCookie && hasConfigCookie,
    cookieSource: hasSavedCookie ? 'login' : (hasConfigCookie ? 'config' : 'none'),
    validity: state.validity,
    cookieStatusText: state.cookieStatusText,
    autoLoginEnabled: Boolean(ctx.puppeteer),
    qrImageDataUrl: state.qrImageDataUrl,
    lastQrUpdatedAt: state.lastQrUpdatedAt,
    lastCookieRefreshAt: state.lastCookieRefreshAt,
    lastAutoRenewAt: state.lastAutoRenewAt,
    autoRenewEnabled: config.autoRenew !== false,
    autoRenewInterval: Number(config.autoRenewInterval || 180),
    autoRenewStatus: state.autoRenewStatus,
    autoRenewError: state.autoRenewError,
    canAutoRenew: Boolean(state.cookies.length) && Boolean(ctx.puppeteer),
    renewing: Boolean(state.renewing),
    lastCheckedAt: state.lastCheckedAt,
    profile: state.profile,
    loginUrl: LOGIN_URL,
    smsPhone: state.smsSession?.phone || null,
    smsPending: Boolean(state.smsSession?.codeSent),
  }
}

// 终止当前登录会话：关掉页面与轮询定时器。serial 由调用方递增，
// 旧任务里所有 serial 检查因此失效，不会再覆盖新任务的状态。
function cancelActiveLogin(state) {
  if (state.qrPollingTimer) {
    clearInterval(state.qrPollingTimer)
    state.qrPollingTimer = null
  }
  state.qrCaptureTask = null
  const page = state.activeLoginPage
  state.activeLoginPage = null
  if (page) page.close().catch(() => {})
}

async function startLogin(ctx, config, state, force = false) {
  // 普通点击沿用进行中的任务；「刷新二维码」则先彻底终止旧任务再重开。
  if (state.loginTask && !force) return state.loginTask
  if (state.loginTask && force) {
    cancelActiveLogin(state)
    state.qrImageDataUrl = null
    state.lastQrUpdatedAt = null
  }

  const serial = ++state.loginSerial
  state.loginState = 'pending'
  state.loginMessage = '请使用微博 App 扫描二维码完成登录'
  state.lastError = null

  const task = (async () => {
    if (!ctx.puppeteer) {
      state.loginState = 'error'
      state.loginMessage = '未检测到 koishi-plugin-puppeteer'
      state.lastError = '请先安装并启用 koishi-plugin-puppeteer'
      return null
    }

    try {
      const result = await loginWithQr(ctx, config, state, {
        shouldAbort: () => serial !== state.loginSerial,
        onPageCreated: async (page) => {
          if (serial !== state.loginSerial) {
            await page.close().catch(() => {})
            return
          }
          state.activeLoginPage = page
          state.qrPollingTimer = setInterval(async () => {
            if (serial !== state.loginSerial || state.loginState !== 'pending' || state.qrCaptureTask) return
            state.qrCaptureTask = (async () => {
              try {
                const activePage = state.activeLoginPage
                if (!activePage) return
                const qr = await captureQrFromPage(activePage, 1200, config)
                if (qr.detected) {
                  state.qrImageDataUrl = qr.dataUrl
                  state.lastQrUpdatedAt = Date.now()
                }
              } catch {} finally {
                state.qrCaptureTask = null
              }
            })()
          }, 1500)
        },
        onQrCaptured: (dataUrl) => {
          if (serial !== state.loginSerial) return
          state.qrImageDataUrl = dataUrl
          state.lastQrUpdatedAt = Date.now()
        },
      })

      if (serial !== state.loginSerial || !result) return null

      debugCookieFields(config, '扫码登录取到的 Cookie', result.cookieString, result.cookies)

      // 与短信 / 手动填写一致：先实测刚拿到的 Cookie，有效才落库并标记成功
      const verification = await verifyCookieString(ctx, result.cookieString)
      if (!verification.valid) {
        state.loginState = 'error'
        state.loginMessage = '扫码已完成，但 Cookie 未通过有效性检测'
        state.lastError = verification.error || 'Cookie 无效'
        throw new Error(`扫码已完成，但 Cookie 未通过有效性检测：${state.lastError}。可重试或更换网络后再次扫码。`)
      }

      state.cookie = result.cookieString
      state.cookies = result.cookies || []
      await saveCookieRecord(ctx, state.cookie, state.cookies)

      state.loginState = 'success'
      state.loginMessage = '扫码登录成功，Cookie 已验证有效'
      state.qrImageDataUrl = null
      state.lastCookieRefreshAt = Date.now()
      await checkCookieValidity(ctx, config, state, { notify: false })
      if (state.profile?.screenName) {
        state.loginMessage = `扫码登录成功，当前账号：${state.profile.screenName}`
      }
      logger.info('微博扫码登录成功，Cookie 已验证有效并保存到数据库。')
      return state.cookie
    } catch (error) {
      if (serial !== state.loginSerial) return null
      state.loginState = 'error'
      state.loginMessage = '扫码登录失败'
      state.lastError = error.message || String(error)
      throw error
    } finally {
      // 旧任务被 force 中断时绝不能清理新任务刚建立的状态
      if (serial === state.loginSerial) {
        if (state.qrPollingTimer) clearInterval(state.qrPollingTimer)
        state.qrPollingTimer = null
        state.activeLoginPage = null
        if (state.loginTask === task) state.loginTask = null
      }
    }
  })()

  state.loginTask = task
  return task
}

/* ------------------------------ 短信验证码登录 ------------------------------ */

// 在 SPA 里点击文字匹配的 tab / 按钮。
// 精确匹配优先：新版登录页上「登录」同时出现在 tab（短信验证登录）和提交按钮（登录/注册）里，
// 旧的 includes 模糊匹配会先点到 tab，导致登录按钮永远点不到。
async function clickByText(page, texts, tags = ['a', 'button', 'span', 'div', 'li'], debug = false) {
  const result = await page.evaluate((textList, tagList) => {
    const targets = Array.from(document.querySelectorAll(tagList.join(',')))
      .filter((el) => {
        const rect = el.getBoundingClientRect()
        return rect.width > 0 && rect.height > 0
      })
    for (const text of textList) {
      const exact = targets.find((el) => (el.innerText || el.textContent || '').trim() === text)
      if (exact) {
        exact.click()
        return { clicked: true, label: text, mode: 'exact' }
      }
    }
    for (const text of textList) {
      const partial = targets.find((el) => (el.innerText || el.textContent || '').trim().includes(text))
      if (partial) {
        partial.click()
        return { clicked: true, label: text, mode: 'partial' }
      }
    }
    return { clicked: false }
  }, texts, tags)
  if (debug && result.clicked) logger.info(`点击了「${result.label}」（${result.mode} 匹配）`)
  return result.clicked
}

async function clickAgreementIfNeeded(page) {
  return await page.evaluate(() => {
    const boxes = Array.from(document.querySelectorAll('input[type="checkbox"]'))
    for (const box of boxes) {
      if (!box.checked) {
        box.click()
        return true
      }
    }
    return false
  })
}

async function findInput(page, labels) {
  for (const label of labels) {
    const el = await page.$(`input[aria-label="${label}"]`) || await page.$(`input[placeholder="${label}"]`)
    if (el) return el
  }
  return null
}

function closeSmsSession(state) {
  const session = state.smsSession
  state.smsSession = null
  if (session?.page) session.page.close().catch(() => {})
}

// 第一步：打开登录页，切到短信登录，填手机号并请求验证码
async function startSmsLogin(ctx, config, state, phone) {
  if (!ctx.puppeteer?.page) throw new Error('未检测到可用的 Puppeteer 服务，无法使用短信登录')
  if (!ctx.puppeteer.browser && typeof ctx.puppeteer.start === 'function') {
    await ctx.puppeteer.start()
  }

  const normalizedPhone = String(phone || '').replace(/[\s-]/g, '')
  if (!/^\d{6,15}$/.test(normalizedPhone)) throw new Error('请输入正确的手机号')

  closeSmsSession(state)
  const page = await ctx.puppeteer.page()
  await prepareLoginPage(page)
  state.smsSession = { page, phone: normalizedPhone, createdAt: Date.now(), codeSent: false }

  try {
    await page.goto(LOGIN_URL, { waitUntil: 'networkidle2', timeout: 120000 })

    // 新版登录页由服务端 first_show 决定默认 tab，可能是「账号密码登录」。
    // 必须先切到短信登录，再找输入框；旧版先找后切，在密码优先时会直接卡死。
    await wait(1200)
    await clickByText(page, ['短信验证登录', '验证码登录', '短信登录'], ['a', 'button', 'span', 'li'], config.debug)
    await wait(600)

    let phoneInput = null
    for (let i = 0; i < 20; i++) {
      phoneInput = await findInput(page, ['手机号', '手机号码', 'phone'])
      if (phoneInput) break
      await wait(500)
    }
    if (!phoneInput) {
      if (config.debug) {
        const hint = await page.evaluate(() => ({
          url: location.href,
          text: (document.body?.innerText || '').slice(0, 400),
          inputs: Array.from(document.querySelectorAll('input')).map((el) => el.getAttribute('placeholder')),
        })).catch(() => ({}))
        logger.warn(`短信登录未找到手机号输入框：${JSON.stringify(hint)}`)
      }
      throw new Error('未找到手机号输入框，登录页结构可能已变化')
    }

    await phoneInput.click({ clickCount: 3 })
    await phoneInput.evaluate((el) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      setter?.call(el, '')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await phoneInput.type(normalizedPhone, { delay: 30 })

    await clickAgreementIfNeeded(page)

    const clicked = await clickByText(page, ['获取验证码', '发送验证码'], ['a', 'button', 'span'], config.debug)
    if (!clicked) throw new Error('未找到「获取验证码」按钮')

    await wait(1500)
    state.smsSession.codeSent = true
    state.loginState = 'sms-pending'
    state.loginMessage = `验证码已发送到 ${normalizedPhone.slice(0, 3)}****${normalizedPhone.slice(-4)}，请在下方输入`
    logger.info(`微博短信验证码已请求：${normalizedPhone.slice(0, 3)}****${normalizedPhone.slice(-4)}`)
    return { sent: true, message: state.loginMessage, phone: normalizedPhone }
  } catch (error) {
    closeSmsSession(state)
    state.loginState = 'error'
    state.loginMessage = '短信验证码请求失败'
    state.lastError = error.message || String(error)
    throw error
  }
}

// 第二步：填入验证码并完成登录，成功后保存 Cookie
async function completeSmsLogin(ctx, config, state, code) {
  const session = state.smsSession
  if (!session?.page) throw new Error('当前没有待验证的短信登录会话，请先输入手机号获取验证码')
  if (!session.codeSent) throw new Error('验证码尚未发送，请先获取验证码')
  if (Date.now() - session.createdAt > 10 * 60 * 1000) {
    closeSmsSession(state)
    throw new Error('短信登录会话已超时，请重新获取验证码')
  }

  const normalizedCode = String(code || '').replace(/\s/g, '')
  if (!/^\d{4,8}$/.test(normalizedCode)) throw new Error('请输入正确的短信验证码')

  const page = session.page
  try {
    if (!(await isLoggedIn(page))) {
      const codeInput = await findInput(page, ['验证码', 'scode'])
      if (!codeInput) throw new Error('未找到验证码输入框，登录页结构可能已变化')
      await codeInput.click({ clickCount: 3 })
      await codeInput.type(normalizedCode, { delay: 40 })

      await clickAgreementIfNeeded(page)
      // 新版短信 tab 的提交按钮文字是「登录/注册」，精确匹配优先避免误点 tab 里的「登录」
      const clicked = await clickByText(page, ['登录/注册', '登 录', '登录', '注册'], ['button', 'a', 'span'], config.debug)
      if (!clicked) throw new Error('未找到登录按钮')

      // 等待登录完成：出现 SUB Cookie 或页面跳转到 weibo.com
      const deadline = Date.now() + 60000
      let loggedIn = false
      while (Date.now() < deadline) {
        if (await isLoggedIn(page)) { loggedIn = true; break }
        await wait(1000)
      }
      if (!loggedIn) {
        const msg = await page.evaluate(() => {
          // 新版错误提示在 text-red / [class*="error"] 里，取可见元素的文本
          const candidates = Array.from(document.querySelectorAll('[class*="text-red"], [class*="error"]'))
          for (const el of candidates) {
            const rect = el.getBoundingClientRect()
            const text = (el.innerText || el.textContent || '').trim()
            if (rect.width > 0 && text) return text
          }
          return ''
        }).catch(() => '')
        throw new Error(msg || '短信登录超时或验证码错误，请重试')
      }
    }

    const cookies = await page.cookies()
    const cookieString = buildCookieString(cookies)
    closeSmsSession(state)

    debugCookieFields(config, '短信登录取到的 Cookie', cookieString, cookies)

    // 页面显示已登录不等于 Cookie 可用（可能缺少 SUB / XSRF 等关键字段），保存前先实测
    const verification = await verifyCookieString(ctx, cookieString)
    if (!verification.valid) {
      state.loginState = 'error'
      state.loginMessage = '短信登录已完成，但 Cookie 验证未通过'
      state.lastError = verification.error || 'Cookie 无效'
      throw new Error(`短信登录已完成，但 Cookie 验证未通过：${state.lastError}。请重试或改用扫码登录。`)
    }

    state.cookie = cookieString
    state.cookies = cookies
    await saveCookieRecord(ctx, state.cookie, state.cookies)
    state.loginState = 'success'
    state.loginMessage = '短信登录成功，Cookie 已验证有效'
    state.lastCookieRefreshAt = Date.now()
    await checkCookieValidity(ctx, config, state, { notify: false })
    if (state.profile?.screenName) {
      state.loginMessage = `短信登录成功，Cookie 已验证有效，当前账号：${state.profile.screenName}`
    }
    logger.info('微博短信登录成功，Cookie 已验证有效并保存到数据库。')
    return { success: true, message: state.loginMessage }
  } catch (error) {
    closeSmsSession(state)
    state.loginState = 'error'
    state.loginMessage = '短信登录失败'
    state.lastError = error.message || String(error)
    throw error
  }
}

async function renewCookieSilently(ctx, config, state) {
  // 并发保护：登录/扫码/手动检查可能同时触发，避免多开 Puppeteer 页面互相污染 Cookie。
  if (state.renewing) return { success: false, skipped: true, reason: '正在续期中' }
  if (!ctx.puppeteer) return { success: false, skipped: true, reason: '未检测到 koishi-plugin-puppeteer' }
  if (!state.cookies.length) {
    return { success: false, skipped: true, reason: '当前 Cookie 非扫码/短信登录获取，缺少完整 Cookie 数据，无法静默续期。请在登录面板重新扫码登录。' }
  }

  state.renewing = true
  try {
    const result = await renewCookies(ctx, config, state.cookies)
    state.cookie = result.cookieString
    state.cookies = result.cookies
    state.lastCookieRefreshAt = Date.now()
    state.lastAutoRenewAt = Date.now()
    state.autoRenewStatus = 'success'
    state.autoRenewError = null
    await saveCookieRecord(ctx, state.cookie, state.cookies)
    // 用刚保存的 Cookie 复核一次，确保面板状态与数据库一致
    await checkCookieValidity(ctx, config, state, { notify: false })
    if (result.profile?.screenName) state.profile = result.profile
    logger.info('微博 Cookie 已自动续期并保存到数据库（新 Cookie 已通过有效性验证）。')
    return { success: true, message: 'Cookie 已自动续期并保存' }
  } catch (error) {
    state.autoRenewStatus = 'failed'
    state.autoRenewError = error?.message || String(error)
    logger.warn(`微博 Cookie 自动续期失败：${state.autoRenewError}`)
    return { success: false, reason: state.autoRenewError }
  } finally {
    state.renewing = false
  }
}

function clearCookieState(state) {
  state.cookie = ''
  state.cookies = []
  state.validity = 'none'
  state.cookieStatusText = '未登录，请在插件配置页扫码'
  state.profile = null
  state.lastError = null
  state.lastAutoRenewAt = null
  state.autoRenewStatus = 'idle'
  state.autoRenewError = null
  state.loginState = 'idle'
  state.loginMessage = '等待操作'
  state.qrImageDataUrl = null
  state.qrPollingTimer = null
  state.activeLoginPage = null
  closeSmsSession(state)
}

/* --------------------------------- 主流程 --------------------------------- */

async function refreshAll(ctx, config, state, options = {}) {
  await checkCookieValidity(ctx, config, state, { notify: !options.force })

  for (const sub of config.subscriptions || []) {
    if (!sub?.uid || !Array.isArray(sub.channels) || !sub.channels.length) continue

    const label = sub.name ? `${sub.name}(${sub.uid})` : String(sub.uid)
    const key = subscriptionKey(sub)

    try {
      const posts = await fetchPosts(ctx, config, state, String(sub.uid))
      const usablePosts = posts.filter((post) => !isPinned(post) && getMid(post))

      if (config.debug) {
        logger.info(`${label}：拉取到 ${posts.length} 条，过滤后 ${usablePosts.length} 条`)
      }
      if (!usablePosts.length) continue

      const record = (await ctx.database.get('weibo_qq_broadcast', key))[0]
      let queue = []

      if (options.force) {
        queue = usablePosts.slice(0, 1)
      } else if (!record) {
        await saveState(ctx, key, usablePosts[0])
        if (config.pushOnFirstPoll) queue = usablePosts.slice(0, 1)
      } else {
        const index = usablePosts.findIndex((post) => getMid(post) === record.mid)
        queue = index < 0 ? usablePosts.slice(0, 1) : usablePosts.slice(0, index).reverse()

        if (getMid(usablePosts[0]) !== record.mid) {
          await saveState(ctx, key, usablePosts[0])
        }
      }

      for (const post of queue) {
        if (!options.force && !matchesFilters(sub, post)) continue
        await broadcast(ctx, config, state, sub, post)
      }
    } catch (error) {
      logger.warn(`处理订阅 ${label} 失败：${error.message}`)
      if (config.debug) logger.warn(error.stack)
    }

    await sleep(500)
  }
}

module.exports.apply = (ctx, config) => {
  ctx.model.extend('weibo_qq_broadcast', {
    key: 'string',
    mid: 'string',
    updatedAt: 'integer',
  }, {
    primary: 'key',
  })

  ctx.model.extend(COOKIE_TABLE, {
    id: 'string',
    value: 'string',
    cookies: 'string',
    updatedAt: 'integer',
  }, {
    primary: 'id',
  })

  const state = {
    cookie: '',
    cookies: [],
    validity: 'none',
    cookieStatusText: '未登录，请在插件配置页扫码',
    profile: null,
    lastError: null,
    lastCheckedAt: null,
    lastCookieRefreshAt: null,
    lastAutoRenewAt: null,
    autoRenewStatus: 'idle',
    autoRenewError: null,
    renewing: false,
    lastExpiryNotifyAt: 0,
    loginState: 'idle',
    loginMessage: '等待操作',
    loginTask: null,
    loginSerial: 0,
    qrImageDataUrl: null,
    lastQrUpdatedAt: null,
    qrPollingTimer: null,
    qrCaptureTask: null,
    activeLoginPage: null,
    smsSession: null,
  }

  let ready = false
  let consoleEntryRegistered = false
  let serverRoutesRegistered = false

  const registerConsoleEntry = () => {
    const consoleService = ctx.console || ctx.get?.('console')
    if (!consoleService || consoleEntryRegistered) return
    consoleService.addEntry({
      dev: path.resolve(__dirname, '../client/index.ts'),
      prod: path.resolve(__dirname, '../dist'),
    })
    consoleEntryRegistered = true
  }

  const registerServerRoutes = () => {
    const server = ctx.server || ctx.get?.('server')
    if (!server || serverRoutesRegistered) return

    server.get(`${API_PREFIX}/status`, async (koa) => {
      koa.body = getLoginPanelState(ctx, config, state)
    })

    // 设置页「插件日志」面板：返回最近日志及当前是否开启详细调试日志
    server.get(`${API_PREFIX}/logs`, async (koa) => {
      koa.body = {
        logs: logHistory.slice(-LOG_HISTORY_LIMIT),
        debug: Boolean(config.debug),
        total: logHistory.length,
      }
    })

    server.post(`${API_PREFIX}/logs/clear`, async (koa) => {
      logHistory.length = 0
      koa.body = { success: true }
    })

    server.post(`${API_PREFIX}/check`, async (koa) => {
      await checkCookieValidity(ctx, config, state, { notify: false })
      koa.body = getLoginPanelState(ctx, config, state)
    })

    // 手动触发一次自动续期（设置页「立即续期」按钮）
    server.post(`${API_PREFIX}/renew`, async (koa) => {
      if (state.renewing) {
        koa.body = { success: false, error: '正在续期中，请稍后再试', state: getLoginPanelState(ctx, config, state) }
        return
      }
      const result = await renewCookieSilently(ctx, config, state)
      koa.body = {
        success: Boolean(result.success),
        error: result.reason || null,
        message: result.message || null,
        state: getLoginPanelState(ctx, config, state),
      }
    })

    // 手动填写整串 Cookie：先实测有效性，有效才保存；无效不覆盖已保存的 Cookie
    server.post(`${API_PREFIX}/manual-cookie`, async (koa) => {
      const body = koa.request?.body || {}
      const raw = String(body.cookie ?? koa.query?.cookie ?? '').trim()
      try {
        const verification = await verifyCookieString(ctx, raw)
        if (!verification.valid) {
          koa.status = 400
          koa.body = { success: false, error: `Cookie 验证未通过：${verification.error || '微博未识别该登录态'}` }
          return
        }

        const cookie = raw.replace(/^Cookie\s*:\s*/i, '').trim()
        // 从整串文本还原带域名的 cookie 对象，使手动 Cookie 也能走静默续期。
        // 解析只补 .weibo.com 主域与 path=/，核心登录态 SUB/SUBP 就在这个域下。
        state.cookie = cookie
        state.cookies = parseCookieStringToArray(cookie)
        state.lastCookieRefreshAt = Date.now()
        await saveCookieRecord(ctx, state.cookie, state.cookies)

        const account = verification.profile?.screenName
          ? `，当前账号：${verification.profile.screenName}`
          : ''
        state.loginState = 'success'
        state.loginMessage = `手动 Cookie 已验证有效并保存${account}`
        state.lastError = null
        await checkCookieValidity(ctx, config, state, { notify: false })
        logger.info('手动 Cookie 已验证有效并保存到数据库。')
        koa.body = { success: true, message: state.loginMessage, state: getLoginPanelState(ctx, config, state) }
      } catch (error) {
        koa.status = 400
        koa.body = { success: false, error: error.message || String(error) }
      }
    })

    server.post(`${API_PREFIX}/start-login`, async (koa) => {
      const force = ['1', 'true', 'yes'].includes(String(koa.query?.force || '').toLowerCase())
      void startLogin(ctx, config, state, force).catch((error) => {
        logger.warn(`页面触发扫码登录失败：${error.message}`)
      })
      koa.body = getLoginPanelState(ctx, config, state)
    })

    server.post(`${API_PREFIX}/clear`, async (koa) => {
      ++state.loginSerial
      // 清除 Cookie 时也要终止进行中的扫码 / 短信会话，否则旧页面会继续轮询甚至回写 Cookie
      cancelActiveLogin(state)
      closeSmsSession(state)
      clearCookieState(state)
      await ctx.database.upsert(COOKIE_TABLE, [{
        id: 'default',
        value: '',
        cookies: '[]',
        updatedAt: Date.now(),
      }])
      // 手动 Cookie 由配置项提供，不受「清除」影响，这里如实反映其仍然优先
      koa.body = getLoginPanelState(ctx, config, state)
    })

    server.post(`${API_PREFIX}/sms/send`, async (koa) => {
      const body = koa.request?.body || {}
      const phone = String(body.phone ?? koa.query?.phone ?? '').trim()
      try {
        const result = await startSmsLogin(ctx, config, state, phone)
        koa.body = { success: true, ...result, state: getLoginPanelState(ctx, config, state) }
      } catch (error) {
        koa.status = 400
        koa.body = { success: false, error: error.message || String(error) }
      }
    })

    server.post(`${API_PREFIX}/sms/login`, async (koa) => {
      const body = koa.request?.body || {}
      const code = String(body.code ?? koa.query?.code ?? '').trim()
      try {
        const result = await completeSmsLogin(ctx, config, state, code)
        koa.body = { success: true, ...result, state: getLoginPanelState(ctx, config, state) }
      } catch (error) {
        koa.status = 400
        koa.body = { success: false, error: error.message || String(error) }
      }
    })

    serverRoutesRegistered = true
  }

  registerConsoleEntry()
  registerServerRoutes()

  // 关键兜底：console / server 服务可能晚于插件 apply 才就绪。
  // 仅靠 internal/service 在某些加载顺序下不会触发，导致前端入口与 API 路由未注册，
  // 表现为插件设置页看不到扫码登录面板。这里在 ready 时再注册一次（幂等）。
  ctx.on('ready', () => {
    registerConsoleEntry()
    registerServerRoutes()
  })

  ctx.on('internal/service', (serviceName) => {
    if (serviceName === 'console') registerConsoleEntry()
    if (serviceName === 'server') registerServerRoutes()
  })

  ctx.on('ready', async () => {
    await loadCookie(ctx, config, state)
    ready = true
    await refreshAll(ctx, config, state)
  })

  ctx.setInterval(async () => {
    if (!ready) return
    await refreshAll(ctx, config, state)
  }, Number(config.updateInterval || 5) * 60 * 1000)

  ctx.setInterval(async () => {
    if (!ready) return
    // 失效检查：检测到失效时先尝试静默续期，续期失败才通知
    await checkCookieValidity(ctx, config, state, { notify: true, tryRenew: true })
  }, Number(config.cookieCheckInterval || 30) * 60 * 1000)

  // 主动自动续期：即使 Cookie 仍有效也定期刷新并保存，降低走到失效的概率。
  // 首次延迟一个周期再执行，避免刚启动就占用 Puppeteer。
  if (config.autoRenew !== false) {
    const renewMs = Number(config.autoRenewInterval || 180) * 60 * 1000
    ctx.setInterval(async () => {
      if (!ready) return
      if (state.renewing || state.loginState === 'pending') return
      if (!getCookie(config, state)) return
      await renewCookieSilently(ctx, config, state)
    }, renewMs)
  }

  ctx.command('weiboqq.cookie', '检查微博 Cookie 状态', { authority: 2 })
    .action(async () => {
      await checkCookieValidity(ctx, config, state, { notify: false })
      return `Cookie 状态：${state.cookieStatusText}`
    })

  ctx.command('weiboqq.refresh', '立即检查微博更新', { authority: 2 })
    .action(async () => {
      await refreshAll(ctx, config, state)
      return '微博更新检查已完成。'
    })

  ctx.command('weiboqq.test', '强制推送各订阅最新微博，用于调试', { authority: 2 })
    .action(async () => {
      await refreshAll(ctx, config, state, { force: true })
      return '测试推送已完成。'
    })

  ctx.command('weiboqq.list', '查看当前微博订阅', { authority: 1 })
    .action(() => {
      const subs = config.subscriptions || []
      if (!subs.length) return '当前没有配置微博订阅。'
      return subs.map((sub, index) => {
        const channels = (sub.channels || []).join(', ')
        return `${index + 1}. ${sub.name || sub.uid} (${sub.uid}) [${sub.platform || config.platform}] -> ${channels}`
      }).join('\n')
    })
}
