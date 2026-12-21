/**
 * 会话级配置存储（model-council-fork）。
 *
 * 每条记录按 session id 存一份：{ enabled, config, updatedAt }。
 * 文件在 $DSH_HOME/data/dsh-multi-model-council-fork/sessions.json。
 * 读走内存（agent/pre-step 与 system prompt 的 text 函数都是同步调用），
 * 写入串行排队 + 临时文件原子替换；原文件损坏时只读不写，避免静默覆盖用户数据。
 */
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'

export const STORE_VERSION = 1
const PLUGIN_DIR = 'dsh-multi-model-council-fork'

/** 会话 id 形如 session-<uuid>；保守校验，拒绝空串、路径分隔符与控制字符。 */
export function isValidSessionId(value) {
  return typeof value === 'string' && /^session-[A-Za-z0-9_-]{1,160}$/.test(value)
}

/** 解析插件数据目录：优先 DSH 的 dshHomePath 服务，其次 $DSH_HOME，最后 ~/.dsh。 */
export function resolveSessionStoreDir(ctx) {
  try {
    const served = typeof ctx?.get === 'function' ? ctx.get('dshHomePath') : undefined
    if (typeof served === 'function') {
      const dir = served('data', PLUGIN_DIR)
      if (typeof dir === 'string' && dir.trim() !== '') return dir
    }
  } catch { /* fall through */ }
  const raw = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  const home = raw !== '' ? raw : join(homedir(), '.dsh')
  return join(home, 'data', PLUGIN_DIR)
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function createSessionStore(directory, { onWarn } = {}) {
  const path = join(directory, 'sessions.json')
  let sessions = {}
  let loadError = ''
  const warn = (message) => { try { onWarn?.(message) } catch { /* ignore */ } }

  const adopt = (parsed) => {
    if (!isRecord(parsed) || parsed.version !== STORE_VERSION || !isRecord(parsed.sessions)) {
      throw new Error('unexpected schema')
    }
    const out = {}
    for (const [id, record] of Object.entries(parsed.sessions)) {
      if (!isValidSessionId(id) || !isRecord(record)) continue
      out[id] = {
        enabled: record.enabled === true,
        config: isRecord(record.config) ? record.config : {},
        updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : 0,
      }
    }
    return out
  }

  try {
    const text = readFileSync(path, 'utf8')
    sessions = adopt(JSON.parse(text))
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      loadError = String(error?.message ?? error)
      warn(`会话配置存储读取失败（${path}）：${loadError}。为保护原文件，修复前不会写入。`)
    }
  }

  let queue = Promise.resolve()
  const serialized = (task) => {
    const run = queue.then(task, task)
    queue = run.then(() => {}, () => {})
    return run
  }

  const publish = async (next) => {
    await mkdir(directory, { recursive: true })
    const temp = join(directory, `.sessions.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      await writeFile(temp, JSON.stringify({ version: STORE_VERSION, sessions: next }, null, 2) + '\n', 'utf8')
      let lastError
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await rename(temp, path)
          lastError = undefined
          break
        } catch (error) {
          lastError = error
          if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) break
          await new Promise(resolve => setTimeout(resolve, 40 * (attempt + 1)))
        }
      }
      if (lastError !== undefined) throw lastError
    } finally {
      await rm(temp, { force: true }).catch(() => {})
    }
  }

  const corruptMessage = () => `会话配置存储损坏或版本不兼容，已停止写入：${path}`

  return {
    path,
    get loadError() { return loadError },
    get(sessionId) {
      if (!isValidSessionId(sessionId)) return undefined
      const record = sessions[sessionId]
      if (record === undefined) return undefined
      return { enabled: record.enabled, config: { ...record.config }, updatedAt: record.updatedAt }
    },
    all() {
      return Object.fromEntries(Object.entries(sessions).map(([id, record]) => [id, { ...record }]))
    },
    put(sessionId, record) {
      if (!isValidSessionId(sessionId)) return Promise.reject(new Error('invalid session id'))
      return serialized(async () => {
        if (loadError !== '') throw new Error(corruptMessage())
        const next = {
          ...sessions,
          [sessionId]: {
            enabled: record.enabled === true,
            config: { ...record.config },
            updatedAt: Number.isFinite(record.updatedAt) ? record.updatedAt : Date.now(),
          },
        }
        await publish(next)
        sessions = next
      })
    },
    delete(sessionId) {
      if (!isValidSessionId(sessionId)) return Promise.resolve(false)
      return serialized(async () => {
        if (loadError !== '') throw new Error(corruptMessage())
        if (!Object.hasOwn(sessions, sessionId)) return false
        const next = { ...sessions }
        delete next[sessionId]
        await publish(next)
        sessions = next
        return true
      })
    },
  }
}
