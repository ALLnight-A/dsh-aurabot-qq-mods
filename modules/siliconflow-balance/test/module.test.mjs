import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mod, {
  formatMoney, parseScale12, normalizeCnCookie, parseAlertTargets, matchIntent,
  fetchCnBalance, fetchApiBalance,
} from '../index.mjs'

const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms))
const dir = mkdtempSync(join(tmpdir(), 'sf-balance-test-'))
writeFileSync(join(dir, 'payment-qr.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

let rawBalance = '2310000000000'
let billResponse = null
let fetchCalls = []
const originalFetch = globalThis.fetch
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url)
  fetchCalls.push({ url: u, opts })
  if (u.includes('/me/expensebill')) {
    if (billResponse) return billResponse()
    return new Response('<html></html>', { status: 200, headers: { 'x-subject-id': 'subj-123' } })
  }
  if (u.includes('/walletd-server/api/v1/subject/profile/peek')) {
    return new Response(JSON.stringify({ code: 20000, data: { financialInfo: { balance: rawBalance } } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }
  if (u.includes('/user/info')) {
    return new Response(JSON.stringify({ code: 20000, data: { totalBalance: '12.34' } }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }
  throw new Error(`unexpected fetch ${u}`)
}

try {
  assert.equal(formatMoney(2.31), '¥2.31')
  assert.equal(formatMoney(0), '¥0.00')
  assert.equal(formatMoney(-0.5), '¥-0.50')
  assert.equal(formatMoney(12.34, 'USD'), '$12.34')
  assert.equal(parseScale12('12500000000000'), 12.5)
  assert.equal(parseScale12('2310000000000'), 2.31)
  assert.equal(parseScale12('-500000000000'), -0.5)
  assert.throws(() => parseScale12('12.5'), /10\^-12|10-12|余额/)
  assert.equal(normalizeCnCookie('Cookie: a=1; __SF_auth.session-token=tok.abc; b=2'), '__SF_auth.session-token=tok.abc')
  assert.equal(normalizeCnCookie('raw-token'), '__SF_auth.session-token=raw-token')
  assert.equal(normalizeCnCookie('raw-token=='), '__SF_auth.session-token=raw-token==')
  assert.equal(normalizeCnCookie('__SF_auth.session-token.0=a; __SF_auth.session-token.1=b'), '__SF_auth.session-token.0=a; __SF_auth.session-token.1=b')
  assert.throws(() => normalizeCnCookie('a=1; b=2'), /__SF_auth/)
  assert.deepEqual(parseAlertTargets('group:10001, private:20001\n群：30001 30001'), ['group:10001', 'private:20001', 'group:30001', 'private:30001'])
  assert.deepEqual(parseAlertTargets('10001, 20001', ['10001']), ['group:10001', 'private:20001'])

  for (const t of ['查余额', '查询余额', '查询你在硅基流动上的余额', '硅基流动余额', '你还有多少钱', '余额还有多少', '还有余额吗', '查一下硅基流动的余额', '看余额', '请问余额多少', '@大肥鱼 查余额', 'aurabot 查余额', '大肥鱼 余额', '大肥鱼余额多少']) {
    assert.equal(matchIntent(t), 'balance', `balance intent: ${t}`)
  }
  for (const t of ['给你充值', '给你充值吧', '能给你充值吗？', '可以给你充值吗', '给大肥鱼充点钱', '充值', '续费', '帮忙充值', '求充值', 'aurabot 给你充值', '帮我充值', '给你充值20元', '充值 50 块', '帮我充20']) {
    assert.equal(matchIntent(t), 'recharge', `recharge intent: ${t}`)
  }
  for (const t of ['今天吃什么', '支付宝余额', '我的余额', '充值成功了吗', '给你充值了', '余额不足了吧怎么办']) {
    assert.equal(matchIntent(t), null, `no intent: ${t}`)
  }

  fetchCalls = []
  const cn = await fetchCnBalance({ cookie: 'Cookie: other=1; __SF_auth.session-token=tok.abc', subjectId: '' })
  assert.equal(cn.amount, 2.31)
  assert.equal(cn.currency, 'CNY')
  assert.equal(fetchCalls.length, 2)
  assert.equal(fetchCalls[0].opts.headers.cookie, '__SF_auth.session-token=tok.abc')
  assert.equal(fetchCalls[1].opts.headers['x-subject-id'], 'subj-123')
  assert.equal(fetchCalls[1].opts.headers.referer, 'https://cloud.siliconflow.cn/me/expensebill')

  billResponse = () => new Response('', { status: 307, headers: { location: 'https://account.siliconflow.cn/login' } })
  await assert.rejects(() => fetchCnBalance({ cookie: 'tok' }), (e) => e.code === 'session_expired')
  billResponse = null

  const apiResult = await fetchApiBalance({ apiKey: 'k' })
  assert.equal(apiResult.amount, 12.34)
  assert.equal(apiResult.currency, 'USD')

  const harness = (overrides = {}) => {
    const sent = []
    let messageHandler = null
    let everyFn = null
    let laterFn = null
    const settings = {
      useInternational: false, consoleCookie: 'tok', apiKey: '', subjectId: '', paymentQr: '',
      alertTargets: '20001, 20002', threshold: 3, intervalMin: 5, dailyTriggerLimit: 3,
      lowMessage: '低余额 {balance} / {threshold}', requestMessage: '请求充值 {balance} {balance_note}',
      thanksMessage: '谢谢充值 {balance}', ...overrides,
    }
    const api = {
      log: { info() {}, warn() {}, error() {}, debug() {} },
      dataDir: (...parts) => join(dir, ...parts),
      dir,
      settings: () => ({ ...settings }),
      saveSettings: () => {},
      config: () => ({ ownerQQ: '20002', debug: false, allow: { groups: ['20001'] } }),
      on: (ev, fn) => { if (ev === 'message') messageHandler = fn; return () => {} },
      every: (ms, fn) => { everyFn = fn; return () => {} },
      later: (ms, fn) => { laterFn = fn; return () => {} },
      reply: async (msg, text) => { sent.push({ type: 'reply', to: msg.chatId, text }); return true },
      sendText: async (to, text, opts) => { sent.push({ type: 'text', to, text, opts }); return true },
      sendImage: async (to, src) => { sent.push({ type: 'image', to, src }); return true },
    }
    mod.setup(api)
    return {
      sent,
      settings,
      message: (chatId, text) => messageHandler({ chatId, text, kind: chatId.startsWith('group:') ? 'group' : 'private', userId: '1', messageId: 'm' }),
      tick: async (force = false) => (force ? laterFn() : everyFn()),
    }
  }

  rawBalance = '2310000000000'
  const h1 = harness()
  assert.equal(h1.message('group:10001', '查余额'), true)
  await wait()
  assert.equal(h1.sent[0].type, 'reply')
  assert.equal(h1.sent[0].to, 'group:10001')
  assert.match(h1.sent[0].text, /硅基流动余额：¥2\.31/)
  assert.match(h1.sent[0].text, /1\/3/)
  assert.ok(h1.sent.some((x) => x.type === 'image' && x.to === 'group:20001'))
  assert.ok(h1.sent.some((x) => x.type === 'text' && x.to === 'group:20001' && /低余额 ¥2\.31 \/ 3/.test(x.text)))
  assert.equal(h1.sent.filter((x) => x.type === 'image' && x.to === 'group:20001').length, 1)

  assert.equal(h1.message('group:10001', '余额还有多少'), true)
  await wait()
  assert.match(h1.sent.filter((x) => x.type === 'reply')[1].text, /2\/3/)
  assert.equal(h1.sent.filter((x) => x.type === 'image' && x.to === 'group:20001').length, 1)

  assert.equal(h1.message('group:10001', '查余额'), true)
  await wait()
  assert.match(h1.sent.filter((x) => x.type === 'reply')[2].text, /次数已经用完/)
  assert.equal(h1.message('group:10001', '查余额'), true)
  await wait()
  assert.equal(h1.sent.filter((x) => x.type === 'reply').length, 3)

  rawBalance = '10000000000000'
  await h1.tick(true)
  await wait()
  assert.ok(h1.sent.some((x) => x.type === 'text' && x.to === 'group:20001' && /谢谢充值 ¥10\.00/.test(x.text)))
  assert.equal(h1.sent.filter((x) => x.type === 'reply').length, 3)

  rawBalance = '2000000000000'
  await h1.tick(true)
  await wait()
  assert.equal(h1.sent.filter((x) => x.type === 'image' && x.to === 'group:20001').length, 2)

  rawBalance = '2000000000000'
  assert.equal(h1.message('group:10101', '给你充值'), true)
  await wait()
  assert.ok(h1.sent.some((x) => x.type === 'image' && x.to === 'group:10101'))
  assert.ok(h1.sent.some((x) => x.type === 'reply' && x.to === 'group:10101' && /请求充值 ¥2\.00 当前余额 ¥2\.00。/.test(x.text)))
  assert.match(h1.sent.filter((x) => x.type === 'reply' && x.to === 'group:10101')[0].text, /1\/3/)
  const stateAfter = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(stateAfter.daily['group:10101'].count, 1)
  assert.equal(stateAfter.pendingThanks['group:10101'].baseline, 2)

  rawBalance = '5000000000000'
  await h1.tick(true)
  await wait()
  assert.ok(h1.sent.some((x) => x.type === 'text' && x.to === 'group:10101' && /谢谢充值 ¥5\.00/.test(x.text)))

  const h2 = harness({ consoleCookie: '', apiKey: '' })
  assert.equal(h2.message('group:30001', '查余额'), true)
  await wait()
  assert.equal(h2.sent.length, 1)
  assert.match(h2.sent[0].text, /还没配置硅基流动国内站的控制台 Cookie/)
  const state2 = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(state2.daily['group:30001'], undefined)

  const h3 = harness({ paymentQr: join(dir, 'missing-qr.png') })
  assert.equal(h3.message('group:40001', '给你充值'), true)
  await wait()
  assert.equal(h3.sent.length, 1)
  assert.match(h3.sent[0].text, /收款码还没配置好/)
  const state3 = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(state3.daily['group:40001'], undefined)

  const qrDir = join(dir, 'qr-folder')
  mkdirSync(qrDir, { recursive: true })
  const qrFile = join(qrDir, 'alipay-qr.png')
  writeFileSync(qrFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const h4 = harness({ paymentQr: qrDir })
  assert.equal(h4.message('group:50001', '给你充值'), true)
  await wait()
  assert.ok(h4.sent.some((x) => x.type === 'image' && x.to === 'group:50001' && x.src === qrFile))

  const h5 = harness({ paymentQr: qrFile })
  assert.equal(h5.message('group:50002', '给你充值30元'), true)
  await wait(80)
  assert.ok(h5.sent.some((x) => x.type === 'image' && x.to === 'group:50002' && x.src === qrFile))
  const state5 = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))
  assert.equal(state5.daily['group:50002'].count, 1)

  console.log('all tests passed')
} finally {
  globalThis.fetch = originalFetch
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}
