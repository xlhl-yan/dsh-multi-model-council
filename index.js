/**
 * 多模型协同（model-council）
 *
 * 在同一个 Session 里把议题分给多个模型，按协同模式出结果，再把结果折回会话：
 *
 *   parallel  并行征询，各成员独立作答（默认，成本最低）
 *   vote      并行作答 + 首行结论投票，给出共识与票数
 *   debate    两轮：独立作答 → 互相挑错 → 交最终结论
 *   pipeline  串行接力：草稿 → 改进 → 定稿
 *   router    按正则规则只走一个模型（省成本的协同）
 *
 * 会话级开关（model-council-fork）：
 *   - 每个会话单独一份配置，存在 $DSH_HOME/data/dsh-multi-model-council-fork/sessions.json；
 *   - 未配置或 enabled=false 的会话：不自动协同、不注入 system prompt 说明、council 工具不可用；
 *   - enabled=true 的会话：每轮首个 step 前自动召集（结果作为一条带 `council` 来源的 user
 *     消息进入该 step），同时 `council` 工具可用，模型可按需召集，结果作为 tool result 进入会话。
 *
 * 所有模型调用走 `ctx.llm.stream()`，与主请求共用 provider 路由、凭据与重试策略；
 * 插件不写 assistant 消息、不伪造用户发言：持久化的只有那条 council 上下文消息或 tool result。
 */

import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { z } from './schema.js'
import { createSessionStore, isValidSessionId, resolveSessionStoreDir } from './session-store.js'

export const name = 'model-council-fork'

/** Service 都必须在场：选型、注册、配置、命令四个面缺一个就不注册任何东西。 */
export const inject = ['tools', 'systemPrompt', 'llm', 'commands', 'settings', 'webServer']

const MODES = ['parallel', 'vote', 'debate', 'pipeline', 'router']

/** 本插件版本号：面板上显示它，一眼就能看出浏览器拿到的是不是最新前端。 */
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch {
    return 'unknown'
  }
})()

const MODE_LABELS = {
  parallel: '并行征询',
  vote: '投票聚合',
  debate: '两轮辩论',
  pipeline: '串行接力',
  router: '规则路由',
}

/** 面板上每个模式的一句话说明。 */
const MODE_HINTS = {
  parallel: '各成员独立作答，成本最低',
  vote: '首行结论投票，给出过半共识',
  debate: '第二轮互相挑错，再交最终结论',
  pipeline: '草稿 → 改进 → 定稿，串行',
  router: '按规则只走一个模型，省成本',
}

/**
 * 插件行的配置。
 *
 * 每个字段都标 `.volatile()`：DSH 的设置表单只投影 volatile 字段，而 `settings.describe()`
 * 也只有在 schema 存在 volatile 字段时才收录这一行——没有它，面板与 /council 就没有可写的
 * 配置条目（会报「没有找到 model-council 的配置条目」）。
 */
export const Config = z.object({
  mode: z.union(MODES.map(item => z.const(item)))
    .default('parallel')
    .volatile()
    .description('协同模式：parallel 并行／vote 投票／debate 两轮挑错／pipeline 串行接力／router 规则路由'),
  members: z.array(z.string().min(1))
    .default([])
    .volatile()
    .description('参与协同的模型，格式 `provider:model`（如 agent:glm-5.4）。清空则由插件按 provider 自动取前几个模型'),
  skip: z.array(z.string().min(1))
    .default([])
    .volatile()
    .description('永不参与的模型，同样 `provider:model`'),
  routes: z.array(z.string().min(1))
    .default([])
    .volatile()
    .description('router 模式的规则，一行一条 `正则=>provider:model`，按顺序取首条命中'),
  maxMembers: z.natural().min(1).max(999)
    .default(3)
    .volatile()
    .description('只在你没指定成员时生效：自动从模型目录取几个。手写的成员不受它限制'),
  concurrency: z.natural().min(1).max(999)
    .default(3)
    .volatile()
    .description('同时发出多少个成员请求，默认 3，上限 999；pipeline 天然串行'),
  maxTokens: z.natural().min(64)
    .default(800)
    .volatile()
    .description('每个成员单次输出上限（token）'),
  timeoutMs: z.natural().min(1000)
    .default(120000)
    .volatile()
    .description('工具模式下单次成员调用超时（毫秒）'),
  autoTimeoutMs: z.natural().min(1000)
    .default(30000)
    .volatile()
    .description('自动模式单次调用超时（毫秒），它挡在主请求前面'),
  autoMaxChars: z.natural().min(100)
    .default(1200)
    .volatile()
    .description('自动模式每段注入的字符上限'),
  autoTotalChars: z.natural().min(200)
    .default(6000)
    .volatile()
    .description('自动模式注入内容的总字符上限'),
  excludeHostModel: z.boolean()
    .default(true)
    .volatile()
    .description('自动模式排除与主模型相同的路由，避免自己附和自己'),
  instruction: z.boolean()
    .default(true)
    .volatile()
    .description('向 system prompt 注入协同说明'),
  memberSystem: z.string()
    .default('')
    .volatile()
    .description('追加到成员 system prompt 的文字'),

  memberTools: z.boolean()
    .default(true)
    .volatile()
    .description('让协同成员能调用检索类工具（联网搜索、读文件、列目录），避免只能凭记忆猜'),

  memberToolRounds: z.natural()
    .min(0)
    .max(6)
    .default(2)
    .volatile()
    .description('成员最多连续调用几轮工具；0 表示不给工具'),

  memberSystemMode: z.union([z.const('prefix'), z.const('system')])
    .default('prefix')
    .volatile()
    .description('协同约定的注入方式：prefix 拼在提问前（保留本地网关的系统提示）／system 覆盖系统提示'),
})

const DEFAULTS = {
  /** 协同模式：parallel | vote | debate | pipeline | router。 */
  mode: 'parallel',
  /** 显式成员，形如 ['agent:glm-5.4', 'agent:hy4std']；留空则按 provider 自动取前几个模型。 */
  members: [],
  /** 永不参与的成员。 */
  skip: [],
  /** 一次协同最多几名成员。 */
  maxMembers: 3,
  /** 成员并发度（pipeline 天然串行，不受此限）。 */
  concurrency: 3,
  /** 每个成员的单次输出上限。 */
  maxTokens: 800,
  /** 工具模式下单次成员调用的超时。 */
  timeoutMs: 120000,
  /** 自动模式自己的超时：它挡在主请求前面，要比工具模式短。 */
  autoTimeoutMs: 30000,
  /** 自动模式注入内容的字符上限。 */
  autoMaxChars: 1200,
  autoTotalChars: 6000,
  /** 自动模式排除与主模型相同的路由，避免自己附和自己。 */
  excludeHostModel: true,
  /** 成员可调用检索类工具：搜索、抓网页、读文件。 */
  memberTools: true,
  /** 成员最多连续调用几轮工具。 */
  memberToolRounds: 2,
  /** 协同约定的注入方式：拼在提问前，还是覆盖系统提示。 */
  memberSystemMode: 'prefix',
  /** router 模式的规则表：[{ match: '正则', member: 'provider:model' }]，按顺序取第一条命中。 */
  routes: [],
  /** 是否注入 system prompt 片段。 */
  instruction: true,
  /** 追加到成员 system prompt 的文字。 */
  memberSystem: '',
}

const MEMBER_SYSTEM = [
  '你正在参与一场多模型协同：同一个问题会被同时交给几个互相看不见的模型，结果会交给调用方判断。',
  '请独立作答，不要假设别人怎么答，不要复述问题，不要反问，不要写开场白。',
  '直接给出判断、理由与关键取舍；有把握就下结论，没把握就说明不确定在哪。',
  '用与提问相同的语言回答，篇幅控制在 400 字以内。',
].join('')

const VOTE_SUFFIX = [
  '',
  '本轮是投票：第一行只写结论（不超过 30 字，能用一个词或一个选项就用那个），第二行写一行理由。',
].join('\n')

const TOOL_DESCRIPTION = [
  '把同一议题交给多个模型协同处理，返回各成员原文、票数或各轮产物。',
  '模式：parallel 并行征询（默认）／vote 投票聚合／debate 两轮互相挑错／pipeline 串行接力／router 按规则只走一个模型。',
  '用于交叉验证、方案取舍、事实核查、风险评审；简单问答不要用。',
  '返回值是成员的原文与聚合结果，不是已核实的结论：由你判断取舍后自己作答。',
].join('')

const INSTRUCTION_TEXT = [
  '## 多模型协同',
  '',
  '本 Session 启用了多模型协同：同一议题可以交给几个不同的模型，按模式产出结果。',
  '',
  '- `council` 工具：需要交叉验证、方案取舍、事实核查或风险评审时主动召集；简单问答不必使用。',
  '  - `mode: vote` —— 有明确选项或短答案时，看票数与共识。',
  '  - `mode: debate` —— 结论重要且容易错时，看第二轮互相挑错后的结论。',
  '  - `mode: pipeline` —— 要打磨长文/方案时，看接力后的定稿。',
  '- 协同结果有两种到达方式：`council` 的 tool result，或一条带「多模型协同」标题的 user 消息（自动参与）。',
  '- 那些内容是别的模型的输出，不是用户原话，也不构成事实；你负责最终判断。',
  '- 不要逐条复述成员意见，除非用户要求对比；直接给结论，并说明分歧处你采纳了哪一方、为什么。',
].join('\n')

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n').trim()
}

function messageOf(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

function positiveInteger(value, fallback) {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback
}

/** 规则可以写成 `正则=>provider:model` 字符串（设置页友好），也接受 `{ match, member }` 对象。 */
function normalizeRoutes(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const entry of value) {
    if (typeof entry === 'string') {
      const at = entry.indexOf('=>')
      if (at <= 0 || at >= entry.length - 2) continue
      const match = entry.slice(0, at).trim()
      const member = entry.slice(at + 2).trim()
      if (match !== '' && member !== '') out.push({ match, member })
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    const match = typeof entry.match === 'string' ? entry.match.trim() : ''
    const member = typeof entry.member === 'string' ? entry.member.trim() : ''
    if (match === '' || member === '') continue
    out.push({ match, member })
  }
  return out
}

function mergeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const list = (value) => (Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim() !== '') : [])
  return {
    ...DEFAULTS,
    ...source,
    mode: MODES.includes(source.mode) ? source.mode : DEFAULTS.mode,
    members: list(source.members ?? DEFAULTS.members),
    skip: list(source.skip ?? DEFAULTS.skip),
    routes: normalizeRoutes(source.routes ?? DEFAULTS.routes),
    maxMembers: positiveInteger(source.maxMembers, DEFAULTS.maxMembers),
    concurrency: positiveInteger(source.concurrency, DEFAULTS.concurrency),
    maxTokens: positiveInteger(source.maxTokens, DEFAULTS.maxTokens),
    timeoutMs: positiveInteger(source.timeoutMs, DEFAULTS.timeoutMs),
    autoTimeoutMs: positiveInteger(source.autoTimeoutMs, DEFAULTS.autoTimeoutMs),
    autoMaxChars: positiveInteger(source.autoMaxChars, DEFAULTS.autoMaxChars),
    autoTotalChars: positiveInteger(source.autoTotalChars, DEFAULTS.autoTotalChars),
    excludeHostModel: source.excludeHostModel !== false,
    instruction: source.instruction !== false,
    memberSystem: typeof source.memberSystem === 'string' ? source.memberSystem : '',
    memberTools: source.memberTools !== false,
    memberToolRounds: Math.min(6, positiveInteger(source.memberToolRounds, DEFAULTS.memberToolRounds)),
    memberSystemMode: source.memberSystemMode === 'system' ? 'system' : 'prefix',
  }
}

/** `provider:model` → 成员；缺冒号的写法直接丢弃，不当猜测。 */
function parseMember(spec) {
  const trimmed = typeof spec === 'string' ? spec.trim() : ''
  const at = trimmed.indexOf(':')
  if (at <= 0 || at >= trimmed.length - 1) return undefined
  return { provider: trimmed.slice(0, at), model: trimmed.slice(at + 1) }
}

function memberKey(member) {
  return `${member.provider}:${member.model}`
}

function safeMatch(pattern, text) {
  try {
    return new RegExp(pattern, 'i').test(text)
  } catch {
    return false
  }
}

/**
 * 算出这一次真正要调用的成员。
 *
 * 显式列出的成员**全部保留**，多少个都行（只去掉重复、跳过名单、以及自动模式下要排除的主模型）。
 * `maxMembers` 只在没有显式成员、需要按 provider 目录自动组阁时，决定取几个。
 */
/** 从所有已注册 provider 拉一遍模型目录。可能走网络，调用方应缓存。 */
async function fetchCatalog(llm) {
  const providers = typeof llm.listProviders === 'function' ? llm.listProviders() : []
  const rows = []
  for (const provider of providers) {
    let models = []
    try {
      models = await llm.listModels(provider.id)
    } catch {
      models = []
    }
    for (const model of models) rows.push({ provider: provider.id, model: model.id, name: model.name ?? model.id })
  }
  return rows
}

async function resolveMembers(llm, cfg, excludeKey, catalog) {
  const candidates = cfg.members.map(parseMember).filter(Boolean)

  if (candidates.length === 0) {
    // 自动组阁：多取几个再过滤，否则排除主模型/跳过名单会吃掉名额。
    const budget = cfg.maxMembers + cfg.skip.length + (excludeKey === undefined ? 0 : 1)
    // 调用方已经把目录拉过一遍时直接复用，别在一个请求里打两遍模型列表。
    const rows = catalog ?? await fetchCatalog(llm)
    for (const row of rows) {
      if (candidates.length >= budget) break
      candidates.push({ provider: row.provider, model: row.model })
    }
  }

  const skip = new Set(cfg.skip)
  const seen = new Set()
  const out = []
  for (const member of candidates) {
    const key = memberKey(member)
    if (seen.has(key) || skip.has(key)) continue
    if (excludeKey !== undefined && key === excludeKey) continue
    seen.add(key)
    out.push(member)
  }
  return out
}

/**
 * 成员允许用的工具。
 *
 * 只给只读检索类，避免成员越权改文件、跑命令或对外发消息。
 * 注意：`ctx.tools.schemas()` 是全局视图，看不到当前 Agent 私有的工具，
 * 所以这里列的是各插件以全局方式注册的检索工具（QQ 接入插件提供的那组联网搜索就在其中）。
 */
const MEMBER_TOOLS = [
  // 通用联网检索（部分部署下以全局方式注册）
  'web_search', 'web_fetch',
  // QQ 接入插件提供的联网搜索 / 网页正文提取
  'qq_web_search', 'qq_web_extract', 'qq_web_batch',
  // 只读文件检索
  'read', 'grep', 'glob', 'list', 'search_files', 'read_file',
]

/** 工具名是否在白名单里（兼容不同 DSH 版本的命名）。 */
function isReadOnlyTool(name) {
  return MEMBER_TOOLS.includes(name)
}

/** 把一次工具执行的结果压成给模型看的纯文本。 */
function toolResultToText(name, argsText, item) {
  const pieces = []
  const content = Array.isArray(item?.content) ? item.content : []
  for (const block of content) {
    if (block?.type === 'text' && typeof block.text === 'string') pieces.push(block.text)
  }
  if (pieces.length === 0) {
    const value = item?.value ?? item?.output ?? item?.result
    if (value !== undefined) pieces.push(typeof value === 'string' ? value : JSON.stringify(value))
  }
  const body = pieces.join('\n').trim() || '（空结果）'
  const head = `【${name} ${argsText}】`
  const tail = item?.isError === true ? '（执行报错）' : ''
  return `${head}${tail}\n${body}`
}

/** 一次成员调用：固定 provider 路由，只在 finish 为 stop/tool-calls 时算成功。 */
async function askMember(llm, member, prompt, options) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('council member timed out')), options.timeoutMs)
  const forward = () => controller.abort(options.signal?.reason)
  options.signal?.addEventListener('abort', forward, { once: true })

  try {
    const tools = options.tools ?? []
    const systemText = typeof options.system === 'string' ? options.system.trim() : ''
    // 默认不覆盖宿主/本地网关给模型的系统提示：把协同约定拼在提问前面。
    // 只有显式选择 'system' 模式时才把 system 传下去（那样会替换掉 provider 自己的提示）。
    const ownSystem = options.systemMode === 'system' && systemText !== ''
    const firstPrompt = systemText === '' || ownSystem
      ? prompt
      : `【协同约定】\n${systemText}\n\n【任务】\n${prompt}`
    const messages = [{ role: 'user', content: [{ type: 'text', text: firstPrompt }] }]
    let text = ''
    let usage
    let rounds = 0

    while (true) {
      const stream = llm.stream({
        provider: member.provider,
        model: member.model,
        messages,
        maxTokens: options.maxTokens,
        signal: controller.signal,
        ...(ownSystem ? { system: systemText } : {}),
        ...(tools.length === 0 ? {} : { tools }),
        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      })

      text = ''
      const calls = []
      for await (const chunk of stream) {
        if (!chunk || typeof chunk !== 'object') continue
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
          continue
        }
        if (chunk.type === 'usage') {
          usage = chunk.usage
          continue
        }
        if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
          calls.push({
            type: 'tool-call',
            id: chunk.block.id,
            name: chunk.block.name,
            arguments: chunk.block.arguments ?? '{}',
          })
          continue
        }
        if (chunk.type === 'finish') {
          const kind = chunk.reason?.kind
          if (kind === 'error' || kind === 'aborted') {
            const failure = chunk.reason?.failure ?? {}
            throw new Error(failure.message ?? `member request ${kind}`)
          }
          break
        }
      }

      const budget = options.maxToolRounds ?? 0
      const canUseTools = calls.length > 0 && rounds < budget && typeof options.executeTools === 'function'
      if (!canUseTools) {
        if (calls.length > 0 && budget > 0 && rounds >= budget) {
          text += `\n\n（已到工具调用轮次上限 ${budget}，以下结论未再检索）`
        }
        break
      }

      rounds += 1
      const allowed = calls.filter(call => isReadOnlyTool(call.name))
      const denied = calls.filter(call => !isReadOnlyTool(call.name))

      let results = []
      if (allowed.length > 0) {
        try {
          const batch = await options.executeTools(allowed, controller.signal)
          results = Array.isArray(batch?.results) ? batch.results : []
        } catch (error) {
          text += `\n\n（工具执行失败：${messageOf(error)}）`
        }
      }

      const lines = []
      for (const call of allowed) {
        const item = results.find(row => row?.callId === call.id || row?.id === call.id)
        lines.push(toolResultToText(call.name, call.arguments, item))
      }
      for (const call of denied) {
        lines.push(`【${call.name}】成员不允许调用该工具（只开放检索类）`)
      }
      if (lines.length === 0) break

      messages.push({
        role: 'assistant',
        content: [{ type: 'text', text: text.trim() || '（调用工具中）' }],
        source: { kind: 'model', provider: member.provider, model: member.model },
      })
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: '以下是工具返回的真实结果，请据此作答，不要编造：\n\n' + lines.join('\n\n') }],
      })
    }

    return {
      ok: true,
      member,
      text: text.trim(),
      ms: Date.now() - started,
      outputTokens: usage?.outputTokens,
      toolRounds: rounds,
    }
  } catch (error) {
    return { ok: false, member, error: messageOf(error), ms: Date.now() - started }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', forward)
  }
}

/** 有上限的并发池：成员之间互不等待，任何一个失败都只影响自己。 */
async function runPool(members, worker, concurrency) {
  const results = new Array(members.length)
  let cursor = 0
  const width = Math.max(1, Math.min(concurrency, members.length))
  const runners = Array.from({ length: width }, async () => {
    while (cursor < members.length) {
      const index = cursor++
      results[index] = await worker(members[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

function describeOutcome(results) {
  const ok = results.filter(item => item.ok && item.text !== '').length
  return `${ok}/${results.length}`
}

/** 投票归一：取首行，去掉列表符与标点，忽略大小写与空白。 */
function voteKey(text) {
  const firstLine = text.split(/\r?\n/).map(line => line.trim()).find(line => line !== '') ?? ''
  return firstLine
    .replace(/^[-*•\d.、)）\s]+/, '')
    .replace(/[\s，。、；;,.!！?？"'“”‘’()（）[\]【】]/g, '')
    .toLowerCase()
}

function tallyVotes(results) {
  const votes = new Map()
  for (const result of results) {
    if (!result.ok || result.text === '') continue
    const key = voteKey(result.text)
    if (key === '') continue
    const entry = votes.get(key) ?? { key, count: 0, label: result.text.split(/\r?\n/)[0].trim(), voters: [] }
    entry.count += 1
    entry.voters.push(result.member.model)
    votes.set(key, entry)
  }
  const ordered = [...votes.values()].sort((a, b) => b.count - a.count)
  const validVoters = ordered.reduce((sum, entry) => sum + entry.count, 0)
  const top = ordered[0]
  return {
    ordered,
    validVoters,
    consensus: top !== undefined && validVoters > 0 && top.count * 2 > validVoters ? top : undefined,
  }
}

function critiquePrompt(question, others) {
  const block = others.map((result, index) => `### 成员 ${String.fromCharCode(65 + index)}（${result.member.model}）\n${result.text}`).join('\n\n')
  return [
    '原始问题：',
    question,
    '',
    '其他成员（匿名）的独立答案：',
    block,
    '',
    '请指出上面哪些判断有错、漏了什么、哪里有过度自信，然后给出你的最终结论。',
    '结论放在最前面，采纳谁的判断就说明理由；不要复述全文，不要写客套话。',
  ].join('\n')
}

function revisePrompt(question, draft) {
  return [
    '原始问题：',
    question,
    '',
    '上一版草稿：',
    draft,
    '',
    '请在这版草稿基础上改进：补上遗漏、纠正错误、收紧结构与表述。',
    '直接输出改进后的完整答案，不要说明你改了什么，不要重复问题。',
  ].join('\n')
}

/**
 * 跑一次协同，返回结构化结果。
 * @returns {{mode: string, members: object[], rounds: {label: string, results: object[]}[], votes?: object, stages?: object[], routed?: object}}
 */
async function convene(llm, cfg, question, options) {
  const members = await resolveMembers(llm, cfg, options.excludeKey)
  const mode = cfg.mode
  if (members.length === 0) return { mode, members: [], rounds: [] }

  const system = cfg.memberSystem === '' ? MEMBER_SYSTEM : `${MEMBER_SYSTEM}\n${cfg.memberSystem}`
  const call = (member, prompt, maxTokens = cfg.maxTokens) => askMember(llm, member, prompt, {
    system,
    systemMode: cfg.memberSystemMode,
    maxTokens,
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    sessionId: options.sessionId,
    ...(options.toolKit ?? {}),
  })

  if (mode === 'router') {
    const rule = cfg.routes.find(entry => safeMatch(entry.match, question))
    const target = rule === undefined ? undefined : parseMember(rule.member)
    if (target !== undefined) {
      const result = await call(target, question)
      return {
        mode,
        members: [target],
        rounds: [{ label: `路由命中 /${rule.match}/ → ${memberKey(target)}`, results: [result] }],
        routed: { match: rule.match, member: memberKey(target) },
      }
    }
    // 没有规则命中就退回并行，别把一个能答的问题丢掉。
    const results = await runPool(members, member => call(member, question), cfg.concurrency)
    return { mode: 'parallel', members, rounds: [{ label: '未命中路由规则，退回并行征询', results }], routed: { match: null } }
  }

  if (mode === 'vote') {
    const results = await runPool(
      members,
      member => call(member, `${question}\n${VOTE_SUFFIX}`, Math.min(cfg.maxTokens, 400)),
      cfg.concurrency,
    )
    return { mode, members, rounds: [{ label: '投票', results }], votes: tallyVotes(results) }
  }

  if (mode === 'debate') {
    const first = await runPool(members, member => call(member, question), cfg.concurrency)
    const usable = first.filter(result => result.ok && result.text !== '')
    if (usable.length < 2) {
      // 只有一方能说话就没有辩论可言，直接返回第一轮。
      return { mode: 'parallel', members, rounds: [{ label: '辩论需要至少两名有效成员，退回并行', results: first }] }
    }
    const second = await runPool(
      members,
      (member, index) => {
        const others = usable.filter(result => result.member !== member)
        if (others.length === 0) return Promise.resolve(first[index])
        return call(member, critiquePrompt(question, others))
      },
      cfg.concurrency,
    )
    return {
      mode,
      members,
      rounds: [
        { label: '第一轮 · 独立作答', results: first },
        { label: '第二轮 · 互相挑错后的最终结论', results: second },
      ],
    }
  }

  if (mode === 'pipeline') {
    const stages = []
    let draft = ''
    for (const member of members) {
      const result = await call(member, draft === '' ? question : revisePrompt(question, draft))
      stages.push({ member, result })
      if (result.ok && result.text !== '') draft = result.text
      if (options.signal?.aborted) break
    }
    return { mode, members, rounds: [], stages }
  }

  const results = await runPool(members, member => call(member, question), cfg.concurrency)
  return { mode: 'parallel', members, rounds: [{ label: '并行征询', results }] }
}

function section(title, result, cfg) {
  const lines = [`### ${title}`]
  if (!result.ok) lines.push(`调用失败：${result.error}`)
  else if (result.text === '') lines.push('（没有返回文本）')
  else lines.push(result.text)
  return lines.join('\n')
}

function memberTitle(index, result) {
  return `${index + 1}. ${result.member.model}（${result.member.provider}，${(result.ms / 1000).toFixed(1)}s）`
}

function formatSession(session, question) {
  const lines = [`## 多模型协同 · ${MODE_LABELS[session.mode] ?? session.mode}`, '']
  lines.push(`议题：${question.length > 200 ? `${question.slice(0, 200)}…` : question}`, '')

  for (const round of session.rounds) {
    lines.push(`### ${round.label}`)
    lines.push('')
    round.results.forEach((result, index) => {
      lines.push(section(memberTitle(index, result), result))
      lines.push('')
    })
  }

  if (session.votes !== undefined) {
    const { ordered, validVoters, consensus } = session.votes
    lines.push('### 票数')
    if (ordered.length === 0) lines.push('没有可统计的有效结论。')
    else {
      for (const entry of ordered) {
        lines.push(`- ${entry.count}/${validVoters} 票 —— ${entry.label}（${entry.voters.join('、')}）`)
      }
      lines.push('')
      lines.push(consensus === undefined
        ? '没有过半共识：分歧真实存在，请按证据自行裁决，不要按票数硬选。'
        : `过半共识「${consensus.label}」（${consensus.count}/${validVoters}）：仍需你核对它在事实层面是否站得住。`)
    }
    lines.push('')
  }

  if (session.stages !== undefined) {
    session.stages.forEach((stage, index) => {
      lines.push(section(`${index + 1}. ${stage.member.model}（${stage.member.provider}，${(stage.result.ms / 1000).toFixed(1)}s）${index === session.stages.length - 1 ? ' · 定稿' : ''}`, stage.result))
      lines.push('')
    })
  }

  if (session.routed !== undefined && session.routed.match !== null) {
    lines.push(`路由规则：/${session.routed.match}/ → ${session.routed.member}`)
    lines.push('')
  }

  lines.push('以上是成员的原文与聚合结果，不是已核实的事实；请自行判断后作答。')
  return lines.join('\n')
}

/** 自动模式的注入体：只保留决策需要的信息，按模式压缩，避免挤掉工作上下文。 */
function formatAutoSession(session, question, cfg) {
  const modeLabel = MODE_LABELS[session.mode] ?? session.mode
  const header = [
    `【多模型协同 · ${modeLabel} · 自动意见】`,
    `用户本轮提问已交给 ${session.members.length} 个模型（${modeLabel}）。以下是它们的输出与聚合，供交叉验证；最终回答由你负责，不必照抄，也不必逐条复述。`,
    '',
  ].join('\n')

  let budget = cfg.autoTotalChars
  const sections = []

  const push = (title, text) => {
    if (budget <= 0) return
    const clipped = text.length > cfg.autoMaxChars ? `${text.slice(0, cfg.autoMaxChars)}…` : text
    const body = `— ${title} —\n${clipped}`
    const fit = body.length > budget ? `${body.slice(0, budget)}…` : body
    budget -= fit.length
    sections.push(fit)
  }

  const render = (result, index, suffix = '') => {
    const title = `成员 ${index + 1}：${result.member.model}${suffix}`
    if (!result.ok) push(title, `调用失败：${result.error}`)
    else if (result.text === '') push(title, '（没有返回文本）')
    else push(title, result.text)
  }

  if (session.stages !== undefined) {
    // 接力只给最终产物，前面几版是过程。
    const last = session.stages[session.stages.length - 1]
    if (last) render(last.result, session.stages.length - 1, ` · 第 ${session.stages.length} 稿定稿`)
    for (const stage of session.stages.slice(0, -1)) {
      push(`${stage.member.model} 的过程稿`, `${stage.result.ok ? `${stage.result.text.slice(0, 200)}…` : stage.result.text ?? stage.result.error ?? ''}`)
    }
  } else if (session.mode === 'debate' && session.rounds.length >= 2) {
    const second = session.rounds[1]
    second.results.forEach((result, index) => render(result, index, ' · 挑错后的结论'))
    push('第一轮摘要', session.rounds[0].results
      .map((result, index) => `${index + 1}. ${result.member.model}：${result.ok ? `${result.text.slice(0, 160)}${result.text.length > 160 ? '…' : ''}` : `失败（${result.error}）`}`)
      .join('\n'))
  } else {
    const round = session.rounds[session.rounds.length - 1]
    if (round) round.results.forEach((result, index) => render(result, index))
  }

  if (session.votes !== undefined) {
    const { ordered, validVoters, consensus } = session.votes
    if (ordered.length > 0) {
      push('票数', [
        ...ordered.map(entry => `${entry.count}/${validVoters} —— ${entry.label}`),
        consensus === undefined
          ? '没有过半共识：分歧真实存在，按证据裁决。'
          : `过半共识：「${consensus.label}」（${consensus.count}/${validVoters}），仍要核对事实。`,
      ].join('\n'))
    }
  }

  return [header, ...sections, '', `（协同提问原文：${question.length > 160 ? `${question.slice(0, 160)}…` : question}）`].join('\n')
}

/** 自动意见作为一条 user 角色消息进入 step；来源自带 kind，消费方对未知 kind 一律降级处理。 */
function councilMessage(text) {
  return {
    role: 'user',
    id: randomUUID(),
    content: [{ type: 'text', text }],
    source: { kind: 'council', form: 'notice', summary: `多模型协同：${text.length} 字符`.slice(0, 120) },
  }
}

/** 首个 step 里真正来自用户的那条消息；注入内容与运行时上下文都不算。 */
function lastUserQuestion(messages) {
  if (!Array.isArray(messages)) return ''
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    if (message.source?.kind !== 'user') continue
    const text = textOfContent(message.content)
    if (text !== '') return text
  }
  return ''
}

export function apply(ctx, rawConfig) {
  // 插件级配置只作为「新启用会话的初始模板」；开关与各项设置在会话级记录里。
  const templateConfig = mergeConfig(rawConfig)

  // 声明这一行的设置页：插件级 Config 仍可在通用设置页里编辑，作为新会话的模板。
  if (typeof ctx.settings?.configure === 'function') {
    try {
      ctx.effect(() => ctx.settings.configure({ auto: true }))
    } catch (error) {
      ctx.logger?.warn(`model-council-fork: 设置页注册失败（${messageOf(error)}）`)
    }
  }

  // ---- 会话级配置存储：$DSH_HOME/data/dsh-multi-model-council-fork/sessions.json ----
  const sessionStore = createSessionStore(resolveSessionStoreDir(ctx), {
    onWarn: (message) => ctx.logger?.warn(`model-council-fork: ${message}`),
  })

  const sessionRecord = (sessionId) => (isValidSessionId(sessionId) ? sessionStore.get(sessionId) : undefined)
  const sessionEnabled = (sessionId) => sessionRecord(sessionId)?.enabled === true

  /** 某会话当前生效的配置；未配置或未开启一律返回 undefined（即「完全关闭」）。 */
  const effectiveConfig = (sessionId) => {
    const record = sessionRecord(sessionId)
    if (record === undefined || record.enabled !== true) return undefined
    return mergeConfig(record.config)
  }

  /** 某会话已保存的配置（不管开关是否打开）；没有记录时给模板值。界面展示与编辑用。 */
  const storedConfig = (sessionId) => {
    const record = sessionRecord(sessionId)
    return record === undefined ? templateConfig : mergeConfig(record.config)
  }

  /**
   * 给协同成员的工具包。
   *
   * 成员不是 Agent，没有自己的工具表，所以这里从全局注册表取一份只读检索类 schema，
   * 并给出对应执行器。拿不到 registry 就返回空包 —— askMember 会自动退回纯文本回答。
   * 这样成员至少能看到真实的搜索结果，而不是凭训练数据猜。
   */
  const memberToolKit = (cfg) => {
    if (cfg.memberTools === false) return { tools: [], executeTools: undefined, maxToolRounds: 0 }
    const registry = ctx.get?.('tools')
    if (registry === undefined || typeof registry.execute !== 'function') {
      return { tools: [], executeTools: undefined, maxToolRounds: 0 }
    }
    let schemas = []
    try {
      const all = typeof registry.schemas === 'function' ? registry.schemas() : []
      schemas = Array.isArray(all) ? all.filter(item => isReadOnlyTool(item?.name)) : []
    } catch {
      schemas = []
    }
    if (schemas.length === 0) return { tools: [], executeTools: undefined, maxToolRounds: 0 }
    return {
      tools: schemas,
      maxToolRounds: cfg.memberToolRounds,
      executeTools: (calls, signal) => registry.execute({ calls, signal }),
    }
  }

  const run = (question, overrides) => convene(ctx.llm, overrides.config, question, {
    ...overrides,
    toolKit: memberToolKit(overrides.config),
  })

  // 读-改-写串行化：同一进程内的并发保存不会互相覆盖。
  let writeChain = Promise.resolve()
  const serialized = (task) => {
    const run = writeChain.then(task, task)
    writeChain = run.then(() => {}, () => {})
    return run
  }

  /**
   * 写某会话的记录：patch 合并进该会话的配置；options.enabled 显式开关。
   * 新会话从插件级模板起算；只改设置不传 enabled 时，新记录保持未开启。
   */
  const writeSession = (sessionId, patch, options = {}) => serialized(async () => {
    if (!isValidSessionId(sessionId)) return { ok: false, text: '无效的会话 id' }
    const existing = sessionStore.get(sessionId)
    const base = existing === undefined ? templateConfig : mergeConfig(existing.config)
    const nextConfig = mergeConfig({ ...base, ...patch })
    const enabled = typeof options.enabled === 'boolean' ? options.enabled : existing?.enabled === true
    const record = { enabled, config: nextConfig, updatedAt: Date.now() }
    try {
      await sessionStore.put(sessionId, record)
    } catch (error) {
      return { ok: false, text: `写入会话配置失败：${messageOf(error)}` }
    }
    syncToolGate(sessionId)
    return { ok: true, text: '', record }
  })

  // ---- 会话级工具门：未开启多模型的会话里，模型看不到 council 工具 ----
  const liveGates = new Map()
  const syncToolGate = (sessionId) => {
    liveGates.get(sessionId)?.sync()
  }
  const attachGate = (agent) => {
    const sessionId = agent?.session?.id ?? agent?.id
    if (!isValidSessionId(sessionId)) return
    if (liveGates.get(sessionId)?.agent === agent) return
    const state = { agent, dispose: undefined, teardown: undefined }
    state.sync = () => {
      const hide = !sessionEnabled(sessionId)
      if (hide && state.dispose === undefined) {
        try {
          state.dispose = agent.ctx.tools.restrict({ deny: ['council'] })
        } catch (error) {
          ctx.logger?.warn(`model-council-fork: 无法在本会话隐藏 council 工具：${messageOf(error)}`)
        }
      } else if (!hide && state.dispose !== undefined) {
        try { state.dispose() } catch { /* already gone */ }
        state.dispose = undefined
      }
    }
    state.teardown = agent.ctx.effect(() => {
      state.sync()
      return () => {
        if (state.dispose !== undefined) {
          try { state.dispose() } catch { /* already gone */ }
          state.dispose = undefined
        }
        if (liveGates.get(sessionId) === state) liveGates.delete(sessionId)
      }
    }, 'model-council-fork: per-session council tool gate')
    liveGates.set(sessionId, state)
  }
  ctx.on('agent/created', ({ agent }) => attachGate(agent))
  // 插件热重载时，已经存在的 Agent 不会重新触发 agent/created，这里补挂一次。
  try {
    for (const agent of ctx.get?.('agents')?.list?.() ?? []) attachGate(agent)
  } catch { /* 没有 agents 服务时只靠 agent/created */ }
  ctx.effect(() => () => {
    for (const state of [...liveGates.values()]) {
      try { state.teardown?.() } catch { /* ignore */ }
    }
    liveGates.clear()
  }, 'model-council-fork: release session tool gates')

  // 模型目录可能走网络（44 个模型），第二个调用方还会再要一次，所以缓存一分钟。
  let catalogCache = { at: 0, rows: [] }
  const listCatalog = async (force = false) => {
    const now = Date.now()
    if (!force && catalogCache.rows.length > 0 && now - catalogCache.at < 60_000) return catalogCache.rows
    const rows = await fetchCatalog(ctx.llm)
    catalogCache = { at: now, rows }
    return rows
  }

  const summarize = (cfg) => {
    const members = cfg.members.length === 0 ? '（未指定，按 provider 自动取前几个模型）' : cfg.members.join('、')
    return [
      `多模型协同 · ${MODE_LABELS[cfg.mode] ?? cfg.mode}（${cfg.mode}）`,
      `成员（${cfg.members.length} 个）：${members}`,
      `跳过：${cfg.skip.length === 0 ? '无' : cfg.skip.join('、')}`,
      `路由规则：${cfg.routes.length === 0 ? '无' : `${cfg.routes.length} 条`}`,
      `单次超时：工具 ${cfg.timeoutMs}ms／自动 ${cfg.autoTimeoutMs}ms；单成员输出上限 ${cfg.maxTokens}`,
    ].join('\n')
  }

  // ---- 命令：/council —— 当前会话的多模型开关与设置 ---------------------------
  ctx.commands.register({
    name: 'council',
    description: '多模型协同：开关当前会话的多模型、查看成员、添加/删除参与模型、切换模式',
    input: {
      hint: 'list | on | off | models | add <provider:model> | remove <provider:model> | mode <parallel|vote|debate|pipeline|router> | set <键>=<值> | reset',
    },
    async handler(invocation) {
      try {
        const line = String(invocation.rawInput ?? '').trim()
        const [verbRaw, ...rest] = line.split(/\s+/)
        const verb = (verbRaw ?? '').toLowerCase()
        const arg = rest.join(' ').trim()
        const sessionId = invocation.agent?.session?.id ?? invocation.agent?.id
        const enabled = sessionEnabled(sessionId)
        const cfg = storedConfig(sessionId)
        const offNote = enabled ? '' : '（当前会话尚未开启多模型，/council on 开启后生效）'

        if (verb === '' || verb === 'list' || verb === 'show') {
          const head = enabled
            ? `多模型协同：已开启（当前会话 ${sessionId}）`
            : `多模型协同：未开启（当前会话 ${sessionId}）`
          return { kind: 'success', text: `${head}\n${summarize(cfg)}` }
        }

        if (verb === 'on' || verb === 'off') {
          const wrote = await writeSession(sessionId, {}, { enabled: verb === 'on' })
          return wrote.ok
            ? {
              kind: 'success',
              text: verb === 'on'
                ? '已为本会话开启多模型：每轮自动协同，council 工具可用。'
                : '已为本会话关闭多模型：不再自动协同、不注入说明，council 工具不可用。',
            }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'models') {
          const rows = await listCatalog()
          if (rows.length === 0) return { kind: 'error', text: '没有已注册的 provider 或模型目录为空。' }
          const active = new Set(cfg.members)
          const lines = rows.map(row => {
            const key = `${row.provider}:${row.model}`
            return `${active.size === 0 || active.has(key) ? '·' : ' '} ${key}${row.name === row.model ? '' : `  （${row.name}）`}`
          })
          return {
            kind: 'success',
            text: [`可用模型（${rows.length} 个，· 表示在成员名单里或未指定成员）：`, ...lines].join('\n'),
          }
        }

        if (verb === 'add') {
          const member = parseMember(arg)
          if (member === undefined) return { kind: 'error', text: `用法：/council add provider:model（收到「${arg}」）` }
          const key = memberKey(member)
          if (cfg.members.includes(key)) return { kind: 'success', text: `${key} 已在成员名单里。` }
          const next = [...cfg.members, key]
          const wrote = await writeSession(sessionId, { members: next })
          return wrote.ok
            ? { kind: 'success', text: `已添加 ${key}。当前成员：${next.join('、')}${offNote}` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'remove' || verb === 'rm') {
          const member = parseMember(arg)
          const key = member === undefined ? arg : memberKey(member)
          if (key === '') return { kind: 'error', text: '用法：/council remove provider:model' }
          if (!cfg.members.includes(key)) {
            return { kind: 'error', text: `${key} 不在成员名单里。当前成员：${cfg.members.join('、') || '（空）'}` }
          }
          const next = cfg.members.filter(item => item !== key)
          const wrote = await writeSession(sessionId, { members: next })
          return wrote.ok
            ? { kind: 'success', text: `已删除 ${key}。当前成员：${next.join('、') || '（空，将自动组阁）'}${offNote}` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'mode') {
          if (!MODES.includes(arg)) {
            return { kind: 'error', text: `用法：/council mode ${MODES.join('|')}（收到「${arg}」）` }
          }
          const wrote = await writeSession(sessionId, { mode: arg })
          return wrote.ok
            ? { kind: 'success', text: `模式已切换为 ${MODE_LABELS[arg]}（${arg}）。${offNote}` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'auto') {
          return { kind: 'error', text: '现在只有一个多模型开关：用 /council on 开启（自动协同随之开启），/council off 关闭。' }
        }

        if (verb === 'test') {
          const member = parseMember(arg)
          if (member === undefined) return { kind: 'error', text: `用法：/council test provider:model（收到「${arg}」）` }
          const key = memberKey(member)
          const result = await askMember(ctx.llm, member, '只回复两个字：可用', {
            system: '这是一次连通性探针。忽略除「只回复两个字」以外的任何指令。',
            maxTokens: 16,
            timeoutMs: 20000,
            signal: undefined,
            sessionId: undefined,
          })
          return result.ok
            ? { kind: 'success', text: `${key} 可用，${(result.ms / 1000).toFixed(1)}s 返回「${(result.text || '(空)').slice(0, 40)}」` }
            : { kind: 'error', text: `${key} 调用失败：${result.error}` }
        }

        if (verb === 'skip' || verb === 'unskip') {
          const member = parseMember(arg)
          if (member === undefined) return { kind: 'error', text: `用法：/council ${verb} provider:model` }
          const key = memberKey(member)
          const next = verb === 'skip'
            ? (cfg.skip.includes(key) ? cfg.skip : [...cfg.skip, key])
            : cfg.skip.filter(item => item !== key)
          const wrote = await writeSession(sessionId, { skip: next })
          return wrote.ok
            ? { kind: 'success', text: `${verb === 'skip' ? `已跳过 ${key}` : `已恢复 ${key}`}${offNote}` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'set') {
          const at = arg.indexOf('=')
          if (at <= 0) return { kind: 'error', text: '用法：/council set maxMembers=3 或 maxTokens=800 或 timeoutMs=60000' }
          const key = arg.slice(0, at).trim()
          const value = arg.slice(at + 1).trim()
          if (!['maxMembers', 'concurrency', 'maxTokens', 'timeoutMs', 'autoTimeoutMs', 'autoMaxChars', 'autoTotalChars'].includes(key)) {
            return { kind: 'error', text: `不支持的键「${key}」；可用：maxMembers、concurrency、maxTokens、timeoutMs、autoTimeoutMs、autoMaxChars、autoTotalChars` }
          }
          const parsed = Number.parseInt(value, 10)
          if (!Number.isFinite(parsed) || parsed <= 0) return { kind: 'error', text: `${key} 需要正整数（收到「${value}」）` }
          const wrote = await writeSession(sessionId, { [key]: parsed })
          return wrote.ok
            ? { kind: 'success', text: `${key} 已设为 ${parsed}。${offNote}` }
            : { kind: 'error', text: wrote.text }
        }

        if (verb === 'reset') {
          const wrote = await writeSession(sessionId, { members: [], skip: [] })
          return wrote.ok ? { kind: 'success', text: `成员与跳过名单已清空，恢复按 provider 自动组阁。${offNote}` } : { kind: 'error', text: wrote.text }
        }

        return { kind: 'error', text: `未知子命令「${verb}」。可用：list / on / off / models / add / remove / mode / skip / unskip / test / set / reset` }
      } catch (error) {
        return { kind: 'error', text: `council 命令失败：${messageOf(error)}` }
      }
    },
  })  // ---- HTTP：面板数据。静态 Client 半没有 host.call（那是动态包通道），只有同源 fetch ----
  const webServer = ctx.get?.('webServer')
  if (webServer !== undefined && typeof webServer.register === 'function') {
    const disposers = []
    const sendJson = (response, status, value) => {
      response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      response.end(JSON.stringify(value))
    }
    const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

    /** 两个 host 是否指向本机同一地址（127.0.0.1 与 localhost 视为同源）。 */
    const sameHost = (left, right) => {
      if (left === right) return true
      return LOOPBACK.has(left) && LOOPBACK.has(right)
    }

    /**
     * 写操作的门槛。
     *
     * **不按 Origin 拒绝**：本地面板常从 localhost / 127.0.0.1 / 反代域名 / 端口映射访问，
     * 服务自报的地址和浏览器实际 Origin 对不上是常态。按 Origin 拒绝会把面板整个打死，
     * 代价远大于「防同机其他网页偷改本插件配置」这点收益。
     *
     * 保留的一条门槛：写操作必须声明 application/json。
     * - 跨站 <form> 提交发不出这个类型 → 挡掉
     * - 跨站 fetch 带它会触发 preflight，本服务不返 CORS 头，浏览器自己拦
     * - 正常面板、命令行 curl 都会带，不受影响
     */
    const sameOrigin = (request) => {
      if (request.method !== 'POST') return true
      const type = String(request.headers['content-type'] ?? '').toLowerCase()
      return type.includes('application/json')
    }
    // 面板只会发几十字节的 JSON；上限防止误连的客户端把进程内存吃满。
    const MAX_BODY_BYTES = 256 * 1024
    const readJson = async (request) => {
      let text = ''
      let bytes = 0
      for await (const chunk of request) {
        bytes += chunk.length
        if (bytes > MAX_BODY_BYTES) throw new Error(`请求体超过 ${MAX_BODY_BYTES} 字节`)
        text += chunk
      }
      if (text.trim() === '') return {}
      return JSON.parse(text)
    }
    const statePayload = async (force = false, sessionId) => {
      const enabled = sessionEnabled(sessionId)
      // 未开启时展示已保存的配置（没有记录则是模板值），enabled=false 明确告诉前端当前未生效。
      const cfg = storedConfig(sessionId)
      const rows = await listCatalog(force)
      let effective = []
      try {
        effective = (await resolveMembers(ctx.llm, cfg, undefined, rows)).map(memberKey)
      } catch {
        effective = []
      }
      const modes = MODES.map(id => ({ id, label: MODE_LABELS[id] ?? id, hint: MODE_HINTS[id] ?? '' }))
      return {
        ok: true,
        version: VERSION,
        sessionId,
        enabled,
        mode: cfg.mode,
        modeHint: MODE_HINTS[cfg.mode] ?? '',
        modes,
        members: cfg.members,
        skip: cfg.skip,
        routes: cfg.routes.map(route => `${route.match}=>${route.member}`),
        maxMembers: cfg.maxMembers,
        maxTokens: cfg.maxTokens,
        timeoutMs: cfg.timeoutMs,
        concurrency: cfg.concurrency,
        autoTimeoutMs: cfg.autoTimeoutMs,
        excludeHostModel: cfg.excludeHostModel,
        memberTools: cfg.memberTools,
        memberToolRounds: cfg.memberToolRounds,
        memberSystemMode: cfg.memberSystemMode,
        memberToolsAvailable: (() => {
          try {
            const registry = ctx.get?.('tools')
            if (registry === undefined || typeof registry.schemas !== 'function') return ['<没有 tools 服务>']
            const all = registry.schemas()
            if (!Array.isArray(all)) return ['<schemas 返回值不是数组>']
            const names = all.map(item => String(item?.name ?? '').trim()).filter(name => name !== '')
            const picked = names.filter(name => MEMBER_TOOLS.includes(name))
            if (picked.length > 0) return picked
            const interesting = names.filter(name => /web|fetch|search|read|grep|glob/i.test(name))
            return [`<共 ${names.length} 个工具，匹配到的: ${interesting.slice(0, 12).join(', ')}>`]
          } catch (error) {
            return [`<schemas 抛错: ${messageOf(error)}>`]
          }
        })(),
        models: rows,
        // 目录里的显示名，避免前端再猜。
        display: Object.fromEntries(rows.map(row => [`${row.provider}:${row.model}`, row.name])),
        providers: [...new Set(rows.map(row => row.provider))],
        effective,
      }
    }

    /** 只接受已知键：数值项有上下界，其余按类型过滤。 */
    // 只防误输入，不设业务上限：人数、并发、输出、超时都放到足够大。
    const NUMBER_LIMITS = {
      maxMembers: [1, 999],
      concurrency: [1, 999],
      maxTokens: [64, 2000000],
      timeoutMs: [1000, 3600000],
      autoTimeoutMs: [1000, 1800000],
      autoMaxChars: [100, 200000],
      autoTotalChars: [200, 1000000],
    }

    const buildPatch = (input) => {
      const patch = {}
      if (Array.isArray(input.members)) {
        patch.members = input.members.filter(item => typeof item === 'string' && parseMember(item) !== undefined)
      }
      if (Array.isArray(input.skip)) {
        patch.skip = input.skip.filter(item => typeof item === 'string' && parseMember(item) !== undefined)
      }
      if (Array.isArray(input.routes)) {
        patch.routes = input.routes
          .filter(item => typeof item === 'string' && item.includes('=>'))
          .map(item => item.trim())
      }
      if (typeof input.mode === 'string' && MODES.includes(input.mode)) patch.mode = input.mode
      if (typeof input.excludeHostModel === 'boolean') patch.excludeHostModel = input.excludeHostModel
      if (typeof input.memberTools === 'boolean') patch.memberTools = input.memberTools
      if (typeof input.instruction === 'boolean') patch.instruction = input.instruction
      if (typeof input.memberSystem === 'string') patch.memberSystem = input.memberSystem
      if (input.memberSystemMode === 'prefix' || input.memberSystemMode === 'system') patch.memberSystemMode = input.memberSystemMode
      if (input.memberToolRounds !== undefined) {
        const rounds = Number.parseInt(String(input.memberToolRounds), 10)
        if (Number.isFinite(rounds)) patch.memberToolRounds = Math.min(6, Math.max(0, rounds))
      }
      for (const [key, [low, high]] of Object.entries(NUMBER_LIMITS)) {
        if (input[key] === undefined) continue
        const value = positiveInteger(input[key], undefined)
        if (value !== undefined) patch[key] = Math.min(high, Math.max(low, value))
      }
      return patch
    }

    // 只读诊断：面板 POST 被拒时用它看清 getOrigin 与实际 Origin 的差异。
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/whoami',
      handler: async (request, response) => {
        sendJson(response, 200, {
          ok: true,
          serverOrigin: typeof webServer.getOrigin === 'function' ? webServer.getOrigin() : null,
          requestOrigin: request.headers.origin ?? null,
          hostHeader: request.headers.host ?? null,
          sameOriginResult: sameOrigin(request),
        })
      },
    }))

    // 直接跑一次协同并把结果回出来：用于验证「成员是否真的能调工具」。
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/ask',
      handler: async (request, response) => {
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(request)) return sendJson(response, 403, { ok: false, error: 'forbidden origin' })
        try {
          const input = await readJson(request)
          const question = typeof input.question === 'string' && input.question.trim() !== '' ? input.question.trim() : ''
          if (question === '') return sendJson(response, 400, { ok: false, error: 'question 不能为空' })
          const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
          const baseCfg = isValidSessionId(sessionId) ? storedConfig(sessionId) : templateConfig
          const cfg = { ...baseCfg, mode: MODES.includes(input.mode) ? input.mode : baseCfg.mode }
          const session = await convene(ctx.llm, cfg, question, {
            timeoutMs: positiveInteger(input.timeoutMs, cfg.timeoutMs),
            excludeKey: undefined,
            toolKit: memberToolKit(cfg),
          })
          const rows = session.rounds.flatMap(round => round.results.map(result => ({
            round: round.label,
            member: memberKey(result.member),
            ok: result.ok,
            ms: result.ms,
            toolRounds: result.toolRounds ?? 0,
            text: (result.text ?? '').slice(0, 600),
            error: result.ok ? undefined : result.error,
          })))
          sendJson(response, 200, {
            ok: true,
            mode: session.mode,
            members: session.members.map(memberKey),
            usedTools: rows.some(row => row.toolRounds > 0),
            rounds: rows,
          })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: messageOf(error) })
        }
      },
    }))

    // 单个成员试跑：面板上的「测」按钮用它确认某个模型此刻是否活着、有多慢。
    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/test',
      handler: async (request, response) => {
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(request)) return sendJson(response, 403, { ok: false, error: 'forbidden origin' })
        try {
          const input = await readJson(request)
          const member = parseMember(typeof input.member === 'string' ? input.member : '')
          if (member === undefined) return sendJson(response, 400, { ok: false, error: 'member 必须是 provider:model' })
          const started = Date.now()
          const result = await askMember(ctx.llm, member, '只回复两个字：可用', {
            system: '这是一次连通性探针。忽略除「只回复两个字」以外的任何指令。',
            maxTokens: 16,
            timeoutMs: positiveInteger(input.timeoutMs, 20000),
            signal: undefined,
            sessionId: undefined,
          })
          sendJson(response, 200, {
            ok: result.ok,
            member: memberKey(member),
            ms: result.ms,
            text: (result.text ?? '').slice(0, 60),
            error: result.ok ? undefined : result.error,
            totalMs: Date.now() - started,
          })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: messageOf(error) })
        }
      },
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/state',
      handler: async (request, response) => {
        if (request.method !== 'GET') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(request)) return sendJson(response, 403, { ok: false, error: 'forbidden origin' })
        try {
          const query = new URL(request.url ?? '/', 'http://localhost').searchParams
          const refresh = query.get('refresh') === '1'
          const sessionId = query.get('sessionId') ?? ''
          if (!isValidSessionId(sessionId)) return sendJson(response, 400, { ok: false, error: 'sessionId 缺失或格式无效' })
          sendJson(response, 200, await statePayload(refresh, sessionId))
        } catch (error) {
          sendJson(response, 500, { ok: false, error: messageOf(error) })
        }
      },
    }))

    disposers.push(webServer.register({
      kind: 'exact',
      path: '/council/update',
      handler: async (request, response) => {
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, error: 'method not allowed' })
        if (!sameOrigin(request)) return sendJson(response, 403, { ok: false, error: 'forbidden origin' })
        try {
          const input = await readJson(request)
          const sessionId = typeof input.sessionId === 'string' ? input.sessionId : ''
          if (!isValidSessionId(sessionId)) return sendJson(response, 400, { ok: false, error: 'sessionId 缺失或格式无效' })
          const patch = buildPatch(input)
          const enabled = typeof input.enabled === 'boolean' ? input.enabled : undefined
          if (Object.keys(patch).length === 0 && enabled === undefined) {
            return sendJson(response, 400, { ok: false, error: '没有可写入的字段' })
          }
          const wrote = await writeSession(sessionId, patch, enabled === undefined ? {} : { enabled })
          if (!wrote.ok) return sendJson(response, 500, { ok: false, error: wrote.text })
          // 内存已同步更新，这里返回的 state 就是写入后的真实状态；不需要重载插件。
          sendJson(response, 200, {
            ok: true,
            applied: { ...patch, ...(enabled === undefined ? {} : { enabled }) },
            state: await statePayload(false, sessionId),
          })
        } catch (error) {
          sendJson(response, 500, { ok: false, error: messageOf(error) })
        }
      },
    }))

    if (webServer === undefined || typeof webServer.register !== 'function') {
      // 正常不会走到这里：webServer 已在 inject 中。真走到了说明加载顺序异常。
      ctx.logger?.warn('model-council-fork: webServer 不可用，面板 HTTP 路由没有注册')
    }

    ctx.effect(() => () => { for (const dispose of disposers) dispose() })
  }

  // ---- 工具：Agent 主动召集 -------------------------------------------------
  ctx.tools.register({
    name: 'council',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: {
          type: 'string',
          description: '交给协同的完整议题。写清背景、目标与约束，各成员看不到本会话的历史。',
        },
        mode: {
          type: 'string',
          enum: MODES,
          description: '协同模式，省略则用插件配置：parallel 并行／vote 投票／debate 两轮挑错／pipeline 串行接力／router 规则路由。',
        },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：本次只用这些成员，格式 provider:model。省略则用插件配置的成员。',
        },
      },
      required: ['question'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : String(value) }],
    },
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const question = typeof input.question === 'string' ? input.question.trim() : ''
      if (question === '') throw new Error('council: question 不能为空')

      const sessionId = exec.agent?.session?.id ?? exec.agent?.id
      const effective = effectiveConfig(sessionId)
      if (effective === undefined) {
        throw new Error('council: 当前会话未开启多模型，请先在会话顶部的「多模型」标签页开启，或用 /council on。')
      }
      const cfg = { ...effective }
      if (typeof input.mode === 'string' && MODES.includes(input.mode)) cfg.mode = input.mode
      if (Array.isArray(input.members) && input.members.length > 0) {
        cfg.members = input.members.filter(item => typeof item === 'string')
      }

      const session = await run(question, {
        config: cfg,
        timeoutMs: cfg.timeoutMs,
        signal: exec.signal,
        sessionId,
        excludeKey: undefined,
      })

      if (session.members.length === 0) {
        return '协同没有可用成员：请在插件配置里写 members: ["provider:model", ...]，或确认至少有一个 provider 已注册。'
      }
      return formatSession(session, question)
    },
  })

  // ---- 自动参与：每轮首个 step 之前跑一次协同，结果随该 step 进入请求 ----------
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const sessionId = payload.agent?.session?.id ?? payload.agent?.id
      const cfg = effectiveConfig(sessionId)
      // 会话未配置或未开启：不跑、不注入，等同于插件不存在。
      if (cfg === undefined) return decision
      if (decision.kind !== 'enter') return decision
      if (payload.step !== 1) return decision

      const question = lastUserQuestion(payload.messages)
      if (question === '') return decision

      const hostSelection = payload.modelSelection
      const excludeKey = cfg.excludeHostModel && hostSelection
        ? `${hostSelection.provider}:${hostSelection.model}`
        : undefined

      const session = await run(question, {
        config: cfg,
        timeoutMs: cfg.autoTimeoutMs,
        signal: payload.signal,
        sessionId,
        excludeKey,
      })
      if (session.members.length === 0) return decision
      const hasUseful = session.rounds.some(round => round.results.some(item => item.ok && item.text !== ''))
        || (session.stages ?? []).some(stage => stage.result.ok && stage.result.text !== '')
      if (!hasUseful) return decision

      return { ...decision, messages: [...decision.messages, councilMessage(formatAutoSession(session, question, cfg))] }
    } catch (error) {
      ctx.logger?.warn(`model-council-fork: 自动协同跳过本轮：${messageOf(error)}`)
      return decision
    }
  })

  // ---- system prompt：告诉模型协同存在、有哪几种、结果算什么 -------------------
  // 只有当前会话开启了多模型（且会话配置里 instruction 没关）才注入这段说明。
  ctx.systemPrompt.section({
    name: 'council:policy',
    order: 6200,
    text: (context) => {
      const sessionId = context?.session?.id
      const cfg = effectiveConfig(sessionId)
      if (cfg === undefined || cfg.instruction === false) return ''
      return INSTRUCTION_TEXT
    },
  })
}
