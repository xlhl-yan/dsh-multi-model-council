/**
 * 零依赖的 Config schema 构造器。
 *
 * DSH 的设置表单只要求插件导出的 `Config` 满足一个鸭子类型契约：
 *   - `'toJSON' in Config`（dsh-settings 的 schema(entry) 判定）
 *   - `Config.toJSON()` 返回 `{ uid, refs }`：refs 里每项是
 *     `{ uid, type, dict?, list?, inner?, meta }`，子节点用 uid 引用
 *   - 根节点 `meta.volatile` 或 `type === 'object'`（volatileForm 判定）
 *
 * 宿主拿到 toJSON 后会用**它自己的** schemastery `new z(...)` 重建整棵树，
 * 所以这里不需要 schemastery 本体 —— 只要产出同样的 JSON，就能被原样接受。
 * 这样插件在别人机器上解压即用，不必先 pnpm install。
 */

let counter = 0

class Node {
  constructor(type, extra = {}) {
    this.type = type
    this.uid = counter++
    this.meta = {}
    Object.assign(this, extra)
    // cordis 的 resolveConfig 直接调 `Config["~standard"].validate(...)`，
    // loader 又用 `["~standard"].vendor === 'schemastery'` 判断能否进设置表单，
    // 所以这两个字段是硬要求。
    // 校验是宽容的：只补齐默认值，不做拒绝式校验 —— 配置写错应当照常启用插件、
    // 由插件自己兜底，而不是整个 bundle 启动失败。
    // dsh-app-boot 的 isNativeConfigSchema 认这个符号（schemastery 用它标记自己的 schema 图）。
    Object.defineProperty(this, Symbol.for('schemastery'), { value: true, enumerable: false })
    Object.defineProperty(this, '~standard', {
      enumerable: false,
      configurable: true,
      get: () => ({
        version: 1,
        vendor: 'schemastery',
        validate: (value) => ({ value: this.apply(value) }),
      }),
    })
  }

  apply(value) {
    if (value === undefined && Object.hasOwn(this.meta, 'default')) {
      return typeof this.meta.default === 'object' && this.meta.default !== null
        ? structuredClone(this.meta.default)
        : this.meta.default
    }
    return value
  }

  snapshot() {
    const out = { type: this.type, meta: { ...this.meta } }
    if (this.value !== undefined) out.value = this.value
    if (this.dict !== undefined) out.dict = serializeDict(this.dict)
    if (this.list !== undefined) out.list = serializeList(this.list)
    if (this.inner !== undefined) out.inner = serializeNode(this.inner)
    return out
  }

  default(value) { this.meta.default = value; return this }
  description(text) { this.meta.description = text; return this }
  volatile() { this.meta.volatile = true; return this }
  min(value) { this.meta.min = value; return this }
  max(value) { this.meta.max = value; return this }
  step(value) { this.meta.step = value; return this }
  required(value = true) { this.meta.required = value; return this }

  /** 交给宿主的序列化结果；`'toJSON' in Config` 是 dsh-settings 的入口判定。 */
  toJSON() {
    return collect(this)
  }
}

function serializeDict(dict) {
  const out = {}
  for (const [key, child] of Object.entries(dict)) out[key] = serializeNode(child)
  return out
}

function serializeList(list) {
  return list.map(serializeNode)
}

function serializeNode(node) {
  if (node === undefined || node === null) return undefined
  return node.uid
}

/** 收集整棵树的节点，供一次序列化使用。Node 在构造时已自带 uid。 */
/** 序列化一棵子树：refs 里每项都是普通快照，子节点以 uid 引用。 */
function collect(node) {
  const refs = {}
  const walk = (current) => {
    refs[current.uid] = current.snapshot()
    if (current.dict !== undefined) {
      for (const child of Object.values(current.dict)) walk(child)
    }
    if (current.list !== undefined) {
      for (const child of current.list) walk(child)
    }
    if (current.inner !== undefined) walk(current.inner)
  }
  walk(node)
  return { uid: node.uid, refs }
}

class Root extends Node {
  constructor(dict) {
    super('object', { dict })
    this.meta.default = {}
  }

  toJSON() {
    return collect(this)
  }

  /** 宽容校验：只补齐顶层默认值，未声明的键原样保留。 */
  apply(value) {
    const source = value !== null && typeof value === 'object' ? value : {}
    const out = {}
    for (const [key, child] of Object.entries(this.dict)) {
      const field = Node.prototype.apply.call(child, source[key])
      if (field !== undefined) out[key] = field
    }
    for (const [key, field] of Object.entries(source)) {
      if (!(key in out) && field !== undefined) out[key] = field
    }
    return out
  }
}

/**
 * `z` —— 只实现本插件用到的子集，名字与 schemastery 对齐便于阅读。
 *
 * `z.object()` 返回**可调用**的根节点（像 schemastery 一样可以当校验器用），
 * 同时带 `toJSON` / `meta` / `type` / `dict`，满足 dsh-settings 的鸭子类型契约。
 */
export const z = {
  object(dict) {
    const root = new Root(dict)
    const callable = (value) => root.apply(value)
    Object.assign(callable, root)
    Object.defineProperty(callable, 'toJSON', {
      enumerable: false,
      value: () => Root.prototype.toJSON.call(root),
    })
    Object.defineProperty(callable, Symbol.for('schemastery'), { value: true, enumerable: false })
    Object.defineProperty(callable, '~standard', {
      enumerable: false,
      configurable: true,
      get: () => ({
        version: 1,
        vendor: 'schemastery',
        validate: (value) => ({ value: root.apply(value) }),
      }),
    })
    for (const method of ['default', 'description', 'volatile', 'min', 'max', 'step', 'required']) {
      callable[method] = (...args) => {
        root[method](...args)
        callable.meta = root.meta
        return callable
      }
    }
    return callable
  },
  union(list) {
    return new Node('union', { list })
  },
  const(value) {
    return new Node('const', { value })
  },
  array(inner) {
    return new Node('array', { inner })
  },
  string() {
    return new Node('string')
  },
  number() {
    return new Node('number')
  },
  natural() {
    return new Node('number', {}).step(1).min(0)
  },
  boolean() {
    return new Node('boolean')
  },
}

export default z
