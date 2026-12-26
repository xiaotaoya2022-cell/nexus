// FreeCode 适配器（FreeCode Desktop，内置 opencode v2 引擎）。
// 数据源（本机实测 2026-12-26）：
// %USERPROFILE%/.freecode/native/data/opencode/opencode.db（SQLite，只读打开）：
// - session_v2 表：会话元数据（id/title/directory/model/cost/time_created/time_updated 及聚合 token 列）。
// - session_message 表：type = assistant | compaction 的消息 data JSON 含请求级
//   tokens{input,output,reasoning,cache{read,write}} / cost / model{id,providerID} / time.created；
//   实测「会话聚合 token = assistant 逐条 + compaction 逐条之和」——compaction 是上下文压缩的
//   LLM 请求，同样是真实消耗，必须计入。
// - session_part 表：type='tool' 的 part（data JSON 的 name 为工具名，call_id 唯一）。
// - project 表：project_id → worktree；kv 表 plugin:*:funded-models:<dir> 提供 model id → 展示名映射
//   （如 free → DeepSeek 4.1 Flash 12-14，muse-ember → Muse Ember 1.1）。
// 口径与 opencode 同构：input 不含缓存，reasoning 与 cache.read/write 单列，五字段互斥；
// reasoning 由库口径单列聚合（若与 output 重叠会略偏高，风险与 opencode 同类）。
// 数据量小（千级消息），全量扫描 + dedupe upsert；dbStamp（主库 + WAL 指纹）门控无变化零重读。

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentAdapter,
  SyncContext,
  SyncResult,
  StoreWriter
} from '@main/modules/adapter/domain/types'
import { openReadonlyDb, sqliteFileStamp, tableColumns, tableExists } from '../util'

const DB_PATH = join(homedir(), '.freecode', 'native', 'data', 'opencode', 'opencode.db')

interface FreecodeTokens {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

interface FreecodeModelRef {
  id?: string
  providerID?: string
}

interface FreecodeMessageData {
  tokens?: FreecodeTokens
  model?: FreecodeModelRef
  time?: { created?: number }
}

interface FreecodeSessionRow {
  id: string
  title?: string | null
  directory?: string | null
  worktree?: string | null
  model?: string | null
  time_created?: number | null
  time_updated?: number | null
}

interface FreecodePartRow {
  message_id?: string | null
  session_id?: string | null
  ordinal?: number | null
  call_id?: string | null
  time_created?: number | null
  data?: string | null
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

/** 会话标题占位词（New chat 等）视为空，回退到首条用户消息 */
function isPlaceholderTitle(title: string | null | undefined): boolean {
  if (!title) return true
  const t = title.trim().toLowerCase()
  return t.length === 0 || t === 'new chat' || t === 'new session' || t === 'untitled' || t === '新对话'
}

/** 首条用户消息 → 会话标题：取首个非空行，折叠空白，截断 120 字符 */
function titleFromUserText(text: unknown): string | null {
  if (typeof text !== 'string') return null
  const line = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .find((l) => l.length > 0)
  if (!line) return null
  return line.slice(0, 120)
}

function parseModelRef(raw: string | null | undefined): FreecodeModelRef | null {
  if (!raw) return null
  try {
    const m = JSON.parse(raw) as FreecodeModelRef
    if (m && typeof m === 'object' && typeof m.id === 'string' && m.id.trim()) return m
  } catch {
    // 非 JSON 或旧格式：按无模型处理
  }
  return null
}

/** model id → 展示名（funded-models 映射优先）；未收录回退 provider/id，避免把 "free" 当模型名 */
function formatModel(ref: FreecodeModelRef, names: Map<string, string>): string {
  const id = typeof ref.id === 'string' ? ref.id.trim() : ''
  if (!id) return 'unknown'
  const label = names.get(id)
  if (label) return label
  const provider = typeof ref.providerID === 'string' ? ref.providerID.trim() : ''
  return provider ? `${provider}/${id}` : id
}

/** 从 kv 表读取 funded-models 映射：[[modelId, displayName], ...]（按时间新→旧，先到先得） */
function readFundedModelNames(db: ReturnType<typeof openReadonlyDb>): Map<string, string> {
  const map = new Map<string, string>()
  if (!tableExists(db, 'kv')) return map
  try {
    const rows = db
      .prepare(
        `SELECT value FROM kv WHERE key LIKE '%:funded-models:%' ORDER BY time_updated DESC LIMIT 20`
      )
      .all() as Array<{ value?: string }>
    for (const r of rows) {
      if (!r.value) continue
      try {
        const arr = JSON.parse(r.value) as unknown
        if (!Array.isArray(arr)) continue
        for (const pair of arr) {
          if (
            Array.isArray(pair) &&
            typeof pair[0] === 'string' &&
            typeof pair[1] === 'string' &&
            pair[0].trim() &&
            pair[1].trim() &&
            !map.has(pair[0])
          ) {
            map.set(pair[0], pair[1].trim())
          }
        }
      } catch {
        // 单条 kv 值损坏忽略
      }
    }
  } catch {
    // kv 表异常不影响主统计
  }
  return map
}

export class FreecodeAdapter implements AgentAdapter {
  readonly id = 'freecode'
  readonly label = 'FreeCode'
  private readonly dbPath = DB_PATH

  constructor(private readonly store: StoreWriter) {}

  detect(): boolean {
    return existsSync(this.dbPath)
  }

  async sync(ctx: SyncContext): Promise<SyncResult> {
    const unchanged: SyncResult = {
      records: 0,
      sessions: 0,
      tools: 0,
      lastTs: ctx.state.lastTs,
      meta: ctx.state.meta
    }
    if (!this.detect()) return unchanged
    const dbStamp = sqliteFileStamp(this.dbPath)
    if (dbStamp && ctx.state.meta.dbStamp === dbStamp) return unchanged
    let db: ReturnType<typeof openReadonlyDb>
    try {
      db = openReadonlyDb(this.dbPath)
    } catch {
      return unchanged
    }
    try {
      // v2 事件库（session_v2 + session_message + session_part）；schema 不符时保持空态不报错
      if (!tableExists(db, 'session_v2') || !tableExists(db, 'session_message')) {
        return unchanged
      }
      const modelNames = readFundedModelNames(db)
      let records = 0
      let sessions = 0
      let tools = 0
      let lastToolTime =
        typeof ctx.state.meta.lastToolTime === 'number' ? ctx.state.meta.lastToolTime : 0

      // 1) 逐请求用量：assistant 消息 + compaction（上下文压缩）消息，二者均带真实 tokens
      if (tableColumns(db, 'session_message').length > 0) {
        const rows = db
          .prepare(
            `SELECT id, session_id, data FROM session_message
             WHERE type IN ('assistant', 'compaction') AND data LIKE '%"tokens"%'`
          )
          .all() as Array<{ id: string; session_id: string | null; data: string }>
        const usage: Parameters<StoreWriter['insertUsage']>[0] = []
        for (const r of rows) {
          let d: FreecodeMessageData
          try {
            d = JSON.parse(r.data) as FreecodeMessageData
          } catch {
            continue
          }
          const t = d.tokens
          if (!t) continue
          const input = num(t.input)
          const output = num(t.output)
          const reasoning = num(t.reasoning)
          const cacheRead = num(t.cache?.read)
          const cacheWrite = num(t.cache?.write)
          const total = input + output + reasoning + cacheRead + cacheWrite
          if (total <= 0) continue
          const ts = typeof d.time?.created === 'number' && d.time.created > 0 ? d.time.created : null
          if (ts == null) continue // 进行中的消息无完成时 tokens，下一轮同步补读
          const modelRef: FreecodeModelRef = d.model ?? {}
          usage.push({
            agent: this.id,
            model: formatModel(modelRef, modelNames),
            provider: typeof modelRef.providerID === 'string' ? modelRef.providerID : 'freecode',
            ts,
            inputTokens: input,
            outputTokens: output,
            reasoningTokens: reasoning,
            cacheReadTokens: cacheRead,
            cacheWriteTokens: cacheWrite,
            sessionId: r.session_id,
            dedupeKey: `freecode:msg:${r.id}`,
            isEstimated: false
          })
        }
        if (usage.length > 0) records = this.store.insertUsage(usage)
      }

      // 2) 会话：title 为占位词时回退首条用户消息文本；projectDir 取 directory → project.worktree
      if (tableColumns(db, 'session_v2').length > 0) {
        const hasWorktree =
          tableExists(db, 'project') && tableColumns(db, 'project').includes('worktree')
        const sql = hasWorktree
          ? `SELECT s.id, s.title, s.directory, p.worktree AS worktree, s.model, s.time_created, s.time_updated
             FROM session_v2 s LEFT JOIN project p ON p.id = s.project_id`
          : `SELECT id, title, directory, NULL AS worktree, model, time_created, time_updated FROM session_v2`
        const rows = db.prepare(sql).all() as unknown as FreecodeSessionRow[]
        const firstUserStmt =
          tableColumns(db, 'session_message').length > 0
            ? db.prepare(
                `SELECT data FROM session_message WHERE session_id = ? AND type = 'user' ORDER BY seq ASC LIMIT 1`
              )
            : null
        const sessionRows: Parameters<StoreWriter['upsertSessions']>[0] = []
        for (const s of rows) {
          let title: string | null =
            typeof s.title === 'string' && !isPlaceholderTitle(s.title) ? s.title.trim() : null
          if (!title && firstUserStmt) {
            const fm = firstUserStmt.get(s.id) as { data?: string } | undefined
            if (fm?.data) {
              try {
                const ud = JSON.parse(fm.data) as { text?: unknown }
                title = titleFromUserText(ud.text)
              } catch {
                // 首条用户消息无法解析：保持空标题
              }
            }
          }
          const modelRef = parseModelRef(s.model)
          sessionRows.push({
            agent: this.id,
            sessionId: s.id,
            title,
            projectDir: s.directory ?? s.worktree ?? null,
            model: modelRef ? formatModel(modelRef, modelNames) : null,
            startedAt: s.time_created ?? null,
            updatedAt: s.time_updated ?? null
          })
        }
        if (sessionRows.length > 0) sessions = this.store.upsertSessions(sessionRows)
      }

      // 3) 工具调用：session_part.type='tool'，工具名在 data JSON 的 name 字段
      if (tableColumns(db, 'session_part').length > 0) {
        const partRows = db
          .prepare(
            `SELECT message_id, session_id, ordinal, call_id, time_created, data
             FROM session_part
             WHERE type = 'tool' AND time_created > ?
             ORDER BY time_created ASC
             LIMIT 20000`
          )
          .all(lastToolTime) as unknown as FreecodePartRow[]
        const toolRows: Parameters<StoreWriter['insertToolCalls']>[0] = []
        for (const p of partRows) {
          let name = 'tool'
          if (p.data) {
            try {
              const pd = JSON.parse(p.data) as { name?: unknown }
              if (typeof pd.name === 'string' && pd.name.trim()) name = pd.name.trim()
            } catch {
              // 非 JSON part：回退通用工具名
            }
          }
          const ts = typeof p.time_created === 'number' ? p.time_created : null
          const uniq = p.call_id || `${p.message_id ?? ''}:${p.ordinal ?? 0}`
          toolRows.push({
            agent: this.id,
            toolName: name.slice(0, 200),
            ts,
            sessionId: p.session_id ?? null,
            dedupeKey: `freecode:tool:${p.session_id ?? ''}:${uniq}`
          })
          if (ts != null && ts > lastToolTime) lastToolTime = ts
        }
        if (toolRows.length > 0) tools = this.store.insertToolCalls(toolRows)
      }

      return {
        records,
        sessions,
        tools,
        lastTs: ctx.now,
        meta: { ...ctx.state.meta, lastToolTime, ...(dbStamp ? { dbStamp } : {}) }
      }
    } finally {
      db.close()
    }
  }
}