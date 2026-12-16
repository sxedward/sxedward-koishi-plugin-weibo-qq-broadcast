import { SchemaBase } from '@koishijs/client'
import { defineComponent, h, onMounted, onUnmounted, onUpdated, ref } from 'vue'

const API_PREFIX = '/weibo-qq-broadcast/api'
const LOGIN_SCHEMA_ROLE = 'weibo-qq-broadcast-login'

type LoginTab = 'qr' | 'sms'

interface WeiboProfile {
  screenName: string | null
  uid: string | null
  avatarUrl: string | null
}

interface LoginPanelState {
  version?: string
  status: 'idle' | 'pending' | 'success' | 'error'
  message: string
  lastError: string | null
  hasCookie: boolean
  usingManualCookie: boolean
  cookieSource: 'none' | 'config' | 'login'
  validity: 'none' | 'valid' | 'invalid' | 'unknown'
  cookieStatusText: string
  autoLoginEnabled: boolean
  qrImageDataUrl: string | null
  lastQrUpdatedAt: number | null
  lastCookieRefreshAt: number | null
  lastAutoRenewAt: number | null
  autoRenewEnabled: boolean
  autoRenewInterval: number
  autoRenewStatus: 'idle' | 'success' | 'failed'
  autoRenewError: string | null
  canAutoRenew: boolean
  renewing: boolean
  lastCheckedAt: number | null
  profile: WeiboProfile | null
  loginUrl: string
  smsPhone: string | null
  smsPending: boolean
}

interface LogEntry {
  time: number
  level: 'info' | 'warn' | 'error' | 'debug'
  message: string
}

interface LogPanelState {
  logs: LogEntry[]
  debug: boolean
  total: number
}

type LogLevelFilter = 'all' | LogEntry['level']

const LOG_LEVEL_LABELS: Record<LogEntry['level'], string> = {
  info: '信息',
  warn: '警告',
  error: '错误',
  debug: '调试',
}

const requestApi = async <T>(path: string, method = 'GET', body?: Record<string, unknown>): Promise<T> => {
  const response = await fetch(`${API_PREFIX}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(text || `请求失败：${response.status}`)
  }
  return await response.json() as T
}

const formatTime = (value: number | null | undefined) => {
  if (!value) return '暂无'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(value))
}

const formatClock = (value: number) => new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
}).format(new Date(value))

const formatClockMs = (value: number) => {
  const ms = new Date(value).getMilliseconds()
  return `${formatClock(value)}.${String(ms).padStart(3, '0')}`
}

// 把日志导出为纯文本，方便复制出来排障（例如发给出错排查）。
const formatLogText = (entry: LogEntry) =>
  `[${formatTime(entry.time)}] [${entry.level.toUpperCase()}] ${entry.message}`

const styles = {
  card: 'background: var(--card-bg, #fff); border: 1px solid var(--border, #d0d7de); border-radius: 16px; padding: 16px; box-shadow: 0 4px 16px rgba(31, 35, 40, 0.06);',
  embedCard: 'width: 100%; background: var(--card-bg, #fff); border: 1px solid var(--border, #d0d7de); border-radius: 14px; padding: 14px;',
  title: 'font-size: 15px; font-weight: 700; margin-bottom: 10px;',
  statusBar: 'display: flex; flex-wrap: wrap; gap: 6px 16px; align-items: center; padding: 8px 10px; margin-bottom: 12px; border-radius: 8px; background: var(--bg2, rgba(127,127,127,0.08)); font-size: 12px; line-height: 1.6;',
  statusItem: 'white-space: nowrap;',
  tabs: 'display: flex; gap: 4px; border-bottom: 1px solid var(--border, #d0d7de); margin-bottom: 12px;',
  tab: 'appearance: none; border: none; border-bottom: 2px solid transparent; background: transparent; color: var(--fg2, #57606a); padding: 8px 12px; cursor: pointer; font-size: 13px; margin-bottom: -1px;',
  tabActive: 'color: #0969da; border-bottom-color: #0969da; font-weight: 700;',
  panel: 'display: grid; gap: 10px;',
  row: 'display: grid; grid-template-columns: minmax(200px, 280px) minmax(0, 1fr); gap: 12px;',
  infoBox: 'display: grid; align-content: start; gap: 8px;',
  info: 'font-size: 13px; line-height: 1.6; padding: 8px 10px; border-radius: 8px; background: var(--bg2, rgba(127,127,127,0.08));',
  label: 'display: inline-block; min-width: 88px; font-weight: 700;',
  qrBox: 'display: flex; align-items: center; justify-content: center; min-height: 300px; border: 1px dashed var(--border, #d0d7de); border-radius: 12px; overflow: hidden; background: var(--bg2, rgba(127,127,127,0.06));',
  qrImage: 'display: block; width: 100%; max-width: 300px; height: auto;',
  placeholder: 'padding: 20px; font-size: 13px; color: var(--fg2, #57606a); text-align: center; line-height: 1.8; white-space: pre-line;',
  buttons: 'display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px;',
  button: 'appearance: none; border: 1px solid var(--border, #d0d7de); background: var(--bg2, #f6f8fa); color: var(--fg1, #1f2328); padding: 7px 12px; border-radius: 8px; cursor: pointer; font-size: 13px;',
  primary: 'background: #0969da; border-color: #0969da; color: #fff;',
  disabled: 'opacity: 0.5; cursor: not-allowed;',
  danger: 'color: #cf222e;',
  hint: 'font-size: 12px; color: var(--fg2, #57606a); line-height: 1.6;',
  success: 'font-size: 12px; color: #1a7f37; line-height: 1.6;',
  error: 'color: #cf222e;',
  smsRow: 'display: flex; gap: 8px; align-items: center; flex-wrap: wrap;',
  input: 'appearance: none; border: 1px solid var(--border, #d0d7de); background: var(--bg, #fff); color: var(--fg1, #1f2328); padding: 7px 10px; border-radius: 8px; font-size: 13px; min-width: 180px;',
  divider: 'border-top: 1px solid var(--border, #d0d7de); margin-top: 6px; padding-top: 12px; display: grid; gap: 10px;',
  subTitle: 'font-size: 13px; font-weight: 700; color: var(--fg1, #1f2328);',
  logBox: 'max-height: 360px; overflow-y: auto; border: 1px solid var(--border, #d0d7de); border-radius: 8px; padding: 8px 10px; background: var(--bg2, rgba(127,127,127,0.06)); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.6;',
  logRow: 'display: grid; grid-template-columns: 96px 46px minmax(0, 1fr); gap: 8px; padding: 3px 0; border-bottom: 1px solid rgba(127,127,127,0.12); align-items: start;',
  logMsg: 'white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word;',
  logFilters: 'display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 8px;',
  logFilterBtn: 'appearance: none; border: 1px solid var(--border, #d0d7de); background: transparent; color: var(--fg2, #57606a); padding: 3px 9px; border-radius: 999px; cursor: pointer; font-size: 12px;',
  logFilterActive: 'background: #0969da; border-color: #0969da; color: #fff;',
  notice: 'font-size: 12px; line-height: 1.7; color: #0550ae; background: rgba(9,105,218,0.08); border: 1px solid rgba(9,105,218,0.25); border-radius: 8px; padding: 8px 10px;',
}

const useLoginState = () => {
  const state = ref<LoginPanelState | null>(null)
  const busy = ref(false)
  const smsBusy = ref(false)
  const manualBusy = ref(false)
  const renewBusy = ref(false)
  const renewResult = ref('')
  const manualResult = ref('')
  const actionError = ref('')
  let timer: number | null = null

  const captureError = (error: unknown) => {
    actionError.value = error instanceof Error ? error.message : String(error)
  }

  const refresh = async () => {
    try {
      state.value = await requestApi<LoginPanelState>('/status')
    } catch (error) {
      captureError(error)
    }
  }

  const startLogin = async () => {
    busy.value = true
    actionError.value = ''
    try {
      state.value = await requestApi<LoginPanelState>('/start-login?force=1', 'POST')
    } catch (error) {
      captureError(error)
    } finally {
      busy.value = false
      await refresh()
    }
  }

  const check = async () => {
    busy.value = true
    actionError.value = ''
    try {
      state.value = await requestApi<LoginPanelState>('/check', 'POST')
    } catch (error) {
      captureError(error)
    } finally {
      busy.value = false
    }
  }

  const clear = async () => {
    busy.value = true
    actionError.value = ''
    try {
      state.value = await requestApi<LoginPanelState>('/clear', 'POST')
      manualResult.value = ''
    } catch (error) {
      captureError(error)
    } finally {
      busy.value = false
    }
  }

  interface ActionResult {
    success: boolean
    error?: string
    message?: string
    state?: LoginPanelState
  }

  const sendSms = async (phone: string) => {
    smsBusy.value = true
    actionError.value = ''
    try {
      const result = await requestApi<ActionResult>('/sms/send', 'POST', { phone })
      if (!result.success) throw new Error(result.error || '验证码发送失败')
      if (result.state) state.value = result.state
      await refresh()
      return true
    } catch (error) {
      captureError(error)
      await refresh()
      return false
    } finally {
      smsBusy.value = false
    }
  }

  const loginWithSms = async (code: string) => {
    smsBusy.value = true
    actionError.value = ''
    try {
      const result = await requestApi<ActionResult>('/sms/login', 'POST', { code })
      if (!result.success) throw new Error(result.error || '短信登录失败')
      if (result.state) state.value = result.state
      await refresh()
      return true
    } catch (error) {
      captureError(error)
      await refresh()
      return false
    } finally {
      smsBusy.value = false
    }
  }

  const saveManualCookie = async (cookie: string) => {
    if (!cookie.trim()) {
      captureError(new Error('请先粘贴 Cookie'))
      return false
    }
    manualBusy.value = true
    actionError.value = ''
    manualResult.value = ''
    try {
      const result = await requestApi<ActionResult>('/manual-cookie', 'POST', { cookie })
      if (!result.success) throw new Error(result.error || 'Cookie 验证失败')
      manualResult.value = result.message || '手动 Cookie 已验证有效并保存'
      if (result.state) state.value = result.state
      await refresh()
      return true
    } catch (error) {
      captureError(error)
      await refresh()
      return false
    } finally {
      manualBusy.value = false
    }
  }

  const renewNow = async () => {
    renewBusy.value = true
    actionError.value = ''
    renewResult.value = ''
    try {
      const result = await requestApi<ActionResult>('/renew', 'POST')
      if (!result.success) throw new Error(result.error || result.message || '续期失败')
      renewResult.value = result.message || 'Cookie 已自动续期并保存'
      if (result.state) state.value = result.state
      await refresh()
      return true
    } catch (error) {
      captureError(error)
      await refresh()
      return false
    } finally {
      renewBusy.value = false
    }
  }

  onMounted(async () => {
    await refresh()
    timer = window.setInterval(() => {
      void refresh()
    }, 1000)
  })

  onUnmounted(() => {
    if (timer !== null) window.clearInterval(timer)
  })

  return { state, busy, smsBusy, manualBusy, renewBusy, renewResult, manualResult, actionError, refresh, startLogin, check, clear, sendSms, loginWithSms, saveManualCookie, renewNow }
}

const useLogState = () => {
  const state = ref<LogPanelState>({ logs: [], debug: false, total: 0 })
  const autoRefresh = ref(true)
  const levelFilter = ref<LogLevelFilter>('all')
  const copied = ref(false)
  const actionError = ref('')
  let timer: number | null = null
  let loading = false

  const refresh = async () => {
    if (loading) return
    loading = true
    try {
      state.value = await requestApi<LogPanelState>('/logs')
      actionError.value = ''
    } catch (error) {
      actionError.value = error instanceof Error ? error.message : String(error)
    } finally {
      loading = false
    }
  }

  const clear = async () => {
    try {
      await requestApi('/logs/clear', 'POST')
      await refresh()
    } catch (error) {
      actionError.value = error instanceof Error ? error.message : String(error)
    }
  }

  const copyLogs = async () => {
    const text = state.value.logs.map(formatLogText).join('\n')
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      copied.value = true
      window.setTimeout(() => { copied.value = false }, 1500)
    } catch {
      actionError.value = '复制失败：当前浏览器不允许访问剪贴板，请手动选择日志文本复制。'
    }
  }

  onMounted(async () => {
    await refresh()
    timer = window.setInterval(() => {
      if (autoRefresh.value) void refresh()
    }, 2000)
  })

  onUnmounted(() => {
    if (timer !== null) window.clearInterval(timer)
  })

  return { state, autoRefresh, levelFilter, copied, actionError, refresh, clear, copyLogs }
}

const LogCard = defineComponent({
  name: 'WeiboQqBroadcastLogCard',
  setup() {
    const { state, autoRefresh, levelFilter, copied, actionError, refresh, clear, copyLogs } = useLogState()
    const listRef = ref<HTMLElement | null>(null)
    let lastCount = 0
    onUpdated(() => {
      if (!listRef.value) return
      // 仅在底部附近时才自动滚动，避免查看历史时被强制拉到底部
      const el = listRef.value
      const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120
      if (nearBottom || state.value.logs.length < lastCount) el.scrollTop = el.scrollHeight
      lastCount = state.value.logs.length
    })
    const levelColor = (level: LogEntry['level']) => level === 'error'
      ? '#cf222e'
      : level === 'warn' ? '#9a6700' : level === 'debug' ? '#8250df' : '#57606a'

    const filters: Array<{ key: LogLevelFilter; label: string }> = [
      { key: 'all', label: '全部' },
      { key: 'error', label: '仅错误' },
      { key: 'warn', label: '仅警告' },
      { key: 'info', label: '仅信息' },
      { key: 'debug', label: '仅调试' },
    ]

    return () => {
      const visibleLogs = levelFilter.value === 'all'
        ? state.value.logs
        : state.value.logs.filter((entry) => entry.level === levelFilter.value)
      return h('div', { style: styles.embedCard }, [
        h('div', { style: styles.title }, '插件日志'),
        h('div', { style: styles.hint }, state.value.debug
          ? '详细调试日志已开启：Cookie 字段长度、二维码提取与登录流程信息都会显示在这里。'
          : '当前只显示常规日志。需要 Cookie 字段长度等排障信息时，请在「高级设置」中开启「是否输出详细调试日志」。'),
        h('div', { style: styles.logFilters }, filters.map((f) => h('button', {
          type: 'button',
          style: `${styles.logFilterBtn}${levelFilter.value === f.key ? ` ${styles.logFilterActive}` : ''}`,
          onClick: (e: Event) => { e.preventDefault(); levelFilter.value = f.key },
        }, f.label))),
        h('div', { ref: listRef, style: styles.logBox }, visibleLogs.length
          ? visibleLogs.map((entry) => h('div', { style: styles.logRow }, [
              h('span', { style: 'color: var(--fg2, #57606a);', title: formatTime(entry.time) }, formatClockMs(entry.time)),
              h('span', { style: `color: ${levelColor(entry.level)}; font-weight: 700;` }, LOG_LEVEL_LABELS[entry.level] || entry.level.toUpperCase()),
              h('span', { style: styles.logMsg }, entry.message),
            ]))
          : h('div', { style: styles.placeholder }, state.value.logs.length
              ? `当前筛选下没有日志（共 ${state.value.logs.length} 条，可切换「全部」查看）。`
              : '暂无日志。登录、Cookie 检查与播报过程中的信息会显示在这里。')),
        h('div', { style: styles.buttons }, [
          h('button', {
            type: 'button',
            style: styles.button,
            onClick: (e: Event) => { e.preventDefault(); autoRefresh.value = !autoRefresh.value },
          }, autoRefresh.value ? '暂停自动刷新' : '继续自动刷新'),
          h('button', { type: 'button', style: styles.button, onClick: (e: Event) => { e.preventDefault(); void refresh() } }, '立即刷新'),
          h('button', { type: 'button', style: styles.button, onClick: (e: Event) => { e.preventDefault(); void copyLogs() } }, copied.value ? '已复制 ✓' : '复制日志'),
          h('button', { type: 'button', style: `${styles.button} ${styles.danger}`, onClick: (e: Event) => { e.preventDefault(); void clear() } }, '清空日志'),
          h('span', { style: styles.hint }, `共 ${state.value.total} 条，已加载 ${state.value.logs.length} 条，当前显示 ${visibleLogs.length} 条`),
        ]),
        actionError.value
          ? h('div', { style: `${styles.info};${styles.error}` }, `日志操作提示：${actionError.value}`)
          : null,
      ])
    }
  },
})

const LoginPanelCard = defineComponent({
  name: 'WeiboQqBroadcastLoginCard',
  props: {
    embedded: Boolean,
  },
  setup(props) {
    const { state, busy, smsBusy, manualBusy, renewBusy, renewResult, manualResult, actionError, refresh, startLogin, check, clear, sendSms, loginWithSms, saveManualCookie, renewNow } = useLoginState()
    const phone = ref('')
    const smsCode = ref('')
    const manualCookie = ref('')
    const activeTab = ref<LoginTab>('qr')

    return () => {
      const current = state.value
      const validity = current?.validity || 'none'
      const validityColor = validity === 'valid'
        ? '#1a7f37'
        : validity === 'invalid'
          ? '#cf222e'
          : '#57606a'
      const waiting = busy.value || current?.status === 'pending'
      const sourceText = current?.cookieSource === 'login'
        ? '登录面板保存'
        : current?.cookieSource === 'config'
          ? '配置页手动填写'
          : '无'

      const tabButton = (key: LoginTab, label: string) => h('button', {
        type: 'button',
        style: `${styles.tab}${activeTab.value === key ? ` ${styles.tabActive}` : ''}`,
        onClick: (e: Event) => { e.preventDefault(); activeTab.value = key },
      }, label)

      const statusBar = h('div', { style: styles.statusBar }, [
        h('span', { style: styles.statusItem }, [
          'Cookie 状态：',
          h('span', { style: `color: ${validityColor}; font-weight: 700;` }, current?.cookieStatusText || '检测中'),
        ]),
        current?.profile?.screenName
          ? h('span', { style: styles.statusItem }, `账号：${current.profile.screenName}${current.profile.uid ? ` (UID ${current.profile.uid})` : ''}`)
          : null,
        h('span', { style: styles.statusItem }, `来源：${sourceText}`),
        h('span', { style: styles.statusItem }, `更新：${formatTime(current?.lastCookieRefreshAt)}`),
        h('span', {
          style: `${styles.statusItem}; color: ${current?.autoRenewEnabled ? '#1a7f37' : '#57606a'};`,
        }, `自动续期：${current?.autoRenewEnabled ? `已开启（每 ${current?.autoRenewInterval || 180} 分钟）` : '已关闭'}`),
        current?.lastAutoRenewAt
          ? h('span', { style: styles.statusItem }, `上次续期：${formatTime(current.lastAutoRenewAt)}`)
          : null,
      ])

      const qrPlaceholderText = waiting
        ? '正在从微博登录页提取二维码，请稍候…'
        : current?.status === 'success'
          ? `✓ 扫码登录成功，Cookie 已验证并保存。\n${current.profile?.screenName ? `当前账号：${current.profile.screenName}\n` : ''}如需更换账号或重新扫码，请再次点击「扫码登录 / 刷新二维码」。`
          : current?.status === 'error'
            ? `二维码登录未完成。\n${current?.lastError || current?.message || '请重试'}`
            : current?.autoLoginEnabled === false
              ? '未检测到 koishi-plugin-puppeteer。\n请先安装并启用该插件，然后点击「扫码登录」。'
              : `当前还没有可用二维码。\n点击「扫码登录」后将自动打开登录页并提取二维码。\n登录页：${current?.loginUrl || 'https://passport.weibo.com/'}`

      const qrPanel = h('div', { style: styles.row }, [
        h('div', { style: styles.qrBox }, current?.qrImageDataUrl
          ? h('img', { src: current.qrImageDataUrl, style: styles.qrImage })
          : h('div', {
              style: `${styles.placeholder}${current?.status === 'success' ? ` ${styles.success}` : ''}${current?.status === 'error' ? ` ${styles.error}` : ''}`,
            }, qrPlaceholderText)),
        h('div', { style: styles.infoBox }, [
          h('div', { style: styles.info }, [
            h('span', { style: styles.label }, '登录状态'),
            h('span', null, current?.message || current?.status || '等待操作'),
          ]),
          h('div', { style: styles.info }, [
            h('span', { style: styles.label }, '上次检测'),
            h('span', null, formatTime(current?.lastCheckedAt)),
          ]),
          h('div', { style: styles.hint }, '扫码登录得到的 Cookie 会经过有效性验证，验证通过后自动保存，并优先于配置页手动填写的值。'),
        ]),
        h('div', { style: styles.buttons }, [
          h('button', {
            type: 'button',
            style: `${styles.button} ${styles.primary}${busy.value ? ` ${styles.disabled}` : ''}`,
            disabled: busy.value,
            onClick: (e: Event) => { e.preventDefault(); void startLogin() },
          }, waiting ? '请求中…' : '扫码登录 / 刷新二维码'),
        ]),
      ])

      const smsPanel = h('div', { style: styles.panel }, [
        h('div', { style: styles.hint }, '输入手机号获取验证码，登录成功后自动保存 Cookie。需要安装并启用 koishi-plugin-puppeteer。'),
        h('div', { style: styles.smsRow }, [
          h('input', {
            style: styles.input,
            type: 'tel',
            placeholder: '手机号',
            value: phone.value,
            disabled: smsBusy.value,
            onInput: (e: Event) => { phone.value = (e.target as HTMLInputElement).value },
          }),
          h('button', {
            type: 'button',
            style: `${styles.button}${smsBusy.value || !phone.value ? ` ${styles.disabled}` : ''}`,
            disabled: smsBusy.value || !phone.value,
            onClick: (e: Event) => { e.preventDefault(); void sendSms(phone.value) },
          }, smsBusy.value && !current?.smsPending ? '发送中…' : '获取验证码'),
        ]),
        current?.smsPending ? h('div', { style: styles.smsRow }, [
          h('input', {
            style: styles.input,
            type: 'text',
            placeholder: '短信验证码',
            value: smsCode.value,
            disabled: smsBusy.value,
            onInput: (e: Event) => { smsCode.value = (e.target as HTMLInputElement).value },
          }),
          h('button', {
            type: 'button',
            style: `${styles.button} ${styles.primary}${smsBusy.value || !smsCode.value ? ` ${styles.disabled}` : ''}`,
            disabled: smsBusy.value || !smsCode.value,
            onClick: (e: Event) => { e.preventDefault(); void loginWithSms(smsCode.value) },
          }, smsBusy.value ? '登录中…' : '登录'),
        ]) : null,
        current?.smsPending
          ? h('div', { style: styles.hint },
            `已向 ${current.smsPhone || '手机号'} 发送验证码，请输入后点击「登录」。重新获取请再次点击「获取验证码」。`)
          : null,
        // 手动填写 Cookie 紧跟在短信验证码下方，作为同一面板里的第二块区域
        h('div', { style: styles.divider }, [
          h('div', { style: styles.subTitle }, '手动填写 Cookie'),
          h('div', { style: styles.hint }, '如果扫码或短信登录不可用，可从浏览器开发者工具复制 weibo.com 的完整 Cookie，粘贴后点击「验证并保存」。只有验证有效的 Cookie 才会被保存。'),
        h('textarea', {
          style: `${styles.input}; width: 100%; min-width: 0; min-height: 64px; resize: vertical; font-family: monospace;`,
          placeholder: '粘贴完整 Cookie，例如：SUB=xxx; SUBP=xxx; XSRF-TOKEN=xxx',
          value: manualCookie.value,
          disabled: manualBusy.value,
          onInput: (e: Event) => { manualCookie.value = (e.target as HTMLTextAreaElement).value },
        }),
        h('div', { style: styles.smsRow }, [
          h('button', {
            type: 'button',
            style: `${styles.button} ${styles.primary}${manualBusy.value || !manualCookie.value.trim() ? ` ${styles.disabled}` : ''}`,
            disabled: manualBusy.value || !manualCookie.value.trim(),
            onClick: (e: Event) => { e.preventDefault(); void saveManualCookie(manualCookie.value) },
          }, manualBusy.value ? '验证中…' : '验证并保存'),
        ]),
        manualResult.value ? h('div', { style: styles.success }, manualResult.value) : null,
        current?.cookieSource === 'config'
          ? h('div', { style: styles.hint }, '当前生效的是配置页填写的 Cookie（兼容旧配置）。用上方任一方式登录成功后会自动改用登录保存的 Cookie。')
          : null,
        ]),
      ])

      return h('div', {
        style: props.embedded ? styles.embedCard : styles.card,
        'data-weibo-qq-broadcast-login-panel': 'true',
      }, [
        h('div', { style: styles.title }, [
          '微博 Cookie 登录 ',
          h('span', {
            style: 'font-size: 11px; font-weight: 400; color: var(--fg2, #57606a);',
            title: '若此处版本低于实际安装版本，说明浏览器缓存了旧界面，请强制刷新（Ctrl+F5）后重试',
          }, `v${current?.version || '?'}`),
        ]),
        h('div', { style: styles.notice },
          '官方 QQ 机器人请用 inspect 取得的 OpenID 填配置项：订阅 channels = 群 OpenID（Guild ID）、管理员 = 用户 OpenID（User ID）、机器人 ID = Self ID（AppID）。这些都不是 QQ 号或 QQ 群号，填错会无法推送。'),
        statusBar,
        current?.lastError
          ? h('div', { style: `${styles.info};${styles.error}` }, `错误：${current.lastError}`)
          : null,
        actionError.value
          ? h('div', { style: `${styles.info};${styles.error}` }, `操作失败：${actionError.value}`)
          : null,
        h('div', { style: styles.tabs }, [
          tabButton('qr', '扫码登录'),
          tabButton('sms', '短信登录 / 手动 Cookie'),
        ]),
        activeTab.value === 'qr' ? qrPanel : smsPanel,
        renewResult.value
          ? h('div', { style: `${styles.info}; color: #1a7f37;` }, renewResult.value)
          : null,
        current?.autoRenewStatus === 'failed' && current?.autoRenewError
          ? h('div', { style: `${styles.info};${styles.error}` }, `自动续期失败：${current.autoRenewError}`)
          : null,
        h('div', { style: styles.notice }, current?.canAutoRenew
          ? '当前 Cookie 已启用自动续期：系统会定期用最新登录态刷新并保存新 Cookie，失效时也会先尝试续期，续期失败才通知。扫码、短信或手动粘贴的 Cookie 都支持。也可点下方「立即续期」手动刷新。'
          : '当前 Cookie 无法静默续期：请确认已安装并启用 koishi-plugin-puppeteer（续期靠它打开浏览器刷新登录态）。装好后重新打开本面板即可；续期仅在 Cookie 仍有效时可成功，彻底失效需重新登录。'),
        h('div', { style: styles.buttons }, [
          h('button', {
            type: 'button',
            style: `${styles.button}${busy.value ? ` ${styles.disabled}` : ''}`,
            disabled: busy.value,
            onClick: (e: Event) => { e.preventDefault(); void check() },
          }, '立即检查'),
          h('button', {
            type: 'button',
            style: `${styles.button}${busy.value || renewBusy.value || !current?.canAutoRenew ? ` ${styles.disabled}` : ''}`,
            disabled: busy.value || renewBusy.value || !current?.canAutoRenew,
            title: current?.canAutoRenew ? '用已保存的 Cookie 立即刷新并保存' : '需安装 koishi-plugin-puppeteer 才能续期',
            onClick: (e: Event) => { e.preventDefault(); void renewNow() },
          }, renewBusy.value ? '续期中…' : '立即续期'),
          h('button', {
            type: 'button',
            style: `${styles.button} ${styles.danger}${busy.value ? ` ${styles.disabled}` : ''}`,
            disabled: busy.value,
            onClick: (e: Event) => { e.preventDefault(); void clear() },
          }, '清除 Cookie'),
        ]),
      ])
    }
  },
})

const LoginConfigPanel = defineComponent({
  name: 'WeiboQqBroadcastLoginConfigPanel',
  props: {
    schema: Object,
    modelValue: Object,
    initial: Object,
    disabled: Boolean,
    prefix: String,
    extra: Object,
  },
  setup(props) {
    return () => h(SchemaBase as any, {
      schema: props.schema,
      modelValue: props.modelValue,
      initial: props.initial,
      disabled: props.disabled,
      prefix: props.prefix,
      extra: props.extra,
    }, {
      title: () => '微博 Cookie 登录',
      desc: () => '扫码登录、短信验证码登录、手动填写 Cookie 三种方式集中在此，下方「插件日志」可查看登录与播报记录。官方 QQ 机器人的订阅目标、管理员、机器人 ID 请填 inspect 返回的 OpenID（Guild ID / User ID / Self ID），不是 QQ 号或 QQ 群号。失效时会通知配置的群/频道与管理员。',
      control: () => null,
      collapse: () => h('div', { style: 'display: grid; gap: 12px; margin-top: 12px;' }, [
        h(LoginPanelCard, { embedded: true }),
        h(LogCard),
      ]),
    })
  },
})

const hasLoginSchemaExtension = Array.from((SchemaBase as any).extensions || []).some((extension: any) => {
  return extension.role === LOGIN_SCHEMA_ROLE
})

if (!hasLoginSchemaExtension) {
  ;(SchemaBase as any).extensions.add({
    type: 'object',
    role: LOGIN_SCHEMA_ROLE,
    component: LoginConfigPanel,
    validate: (value: any) => typeof value === 'object',
    important: true,
  })
}

export default () => {}
