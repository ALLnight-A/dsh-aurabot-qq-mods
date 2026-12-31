import { existsSync, readFileSync, writeFileSync, renameSync, statSync, readdirSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'

const ID = 'siliconflow-balance'
const MODULE_NAME = '硅基流动余额'
const URL_BILL = 'https://cloud.siliconflow.cn/me/expensebill'
const URL_WALLET = 'https://cloud.siliconflow.cn/walletd-server/api/v1/subject/profile/peek'
const URL_API_INTL = 'https://api.siliconflow.com/v1'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const TICK_MS = 60_000
const PENDING_TTL_MS = 48 * 60 * 60 * 1000
const INCREASE_EPSILON = 0.005

const DEFAULT_LOW_MESSAGE = '我的硅基流动余额只剩 {balance} 了，低于 {threshold} 元，快不够用啦。能帮我充一点吗？扫下面的收款码就行，充好了我会道谢的。'
const DEFAULT_REQUEST_MESSAGE = '好呀，扫下面这张收款码给我充值就行，充好了我会道谢的。{balance_note}'
const DEFAULT_THANKS_MESSAGE = '谢谢充值！硅基流动余额已经到 {balance} 啦。'

const DEFAULT_SETTINGS = {
  useInternational: false,
  consoleCookie: '',
  apiKey: '',
  subjectId: '',
  paymentQr: '',
  alertTargets: '',
  threshold: 3,
  intervalMin: 5,
  dailyTriggerLimit: 3,
  lowMessage: DEFAULT_LOW_MESSAGE,
  requestMessage: DEFAULT_REQUEST_MESSAGE,
  thanksMessage: DEFAULT_THANKS_MESSAGE,
}

const SETTINGS_SCHEMA = [
  { key: 'useInternational', label: '使用硅基流动国际站（siliconflow.com）', type: 'switch', hint: '关着是国内站 siliconflow.cn，需要控制台 Cookie；打开是国际站，需要 API Key' },
  { key: 'consoleCookie', label: '国内站控制台 Cookie', type: 'password', hint: '浏览器登录 cloud.siliconflow.cn 后复制请求里的 Cookie，至少包含 __SF_auth.session-token；整段 Cookie 头直接粘贴即可' },
  { key: 'apiKey', label: 'API Key（国际站用）', type: 'password', hint: '国际站用于 api.siliconflow.com/v1/user/info；国内站请用上面的控制台 Cookie' },
  { key: 'subjectId', label: '账号标识 subjectId（可选）', type: 'text', hint: '留空会自动从 /me/expensebill 的 x-subject-id 响应头读取；取不到时再手填' },
  { key: 'paymentQr', label: '收款码图片', type: 'text', hint: '本地图片绝对路径、图片所在文件夹、或 http(s) 链接；留空时会自动找模块数据目录里的 payment-qr.png / .jpg / .jpeg / .webp / .gif' },
  { key: 'alertTargets', label: '自动预警发送对象', type: 'textarea', hint: '一行一个或用逗号隔开：group:群号 或 private:QQ号，也可以写 群:群号 / 私聊:QQ号；在 Aurabot 白名单里的群可以直接写群号。留空默认发给主人私聊；余额低于阈值时每个对象每轮只会发一次' },
  { key: 'threshold', label: '低余额阈值（元）', type: 'number', hint: '默认 3，低于这个值自动发收款码' },
  { key: 'intervalMin', label: '自动检查间隔（分钟）', type: 'number', hint: '默认 5 分钟，最小 1' },
  { key: 'dailyTriggerLimit', label: '每个聊天每天主动触发上限', type: 'number', hint: '默认 3 次；查余额和“给你充值”都算一次，自动预警和道谢不占次数' },
  { key: 'lowMessage', label: '低余额请求文案', type: 'textarea', hint: '可用占位符：{balance} {threshold}' },
  { key: 'requestMessage', label: '被要求充值时的文案', type: 'textarea', hint: '可用占位符：{balance} {balance_note} {threshold}' },
  { key: 'thanksMessage', label: '充值到账道谢文案', type: 'textarea', hint: '可用占位符：{balance} {threshold}' },
]

class BalanceError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'BalanceError'
    this.code = code
  }
}

export function formatAmount(amount) {
  const n = Number(amount)
  if (!Number.isFinite(n)) return '--'
  const abs = Math.abs(n)
  if (abs < 0.00005) return '0.00'
  let s = abs.toFixed(4).replace(/0+$/, '')
  if (s.endsWith('.')) s += '00'
  else if (/\.\d$/.test(s)) s += '0'
  return (n < 0 ? '-' : '') + s
}

export function formatMoney(amount, currency = 'CNY') {
  return (String(currency).toUpperCase() === 'USD' ? '$' : '¥') + formatAmount(amount)
}

// The wallet endpoint returns integer strings in 10^-12 CNY.
export function parseScale12(raw) {
  let s
  if (typeof raw === 'string') s = raw.trim()
  else if (typeof raw === 'number' && Number.isInteger(raw)) s = String(raw)
  else throw new BalanceError('bad_amount', '余额字段不是 10^-12 元整数')
  if (!/^-?\d+$/.test(s)) throw new BalanceError('bad_amount', '余额字段不是 10^-12 元整数')
  const bi = BigInt(s)
  const neg = bi < 0n
  const abs = neg ? -bi : bi
  const whole = abs / 1_000_000_000_000n
  const frac = (abs % 1_000_000_000_000n).toString().padStart(12, '0').replace(/0+$/, '')
  const value = Number(`${neg ? '-' : ''}${whole}${frac ? '.' + frac : ''}`)
  if (!Number.isFinite(value)) throw new BalanceError('bad_amount', '余额数值超出可读范围')
  return value
}

export function normalizeCnCookie(raw) {
  let s = String(raw ?? '').trim()
  if (!s) throw new BalanceError('cookie_missing', '未配置国内站控制台 Cookie')
  s = s.replace(/^cookie\s*:\s*/i, '').replace(/[\r\n]+/g, '; ')
  const parts = []
  for (const seg of s.split(';')) {
    const at = seg.indexOf('=')
    if (at < 0) continue
    const name = seg.slice(0, at).trim()
    const value = seg.slice(at + 1).trim()
    if (/^__SF_auth\.session-token(?:\.\d+)?$/i.test(name) && value) parts.push(`${name}=${value}`)
  }
  if (parts.length) return parts.join('; ')
  if (!s.includes(';')) return `__SF_auth.session-token=${s}`
  throw new BalanceError('invalid_cookie', 'Cookie 里没找到 __SF_auth.session-token')
}

function validateSubjectId(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(s)) throw new BalanceError('bad_subject', 'subjectId 格式不对')
  return s
}

export function parseAlertTargets(raw, groupIds = []) {
  const out = []
  const seen = new Set()
  const groups = new Set((Array.isArray(groupIds) ? groupIds : [groupIds]).map((v) => String(v ?? '').trim()).filter(Boolean))
  for (const token of String(raw ?? '').split(/[\s,，;；]+/)) {
    const t = token.trim()
    if (!t) continue
    let m = t.match(/^(?:group|群|群聊)\s*[:：]\s*(\d{5,12})$/i)
    let target = m ? `group:${m[1]}` : ''
    if (!target) {
      m = t.match(/^(?:private|私聊|人|好友)\s*[:：]\s*(\d{5,12})$/i)
      target = m ? `private:${m[1]}` : ''
    }
    // Bare numbers default to private; a number in Aurabot's group whitelist is a group.
    if (!target && /^\d{5,12}$/.test(t)) target = groups.has(t) ? `group:${t}` : `private:${t}`
    if (target && !seen.has(target)) {
      seen.add(target)
      out.push(target)
    }
  }
  return out
}

function cleanIntentText(text) {
  return String(text ?? '')
    .replace(/\[CQ:at,[^\]]*\]/g, ' ')
    .replace(/@[^\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[。.!！?？~～]+$/g, '')
    .trim()
}

export function matchIntent(text) {
  let s = String(text ?? '')
  if (!s.trim() || s.length > 100) return null
  s = cleanIntentText(s)
  if (!s || s.length > 60) return null
  s = s.replace(/^(?:aurabot|大肥鱼)\s*[,，:：]?\s*/i, '').trim()
  if (!s) return null
  const p = (re) => re.test(s)
  const amt = '(?:¥|￥)?\\s*\\d+(?:\\.\\d{1,2})?\\s*(?:元|块|块钱)?'

  const recharge = (
    p(/^(?:(?:能|可以|想|要不要|我来)\s*)?(?:(?:给|帮|替|为|请|麻烦|求)\s*)?(?:你|我|机器人|大肥鱼|硅基流动|硅基)\s*(?:充值|充点(?:钱|值)?|充一下|充一点|充些|充钱|续费|续个费)(?:吧|呗|吗|么|一下|呀|啊)?$/) ||
    p(/^(?:充值|充点钱|充钱|充个值|续费|续个费)(?:吧|呗|吗|么|一下|呀|啊)?$/) ||
    p(/^(?:求|请|麻烦|帮忙|帮我|帮|来)\s*(?:充值|充点(?:钱|值)?|充一下|充一点|续费)(?:吧|呗|吗|么|一下|呀|啊)?$/) ||
    p(new RegExp(`^(?:(?:能|可以|想|要不要|我来)\\s*)?(?:(?:给|帮|替|为|请|麻烦|求|来)\\s*)?(?:你|我|机器人|大肥鱼|硅基流动|硅基)?\\s*(?:充值|充点(?:钱|值)?|充一下|充一点|充些|充钱|续费|续个费|充)\\s*${amt}\\s*(?:吧|呗|吗|么|一下|呀|啊)?$`))
  )
  if (recharge) return 'recharge'

  const balance = (
    p(/^(?:帮我|帮忙|请问|请|麻烦)?\s*(?:查(?:询|一下|看|下)?|看(?:一下|看|下)?|问(?:一下|下)?|报(?:一下|下)?|说说)\s*(?:你|机器人|大肥鱼|硅基流动|硅基)?\s*(?:在硅基流动(?:上|里)?(?:的)?|的)?\s*(?:余额|额度)(?:是多少|多少|还有多少|剩多少|呢|呗|吧)?$/) ||
    p(/^(?:你的?|你|机器人|大肥鱼|硅基流动|硅基)\s*(?:余额|额度)\s*(?:还有多少|剩多少|多少|是多少|呢|呗)?$/) ||
    p(/^余额\s*(?:还有多少|剩多少|多少|是多少|呢|呗)?$/) ||
    p(/^(?:你|机器人|大肥鱼|硅基流动|硅基)\s*(?:在硅基流动(?:上|里)?\s*)?(?:还有|还剩|剩)\s*(?:多少|几)\s*(?:钱|块|元|额度|余额)(?:呢|啊|呀)?$/) ||
    p(/^(?:你|机器人|大肥鱼|硅基流动|硅基)?\s*(?:还有|还剩)\s*余额(?:吗|么|呢)?$/)
  )
  if (balance) return 'balance'
  return null
}

function renderTemplate(tpl, vars) {
  const fallback = String(tpl ?? '')
  return fallback.replace(/\{(\w+)\}/g, (m, k) => (Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m))
}

function friendlyError(error) {
  const code = error?.code || ''
  if (code === 'cookie_missing' || code === 'invalid_cookie') return '还没配置好国内站的控制台 Cookie，去 Aurabot 面板的「硅基流动余额」里填一下。'
  if (code === 'api_key_missing') return '还没配置硅基流动国际站的 API Key，去 Aurabot 面板的「硅基流动余额」里填一下。'
  if (code === 'session_expired') return '控制台登录已过期，请主人重新复制一份 Cookie。'
  if (code === 'rate_limited') return '查询太频繁了，过一会儿再试。'
  if (code === 'unauthorized') return 'API Key 无效或没有权限。'
  if (code === 'bad_subject') return '拿不到账号标识（x-subject-id），请在面板里填一下 subjectId。'
  if (code === 'network') return '请求 SiliconFlow 失败（网络连接不上或超时）。'
  if (code === 'server_error') return 'SiliconFlow 服务端报错了，过一会儿再试。'
  if (code === 'bad_response' || code === 'bad_amount') return 'SiliconFlow 返回了无法识别的数据。'
  return '查询余额失败了，过一会儿再试。'
}

function dateKey(now = Date.now()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(now))
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]))
    return `${map.year}-${map.month}-${map.day}`
  } catch {
    const d = new Date(now)
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
  }
}

function timeText(ts = Date.now()) {
  try {
    return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(ts))
  } catch {
    const d = new Date(ts)
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  }
}

function freshState() {
  return {
    version: 1,
    lastBalance: null,
    lastCurrency: 'CNY',
    lastCheckedAt: 0,
    lastAutoCheckAt: 0,
    lastError: '',
    lastLowAlertAt: 0,
    lowAlert: { sent: {} },
    pendingThanks: {},
    daily: {},
  }
}

function normalizeState(value) {
  const st = freshState()
  if (!value || typeof value !== 'object') return st
  if (typeof value.lastBalance === 'number' && Number.isFinite(value.lastBalance)) st.lastBalance = value.lastBalance
  if (typeof value.lastCurrency === 'string') st.lastCurrency = value.lastCurrency
  for (const key of ['lastCheckedAt', 'lastAutoCheckAt', 'lastLowAlertAt']) {
    const n = Number(value[key])
    if (Number.isFinite(n)) st[key] = n
  }
  if (typeof value.lastError === 'string') st.lastError = value.lastError
  if (value.lowAlert && typeof value.lowAlert === 'object' && value.lowAlert.sent && typeof value.lowAlert.sent === 'object') {
    st.lowAlert.sent = value.lowAlert.sent
  }
  if (value.pendingThanks && typeof value.pendingThanks === 'object' && !Array.isArray(value.pendingThanks)) st.pendingThanks = value.pendingThanks
  if (value.daily && typeof value.daily === 'object' && !Array.isArray(value.daily)) st.daily = value.daily
  return st
}

function joinUrl(base, path) {
  return `${String(base).replace(/\/+$/, '')}/${String(path).replace(/^\/+/, '')}`
}

async function httpFetch(url, options, timeoutMs = 15_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } catch (error) {
    if (error?.name === 'AbortError') throw new BalanceError('network', '请求超时')
    throw new BalanceError('network', String(error?.message || error))
  } finally {
    clearTimeout(timer)
  }
}

async function readJson(res) {
  try {
    return await res.json()
  } catch {
    throw new BalanceError('bad_response', '响应不是 JSON')
  }
}

function isRedirect(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308
}

export async function fetchCnBalance({ cookie, subjectId = '', timeoutMs = 15_000 } = {}) {
  const cookieHeader = normalizeCnCookie(cookie)
  const common = {
    cookie: cookieHeader,
    'user-agent': UA,
    'accept-language': 'zh-CN,zh;q=0.9',
    referer: URL_BILL,
  }
  let sid = validateSubjectId(subjectId)

  const bill = await httpFetch(URL_BILL, { method: 'GET', redirect: 'manual', headers: { ...common, accept: 'text/html,application/xhtml+xml' } }, timeoutMs)
  if (isRedirect(bill.status)) throw new BalanceError('session_expired', `控制台页面重定向 ${bill.status}`)
  if (bill.status === 401 || bill.status === 403) throw new BalanceError('session_expired', `控制台页面返回 ${bill.status}`)
  if (bill.status === 429) throw new BalanceError('rate_limited', '控制台页面返回 429')
  if (!bill.ok) throw new BalanceError('server_error', `控制台页面返回 ${bill.status}`)
  if (!sid) sid = validateSubjectId(bill.headers.get('x-subject-id') || '')
  try { await bill.body?.cancel?.() } catch {}
  if (!sid) throw new BalanceError('bad_subject', '控制台页面没有返回 x-subject-id')

  const res = await httpFetch(URL_WALLET, {
    method: 'GET',
    redirect: 'manual',
    headers: { ...common, accept: 'application/json', 'x-subject-id': sid },
  }, timeoutMs)
  if (isRedirect(res.status)) throw new BalanceError('session_expired', `钱包接口重定向 ${res.status}`)
  if (res.status === 401 || res.status === 403) throw new BalanceError('session_expired', `钱包接口返回 ${res.status}`)
  if (res.status === 429) throw new BalanceError('rate_limited', '钱包接口返回 429')
  if (res.status >= 500) throw new BalanceError('server_error', `钱包接口返回 ${res.status}`)
  if (!res.ok) throw new BalanceError('server_error', `钱包接口返回 ${res.status}`)
  const body = await readJson(res)
  if (!body || typeof body !== 'object') throw new BalanceError('bad_response', '钱包响应为空')
  if (Number(body.code) !== 20000) throw new BalanceError('server_error', `钱包业务码 ${body.code}`)
  const info = body.data?.financialInfo
  if (!info || typeof info !== 'object') throw new BalanceError('bad_response', '钱包响应缺少 financialInfo')
  return { amount: parseScale12(info.balance), currency: 'CNY', raw: String(info.balance), source: 'console' }
}

export async function fetchApiBalance({ apiKey, baseUrl, timeoutMs = 15_000 } = {}) {
  const key = String(apiKey ?? '').trim()
  if (!key) throw new BalanceError('api_key_missing', '未配置 API Key')
  const base = baseUrl || URL_API_INTL
  const res = await httpFetch(joinUrl(base, 'user/info'), {
    method: 'GET',
    redirect: 'manual',
    headers: {
      authorization: `Bearer ${key}`,
      accept: 'application/json',
      'user-agent': UA,
    },
  }, timeoutMs)
  if (isRedirect(res.status)) throw new BalanceError('unauthorized', `API 重定向 ${res.status}`)
  if (res.status === 401 || res.status === 403) throw new BalanceError('unauthorized', `API 返回 ${res.status}`)
  if (res.status === 429) throw new BalanceError('rate_limited', 'API 返回 429')
  const body = await readJson(res)
  if (!res.ok) throw new BalanceError('server_error', `API 返回 ${res.status}`)
  if (body && body.code !== undefined && Number(body.code) !== 20000) {
    throw new BalanceError('server_error', `API 业务码 ${body.code}`)
  }
  const data = body?.data
  if (!data || typeof data !== 'object') throw new BalanceError('bad_response', 'API 响应缺少 data')
  const raw = data.totalBalance ?? data.balance ?? data.chargeBalance
  const amount = Number(raw)
  if (raw === undefined || raw === null || raw === '' || !Number.isFinite(amount)) throw new BalanceError('bad_amount', 'API 响应没有可用余额')
  return { amount, currency: 'USD', raw: String(raw), source: 'api-intl' }
}



export default {
  id: ID,
  name: MODULE_NAME,
  version: '1.2.0',
  api: 1,
  description: '在 QQ 里查询硅基流动余额；低于阈值自动向指定群或人发收款码求充值；被要求充值时发收款码；到账后道谢；每个聊天每天最多主动触发 3 次。',
  defaults: DEFAULT_SETTINGS,
  settings: SETTINGS_SCHEMA,
  setup(api) {
    const log = (level, ...args) => {
      try {
        const fn = api.log && api.log[level]
        if (typeof fn === 'function') fn.call(api.log, ...args)
      } catch {}
    }

    const statePath = api.dataDir('state.json')
    const settings = () => {
      const merged = { ...DEFAULT_SETTINGS, ...(api.settings() || {}) }
      // Aurabot only loads config.json at startup; pick up panel/external edits live.
      try {
        const raw = JSON.parse(readFileSync(join(api.dir, '..', '..', 'config.json'), 'utf8'))
        const ext = raw?.ext?.[ID]
        if (ext && typeof ext === 'object') Object.assign(merged, ext)
      } catch {}
      return merged
    }
    // A module reload while the panel held an empty secret can overwrite config.json.
    // Keep a private copy of the cookie and push it back into Aurabot's live config.
    try {
      const savedCookie = readFileSync(api.dataDir('console-cookie.txt'), 'utf8').trim()
      if (savedCookie && !String(api.settings()?.consoleCookie || '').trim()) {
        api.saveSettings({ consoleCookie: savedCookie })
        log('info', '已从模块数据目录恢复控制台 Cookie 并写入配置')
      }
    } catch {}
    const ownerQQ = () => String(api.config()?.ownerQQ || '').trim()

    const stringSetting = (key, fallback = '') => {
      const v = settings()[key]
      return v === undefined || v === null || String(v).trim() === '' ? fallback : String(v)
    }
    const numberSetting = (key, fallback, min, max) => {
      const n = Number(settings()[key])
      if (!Number.isFinite(n)) return fallback
      return Math.min(max, Math.max(min, n))
    }
    const thresholdValue = () => numberSetting('threshold', 3, 0, 1_000_000)
    const intervalMs = () => numberSetting('intervalMin', 5, 1, 1440) * 60_000
    const dailyLimit = () => Math.floor(numberSetting('dailyTriggerLimit', 3, 1, 50))

    function loadState() {
      if (!existsSync(statePath)) return freshState()
      try {
        return normalizeState(JSON.parse(readFileSync(statePath, 'utf8')))
      } catch (error) {
        log('warn', '状态文件读取失败，按空状态继续：', String(error?.message || error))
        return freshState()
      }
    }

    function saveState(st) {
      try {
        const tmp = `${statePath}.tmp`
        writeFileSync(tmp, JSON.stringify(st), 'utf8')
        renameSync(tmp, statePath)
      } catch (error) {
        log('warn', '状态文件写入失败：', String(error?.message || error))
      }
    }

    function resolveAlertTargets(s = settings()) {
      const cfg = api.config() || {}
      const allow = cfg.allow || {}
      const groups = Array.isArray(allow.groups) ? allow.groups : []
      const parsed = parseAlertTargets(s.alertTargets, groups)
      if (parsed.length) return parsed
      const owner = ownerQQ()
      return owner ? [`private:${owner}`] : []
    }

    function qrPathFromDir(dir) {
      for (const name of ['payment-qr.png', 'payment-qr.jpg', 'payment-qr.jpeg', 'payment-qr.webp', 'payment-qr.gif']) {
        const p = join(dir, name)
        try {
          if (existsSync(p) && statSync(p).isFile()) return p
        } catch {}
      }
      return ''
    }

    function qrFromDirectory(dir) {
      const namedQr = qrPathFromDir(dir)
      if (namedQr) return namedQr
      try {
        const images = readdirSync(dir, { withFileTypes: true })
          .filter((d) => d.isFile() && /\.(?:png|jpe?g|webp|gif)$/i.test(d.name))
          .map((d) => {
            const path = join(dir, d.name)
            return { path, qr: /qr|pay|收款|付款|二维码/i.test(d.name), mtime: statSync(path).mtimeMs }
          })
        const candidates = images.some((f) => f.qr) ? images.filter((f) => f.qr) : images.length === 1 ? images : []
        candidates.sort((a, b) => b.mtime - a.mtime)
        return candidates[0]?.path || ''
      } catch {
        return ''
      }
    }

    function localQrPath(path) {
      try {
        if (!existsSync(path)) return ''
        const st = statSync(path)
        if (st.isFile()) return path
        if (st.isDirectory()) return qrFromDirectory(path)
      } catch {}
      return ''
    }

    function resolveQr(s = settings()) {
      const raw = String(s.paymentQr ?? '').trim()
      if (!raw) return qrFromDirectory(api.dataDir()) || qrPathFromDir(api.dir) || ''
      if (/^(?:https?:\/\/|base64:\/\/|data:image\/)/i.test(raw)) return raw
      let path = raw
      if (/^file:\/\//i.test(raw)) {
        try { path = fileURLToPath(raw) } catch { return '' }
      }
      if (!isAbsolute(path)) {
        return localQrPath(join(api.dataDir(), path)) || localQrPath(join(api.dir, path))
      }
      return localQrPath(path)
    }

    const hasBalanceCredential = (s = settings()) => {
      if (s.useInternational === true) return Boolean(String(s.apiKey ?? '').trim())
      return Boolean(String(s.consoleCookie ?? '').trim())
    }

    async function getBalance() {
      const s = settings()
      if (s.useInternational === true) {
        return fetchApiBalance({ apiKey: s.apiKey })
      }
      if (String(s.consoleCookie ?? '').trim()) {
        return fetchCnBalance({ cookie: s.consoleCookie, subjectId: s.subjectId })
      }
      throw new BalanceError('cookie_missing', '未配置国内站控制台 Cookie')
    }

    let inflight = null
    function getBalanceShared() {
      if (!inflight) {
        inflight = getBalance().finally(() => { inflight = null })
      }
      return inflight
    }

    let applyQueue = Promise.resolve()
    function withApplyLock(fn) {
      const run = applyQueue.then(fn, fn)
      applyQueue = run.then(() => undefined, () => undefined)
      return run
    }

    const renderLowText = (result, s) => renderTemplate(stringSetting('lowMessage', DEFAULT_LOW_MESSAGE), {
      balance: formatMoney(result.amount, result.currency),
      threshold: String(thresholdValue()),
    })
    const renderRequestText = (result, s) => renderTemplate(stringSetting('requestMessage', DEFAULT_REQUEST_MESSAGE), {
      balance: result ? formatMoney(result.amount, result.currency) : '暂时查不到',
      balance_note: result ? `当前余额 ${formatMoney(result.amount, result.currency)}。` : '',
      threshold: String(thresholdValue()),
    })
    const renderThanksText = (result) => renderTemplate(stringSetting('thanksMessage', DEFAULT_THANKS_MESSAGE), {
      balance: formatMoney(result.amount, result.currency),
      threshold: String(thresholdValue()),
    })

    async function sendText(chatId, text, cause) {
      try {
        const sent = await api.sendText(String(chatId), String(text), { proactive: true, proactiveCause: `siliconflow-balance:${cause}` })
        if (!sent) log('warn', `主动消息未发出（可能被出站策略拦下）→ ${chatId}`)
        return Boolean(sent)
      } catch (error) {
        log('warn', `主动消息发送出错 → ${chatId}：`, String(error?.message || error))
        return false
      }
    }

    async function safeReply(msg, text) {
      try {
        const sent = await api.reply(msg, String(text))
        if (!sent) log('warn', `回复未发出 → ${msg.chatId}`)
        return Boolean(sent)
      } catch (error) {
        log('warn', `回复出错 → ${msg.chatId}：`, String(error?.message || error))
        return false
      }
    }

    function canProvideQr(s = settings()) {
      return Boolean(resolveQr(s))
    }

    async function sendRechargePack(chatId, text, cause, replyMsg = null) {
      const qr = resolveQr(settings())
      if (!qr) return { ok: false, reason: 'qr_missing' }
      const finalText = String(text)
      let imageSent = false
      try {
        const img = await api.sendImage(String(chatId), qr)
        imageSent = Boolean(img)
        if (!imageSent) log('warn', `收款码图片未发出（可能被出站策略拦下）→ ${chatId}`)
      } catch (error) {
        log('warn', `收款码图片发送出错 → ${chatId}：`, String(error?.message || error))
      }
      if (!imageSent) return { ok: false, reason: 'image_failed' }
      let textSent = false
      if (replyMsg) {
        try { textSent = Boolean(await api.reply(replyMsg, finalText)) } catch (error) { log('warn', `充值请求文字回复出错 → ${chatId}：`, String(error?.message || error)) }
      }
      if (!textSent) textSent = await sendText(chatId, finalText, cause)
      return textSent ? { ok: true } : { ok: false, reason: 'text_failed', imageSent: true }
    }

    function addPending(st, chatId, baseline, reason, now = Date.now()) {
      st.pendingThanks[chatId] = {
        at: now,
        baseline: typeof baseline === 'number' && Number.isFinite(baseline) ? baseline : null,
        credited: false,
        reason,
      }
    }

    async function applyBalance(result, { allowLowAlert = true } = {}) {
      return withApplyLock(async () => {
        const s = settings()
        const now = Date.now()
        const threshold = thresholdValue()
        const st = loadState()
        const prev = st.lastBalance
        const previousCheckedAt = st.lastCheckedAt
        const globalIncrease = typeof prev === 'number' && Number.isFinite(prev) && result.amount > prev + INCREASE_EPSILON

        st.lastBalance = result.amount
        st.lastCurrency = result.currency || 'CNY'
        st.lastCheckedAt = now
        st.lastError = ''

        for (const [chatId, pending] of Object.entries(st.pendingThanks)) {
          if (!pending || typeof pending !== 'object') { delete st.pendingThanks[chatId]; continue }
          const age = now - Number(pending.at || 0)
          if (age > PENDING_TTL_MS) { delete st.pendingThanks[chatId]; continue }
          if (pending.credited) continue
          if (typeof pending.baseline === 'number' && Number.isFinite(pending.baseline)) {
            if (result.amount > pending.baseline + INCREASE_EPSILON) pending.credited = true
          } else if (globalIncrease) {
            pending.credited = true
          }
        }

        for (const [chatId, pending] of Object.entries(st.pendingThanks)) {
          if (!pending || !pending.credited) continue
          const ok = await sendText(chatId, renderThanksText(result), 'thanks')
          if (ok) {
            delete st.pendingThanks[chatId]
            log('info', `充值到账，已向 ${chatId} 道谢，余额 ${formatMoney(result.amount, result.currency)}`)
          } else {
            log('warn', `充值到账但道谢未发出，下次检查重试 → ${chatId}`)
          }
        }

        if (result.amount >= threshold) st.lowAlert = { sent: {} }
        saveState(st)

        if (allowLowAlert && result.amount < threshold) {
          const targets = resolveAlertTargets(s).filter((target) => !st.lowAlert.sent[target])
          if (targets.length) {
            const qr = resolveQr(s)
            if (!qr) {
              log('warn', '余额低于阈值，但没有可用的收款码，自动预警先不发送')
            } else {
              for (const target of targets) {
                if (st.lowAlert.sent[target]) continue
                const text = renderLowText(result, s)
                const pack = await sendRechargePack(target, text, 'low')
                if (pack.ok) {
                  const at = Date.now()
                  st.lowAlert.sent[target] = at
                  st.lastLowAlertAt = at
                  addPending(st, target, result.amount, 'low', at)
                  saveState(st)
                  log('info', `余额 ${formatMoney(result.amount, result.currency)} 低于阈值 ${threshold}，已向 ${target} 发送收款码`)
                } else {
                  log('warn', `低余额预警发送失败 → ${target}：${pack.reason}`)
                }
              }
            }
          }
        }
        saveState(st)
        return st
      })
    }

    function quotaSuffix(q) {
      if (q.used >= q.limit) return '\n\n（这个聊天今天的主动触发次数已经用完，明天再来。）'
      return `\n\n（今日这个聊天的主动触发：${q.used}/${q.limit}）`
    }

    function consumeQuota(chatId) {
      const st = loadState()
      const now = Date.now()
      const today = dateKey(now)
      const limit = dailyLimit()
      for (const [key, entry] of Object.entries(st.daily)) {
        if (!entry || entry.date !== today) delete st.daily[key]
      }
      const entry = st.daily[chatId]
      const current = entry && entry.date === today ? Number(entry.count) || 0 : 0
      if (current >= limit) return { ok: false, used: current, limit }
      const used = current + 1
      st.daily[chatId] = { date: today, count: used }
      saveState(st)
      return { ok: true, used, limit }
    }

    async function handleBalanceQuery(msg, quota) {
      let result
      try {
        result = await getBalanceShared()
      } catch (error) {
        log('warn', `余额查询失败：${error?.code || ''} ${error?.message || error}`)
        await safeReply(msg, `余额查询失败：${friendlyError(error)}${quotaSuffix(quota)}`)
        return
      }
      const threshold = thresholdValue()
      let text = `硅基流动余额：${formatMoney(result.amount, result.currency)}\n查询时间：${timeText()}`
      if (result.amount < threshold) text += `\n\n余额低于 ${threshold} 元了，想充值的话跟我说“给你充值”。`
      await safeReply(msg, text + quotaSuffix(quota))
      try {
        await applyBalance(result, { allowLowAlert: true })
      } catch (error) {
        log('warn', '处理余额结果出错：', String(error?.message || error))
      }
    }

    async function handleRechargeRequest(msg, quota) {
      let result = null
      if (hasBalanceCredential()) {
        try {
          result = await getBalanceShared()
          await applyBalance(result, { allowLowAlert: false })
        } catch (error) {
          log('warn', `被要求充值前查询余额失败：${error?.code || ''} ${error?.message || error}`)
          result = null
        }
      }
      const s = settings()
      if (!resolveQr(s)) {
        log('warn', '响应充值请求失败：没有可用的收款码')
        await safeReply(msg, '收款码发送失败了，请稍后再试。')
        return
      }
      const text = renderRequestText(result, s) + quotaSuffix(quota)
      const pack = await sendRechargePack(msg.chatId, text, 'request', msg)
      if (!pack.ok) {
        log('warn', `响应充值请求失败：${pack.reason}`)
        if (!pack.imageSent) await safeReply(msg, '收款码发送失败了，请稍后再试。')
        return
      }
      const st = loadState()
      const now = Date.now()
      const baseline = result ? result.amount : st.lastBalance
      addPending(st, msg.chatId, baseline, 'request', now)
      if (result && result.amount < thresholdValue()) st.lowAlert.sent[msg.chatId] = now
      saveState(st)
    }

    let autoBusy = false
    async function autoTick(force = false) {
      if (autoBusy) return
      const s = settings()
      if (!hasBalanceCredential(s)) return
      const st = loadState()
      const now = Date.now()
      if (!force && now - Number(st.lastAutoCheckAt || 0) < intervalMs()) return
      autoBusy = true
      st.lastAutoCheckAt = now
      saveState(st)
      try {
        const result = await getBalanceShared()
        await applyBalance(result, { allowLowAlert: true })
      } catch (error) {
        const latest = loadState()
        latest.lastAutoCheckAt = now
        latest.lastError = `${error?.code || ''} ${error?.message || error}`.trim().slice(0, 300)
        saveState(latest)
        log('warn', `自动检查余额失败：${error?.code || ''} ${error?.message || error}`)
      } finally {
        autoBusy = false
      }
    }

    function onMessage(msg) {
      if (!msg || !msg.chatId) return
      const intent = matchIntent(msg.text)
      if (!intent) return

      if (intent === 'balance') {
        if (!hasBalanceCredential()) {
          void safeReply(msg, '还没配置硅基流动国内站的控制台 Cookie，请主人去 Aurabot 面板的「硅基流动余额」里填一下。')
          return true
        }
        const quota = consumeQuota(msg.chatId)
        if (!quota.ok) return true
        void handleBalanceQuery(msg, quota).catch((error) => log('warn', '处理余额查询出错：', String(error?.message || error)))
        return true
      }

      if (intent === 'recharge') {
        if (!canProvideQr(settings())) {
          void safeReply(msg, '收款码还没配置好，请主人去 Aurabot 面板的「硅基流动余额」里设置一下。')
          return true
        }
        const quota = consumeQuota(msg.chatId)
        if (!quota.ok) return true
        void handleRechargeRequest(msg, quota).catch((error) => log('warn', '处理充值请求出错：', String(error?.message || error)))
        return true
      }
    }

    api.on('message', onMessage)
    api.every(TICK_MS, () => autoTick(false), '硅基流动余额自动检查')
    api.later(8000, () => {
      if (api.config()?.debug) return
      return autoTick(true)
    })
  },
}
