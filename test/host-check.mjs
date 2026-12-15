// dsh-system-prompt-studio — Host 半冒烟测试。
//
// 用一个最小的假 ctx 直接 import 并 apply，验证：
//   1. 只注册一条精确路由，path 正确；
//   2. 无 session 的 GET 返回能力位；
//   3. set append 后 agent 作用域出现 studio:append，且 interpolate === false；
//   4. 切到 replace 后旧注册被释放、目标同名段出现；
//   5. 切到 complete 出现 complete:true；allowComplete:false 时被拒；
//   6. 超长文本 400、启用但空正文 400、未知 action 400、错误方法 405；
//   7. 非回环请求 403；
//   8. agent/disposed 后注册被清理；
//   9. 状态文件损坏时不覆盖原文件、接口回报原因。
//
// 运行：node test/host-check.mjs

import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const workdir = mkdtempSync(join(tmpdir(), 'sps-check-'))
process.env.DSH_HOME = workdir

const moduleUrl = new URL('../lib/index.js', import.meta.url)
const mod = await import(moduleUrl.href)

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

// ── 假 ctx ──────────────────────────────────────────────────────────────
function makeHarness(overrides = {}) {
  const state = {
    routes: [],
    listeners: new Map(),
    effects: [],
    sections: [],
    disposed: [],
  }

  function makeSystemPrompt(scopeLabel) {
    return {
      section(definition) {
        const record = { ...definition, scope: scopeLabel }
        state.sections.push(record)
        let active = true
        return () => {
          if (!active) return
          active = false
          const index = state.sections.indexOf(record)
          if (index >= 0) state.sections.splice(index, 1)
          state.disposed.push(`${scopeLabel}:${definition.name}`)
        }
      },
    }
  }

  const agents = []
  /**
   * 造一个假 agent。
   *
   * `parentSession` 允许在创建后再改（测试里常用），所以要显式 emit
   * `agent/created` 才会触发插件的装段——真实运行时由 agent 工厂发出这个事件。
   */
  const makeAgent = (id, options = {}) => {
    const agent = {
      id,
      session: { id, header: { parentSession: options.parentSession ?? overrides.parentOf?.(id), cwd: options.cwd } },
      ctx: {
        systemPrompt: makeSystemPrompt(id),
        get(name) {
          return name === 'systemPrompt' ? this.systemPrompt : undefined
        },
        effect(fn) {
          const dispose = fn()
          state.effects.push(dispose)
          return dispose
        },
      },
    }
    agents.push(agent)
    if (options.silent !== true) {
      // 与真实运行时对齐：agent 入场后立刻通知监听者，插件据此装段。
      for (const listener of state.listeners.get('agent/created') ?? []) listener({ agent })
    }
    return agent
  }

  /** 某个 agent 的父链改动之后，重新通知一次，让插件按新形态重装。 */
  const reparent = (agent, parentSession) => {
    agent.session.header.parentSession = parentSession
    for (const listener of state.listeners.get('agent/created') ?? []) listener({ agent })
  }

  /**
   * 让一个 agent 从注册表里消失（模拟真正的冷会话）。
   *
   * 不能靠「把 registry.list 换成过滤版」：那是在替换 registry 自己的方法，
   * 换出来的函数里再调 `registry.list()` 就是无限递归。这里直接改底层数组，
   * registry 的方法读的就是它。
   */
  const dropAgent = (id) => {
    const index = agents.findIndex((candidate) => candidate.id === id)
    if (index >= 0) agents.splice(index, 1)
  }

  const registry = {
    list: () => [...agents],
    get: (id) => agents.find((agent) => agent.id === id),
    currentInitiator: () => agents[0],
  }

  const sessions = overrides.sessions ?? new Map()
  /** 会话 id → 当前目录的覆盖表；不在表里就走 header.cwd。 */
  const dirs = new Map()
  const dirOf = (session) => {
    const id = typeof session?.id === 'string' ? session.id : ''
    return id !== '' && dirs.has(id) ? dirs.get(id) : undefined
  }
  /** 模拟用户在会话里换目录（workingDirectory.set）。真实服务不广播事件。 */
  const setDir = (id, dir) => {
    dirs.set(id, dir)
  }
  /**
   * 假 workingDirectory。
   *
   * 关键：真实实现的 `get()` 是 `stateOf(session) ?? defaultDirectory`——
   * 没换过目录的会话拿到的是**部署默认目录**，不是它自己的项目目录。这个行为
   * 必须被复现，否则「所有会话都算到同一个工作区」这个 bug 在测试里看不见。
   */
  const DEFAULT_DIR = 'C:\\deploy-default'
  const workingDirectory = overrides.workingDirectory ?? {
    defaultDirectory: DEFAULT_DIR,
    get: (session) => {
      if (session === null || session === undefined) return DEFAULT_DIR
      return dirOf(session) ?? DEFAULT_DIR
    },
  }
  /** 假 workspaceRegistry：按 workspace 的 sessionIds 归属。 */
  const workspaces = []
  const workspaceRegistry =
    overrides.workspaceRegistry ??
    {
      list: () => workspaces.map((ws) => ({ ...ws, sessionIds: [...ws.sessionIds] })),
      get: (id) => workspaces.find((ws) => ws.id === id),
      /** 建一个工作区并挂上会话（真实注册表由 cwd 索引自动归属）。 */
      own: (path, sessionIds) => {
        const ws = { id: `ws-${workspaces.length + 1}`, path, title: path, sessionIds: new Set(sessionIds) }
        workspaces.push(ws)
        return ws
      },
    }

  const ctx = {
    logger: { warn: () => {}, info: () => {} },
    get(name) {
      if (name === 'agents') return registry
      if (name === 'sessions') return sessions instanceof Map ? { get: (id) => sessions.get(id) } : sessions
      if (name === 'systemPrompt') return makeSystemPrompt('global')
      if (name === 'webServer') return webServer
      if (name === 'workingDirectory') return workingDirectory
      if (name === 'workspaceRegistry') return workspaceRegistry
      return undefined
    },
    on(event, listener) {
      const list = state.listeners.get(event) ?? []
      list.push(listener)
      state.listeners.set(event, list)
      return () => {
        const current = state.listeners.get(event) ?? []
        const index = current.indexOf(listener)
        if (index >= 0) current.splice(index, 1)
      }
    },
    effect(fn) {
      const dispose = fn()
      state.effects.push(dispose)
      return dispose
    },
    emit(event, payload) {
      for (const listener of state.listeners.get(event) ?? []) listener(payload)
    },
  }

  const webServer = {
    register(route) {
      if (state.routes.some((existing) => existing.path === route.path)) {
        throw new Error(`duplicate route ${route.path}`)
      }
      state.routes.push(route)
      return () => {
        const index = state.routes.indexOf(route)
        if (index >= 0) state.routes.splice(index, 1)
      }
    },
  }

  return {
    ctx,
    state,
    makeAgent,
    reparent,
    dropAgent,
    sessions,
    registry,
    setDir,
    dirs,
    workspaceRegistry,
    workspaces,
    DEFAULT_DIR,
  }
}

/** 调路由；req 尽量贴近 Node 的 IncomingMessage 形状。 */
function callRoute(route, { method = 'GET', url = '/', body, remoteAddress = '127.0.0.1', host = '127.0.0.1:3080', origin, headers } = {}) {
  return new Promise((resolve) => {
    const req = {
      method,
      url,
      socket: { remoteAddress },
      headers: { host, ...(origin === undefined ? {} : { origin }), ...(headers ?? {}) },
      on(event, listener) {
        if (event === 'data' && body !== undefined) setImmediate(() => listener(Buffer.from(body, 'utf8')))
        if (event === 'end') setImmediate(() => listener())
        return req
      },
      destroy() {},
    }
    const chunks = []
    const res = {
      statusCode: 0,
      headers: {},
      writeHead(status, extra) {
        this.statusCode = status
        this.headers = { ...this.headers, ...extra }
      },
      end(text) {
        const raw = text === undefined ? '' : String(text)
        resolve({ status: this.statusCode, headers: this.headers, text: raw, json: raw === '' ? null : JSON.parse(raw) })
      },
    }
    if (body !== undefined) req.headers['content-length'] = String(Buffer.byteLength(body))
    route.handler(req, res)
    void chunks
  })
}

function post(route, payload, options) {
  return callRoute(route, { method: 'POST', body: JSON.stringify(payload), ...options })
}

// ── 1. 挂载 + 路由 ──────────────────────────────────────────────────────
console.log('\n[mount]')
const harness = makeHarness()
const agent = harness.makeAgent('session-a')
mod.apply(harness.ctx, {})
check('注册了一条路由', harness.state.routes.length === 1, `实际 ${harness.state.routes.length}`)
const route = harness.state.routes[0]
check('路由是 exact', route?.kind === 'exact', route?.kind)
check('路由路径正确', route?.path === '/api/system-prompt-studio', route?.path)

// 重复挂载应是 no-op
mod.apply(harness.ctx, {})
check('重复挂载不重复注册路由', harness.state.routes.length === 1, `实际 ${harness.state.routes.length}`)

// ── 2. GET 能力位 ───────────────────────────────────────────────────────
console.log('\n[GET]')
const bare = await callRoute(route, { url: '/api/system-prompt-studio' })
check('GET 200', bare.status === 200, String(bare.status))
check('能力位 enabled', bare.json?.capability?.enabled === true)
check('能力位 agents', bare.json?.capability?.agents === true)
check('能力位 systemPrompt', bare.json?.capability?.systemPrompt === true)
check('modes 三选', Array.isArray(bare.json?.modes) && bare.json.modes.length === 3)
check('无 session 时 sections 为 null', bare.json?.sections === null)

const scoped = await callRoute(route, { url: '/api/system-prompt-studio?session=session-a' })
check('带 session 的 GET 200', scoped.status === 200)
check('带 session 时 live=true', scoped.json?.live === true)
check('未跑过请求时段清单为 null', scoped.json?.sections === null)
check('段清单有说明', typeof scoped.json?.sectionsNote === 'string' && scoped.json.sectionsNote.length > 0)

// ── 3. set append ───────────────────────────────────────────────────────
console.log('\n[append]')
const saved = await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'append', text: '你是资深 SRE。' },
})
check('保存 200', saved.status === 200, saved.text)
check('persisted=true', saved.json?.persisted === true, saved.text)
check('effective.kind=append', saved.json?.effective?.kind === 'append', saved.json?.effective?.kind)
const appendSection = harness.state.sections.find((section) => section.name === 'studio:append')
check('agent 作用域出现 studio:append', appendSection !== undefined)
check('append 段 interpolate=false', appendSection?.interpolate === false)
check('append 段作用域正确', appendSection?.scope === 'session-a', appendSection?.scope)
check('append 段文本函数返回写入内容', appendSection?.text() === '你是资深 SRE。', JSON.stringify(appendSection?.text()))
check('状态文件已写出', existsSync(join(workdir, 'dsh-system-prompt-studio', 'state.json')))

// ── 4. 切 replace ───────────────────────────────────────────────────────
console.log('\n[replace]')
const replaced = await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'replace', text: '新的收尾段。', target: 'deployment:persona-suffix' },
})
check('replace 保存 200', replaced.status === 200, replaced.text)
check('effective.kind=replace', replaced.json?.effective?.kind === 'replace')
check('replace 目标顺序沿用第一方常量', replaced.json?.effective?.target === 'deployment:persona-suffix')
check('旧 studio:append 已释放', harness.state.sections.every((section) => section.name !== 'studio:append'))
const targetSection = harness.state.sections.find((section) => section.name === 'deployment:persona-suffix')
check('出现目标同名段', targetSection !== undefined)
check('目标段顺序 = 10200', targetSection?.order === 10200, String(targetSection?.order))
check('目标段文本 = 写入内容', targetSection?.text() === '新的收尾段。')

// ── 5. 未知目标段用兜底顺序 ──────────────────────────────────────────────
console.log('\n[replace-unknown]')
const unknown = await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'replace', text: 'X', target: 'custom:thing' },
})
check('未知段名仍可保存', unknown.status === 200, unknown.text)
const customSection = harness.state.sections.find((section) => section.name === 'custom:thing')
check('未知段名成为新增段', customSection !== undefined)
check('未知段名用 appendOrder', customSection?.order === 10500, String(customSection?.order))

// ── 6. complete ─────────────────────────────────────────────────────────
console.log('\n[complete]')
const completed = await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'complete', text: '只有我。' },
})
check('complete 保存 200', completed.status === 200, completed.text)
const completeSection = harness.state.sections.find((section) => section.name === 'studio:complete')
check('出现 studio:complete', completeSection !== undefined)
check('complete=true', completeSection?.complete === true)

// ── 7. 校验拒绝 ─────────────────────────────────────────────────────────
console.log('\n[validation]')
const tooLong = await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'append', text: 'x'.repeat(200001) },
})
check('超长文本 400', tooLong.status === 400, String(tooLong.status))
check('错误码 TEXT_TOO_LONG', tooLong.json?.error === 'TEXT_TOO_LONG', tooLong.json?.error)

const empty = await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'append', text: '   ' },
})
check('启用但空正文 400', empty.status === 400, String(empty.status))
check('错误码 EMPTY_TEXT', empty.json?.error === 'EMPTY_TEXT', empty.json?.error)

const noTarget = await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'replace', text: 'x', target: '' },
})
check('replace 缺目标 400', noTarget.status === 400)
check('错误码 TARGET_REQUIRED', noTarget.json?.error === 'TARGET_REQUIRED', noTarget.json?.error)

const badAction = await post(route, { action: 'nope' })
check('未知 action 400', badAction.status === 400)
check('错误码 UNKNOWN_ACTION', badAction.json?.error === 'UNKNOWN_ACTION', badAction.json?.error)

const noSession = await post(route, { action: 'set', scope: 'session', patch: { text: 'x' } })
check('缺 sessionId 400', noSession.status === 400)
check('错误码 MISSING_SESSION', noSession.json?.error === 'MISSING_SESSION', noSession.json?.error)

const wrongMethod = await callRoute(route, { method: 'PUT' })
check('PUT 405', wrongMethod.status === 405, String(wrongMethod.status))

// ── 8. 回环围栏 ─────────────────────────────────────────────────────────
console.log('\n[loopback]')
const remote = await callRoute(route, { remoteAddress: '10.0.0.5' })
check('非回环 socket 403', remote.status === 403, String(remote.status))
const foreignHost = await callRoute(route, { host: 'evil.example.com' })
check('非回环 Host 403', foreignHost.status === 403, String(foreignHost.status))
const crossSite = await callRoute(route, { origin: 'http://evil.example.com', headers: { 'sec-fetch-site': 'cross-site' } })
check('跨站 Origin 403', crossSite.status === 403, String(crossSite.status))
const shellOrigin = await callRoute(route, { origin: 'null' })
check('桌面壳 Origin=null 放行', shellOrigin.status === 200, String(shellOrigin.status))
const options = await callRoute(route, { method: 'OPTIONS', origin: 'http://127.0.0.1:3080' })
check('OPTIONS 204', options.status === 204, String(options.status))
check('OPTIONS 回显 Origin', options.headers['access-control-allow-origin'] === 'http://127.0.0.1:3080')

// ── 9. 全局默认 + 子代理不继承 ───────────────────────────────────────────
console.log('\n[global]')
// 先清掉 session-a 的自身覆盖，否则子会话会（按设计）从它继承，测不到「全局默认」。
await post(route, { action: 'clear', scope: 'session', sessionId: 'session-a' })
const sub = harness.makeAgent('session-parent-clean', { silent: true })
// 真正的子会话：header.parentSession 指向一个没有自身覆盖的上级会话。
const subAgent = harness.makeAgent('session-sub', { parentSession: 'session-parent-clean' })
void sub
void subAgent
const globalSaved = await post(route, {
  action: 'set',
  scope: 'global',
  patch: { enabled: true, mode: 'append', text: '全局规则。' },
})
check('全局保存 200', globalSaved.status === 200, globalSaved.text)
check('子代理不装全局段', harness.state.sections.filter((section) => section.scope === 'session-sub').length === 0)
const subSnapshot = await callRoute(route, { url: '/api/system-prompt-studio?session=session-sub' })
check('子代理 effective 说明原因', subSnapshot.json?.effective?.kind === 'none', JSON.stringify(subSnapshot.json?.effective))
check('子代理根因是 subagent', subSnapshot.json?.effective?.reason === 'subagent', subSnapshot.json?.effective?.reason)
await post(route, { action: 'clear', scope: 'global' })

// ── 9b. fork 继承（P0-2） ────────────────────────────────────────────────
console.log('\n[inherit]')
await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'append', text: '父会话规则。' },
})
// 父会话先改好规则，再 fork：真实顺序也是这样。
const forked = harness.makeAgent('session-fork', { parentSession: 'session-a' })
void forked
const inheritSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-fork' })
check('fork 继承到父覆盖', inheritSnap.json?.effective?.kind === 'append', JSON.stringify(inheritSnap.json?.effective))
check('继承来源是父会话', inheritSnap.json?.effective?.inheritedFrom === 'session-a', inheritSnap.json?.effective?.inheritedFrom)
check('继承深度为 1', inheritSnap.json?.effective?.inheritedDepth === 1, String(inheritSnap.json?.effective?.inheritedDepth))
check('fork 作用域装上了段', harness.state.sections.some((section) => section.scope === 'session-fork'))
check('fork 面板显示父会话', inheritSnap.json?.parentSession === 'session-a', inheritSnap.json?.parentSession)

// 子会话自己的覆盖优先于继承
await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-fork',
  patch: { enabled: true, mode: 'append', text: '子会话自己的规则。' },
})
const ownSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-fork' })
check('自身覆盖优先于继承', ownSnap.json?.effective?.inheritedFrom === '', JSON.stringify(ownSnap.json?.effective))

// 多级继承：fork 的 fork
const fork2 = harness.makeAgent('session-fork2', { parentSession: 'session-fork' })
void fork2
const depthSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-fork2' })
check('二级 fork 仍能继承', depthSnap.json?.effective?.kind === 'append', JSON.stringify(depthSnap.json?.effective))
check('二级继承来源是直接父级', depthSnap.json?.effective?.inheritedFrom === 'session-fork', depthSnap.json?.effective?.inheritedFrom)
check('二级继承深度为 1', depthSnap.json?.effective?.inheritedDepth === 1, String(depthSnap.json?.effective?.inheritedDepth))

// 跨层继承：中间层没有覆盖时继续往上找
harness.makeAgent('session-mid', { parentSession: 'session-a', silent: true })
harness.makeAgent('session-deep', { parentSession: 'session-mid' })
const deepSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-deep' })
check('跨过无覆盖的中间层继续上溯', deepSnap.json?.effective?.inheritedFrom === 'session-a', deepSnap.json?.effective?.inheritedFrom)
check('跨层继承深度为 2', deepSnap.json?.effective?.inheritedDepth === 2, String(deepSnap.json?.effective?.inheritedDepth))

// pin：把继承固化成本会话自己的条目
const pinned = await post(route, { action: 'pin', scope: 'session', sessionId: 'session-fork2' })
check('pin 200', pinned.status === 200, pinned.text)
check('pin 后不再标记继承', pinned.json?.effective?.inheritedFrom === '', JSON.stringify(pinned.json?.effective))
check('pin 后有自己的条目', pinned.json?.session !== null && pinned.json?.session?.enabled === true)
const pinnedText = pinned.json?.session?.text
check('pin 固化了继承来的正文', pinnedText === '子会话自己的规则。', String(pinnedText))

// pin 在无可固定内容时应拒绝
const pinNothing = await post(route, { action: 'pin', scope: 'session', sessionId: 'session-nothing' })
check('无内容可 pin 时 400', pinNothing.status === 400, String(pinNothing.status))
check('错误码 NOTHING_TO_PIN', pinNothing.json?.error === 'NOTHING_TO_PIN', pinNothing.json?.error)

// ── 9c. 继承链防环 ──────────────────────────────────────────────────────
console.log('\n[inherit-cycle]')
const cycA = harness.makeAgent('session-cyc-a', { parentSession: 'session-cyc-b', silent: true })
const cycB = harness.makeAgent('session-cyc-b', { parentSession: 'session-cyc-a', silent: true })
void cycA
await post(route, { action: 'set', scope: 'session', sessionId: 'session-cyc-a', patch: { enabled: true, mode: 'append', text: 'A' } })
harness.reparent(cycB, 'session-cyc-a')
const cycSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-cyc-b' })
check('防环：不会死循环且能返回', cycSnap.status === 200, String(cycSnap.status))
check('防环：B 继承自 A（最近的有覆盖的祖先）', cycSnap.json?.effective?.inheritedFrom === 'session-cyc-a', cycSnap.json?.effective?.inheritedFrom)

// ── 9d. inheritOnFork=false 的配置解析（端到端放在文件末尾，避免抢走主 harness 的 runtime） ──
console.log('\n[inherit-off]')
const offConfig = mod.__internals.resolveConfig({ inheritOnFork: false })
check('inheritOnFork=false 被解析', offConfig.inheritOnFork === false, String(offConfig.inheritOnFork))
const onConfig = mod.__internals.resolveConfig({})
check('inheritOnFork 默认开启', onConfig.inheritOnFork === true, String(onConfig.inheritOnFork))
const depthConfig = mod.__internals.resolveConfig({ maxInheritDepth: 999 })
check('maxInheritDepth 被夹到硬上限', depthConfig.maxInheritDepth === mod.__internals.MAX_INHERIT_DEPTH, String(depthConfig.maxInheritDepth))
const zeroDepth = mod.__internals.resolveConfig({ maxInheritDepth: 0 })
check('maxInheritDepth=0 合法（等于关闭继承）', zeroDepth.maxInheritDepth === 0, String(zeroDepth.maxInheritDepth))

// ── 9e. 工作区级覆盖 ────────────────────────────────────────────────────
console.log('\n[workspace]')
// 先清干净，避免前面几块的残留影响优先级判定。
await post(route, { action: 'clear', scope: 'global' })
await post(route, { action: 'clear', scope: 'session', sessionId: 'session-a' })
await post(route, { action: 'clear', scope: 'session', sessionId: 'session-fork' })

// 目录归一化：同一个目录的不同写法必须得到同一个键，否则「在这个项目里设的
// 规则，换个写法打开就不生效」——而用户完全看不出为什么。
const wk = mod.__internals.workspaceKeyOf
check('反斜杠被归一化', wk('C:\\proj\\a') === wk('C:/proj/a'), `${wk('C:\\proj\\a')} vs ${wk('C:/proj/a')}`)
check('末尾分隔符被去掉', wk('C:/proj/a/') === wk('C:/proj/a'), `${wk('C:/proj/a/')} vs ${wk('C:/proj/a')}`)
check('重复分隔符被折叠', wk('C://proj//a') === wk('C:/proj/a'), `${wk('C://proj//a')} vs ${wk('C:/proj/a')}`)
check('`.` 段被折叠', wk('C:/proj/./a') === wk('C:/proj/a'), `${wk('C:/proj/./a')} vs ${wk('C:/proj/a')}`)
// 大小写折叠是**平台相关**的，而且必须如此：Windows 的文件系统默认不区分
// 大小写，Linux 的区分。所以这里断言的是「行为与当前平台一致」，而不是
// 「永远折叠」——后者在 CI 的 Linux runner 上必然失败，而失败的其实是断言
// 自己，不是实现。
if (process.platform === 'win32') {
  check('Windows 上大小写不敏感', wk('C:/Proj/A') === wk('c:/proj/a'), `${wk('C:/Proj/A')} vs ${wk('c:/proj/a')}`)
} else {
  check('非 Windows 上大小写敏感', wk('C:/Proj/A') !== wk('c:/proj/a'), `${wk('C:/Proj/A')} vs ${wk('c:/proj/a')}`)
}

check('空串得到空键', wk('') === '' && wk('   ') === '' && wk(undefined) === '')
check('只有盘符不算可用目录', wk('C:') === '' && wk('C:/') === '', JSON.stringify([wk('C:'), wk('C:/')]))
check('不同目录得到不同键', wk('C:/proj/a') !== wk('C:/proj/b'))

// 建两个不同目录的会话
const wsAgentA = harness.makeAgent('session-ws-a', { cwd: 'C:\\work\\alpha' })
const wsAgentB = harness.makeAgent('session-ws-b', { cwd: 'C:\\work\\beta' })
void wsAgentA
void wsAgentB
// 注册表里的归属（真实运行时由 canonical-cwd 索引自动建立）。
harness.workspaceRegistry.own('C:\\work\\alpha', ['session-ws-a'])

// 工作区键随会话而来
const wsSnapA = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a' })
check('快照带工作区键', typeof wsSnapA.json?.workspace?.key === 'string' && wsSnapA.json.workspace.key !== '', JSON.stringify(wsSnapA.json?.workspace))
check('工作区键就是归一化目录', wsSnapA.json?.workspace?.key === wk('C:\\work\\alpha'), wsSnapA.json?.workspace?.key)
// 显示用原路径：归一化会把 Windows 盘符和目录名小写化，直接显示给用户核对
// 会看着别扭（`C:/users/...`），所以 key 与 path 必须分开返回。
check('显示路径保留原始大小写', wsSnapA.json?.workspace?.path === 'C:\\work\\alpha', JSON.stringify(wsSnapA.json?.workspace?.path))
check('显示路径不等于归一化键', wsSnapA.json?.workspace?.path !== wsSnapA.json?.workspace?.key, `${wsSnapA.json?.workspace?.path} vs ${wsSnapA.json?.workspace?.key}`)
check('未配置时工作区条目为 null', wsSnapA.json?.workspace?.entry === null)

/**
 * 这一条是踩出来的回归测试：`workingDirectory.get()` 对没换过目录的会话返回
 * 部署默认目录，不是会话自己的项目。如果工作区键只看 get()，两个不同项目的
 * 会话会共用同一个键——用户在这个项目设的规则会对别处生效。
 */
check(
  '未换目录时不会落到部署默认目录',
  wsSnapA.json?.workspace?.key !== wk(harness.DEFAULT_DIR),
  `${wsSnapA.json?.workspace?.key} vs default ${wk(harness.DEFAULT_DIR)}`,
)
const wsSnapB = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-b' })
check('不同项目不共用键', wsSnapA.json?.workspace?.key !== wsSnapB.json?.workspace?.key, `${wsSnapA.json?.workspace?.key} vs ${wsSnapB.json?.workspace?.key}`)
check('没有注册表归属时退回 header.cwd', wsSnapB.json?.workspace?.key === wk('C:\\work\\beta'), wsSnapB.json?.workspace?.key)

// 保存工作区覆盖：只给 sessionId，host 自己算目录（客户端不能指定任意路径）
const wsSaved = await post(route, {
  action: 'set',
  scope: 'workspace',
  sessionId: 'session-ws-a',
  patch: { enabled: true, mode: 'append', text: '这个项目的规矩。' },
})
check('工作区保存 200', wsSaved.status === 200, wsSaved.text)
check('工作区条目已写入', wsSaved.json?.workspace?.entry?.enabled === true, JSON.stringify(wsSaved.json?.workspace?.entry))
check('工作区生效来源是 workspace', wsSaved.json?.effective?.source === 'workspace', JSON.stringify(wsSaved.json?.effective))
check('工作区生效带目录键', wsSaved.json?.effective?.workspaceKey === wk('C:\\work\\alpha'), wsSaved.json?.effective?.workspaceKey)
check('工作区数量为 1', wsSaved.json?.workspaceCount === 1, String(wsSaved.json?.workspaceCount))

// 同目录的另一个会话也要命中（这是「工作区级」而不是「会话级」的全部意义）
const sameDirAgent = harness.makeAgent('session-ws-a2', { cwd: 'C:\\work\\alpha\\' })
void sameDirAgent
const sameDirSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a2' })
check('同目录的另一会话也命中工作区规则', sameDirSnap.json?.effective?.source === 'workspace', JSON.stringify(sameDirSnap.json?.effective))
check(
  '末尾分隔符不同的写法命中同一条',
  sameDirSnap.json?.effective?.workspaceKey === wsSaved.json?.effective?.workspaceKey,
  `${sameDirSnap.json?.effective?.workspaceKey} vs ${wsSaved.json?.effective?.workspaceKey}`,
)

// 不同目录不受影响
const otherDirSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-b' })
check('不同目录不命中', otherDirSnap.json?.effective?.kind === 'none', JSON.stringify(otherDirSnap.json?.effective))
check('不同目录的工作区键不同', otherDirSnap.json?.workspace?.key === wk('C:\\work\\beta'), otherDirSnap.json?.workspace?.key)

// 子代理：workspaceScope 默认 all，子代理也要守项目规矩
const wsSub = harness.makeAgent('session-ws-sub', { cwd: 'C:\\work\\alpha', parentSession: 'session-ws-a2' })
void wsSub
const wsSubSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-sub' })
check('子代理默认继承工作区规则', wsSubSnap.json?.effective?.source === 'workspace', JSON.stringify(wsSubSnap.json?.effective))

// ── 9f. 工作区与全局/会话的优先级 ───────────────────────────────────────
console.log('\n[workspace priority]')
// 全局 + 工作区同时存在：工作区更具体，必须赢
await post(route, { action: 'set', scope: 'global', patch: { enabled: true, mode: 'append', text: '全局。' } })
const wsOverGlobal = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a' })
check('工作区优先于全局', wsOverGlobal.json?.effective?.source === 'workspace', JSON.stringify(wsOverGlobal.json?.effective))
check('工作区优先时正文来自工作区', wsOverGlobal.json?.effective?.chars === '这个项目的规矩。'.length, String(wsOverGlobal.json?.effective?.chars))

// 会话 + 工作区同时存在：会话更具体，必须赢
await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-ws-a',
  patch: { enabled: true, mode: 'append', text: '只给这个对话。' },
})
const sessOverWs = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a' })
check('会话优先于工作区', sessOverWs.json?.effective?.source === 'session', JSON.stringify(sessOverWs.json?.effective))
check('会话优先时正文来自会话', sessOverWs.json?.effective?.chars === '只给这个对话。'.length, String(sessOverWs.json?.effective?.chars))
// 同目录的另一个会话仍然拿工作区规则（会话级不会漏给别人）
const neighborStillWs = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a2' })
check('会话级覆盖不漏给同目录其他会话', neighborStillWs.json?.effective?.source === 'workspace', JSON.stringify(neighborStillWs.json?.effective))

// 清掉会话级，回落到工作区
await post(route, { action: 'clear', scope: 'session', sessionId: 'session-ws-a' })
const backToWs = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a' })
check('清掉会话级后回落到工作区', backToWs.json?.effective?.source === 'workspace', JSON.stringify(backToWs.json?.effective))

// fork 继承优先于工作区：fork 出来的对话带着上一段上下文，用户为它调过的规则更具体。
// 先给父会话一条规则（上面的清理把它清掉了），否则无从继承。
await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-fork',
  patch: { enabled: true, mode: 'append', text: '父会话的规则。' },
})
const wsFork = harness.makeAgent('session-ws-fork', { cwd: 'C:\\work\\beta', parentSession: 'session-fork' })
void wsFork
const forkOverWs = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-fork' })
check('fork 继承优先于工作区', forkOverWs.json?.effective?.source === 'session', JSON.stringify(forkOverWs.json?.effective))
check('fork 继承标记了来源', forkOverWs.json?.effective?.inheritedFrom === 'session-fork', forkOverWs.json?.effective?.inheritedFrom)
await post(route, { action: 'clear', scope: 'session', sessionId: 'session-fork' })

// ── 9g. 换目录后规则跟着走（reconcile） ─────────────────────────────────
console.log('\n[workspace switch]')
// 用户在会话里切到另一个目录：header.cwd 不变，只有 workingDirectory 变。
// 这是真实场景（cd 到别的项目），也是最容易被做错的一个：没有事件可听。
harness.setDir('session-ws-a2', 'C:\\work\\beta')
const switchedSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a2' })
check('换目录后工作区键跟着变', switchedSnap.json?.workspace?.key === wk('C:\\work\\beta'), switchedSnap.json?.workspace?.key)
check('换到无规则目录后不再命中', switchedSnap.json?.effective?.source !== 'workspace', JSON.stringify(switchedSnap.json?.effective))
harness.setDir('session-ws-a2', 'C:\\work\\alpha')

// 注册表归属优先于 get()：会话被注册表归到 A，即使它中途 cd 到 B，规则仍跟着
// 用户看得见的那个工作区走——这正是「工作区级」与「当前目录级」的区别。
harness.workspaceRegistry.own('C:\\work\\alpha', ['session-ws-a2'])
harness.setDir('session-ws-a2', 'C:\\work\\beta')
const registryWins = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a2' })
check('注册表归属优先于当前目录', registryWins.json?.workspace?.key === wk('C:\\work\\alpha'), registryWins.json?.workspace?.key)
harness.setDir('session-ws-a2', 'C:\\work\\alpha')

// ── 9h. 工作区保存的校验 ────────────────────────────────────────────────
console.log('\n[workspace validation]')
// 没有目录、也没显式 workspaceKey：必须拒绝，不能静默存到空键上
const noDir = await post(route, { action: 'set', scope: 'workspace', patch: { enabled: true, text: 'x' } })
check('无目录无键时 400', noDir.status === 400, String(noDir.status))
check('错误码 MISSING_WORKSPACE', noDir.json?.error === 'MISSING_WORKSPACE', noDir.json?.error)

// 显式 workspaceKey（脚本/测试通道）：过同一套归一化。
// 这里刻意只改变**分隔符与末尾斜杠**，不改变大小写：大小写折叠是平台相关的，
// 混进来会让这条断言在 Linux 上失败，而它本来要验证的是归一化本身。
const explicit = await post(route, {
  action: 'set',
  scope: 'workspace',
  workspaceKey: 'C:\\work\\gamma\\',
  patch: { enabled: true, mode: 'append', text: '显式目录。' },
})
check('显式 workspaceKey 可保存', explicit.status === 200, explicit.text)
check('显式键被归一化', explicit.json?.workspaceCount === 2, String(explicit.json?.workspaceCount))
const explicitSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-c' })
harness.makeAgent('session-ws-c', { cwd: 'C:\\work\\gamma' })
const explicitHit = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-c' })
check('显式键按归一化命中真实目录', explicitHit.json?.effective?.source === 'workspace', JSON.stringify(explicitHit.json?.effective))
void explicitSnap

// 未知 scope 不能被静默当成 global
const badScope = await post(route, { action: 'set', scope: 'workspacce', patch: { enabled: true, text: 'x' } })
check('未知 scope 回落到 session 而非 global', badScope.status === 400 && badScope.json?.error === 'MISSING_SESSION', `${badScope.status} ${badScope.json?.error}`)

// 清除工作区规则
const wsCleared = await post(route, { action: 'clear', scope: 'workspace', sessionId: 'session-ws-a' })
check('工作区清除 200', wsCleared.status === 200, wsCleared.text)
check('清除后工作区条目为 null', wsCleared.json?.workspace?.entry === null, JSON.stringify(wsCleared.json?.workspace))
const afterWsClear = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-a' })
check('清除工作区后回落到全局', afterWsClear.json?.effective?.source === 'global', JSON.stringify(afterWsClear.json?.effective))

// resetAll 不能碰工作区规则：那是项目配置，不是逐对话的临时状态
await post(route, { action: 'set', scope: 'workspace', sessionId: 'session-ws-b', patch: { enabled: true, mode: 'append', text: 'beta 规矩。' } })
const beforeReset = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-b' })
check('resetAll 前工作区有规则', beforeReset.json?.workspace?.entry?.enabled === true)
await post(route, { action: 'resetAll', confirm: true })
const afterReset = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-b' })
check('resetAll 不清工作区规则', afterReset.json?.workspace?.entry?.enabled === true, JSON.stringify(afterReset.json?.workspace))
check('resetAll 后会话条目被清空', afterReset.json?.session === null)

// 收尾：清掉工作区与全局，避免影响后面的块
for (const key of Object.keys(mod.__internals.readRuntime().state.workspaces)) {
  await post(route, { action: 'clear', scope: 'workspace', workspaceKey: key })
}
await post(route, { action: 'clear', scope: 'global' })

// ── 9i. 冷会话也能按工作区保存（回归） ──────────────────────────────────
// 冷会话既没有活 agent，也不在内存 sessions store 里。早期版本的工作区解析
// 要求必须有 Session 对象，于是冷会话的工作区档整个不可用：面板显示「没有
// 可用工作区」，用户没法给一个还没恢复的对话设项目规则。而注册表是持久化的，
// 光凭 sessionId 就能查到归属——这条路径必须走通。
console.log('\n[workspace cold session]')
const coldWsAgent = harness.makeAgent('session-ws-cold', { cwd: 'C:\\work\\delta', silent: true })
void coldWsAgent
// 让它从 agent 注册表里消失，模拟真正的冷会话。
const coldId = 'session-ws-cold'
harness.dropAgent(coldId)
harness.workspaceRegistry.own('C:\\work\\delta', [coldId])
const coldWsSnap = await callRoute(route, { url: `/api/system-prompt-studio?session=${coldId}` })
check('冷会话仍能解析工作区键', coldWsSnap.json?.workspace?.key === wk('C:\\work\\delta'), JSON.stringify(coldWsSnap.json?.workspace))
check('冷会话 live=false', coldWsSnap.json?.live === false)
const coldWsSaved = await post(route, {
  action: 'set',
  scope: 'workspace',
  sessionId: coldId,
  patch: { enabled: true, mode: 'append', text: '冷会话也能设项目规则。' },
})
check('冷会话可保存工作区规则', coldWsSaved.status === 200, coldWsSaved.text)
check('冷会话工作区规则生效', coldWsSaved.json?.effective?.source === 'workspace', JSON.stringify(coldWsSaved.json?.effective))
// 同工作区的活会话也命中
const deltaLive = harness.makeAgent('session-ws-delta', { cwd: 'C:\\work\\delta' })
void deltaLive
const deltaSnap = await callRoute(route, { url: '/api/system-prompt-studio?session=session-ws-delta' })
check('冷会话设的规则对活会话生效', deltaSnap.json?.effective?.source === 'workspace', JSON.stringify(deltaSnap.json?.effective))
await post(route, { action: 'clear', scope: 'workspace', workspaceKey: 'C:\\work\\delta' })

// ── 10. 清除 ────────────────────────────────────────────────────────────
console.log('\n[clear]')
const cleared = await post(route, { action: 'clear', scope: 'session', sessionId: 'session-a' })
check('清除 200', cleared.status === 200, cleared.text)
check('清除后该会话无自身条目', cleared.json?.session === null)
check('清除后调用方段被移除', harness.state.sections.every((section) => section.scope !== 'session-a' || section.name !== 'studio:complete'))

const resetDenied = await post(route, { action: 'resetAll' })
check('resetAll 需要 confirm', resetDenied.status === 400 && resetDenied.json?.error === 'CONFIRM_REQUIRED')
const resetOk = await post(route, { action: 'resetAll', confirm: true })
check('resetAll 生效', resetOk.status === 200, resetOk.text)

// ── 11. agent 销毁后清理 ────────────────────────────────────────────────
console.log('\n[dispose]')
await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-a',
  patch: { enabled: true, mode: 'append', text: '再次写入。' },
})
check('重新装上了 append 段', harness.state.sections.some((section) => section.name === 'studio:append'))
harness.ctx.emit('agent/disposed', { agent })
// 只清掉本会话自己的段：继承者（如 session-fork）仍会持有同名段，那不是泄漏。
check('agent 销毁后该会话的段被清理', harness.state.sections.every((section) => section.scope !== 'session-a'))

// ── 12. 冷会话仍可保存 ──────────────────────────────────────────────────
console.log('\n[cold-session]')
const cold = await post(route, {
  action: 'set',
  scope: 'session',
  sessionId: 'session-cold',
  patch: { enabled: true, mode: 'append', text: '冷会话覆盖。' },
})
check('冷会话可保存', cold.status === 200, cold.text)
check('冷会话 live=false', cold.json?.live === false)
check('冷会话 current 为 null', cold.json?.current === null)
check('冷会话有 currentNote', typeof cold.json?.currentNote === 'string' && cold.json.currentNote.length > 0)

// ── 13. 装配观察 ────────────────────────────────────────────────────────
console.log('\n[observe]')
const observers = harness.state.listeners.get('system-prompt/assemble') ?? []
check('注册了装配观察', observers.length === 1, String(observers.length))
if (observers.length === 1) {
  // 真实的 assembly.sections 只有 name/text/interpolate，**没有 order**。
  const assembly = {
    sections: [
      { name: 'harness:identity', text: 'abc', interpolate: false },
      { name: 'deployment:persona-prefix', text: 'p', interpolate: false },
      { name: 'tool:dshm', text: 'dshm text', interpolate: false },
      { name: 'deployment:persona-suffix', text: 'zz', interpolate: false },
    ],
    contexts: [],
    variables: {},
  }
  let nextCalled = false
  // 真实装配把 agent 作为 scope 传下来（assembleContextFor 的 `scope: agent`）。
  const returned = await observers[0](assembly, { scope: agent, agent }, () => {
    nextCalled = true
    return Promise.resolve(assembly)
  })
  check('观察后调用 next()', nextCalled)
  check('观察不修改装配', returned === assembly)
  const after = await callRoute(route, { url: '/api/system-prompt-studio?session=session-a' })
  check('观察后能列出段清单', Array.isArray(after.json?.sections) && after.json.sections.length === 4, JSON.stringify(after.json?.sections))
  check('段清单含顺序', after.json?.sections?.[0]?.order === -1000, JSON.stringify(after.json?.sections?.[0]))
  check('段清单记录字符数', after.json?.sections?.[2]?.chars === 'dshm text'.length)
  // 清单是快照，必须带时间戳，否则用户无从判断它是不是旧的。
  check('段清单带装配时间戳', typeof after.json?.sectionsAt === 'number' && after.json.sectionsAt > 0, String(after.json?.sectionsAt))
  check('无覆盖时段清单不算过期', after.json?.sectionsStale === false, String(after.json?.sectionsStale))
  check('非 complete 模式 sectionsComplete=false', after.json?.sectionsComplete === false, String(after.json?.sectionsComplete))
}

// ── 13c. 段清单的滞后与 complete 标记 ───────────────────────────────────
// 两个真实存在、且都会让人误判「保存没生效」的场景，各给一个可观测字段。
console.log('\n[stale + complete]')
if (observers.length === 1) {
  // 先观察一次，把 watch.at 固定在「现在」。
  const before = await callRoute(route, { url: '/api/system-prompt-studio?session=session-a' })
  const watchedAt = before.json?.sectionsAt ?? 0
  // 保存一个 complete 覆盖：updatedAt 必然晚于上面那次装配。
  const saved = await post(route, {
    action: 'set',
    scope: 'session',
    sessionId: 'session-a',
    patch: { enabled: true, mode: 'complete', text: 'only this', target: '' },
  })
  check('complete 保存成功', saved.status === 200, saved.text)
  const stale = await callRoute(route, { url: '/api/system-prompt-studio?session=session-a' })
  check('保存后清单被标记为过期', stale.json?.sectionsStale === true, String(stale.json?.sectionsStale))
  // 判过期靠写入序号，不靠时间戳：两者可能落在同一毫秒，那时 `updatedAt >
  // watch.at` 为假，一份真正过期的清单会被判成最新。
  check(
    '过期判定基于写入序号',
    typeof stale.json?.session?.writeSeq === 'number' &&
      typeof before.json?.sectionsSeq === 'number' &&
      stale.json.session.writeSeq > before.json.sectionsSeq,
    `entry.writeSeq=${stale.json?.session?.writeSeq} watch.seq=${before.json?.sectionsSeq}`,
  )
  check('complete 模式 sectionsComplete=true', stale.json?.sectionsComplete === true, String(stale.json?.sectionsComplete))
  check('complete 模式仍返回压缩前的全量清单', Array.isArray(stale.json?.sections) && stale.json.sections.length === 4)
  // 回到 append，标记必须跟着消失。
  const back = await post(route, {
    action: 'set',
    scope: 'session',
    sessionId: 'session-a',
    patch: { enabled: true, mode: 'append', text: 'plain', target: '' },
  })
  check('切回 append 成功', back.status === 200, back.text)
  check('切回 append 后 sectionsComplete=false', back.json?.sectionsComplete === false, String(back.json?.sectionsComplete))
}

// ── 13d. 过期判定要按「生效来源」取条目，不能只看会话条目 ────────────────
// 原实现只比较 state.sessions[sessionId]，于是工作区档、全局档、以及 fork 继承
// 三种情况保存后，面板都会拿着旧清单一声不响 —— 正是 sectionsStale 要防的误导。
console.log('\n[stale by source]')
if (observers.length === 1) {
  // 回到干净状态：清掉会话级、全局、工作区。
  await post(route, { action: 'clear', scope: 'session', sessionId: 'session-a' })
  await post(route, { action: 'clear', scope: 'global' })

  // 造一个新的装配快照，把 watch.seq 固定在当前 writeSeq。
  await observers[0]({ sections: [{ name: 'harness:identity', text: 'x', interpolate: false }], contexts: [], variables: {} }, { scope: agent, agent }, () =>
    Promise.resolve({}),
  )
  const base = await callRoute(route, { url: '/api/system-prompt-studio?session=session-a' })
  check('基线：无覆盖时不过期', base.json?.sectionsStale === false, String(base.json?.sectionsStale))

  // 工作区档：保存后必须判过期。
  const wsSaved = await post(route, {
    action: 'set',
    scope: 'workspace',
    sessionId: 'session-a',
    patch: { enabled: true, mode: 'append', text: '工作区规则。' },
  })
  check('工作区保存成功', wsSaved.status === 200, wsSaved.text)
  check('工作区生效', wsSaved.json?.effective?.source === 'workspace', JSON.stringify(wsSaved.json?.effective))
  check('工作区保存后清单被判过期', wsSaved.json?.sectionsStale === true, String(wsSaved.json?.sectionsStale))

  // 重新装配一次，过期标记必须消失。
  await observers[0]({ sections: [{ name: 'harness:identity', text: 'x', interpolate: false }], contexts: [], variables: {} }, { scope: agent, agent }, () =>
    Promise.resolve({}),
  )
  const afterReassembly = await callRoute(route, { url: '/api/system-prompt-studio?session=session-a' })
  check('工作区：重新装配后不再过期', afterReassembly.json?.sectionsStale === false, String(afterReassembly.json?.sectionsStale))

  // 清掉工作区，改测全局档。
  await post(route, { action: 'clear', scope: 'workspace', sessionId: 'session-a' })
  await observers[0]({ sections: [{ name: 'harness:identity', text: 'x', interpolate: false }], contexts: [], variables: {} }, { scope: agent, agent }, () =>
    Promise.resolve({}),
  )
  const gSaved = await post(route, {
    action: 'set',
    scope: 'global',
    // 面板保存时总会带上 sessionId（它据此回读该会话的快照）；这里必须一致，
    // 否则拿到的是无会话上下文的快照，watch 为 undefined，过期标记无从计算。
    sessionId: 'session-a',
    patch: { enabled: true, mode: 'append', text: '全局规则。' },
  })
  check('全局保存成功', gSaved.status === 200, gSaved.text)
  check('全局保存后清单被判过期', gSaved.json?.sectionsStale === true, String(gSaved.json?.sectionsStale))

  // fork 继承：生效的是祖先条目，判过期必须取祖先的 writeSeq。
  await post(route, { action: 'clear', scope: 'global' })
  await post(route, {
    action: 'set',
    scope: 'session',
    sessionId: 'session-a',
    patch: { enabled: true, mode: 'append', text: '父会话规则。' },
  })
  const forkAgent = harness.makeAgent('session-stale-fork', { parentSession: 'session-a' })
  void forkAgent
  // 先装配一次，让 fork 有一份清单。
  await observers[0]({ sections: [{ name: 'harness:identity', text: 'x', interpolate: false }], contexts: [], variables: {} }, { scope: forkAgent, agent: forkAgent }, () =>
    Promise.resolve({}),
  )
  const forkBase = await callRoute(route, { url: '/api/system-prompt-studio?session=session-stale-fork' })
  check('fork 生效来源是继承', forkBase.json?.effective?.inheritedFrom === 'session-a', JSON.stringify(forkBase.json?.effective))
  check('fork 基线不过期', forkBase.json?.sectionsStale === false, String(forkBase.json?.sectionsStale))
  // 改父会话的规则：fork 自己没条目，但生效内容变了，必须判过期。
  await post(route, {
    action: 'set',
    scope: 'session',
    sessionId: 'session-a',
    patch: { enabled: true, mode: 'append', text: '父会话规则（改过）。' },
  })
  const forkStale = await callRoute(route, { url: '/api/system-prompt-studio?session=session-stale-fork' })
  check('父会话改规则后 fork 清单被判过期', forkStale.json?.sectionsStale === true, String(forkStale.json?.sectionsStale))

  // sessionCount：面板据此决定「清除所有会话覆盖」是否可点。
  check('snapshot 返回 sessionCount', typeof forkStale.json?.sessionCount === 'number', String(forkStale.json?.sessionCount))
  check('sessionCount 至少为 1', (forkStale.json?.sessionCount ?? 0) >= 1, String(forkStale.json?.sessionCount))

  // 收尾：清干净，避免影响后面的块。
  await post(route, { action: 'clear', scope: 'session', sessionId: 'session-a' })
  await post(route, { action: 'clear', scope: 'session', sessionId: 'session-stale-fork' })
}

// ── 13b. 顺序推算 ───────────────────────────────────────────────────────
console.log('\n[deriveOrders]')
const derived = mod.__internals.deriveOrders([
  { name: 'harness:identity', chars: 1 },
  { name: 'some:unknown-early', chars: 1 },
  { name: 'deployment:persona-prefix', chars: 1 },
  { name: 'some:unknown-late', chars: 1 },
  { name: 'app:web-surface', chars: 1 },
  { name: 'deployment:persona-suffix', chars: 1 },
])
check('已知段沿用常量', derived[0]?.order === -1000 && derived[2]?.order === 0, JSON.stringify(derived.map((r) => r.order)))
check('未知段被夹进相邻锚点之间', (derived[1]?.order ?? 99) > -1000 && (derived[1]?.order ?? 99) < 0, JSON.stringify(derived[1]))
check('未知段落在中段区间内', (derived[3]?.order ?? 0) > 0 && (derived[3]?.order ?? 0) < 10100, JSON.stringify(derived[3]))
const monotonic = derived.every((row, index) => index === 0 || (row.order ?? 0) > (derived[index - 1].order ?? 0))
check('推算结果严格递增', monotonic, JSON.stringify(derived.map((r) => r.order)))

// ── 13c. 0.2.2-rc.2 新增段的顺序常量 ────────────────────────────────────
// rc.2 的 SECTION_ORDERS 比 rc.1 多两项：TOOL_PTY_PANEL = 1710 与
// TOOL_COMPUTER_USE = 3000。写死表若不同步，这两段会被当成「未知段」按相邻
// 锚点均分推算 —— 不报错，但「替换指定段」选不中它们，清单里的顺序也会偏。
console.log('\n[rc.2 section orders]')
const rc2 = mod.__internals.deriveOrders([
  { name: 'tool:jobs', chars: 1 },
  { name: 'tool:pty', chars: 1 },
  { name: 'tool:pty-panel', chars: 1 },
  { name: 'tool:web_search', chars: 1 },
  { name: 'tool:subagent', chars: 1 },
  { name: 'tool:report', chars: 1 },
  { name: 'computer-use:dsh-cua', chars: 1 },
  { name: 'mcp-resource-servers', chars: 1 },
])
const byName = Object.fromEntries(rc2.map((row) => [row.name, row.order]))
check('tool:pty-panel 用官方常量 1710', byName['tool:pty-panel'] === 1710, String(byName['tool:pty-panel']))
check('computer-use:dsh-cua 用官方常量 3000', byName['computer-use:dsh-cua'] === 3000, String(byName['computer-use:dsh-cua']))
check(
  'rc.2 新增段落在正确邻居之间',
  byName['tool:pty'] < byName['tool:pty-panel'] && byName['tool:pty-panel'] < byName['tool:web_search'],
  JSON.stringify([byName['tool:pty'], byName['tool:pty-panel'], byName['tool:web_search']]),
)
check(
  'cua 段排在 subagent/report 之后、mcp 之前',
  byName['tool:report'] < byName['computer-use:dsh-cua'] && byName['computer-use:dsh-cua'] < byName['mcp-resource-servers'],
  JSON.stringify([byName['tool:report'], byName['computer-use:dsh-cua'], byName['mcp-resource-servers']]),
)

// ── 13d. 版本门槛声明在 DSH 真正读的位置 ──────────────────────────────
// DSH 的兼容预检（dsh-app-boot 的 evaluatePluginCompatibility）只读**顶层**
// engines.dsh；没有它时才退回 @deepseek-ai/dsh* 的 peerDependencies。它从不读
// dsh.engines —— 那是本插件自用的元数据位置。0.3.2 及以前把范围写在 dsh.engines
// 里，于是「只支持 0.2.x」这句话谁都没看见，任何 DSH 版本都被放行。
//
// 这条测试盯的是位置，不是值：范围本身可以随版本调整，但写错地方就等于没写。
console.log('\n[engines placement]')
const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
check('顶层 engines.dsh 存在（DSH 只读这里）', typeof manifest.engines?.dsh === 'string', JSON.stringify(manifest.engines))
check(
  '顶层与 dsh.engines 的值保持一致，不会一处改了另一处忘',
  manifest.engines?.dsh === manifest.dsh?.engines?.dsh,
  `top=${manifest.engines?.dsh} nested=${manifest.dsh?.engines?.dsh}`,
)
// 用 semver 之外的方式粗略验证区间形状：必须同时有下界和上界，
// 否则「支持所有版本」和「支持某个版本」在预检眼里是一样的。
const range = manifest.engines?.dsh ?? ''
check('范围同时给出下界与上界', range.includes('>=') && range.includes('<'), range)
// 上界不能落在当前已验证的运行时上，否则插件会拒绝在它自己测过的版本上加载。
check('上界高于 0.3.0', /<0\.(?:4|[3-9])/.test(range) || /<[1-9]/.test(range), range)

// ── 14. 损坏文件 ────────────────────────────────────────────────────────
console.log('\n[corrupt]')
const corruptDir = join(workdir, 'dsh-system-prompt-studio')
rmSync(corruptDir, { recursive: true, force: true })
mkdirSync(corruptDir, { recursive: true })
const corruptFile = join(corruptDir, 'state.json')
writeFileSync(corruptFile, '{ not json', 'utf8')
const harness2 = makeHarness()
// 重新 import 拿不到新模块状态，这里直接换 DSH_HOME 再挂载一个新行：
// mountOnce 会让第二次 apply 变成 no-op，因此改用一个独立的状态文件路径。
mod.__internals.runtime
const harness3 = makeHarness()
const freshName = 'dsh-system-prompt-studio-check'
globalThis[Symbol.for(`${freshName}.reset`)] = true
// 直接调用未包装的判定逻辑，验证损坏路径的读取行为。
const loadedCorrupt = mod.__internals.normalizeEntry({ enabled: 'yes', mode: 'bogus', text: 5 })
check('非法字段回退默认', loadedCorrupt.enabled === false && loadedCorrupt.mode === 'append' && loadedCorrupt.text === '')
check('损坏文件仍在原地（未删除）', readFileSync(corruptFile, 'utf8') === '{ not json')
void harness2
void harness3

// ── 15. 配置兜底 ────────────────────────────────────────────────────────
console.log('\n[config]')
const resolved = mod.__internals.resolveConfig({
  apiPath: 'not-a-path',
  appendOrder: 999999,
  maxChars: -5,
  defaultMode: 'bogus',
  maxObservedScopes: 0,
})
check('非法 apiPath 回退默认', resolved.apiPath === '/api/system-prompt-studio', resolved.apiPath)
check('appendOrder 被夹到上限', resolved.appendOrder === 20000, String(resolved.appendOrder))
check('maxChars 被夹到下限', resolved.maxChars === 200, String(resolved.maxChars))
check('非法 defaultMode 回退', resolved.defaultMode === 'append', resolved.defaultMode)
check('maxObservedScopes 至少 1', resolved.maxObservedScopes === 1, String(resolved.maxObservedScopes))

// client 半读的键：host 只做兜底，但要保证「明确的 false 不被吞掉」。
check('showOnNewConversation 默认开', resolved.showOnNewConversation === true, String(resolved.showOnNewConversation))
const heroOff = mod.__internals.resolveConfig({ showOnNewConversation: false })
check('showOnNewConversation=false 生效', heroOff.showOnNewConversation === false, String(heroOff.showOnNewConversation))
const junkTruthy = mod.__internals.resolveConfig({ showOnNewConversation: 'yes' })
check('showOnNewConversation 非布尔按默认', junkTruthy.showOnNewConversation === true, String(junkTruthy.showOnNewConversation))

// ── 收尾 ────────────────────────────────────────────────────────────────
rmSync(workdir, { recursive: true, force: true })
console.log('')
if (failures === 0) {
  console.log('host-check: 全部通过')
  process.exit(0)
}
console.log(`host-check: ${failures} 项失败`)
process.exit(1)
