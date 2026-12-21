/**
 * 多模型协同 · Client 半。
 *
 * 一个注册点：`conversation.view`（id = council，order = 40）——
 * 会话顶部「对话 / 轨迹 / 上下文 / 编队」之后的「多模型」标签页，
 * 打开后是当前会话的多模型开关与设置。
 *
 * 数据走 Host 半注册的两条同源路由：GET /council/state?sessionId=…、POST /council/update（带 sessionId）。
 * 静态 bundle 的 Client 半没有 host.call（那是动态包的通道），所以用 HTTP。
 *
 * 样式只用 --dsw-alias-* 主题 token，深色/浅色自动跟随；类名统一 mc- 前缀。
 */
window.__ModuleLoader__.load({
  id: 'dsh-multi-model-council-fork',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useMemo } = React

    const VIEW_ID = 'council'

    const CSS = `
.mc-root {
  height: 100%;
  overflow-y: auto;
  box-sizing: border-box;
  padding: 26px 30px 40px;
  max-width: 880px;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 1.55;
}
.mc-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; margin-bottom: 20px; }
.mc-title { font-size: 18px; font-weight: 600; margin: 0 0 3px; letter-spacing: .2px; display: flex; align-items: baseline; gap: 8px; }
.mc-ver {
  font-size: 11px; font-weight: 500; padding: 1px 6px; border-radius: 5px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  letter-spacing: 0;
}
.mc-sub { margin: 0; font-size: 12.5px; color: var(--dsw-alias-label-secondary); }
.mc-card {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 15px 17px;
  margin-bottom: 13px;
}
.mc-card-head { display: flex; align-items: center; gap: 9px; margin-bottom: 12px; }
.mc-card-title { font-size: 13px; font-weight: 600; }
.mc-count-dim { opacity: .75; font-weight: 400; }
.mc-count {
  font-size: 11.5px; font-weight: 500; padding: 1px 7px; border-radius: 999px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.mc-spacer { flex: 1; }

.mc-btn {
  display: inline-flex; align-items: center; gap: 5px;
  height: 28px; padding: 0 11px;
  border-radius: 9px; cursor: pointer;
  font-size: 12.5px; font-family: inherit;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  transition: background .14s, border-color .14s, opacity .14s;
}
.mc-btn:hover { background: var(--dsw-alias-bg-overlay); border-color: var(--dsw-alias-border-l2); }
.mc-btn:disabled { opacity: .45; cursor: default; }
.mc-btn-primary {
  background: var(--dsw-alias-brand-primary);
  border-color: transparent;
  color: #fff;
}
.mc-btn-primary:hover { background: var(--dsw-alias-brand-primary); filter: brightness(1.08); }
.mc-btn-ghost { border-color: transparent; background: transparent; }
.mc-btn-ghost:hover { background: var(--dsw-alias-bg-layer-2); }
.mc-btn-danger { color: var(--dsw-alias-state-error-primary); }
.mc-btn-danger:hover { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-state-error-primary); }

.mc-switch {
  display: inline-flex; align-items: center; gap: 9px; cursor: pointer;
  font-size: 12.5px; color: var(--dsw-alias-label-secondary);
  user-select: none; white-space: nowrap;
}
.mc-switch input { position: absolute; opacity: 0; width: 0; height: 0; }
.mc-switch i {
  position: relative; width: 36px; height: 21px; border-radius: 999px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  transition: background .18s, border-color .18s;
}
.mc-switch i::after {
  content: ''; position: absolute; top: 2px; left: 2px;
  width: 15px; height: 15px; border-radius: 50%;
  background: var(--dsw-alias-state-idle-primary);
  transition: transform .18s, background .18s;
}
.mc-switch input:checked + i {
  background: var(--dsw-alias-brand-primary);
  border-color: transparent;
}
.mc-switch input:checked + i::after { transform: translateX(15px); background: #fff; }

.mc-seg {
  display: inline-flex; padding: 3px; gap: 2px;
  border-radius: 11px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  flex-wrap: wrap;
}
.mc-seg button {
  border: 0; background: transparent; cursor: pointer; font-family: inherit;
  padding: 6px 12px; border-radius: 8px; font-size: 12.5px;
  color: var(--dsw-alias-label-secondary);
  transition: background .14s, color .14s, box-shadow .14s;
}
.mc-seg button:hover { color: var(--dsw-alias-label-primary); }
.mc-seg button[data-on="true"] {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0,0,0,.14);
}
.mc-hint { margin: 10px 0 0; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.mc-hint code {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 11.5px; padding: 1px 5px; border-radius: 5px;
  background: var(--dsw-alias-bg-layer-2);
}

.mc-list { list-style: none; margin: 0; padding: 0; max-height: 400px; overflow-y: auto; }
.mc-row {
  display: flex; align-items: center; gap: 10px;
  padding: 8px 10px; border-radius: 10px;
  transition: background .12s;
}
.mc-row:hover { background: var(--dsw-alias-bg-layer-2); }
.mc-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-success-primary); }
.mc-index {
  flex: none; width: 18px; text-align: right; font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.mc-dot[data-on="false"] { background: var(--dsw-alias-state-idle-primary); }
.mc-row-name { font-weight: 500; }
.mc-row-sub { font-size: 11.5px; color: var(--dsw-alias-label-secondary); }
.mc-badge {
  font-size: 11px; padding: 1px 6px; border-radius: 5px;
  color: var(--dsw-alias-label-secondary);
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}
.mc-row-x {
  margin-left: auto; flex: none;
  width: 24px; height: 24px; border-radius: 7px; cursor: pointer;
  border: 0; background: transparent; color: var(--dsw-alias-label-secondary);
  font-size: 15px; line-height: 1;
  opacity: 0; transition: opacity .12s, background .12s, color .12s;
}
.mc-row:hover .mc-row-x { opacity: 1; }
.mc-row-x:hover { background: var(--dsw-alias-bg-overlay); color: var(--dsw-alias-state-error-primary); }
.mc-row-act {
  flex: none; width: 24px; height: 24px; border-radius: 7px; cursor: pointer;
  border: 1px solid transparent; background: transparent;
  color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1;
  font-family: inherit; opacity: .5; transition: opacity .12s, background .12s, border-color .12s;
}
.mc-row:hover .mc-row-act { opacity: .9; }
.mc-row-act:hover { background: var(--dsw-alias-bg-overlay); border-color: var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); }
.mc-row-act:disabled { opacity: .2; cursor: default; }
.mc-row-act:disabled:hover { background: transparent; border-color: transparent; }

.mc-empty {
  padding: 14px 10px; border-radius: 10px;
  border: 1px dashed var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary); font-size: 12.5px; text-align: center;
}

.mc-picker { margin-top: 10px; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 11px; }
.mc-input {
  width: 100%; height: 32px; padding: 0 11px;
  border-radius: 9px; font-size: 12.5px; font-family: inherit;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  outline: none; transition: border-color .14s;
}
.mc-input:focus { border-color: var(--dsw-alias-brand-primary); }
.mc-input::placeholder { color: var(--dsw-alias-label-secondary); }
.mc-picker-head { display: flex; align-items: center; gap: 8px; }
.mc-picker-head .mc-input { flex: 1; }
.mc-picker-head .mc-btn { flex: none; height: 32px; }
.mc-picker-tip {
  display: flex; align-items: center; gap: 8px;
  margin-top: 6px; font-size: 11.5px; color: var(--dsw-alias-label-secondary);
}
.mc-link {
  border: 0; background: transparent; cursor: pointer; padding: 0;
  font-family: inherit; font-size: 11.5px; color: var(--dsw-alias-brand-primary);
}
.mc-link:hover { text-decoration: underline; }
.mc-link:disabled { opacity: .4; cursor: default; text-decoration: none; }
.mc-picker-list { max-height: 220px; overflow-y: auto; margin-top: 8px; }
.mc-pick-item {
  display: flex; align-items: center; gap: 9px; width: 100%;
  padding: 7px 10px; border-radius: 8px; cursor: pointer;
  border: 0; background: transparent; text-align: left; font-family: inherit;
  color: var(--dsw-alias-label-primary); font-size: 12.5px;
  transition: background .12s;
}
.mc-pick-item:hover { background: var(--dsw-alias-bg-layer-2); }
.mc-pick-item:disabled { opacity: .4; cursor: default; }
.mc-pick-item:disabled:hover { background: transparent; }
.mc-pick-meta { margin-left: auto; font-size: 11.5px; color: var(--dsw-alias-label-secondary); }

.mc-adv { padding: 0; overflow: hidden; }
.mc-adv-head {
  display: flex; align-items: center; gap: 8px; width: 100%;
  padding: 13px 17px; cursor: pointer; font-family: inherit;
  border: 0; background: transparent; text-align: left;
  color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 600;
}
.mc-adv-head:hover { background: var(--dsw-alias-bg-layer-2); }
.mc-chev { margin-left: auto; color: var(--dsw-alias-label-secondary); transition: transform .18s; font-size: 11px; }
.mc-adv[data-open="true"] .mc-chev { transform: rotate(90deg); }
.mc-adv-body { padding: 0 17px 16px; border-top: 1px solid var(--dsw-alias-border-l1); }
.mc-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; margin-top: 14px; }
.mc-field label { display: block; font-size: 11.5px; color: var(--dsw-alias-label-secondary); margin-bottom: 4px; }
.mc-field .mc-input { height: 30px; }
.mc-block { margin-top: 15px; }
.mc-block-title { font-size: 12px; font-weight: 600; margin-bottom: 6px; }
.mc-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.mc-chip {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 3px 6px 3px 9px; border-radius: 999px; font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
}
.mc-chip button {
  border: 0; background: transparent; cursor: pointer; padding: 0;
  color: var(--dsw-alias-label-secondary); font-size: 13px; line-height: 1;
}
.mc-chip button:hover { color: var(--dsw-alias-state-error-primary); }
.mc-textarea {
  width: 100%; min-height: 62px; padding: 8px 10px; border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-2);
  color: var(--dsw-alias-label-primary);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 12px; line-height: 1.6; resize: vertical; outline: none;
}
.mc-textarea:focus { border-color: var(--dsw-alias-brand-primary); }

.mc-note {
  display: flex; align-items: flex-start; gap: 8px;
  margin-top: 10px; padding: 9px 11px; border-radius: 10px;
  font-size: 12px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  color: var(--dsw-alias-label-secondary);
}
.mc-note[data-kind="warn"] { border-color: var(--dsw-alias-state-warn-primary); }
.mc-note[data-kind="error"] { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }
.mc-note[data-kind="ok"] { border-color: var(--dsw-alias-state-success-primary); }

.mc-toast {
  position: sticky; bottom: 0; margin-top: 14px;
  display: flex; align-items: center; gap: 8px;
  padding: 9px 13px; border-radius: 10px; font-size: 12.5px;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l1);
  box-shadow: 0 6px 22px rgba(0,0,0,.16);
}
.mc-toast[data-kind="ok"] { border-color: var(--dsw-alias-state-success-primary); }
.mc-toast[data-kind="error"] { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); }

.mc-skeleton { padding: 40px 0; color: var(--dsw-alias-label-secondary); font-size: 13px; }
`

    const keyOf = (member) => `${member.provider}:${member.model}`

    function splitMember(key) {
      const at = key.indexOf(':')
      if (at <= 0) return { provider: key, model: key }
      return { provider: key.slice(0, at), model: key.slice(at + 1) }
    }

    function Switch({ checked, onChange, label }) {
      return h('label', { className: 'mc-switch' },
        h('span', null, label),
        h('input', { type: 'checkbox', checked, onChange: (event) => onChange(event.target.checked) }),
        h('i'),
      )
    }

    function Field({ label, value, min, max, onCommit, suffix }) {
      const [draft, setDraft] = useState(String(value))
      useEffect(() => { setDraft(String(value)) }, [value])
      const commit = () => {
        const next = Number.parseInt(draft, 10)
        if (!Number.isFinite(next)) { setDraft(String(value)); return }
        const clamped = Math.min(max ?? next, Math.max(min ?? next, next))
        if (clamped !== value) onCommit(clamped)
        else setDraft(String(value))
      }
      return h('div', { className: 'mc-field' },
        h('label', null, suffix ? `${label}（${suffix}）` : label),
        h('input', {
          className: 'mc-input',
          type: 'number',
          value: draft,
          min, max,
          onChange: (event) => setDraft(event.target.value),
          onBlur: commit,
          onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
        }),
      )
    }

    /** 「多模型」标签页：会话级开关与设置；所有读写都带当前 sessionId。 */
    function CouncilView(props) {
      const sessionId = typeof props?.sessionId === 'string' ? props.sessionId : ''
      const [state, setState] = useState(null)
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [toast, setToast] = useState(null)
      const [picking, setPicking] = useState(false)
      const [query, setQuery] = useState('')
      const [advanced, setAdvanced] = useState(false)
      const [routeDraft, setRouteDraft] = useState('')
      const [probes, setProbes] = useState({})
      const [picked, setPicked] = useState([])
      const [skipDraft, setSkipDraft] = useState('')
      // 异步返回时用它判断当前视图是否还停在发起请求的那个会话上。
      const activeSession = React.useRef(sessionId)
      activeSession.current = sessionId

      const load = useCallback(async (force = false) => {
        if (sessionId === '') {
          setError('缺少会话 id，无法读取多模型设置')
          return
        }
        try {
          const url = `/council/state?sessionId=${encodeURIComponent(sessionId)}${force ? '&refresh=1' : ''}`
          const response = await fetch(url, {
            headers: { accept: 'application/json' },
          })
          const body = await response.json()
          if (!response.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`)
          if (activeSession.current !== sessionId) return
          setState(body)
          setRouteDraft((body.routes ?? []).join('\n'))
          setError('')
        } catch (failure) {
          if (activeSession.current !== sessionId) return
          setError(String(failure?.message ?? failure))
        }
      }, [sessionId])

      // 切换会话：清掉上一个会话的界面状态，再读当前会话的设置。
      useEffect(() => {
        setState(null)
        setError('')
        setBusy(false)
        setToast(null)
        setPicking(false)
        setQuery('')
        setPicked([])
        setProbes({})
        setSkipDraft('')
        load()
      }, [load])

      useEffect(() => {
        if (toast === null) return undefined
        const timer = setTimeout(() => setToast(null), 2400)
        return () => clearTimeout(timer)
      }, [toast])

      const save = useCallback(async (patch, note) => {
        if (sessionId === '') return
        setBusy(true)
        try {
          const response = await fetch('/council/update', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, ...patch }),
          })
          const body = await response.json()
          if (!response.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`)
          if (activeSession.current !== sessionId) return
          setError('')
          // Host 直接返回写入后的 state，不需要重载插件，也不用延迟补拉。
          if (body.state && typeof body.state === 'object') {
            setState(body.state)
            setRouteDraft((body.state.routes ?? []).join('\n'))
          }
          setToast({ kind: 'ok', text: note ?? '已保存' })
        } catch (failure) {
          if (activeSession.current !== sessionId) return
          const text = String(failure?.message ?? failure)
          setError(text)
          setToast({ kind: 'error', text })
        } finally {
          if (activeSession.current === sessionId) setBusy(false)
        }
      }, [sessionId])

      const models = state?.models ?? []
      const members = state?.members ?? []
      const digits = useMemo(() => {
        const map = new Map()
        for (const row of models) map.set(keyOf(row), row.name)
        return map
      }, [models])

      const taken = new Set(members)
      const filtered = useMemo(() => {
        const needle = query.trim().toLowerCase()
        return models.filter(row => {
          const key = keyOf(row)
          if (needle === '') return true
          return key.toLowerCase().includes(needle) || String(row.name).toLowerCase().includes(needle)
        })
      }, [models, query])

      if (state === null) {
        return h('div', { className: 'mc-root' },
          h('div', { className: 'mc-skeleton' }, error === '' ? '正在读取协同配置…' : `读取失败：${error}`),
        )
      }

      const addMember = (key) => {
        if (taken.has(key)) return
        save({ members: [...members, key] }, `已添加 ${key}`)
      }
      const removeMember = (key) => save({ members: members.filter(item => item !== key) }, `已移除 ${key}`)

      /** 上移/下移：pipeline 模式的接力顺序就是这个顺序。 */
      const moveMember = (key, delta) => {
        const index = members.indexOf(key)
        const target = index + delta
        if (index < 0 || target < 0 || target >= members.length) return
        const next = [...members]
        next[index] = members[target]
        next[target] = key
        save({ members: next }, `已调整顺序：${key} → 第 ${target + 1} 位`)
      }

      /** 单成员试跑：确认此刻是否可用、多慢。 */
      const probeMember = async (key) => {
        setProbes((current) => ({ ...current, [key]: { kind: 'busy' } }))
        try {
          const response = await fetch('/council/test', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ member: key }),
          })
          const body = await response.json()
          setProbes((current) => ({
            ...current,
            [key]: body.ok
              ? { kind: 'ok', text: `${(body.ms / 1000).toFixed(1)}s`, detail: body.text }
              : {
                kind: 'error',
                text: Number.isFinite(body.totalMs) ? `${shortError(body.error)} · ${(body.totalMs / 1000).toFixed(1)}s` : shortError(body.error),
                detail: body.error,
              },
          }))
        } catch (failure) {
          const raw = String(failure?.message ?? failure)
          setProbes((current) => ({ ...current, [key]: { kind: 'error', text: shortError(raw), detail: raw } }))
        }
      }

      /** 逐个试跑：串行 + 间隔，避免同时打满 provider 的并发配额（那样全都报限流）。 */
      const probeAll = async () => {
        for (const key of members) {
          await probeMember(key)
          await new Promise((resolve) => setTimeout(resolve, 350))
        }
      }

      /**
       * 把后端原文压成一个短标签。
       * provider 的限流和「模型不存在」对用户意味着完全不同的下一步动作，混成一个「失败」没法排查。
       */
      const shortError = (raw) => {
        const text = String(raw ?? '')
        // 面板自己发出的请求被同源校验挡掉，和模型鉴权是两回事，必须区分。
        if (/forbidden origin|method not allowed|没有可写入/i.test(text)) return '被本地拦截'
        if (/429|cooldown|rate_limit|额度|冷却/i.test(text)) return '限流'
        if (/abort|timeout|超时|ETIMEDOUT/i.test(text)) return '超时'
        if (/401|403|unauthor|no permission|api key|凭证/i.test(text)) return '未授权'
        if (/has no configured model|no such model/i.test(text)) return '模型不存在'
        return '失败'
      }

      /** 多选：点一下切换选中，最后一次性写入。 */
      const togglePick = (key) => {
        setPicked((current) => current.includes(key) ? current.filter(item => item !== key) : [...current, key])
      }

      const commitPicked = () => {
        const fresh = picked.filter(key => !taken.has(key))
        if (fresh.length === 0) { setPicked([]); return }
        save({ members: [...members, ...fresh] }, `已添加 ${fresh.length} 个模型`)
        setPicked([])
        setQuery('')
      }

      /** 当前模式下这一轮会发多少次请求。 */
      const callCount = (() => {
        const n = Math.max(members.length, 1)
        if (state.mode === 'router') return 1
        if (state.mode === 'debate') return n * 2
        return n
      })()

      /** 把最近一次测速结果换算成毫秒；没测过的排在后面。 */
      const latencyOf = (key) => {
        const probe = probes[key]
        if (probe === undefined || probe.kind !== 'ok') return Number.POSITIVE_INFINITY
        return Math.round(Number.parseFloat(probe.text) * 1000)
      }

      /** 按实测延迟重排成员：快的在前（pipeline 接力顺序会因此变短）。 */
      const sortByLatency = () => {
        const next = [...members].sort((left, right) => latencyOf(left) - latencyOf(right))
        if (next.join() === members.join()) { setToast({ kind: 'ok', text: '顺序已经是最快在前' }); return }
        save({ members: next }, '已按实测延迟重排')
      }

      /** 行内开关：临时把这个成员排除出本次协同，名单本身不动。 */
      const toggleSkip = (key) => {
        const skip = state.skip ?? []
        const next = skip.includes(key) ? skip.filter(item => item !== key) : [...skip, key]
        save({ skip: next }, skip.includes(key) ? `已恢复 ${key}` : `已临时停用 ${key}`)
      }

      const addSkip = () => {
        const value = skipDraft.trim()
        if (!value.includes(':')) { setToast({ kind: 'error', text: '格式应为 provider:model' }); return }
        if ((state.skip ?? []).includes(value)) { setSkipDraft(''); return }
        setSkipDraft('')
        save({ skip: [...(state.skip ?? []), value] }, `已跳过 ${value}`)
      }

      return h('div', { className: 'mc-root' },
        // 样式作为 React 元素渲染：不依赖 loader 的 styles builtin，卸载时自动移除。
        h('style', { key: 'mc-css', dangerouslySetInnerHTML: { __html: CSS } }),
        h('div', { className: 'mc-head' },
          h('div', null,
            h('h2', { className: 'mc-title' },
              '多模型协同',
              h('span', { className: 'mc-ver', title: '界面与内核版本；和安装版本不一致说明页面还是旧前端，刷新即可' },
                `v${state.version ?? '?'}`),
            ),
            h('p', { className: 'mc-sub' },
              state.enabled === true
                ? '当前会话已开启：每轮自动协同，并可使用 council 工具；设置只对当前会话生效'
                : '当前会话未开启：不自动协同、不注入协同说明，council 工具也不可用；设置只对当前会话生效'),
          ),
          h(Switch, {
            label: '多模型',
            checked: state.enabled === true,
            onChange: (on) => save({ enabled: on }, on ? '已为本会话开启多模型协同' : '已为本会话关闭多模型协同'),
          }),
        ),

        h('div', { className: 'mc-card' },
          h('div', { className: 'mc-card-head' }, h('span', { className: 'mc-card-title' }, '协同模式')),
          h('div', { className: 'mc-seg' },
            state.modes.map(mode => h('button', {
              key: mode.id,
              type: 'button',
              'data-on': mode.id === state.mode ? 'true' : 'false',
              disabled: busy,
              onClick: () => mode.id !== state.mode && save({ mode: mode.id }, `模式已切换为${mode.label}`),
            }, mode.label)),
          ),
          h('p', { className: 'mc-hint' }, state.modeHint),
        ),

        h('div', { className: 'mc-card' },
          h('div', { className: 'mc-card-head' },
            h('span', { className: 'mc-card-title' }, '参与模型'),
            h('span', { className: 'mc-count' }, `${members.length} 个`),
            h('span', { className: 'mc-count mc-count-dim', title: '按当前模式的调用次数（N = 成员数）' },
              `本轮约 ${callCount} 次调用`),
            h('span', { className: 'mc-spacer' }),
            h('button', {
              type: 'button', className: 'mc-btn', disabled: busy || members.length === 0,
              title: '逐个试跑全部成员（串行，避免限流）',
              onClick: probeAll,
            }, '全部试跑'),
            h('button', {
              type: 'button', className: 'mc-btn', disabled: busy || members.length < 2,
              title: '按最近一次实测延迟排序，快的在前',
              onClick: sortByLatency,
            }, '按时延排序'),
            h('button', {
              type: 'button', className: 'mc-btn', disabled: busy,
              title: '重新拉取模型目录（缓存 60 秒）',
              onClick: () => load(true),
            }, '刷新目录'),
            h('button', {
              type: 'button', className: 'mc-btn', disabled: busy,
              onClick: () => { setPicking(!picking); setQuery(''); setPicked([]) },
            }, picking ? '收起' : '添加模型'),
          ),

          members.length === 0
            ? h('div', { className: 'mc-empty' }, `还没指定成员 —— 插件会自动从目录里取 ${state.maxMembers} 个模型；手动添加的数量不限`)
            : h('ul', { className: 'mc-list' },
              members.map((key, index) => {
                const parts = splitMember(key)
                const label = digits.get(key)
                const live = (state.effective ?? []).includes(key)
                const probe = probes[key]
                return h('li', { key, className: 'mc-row' },
                  h('span', { className: 'mc-index' }, String(index + 1)),
                  h('span', {
                    className: 'mc-dot',
                    'data-on': live && !(state.skip ?? []).includes(key) ? 'true' : 'false',
                  }),
                  h('span', { className: 'mc-row-name' }, parts.model),
                  h('span', { className: 'mc-badge' }, parts.provider),
                  label !== undefined && label !== parts.model
                    ? h('span', { className: 'mc-row-sub' }, label)
                    : null,
                  live ? null : h('span', { className: 'mc-row-sub' }, '未生效'),
                  probe === undefined
                    ? null
                    : h('span', {
                      className: 'mc-row-sub',
                      'data-kind': probe.kind,
                      title: probe.detail ?? '',
                      style: probe.kind === 'error' ? { color: 'var(--dsw-alias-state-error-primary)' } : probe.kind === 'ok' ? { color: 'var(--dsw-alias-state-success-primary)' } : undefined,
                    }, probe.kind === 'busy' ? '测试中…' : probe.text),
                  h('span', { className: 'mc-spacer' }),
                  h('button', {
                    type: 'button',
                    className: 'mc-row-act',
                    title: (state.skip ?? []).includes(key) ? '恢复参与' : '临时停用（不改名单）',
                    disabled: busy,
                    onClick: () => toggleSkip(key),
                    style: (state.skip ?? []).includes(key) ? { color: 'var(--dsw-alias-state-warn-primary)' } : undefined,
                  }, (state.skip ?? []).includes(key) ? '停' : '用'),
                  h('button', {
                    type: 'button', className: 'mc-row-act', title: '试跑一次',
                    disabled: busy || probe?.kind === 'busy',
                    onClick: () => probeMember(key),
                  }, '测'),
                  h('button', {
                    type: 'button', className: 'mc-row-act', title: '上移（接力顺序）',
                    disabled: busy || index === 0,
                    onClick: () => moveMember(key, -1),
                  }, '↑'),
                  h('button', {
                    type: 'button', className: 'mc-row-act', title: '下移（接力顺序）',
                    disabled: busy || index === members.length - 1,
                    onClick: () => moveMember(key, 1),
                  }, '↓'),
                  h('button', {
                    type: 'button', className: 'mc-row-x', title: '移除',
                    disabled: busy, onClick: () => removeMember(key),
                  }, '×'),
                )
              }),
            ),

          picking
            ? h('div', { className: 'mc-picker' },
              h('div', { className: 'mc-picker-head' },
                h('input', {
                  className: 'mc-input',
                  placeholder: `搜索 ${models.length} 个模型…`,
                  value: query,
                  autoFocus: true,
                  onChange: (event) => setQuery(event.target.value),
                }),
                h('button', {
                  type: 'button', className: 'mc-btn mc-btn-primary',
                  disabled: busy || picked.length === 0,
                  title: '把选中的模型加入名单',
                  onClick: commitPicked,
                }, picked.length === 0 ? '添加' : `添加 ${picked.length} 个`),
              ),
              h('div', { className: 'mc-picker-tip' },
                h('span', null, picked.length === 0 ? '可多选，选完点右边按钮' : `已选 ${picked.length} 个`),
                picked.length === 0
                  ? null
                  : h('button', {
                    type: 'button', className: 'mc-link',
                    disabled: busy, onClick: () => setPicked([]),
                  }, '清空'),
              ),
              h('div', { className: 'mc-picker-list' },
                filtered.length === 0
                  ? h('div', { className: 'mc-empty' }, '没有匹配的模型')
                  : filtered.slice(0, 80).map(row => {
                    const key = keyOf(row)
                    const already = taken.has(key)
                    return h('button', {
                      key,
                      type: 'button',
                      className: 'mc-pick-item',
                      disabled: busy || already,
                      onClick: () => togglePick(key),
                      style: picked.includes(key) ? { background: 'var(--dsw-alias-bg-overlay)' } : undefined,
                    },
                      h('span', { className: 'mc-index' }, picked.includes(key) ? '✓' : ''),
                      h('span', null, row.model),
                      h('span', { className: 'mc-badge' }, row.provider),
                      h('span', { className: 'mc-pick-meta' }, already ? '已在名单' : row.name),
                    )
                  }),
              ),
            )
            : null,

          members.length === 0
            ? h('div', { className: 'mc-note' },
              '实际会用：', h('code', null, (state.effective ?? []).join('、') || '（无）'))
            : null,
        ),

        h('div', { className: `mc-adv mc-card`, 'data-open': advanced ? 'true' : 'false' },
          h('button', {
            type: 'button', className: 'mc-adv-head',
            onClick: () => setAdvanced(!advanced),
          },
            h('span', null, '高级设置'),
            h('span', { className: 'mc-chev' }, '▸'),
          ),
          advanced
            ? h('div', { className: 'mc-adv-body' },
              h('div', { className: 'mc-grid' },
                h(Field, { label: '自动组阁取几个', value: state.maxMembers, min: 1, max: 999, onCommit: v => save({ maxMembers: v }, '已更新自动组阁数量') }),
                h(Field, { label: '并发', value: state.concurrency, min: 1, max: 999, onCommit: v => save({ concurrency: v }, '已更新并发') }),
                h(Field, { label: '输出上限', value: state.maxTokens, min: 64, max: 2000000, suffix: 'token', onCommit: v => save({ maxTokens: v }, '已更新输出上限') }),
                h(Field, { label: '工具超时', value: state.timeoutMs, min: 1000, max: 3600000, suffix: 'ms', onCommit: v => save({ timeoutMs: v }, '已更新工具超时') }),
                h(Field, { label: '自动超时', value: state.autoTimeoutMs, min: 1000, max: 1800000, suffix: 'ms', onCommit: v => save({ autoTimeoutMs: v }, '已更新自动超时') }),
              ),

              h('div', { className: 'mc-block' },
                h('div', { className: 'mc-block-title' }, '跳过名单'),
                (state.skip ?? []).length === 0
                  ? h('div', { className: 'mc-row-sub' }, '没有排除任何模型')
                  : h('div', { className: 'mc-chips' },
                    (state.skip ?? []).map(key => h('span', { key, className: 'mc-chip' },
                      key,
                      h('button', {
                        type: 'button', disabled: busy, title: '恢复',
                        onClick: () => save({ skip: state.skip.filter(item => item !== key) }, `已恢复 ${key}`),
                      }, '×'),
                    )),
                  ),
                h('div', { style: { display: 'flex', gap: 8, marginTop: 8 } },
                  h('input', {
                    className: 'mc-input',
                    placeholder: 'provider:model，回车加入跳过名单',
                    value: skipDraft,
                    disabled: busy,
                    onChange: (event) => setSkipDraft(event.target.value),
                    onKeyDown: (event) => { if (event.key === 'Enter') addSkip() },
                  }),
                  h('button', {
                    type: 'button', className: 'mc-btn', disabled: busy || skipDraft.trim() === '',
                    onClick: addSkip,
                  }, '加入'),
                ),
              ),

              h('div', { className: 'mc-block' },
                h('div', { className: 'mc-block-title' }, '路由规则（router 模式，一行一条 正则=>provider:model）'),
                h('textarea', {
                  className: 'mc-textarea',
                  value: routeDraft,
                  placeholder: '报错|异常=>agent:glm-5.4\n写|改|文档=>agent:auto-fast',
                  onChange: (event) => setRouteDraft(event.target.value),
                  onBlur: () => {
                    const lines = routeDraft.split('\n').map(line => line.trim()).filter(line => line !== '')
                    const current = state.routes ?? []
                    if (lines.join('\n') !== current.join('\n')) save({ routes: lines }, '路由规则已保存')
                  },
                }),
              ),

              h('div', { className: 'mc-block' },
                h('div', { className: 'mc-block-title' }, '成员可用工具'),
                (state.memberToolsAvailable ?? []).length === 0
                  ? h('div', { className: 'mc-row-sub' }, '当前没有可用的检索工具，成员只能凭自身知识作答')
                  : h('div', { className: 'mc-chips' },
                    (state.memberToolsAvailable ?? []).map(name => h('span', { key: name, className: 'mc-chip' }, name)),
                  ),
                h('div', { className: 'mc-row-sub', style: { marginTop: 6 } },
                  state.memberTools === false
                    ? '已关闭：成员不会调用工具'
                    : `成员最多连续调用 ${state.memberToolRounds} 轮工具；超出后基于已有结果作答`),
              ),

              h('div', { className: 'mc-block' },
                h('div', { className: 'mc-block-title' }, '提示词注入方式'),
                h('div', { className: 'mc-seg' },
                  h('button', {
                    type: 'button',
                    'data-on': (state.memberSystemMode ?? 'prefix') === 'prefix' ? 'true' : 'false',
                    disabled: busy,
                    onClick: () => save({ memberSystemMode: 'prefix' }, '已改为：保留本地网关提示，协同约定拼在提问前'),
                  }, '保留网关提示'),
                  h('button', {
                    type: 'button',
                    'data-on': state.memberSystemMode === 'system' ? 'true' : 'false',
                    disabled: busy,
                    onClick: () => save({ memberSystemMode: 'system' }, '已改为：用协同约定覆盖系统提示'),
                  }, '覆盖系统提示'),
                ),
                h('div', { className: 'mc-row-sub', style: { marginTop: 6 } },
                  (state.memberSystemMode ?? 'prefix') === 'prefix'
                    ? '成员沿用本地网关/宿主的系统提示，协同约定作为提问前缀，优先级最低'
                    : '成员使用插件自己的系统提示，会替换掉本地网关的那份'),
              ),

              h('div', { className: 'mc-block' },
                h('label', { className: 'mc-switch' },
                  h('span', null, '允许成员调用检索工具'),
                  h('input', {
                    type: 'checkbox',
                    checked: state.memberTools !== false,
                    onChange: (event) => save({ memberTools: event.target.checked }, event.target.checked ? '已允许成员调用工具' : '已关闭成员工具'),
                  }),
                  h('i'),
                ),
              ),

              h('div', { className: 'mc-block' },
                h('label', { className: 'mc-switch' },
                  h('span', null, '自动模式排除主模型'),
                  h('input', {
                    type: 'checkbox',
                    checked: state.excludeHostModel !== false,
                    onChange: (event) => save({ excludeHostModel: event.target.checked }, event.target.checked ? '已排除主模型' : '允许主模型参与'),
                  }),
                  h('i'),
                ),
              ),
            )
            : null,
        ),

        toast === null
          ? null
          : h('div', { className: 'mc-toast', 'data-kind': toast.kind }, toast.text),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 会话顶部视图标签：排在「对话 / 轨迹 / 上下文 / 编队」之后。
        ctx.effect(
          () => ctx.slots.inject('conversation.view', () => ctx.slots.register(
            { name: 'conversation.view', id: VIEW_ID, order: 40, label: () => '多模型' },
            CouncilView,
          ), 'council: conversation view'),
          'council: conversation view',
        )
      },
    }
  },
})
