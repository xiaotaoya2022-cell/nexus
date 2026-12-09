// 豆包工作（DoubaoWork / Doubao Desktop）适配器：
// 1. 采集 %LOCALAPPDATA%/DoubaoWork/User Data/coding/snapshot/**/*.json（精确的工具调用与项目工作区路径）
// 2. 采集 %LOCALAPPDATA%/DoubaoWork/User Data/Default/IndexedDB/chrome_doubaowork-chat_0.indexeddb.leveldb/*.{ldb,log}
//    内置零依赖 Snappy 解压器解包 Chromium IndexedDBValueWrapper（0xff 0x11 0x02），
//    提取 inner_log_id（前 14 位精确到秒的时间戳）、model_item_key、conversation_id、workspace 与 context_window_usage。
//    当记录包含 context_window_usage 时取实测输入口径；仅有云端轮次记录时做保守估算并标记 isEstimated: true。

import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type {
  AgentAdapter,
  SyncContext,
  SyncResult,
  StoreWriter
} from '@main/modules/adapter/domain/types'
import { collectFilesAsync } from '../util'

interface DoubaoMeta {
  fileStamps?: Record<string, string>
}

interface DoubaoSessionAcc {
  sessionId: string
  title: string | null
  cwd: string | null
  model: string | null
  startedAt: number | null
  updatedAt: number | null
}

const SNAPPY_WRAP_MARKER = Buffer.from([0xff, 0x11, 0x02])

/** 重组 LevelDB WAL `.log` 的 32KB 分片记录，保证跨分片 Snappy 负载完整解压 */
function reassembleLevelDbWal(buf: Buffer): Buffer[] {
  const BLOCK = 32768
  const records: Buffer[] = []
  let frag: Buffer[] = []
  for (let blockStart = 0; blockStart < buf.length; blockStart += BLOCK) {
    const blockEnd = Math.min(buf.length, blockStart + BLOCK)
    let p = blockStart
    while (p + 7 <= blockEnd) {
      const len = buf.readUInt16LE(p + 4)
      const type = buf[p + 6]
      p += 7
      if (type === 0 || p + len > blockEnd) break
      const chunk = buf.subarray(p, p + len)
      p += len
      if (type === 1) {
        records.push(chunk)
        frag = []
      } else if (type === 2) {
        frag = [chunk]
      } else if (type === 3) {
        frag.push(chunk)
      } else if (type === 4) {
        frag.push(chunk)
        records.push(Buffer.concat(frag))
        frag = []
      }
    }
  }
  return records
}

function uncompressSnappy(src: Buffer): Buffer | null {
  let pos = 0
  let len = 0
  let shift = 0
  while (pos < src.length && shift < 28) {
    const b = src[pos++]
    len |= (b & 0x7f) << shift
    if ((b & 0x80) === 0) break
    shift += 7
  }
  if (len <= 0 || len > 32 * 1024 * 1024) return null

  const out = Buffer.allocUnsafe(len)
  let op = 0
  while (pos < src.length && op < len) {
    const tag = src[pos++]
    const type = tag & 0x03
    if (type === 0) {
      let litLen = (tag >> 2) + 1
      if (litLen > 60) {
        const extraBytes = litLen - 60
        if (pos + extraBytes > src.length) return null
        litLen = 1
        for (let i = 0; i < extraBytes; i++) {
          litLen += src[pos++] << (i * 8)
        }
      }
      if (pos + litLen > src.length || op + litLen > len) return null
      src.copy(out, op, pos, pos + litLen)
      pos += litLen
      op += litLen
    } else {
      let copyLen = 0
      let offset = 0
      if (type === 1) {
        if (pos >= src.length) return null
        copyLen = ((tag >> 2) & 0x07) + 4
        offset = ((tag & 0xe0) << 3) | src[pos++]
      } else if (type === 2) {
        if (pos + 2 > src.length) return null
        copyLen = (tag >> 2) + 1
        offset = src[pos] | (src[pos + 1] << 8)
        pos += 2
      } else {
        if (pos + 4 > src.length) return null
        copyLen = (tag >> 2) + 1
        offset = (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0
        pos += 4
      }
      if (offset === 0 || offset > op || op + copyLen > len) return null
      for (let i = 0; i < copyLen; i++) {
        out[op] = out[op - offset]
        op++
      }
    }
  }
  return op === len ? out : null
}

/** 归一化豆包 model_item_key（如 person-deepseek-v4-1-flash-261017 → deepseek-v4.1-flash） */
function normalizeDoubaoModel(raw: string | null | undefined): string {
  if (!raw || /^\d+$/.test(raw.trim())) return 'doubao-work'
  let s = raw.trim().toLowerCase()
  s = s.replace(/^person-/, '').replace(/-\d{6}$/, '')
  s = s.replace(/v(\d+)-(\d+)/g, 'v$1.$2')
  s = s.replace(/glm-(\d+)-(\d+)/g, 'glm-$1.$2')
  return s || 'doubao-work'
}

/** 解析 inner_log_id 前 14 位 YYYYMMDDHHmmss 为毫秒时间戳 */
function parseLogIdTimestamp(logId: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(logId)
  if (!m) return null
  const ms = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6])
  ).getTime()
  return Number.isFinite(ms) && ms > 1_600_000_000_000 ? ms : null
}

function fileStamp(filePath: string): string | null {
  try {
    const st = statSync(filePath)
    return `${st.size}:${Math.floor(st.mtimeMs)}`
  } catch {
    return null
  }
}

function inferProjectRoot(filePaths: string[]): string | null {
  if (filePaths.length === 0) return null
  const first = filePaths[0].replace(/\\/g, '/')
  const parts = first.split('/')
  if (parts.length >= 2) {
    // 形如 F:/MEMORA/README.md → F:/MEMORA
    return parts.slice(0, Math.min(2, parts.length - 1)).join('/')
  }
  return dirname(first)
}

export class DoubaoAdapter implements AgentAdapter {
  readonly id = 'doubao'
  readonly label = '豆包工作'

  private readonly localApp = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
  private readonly roamingApp = process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')

  private getDetectPaths(): string[] {
    return [
      join(this.localApp, 'DoubaoWork', 'User Data'),
      join(this.roamingApp, 'DoubaoWork'),
      join(homedir(), 'DoubaoWork'),
      join(this.localApp, 'Doubao', 'User Data')
    ]
  }

  private getSnapshotRoots(): string[] {
    return [
      join(this.localApp, 'DoubaoWork', 'User Data', 'coding', 'snapshot'),
      join(this.localApp, 'Doubao', 'User Data', 'coding', 'snapshot')
    ]
  }

  private getIndexedDbDirs(): string[] {
    return [
      join(
        this.localApp,
        'DoubaoWork',
        'User Data',
        'Default',
        'IndexedDB',
        'chrome_doubaowork-chat_0.indexeddb.leveldb'
      ),
      join(
        this.localApp,
        'Doubao',
        'User Data',
        'Default',
        'IndexedDB',
        'chrome_doubao-chat_0.indexeddb.leveldb'
      )
    ]
  }

  constructor(private readonly store: StoreWriter) {}

  detect(): boolean {
    return this.getDetectPaths().some((p) => existsSync(p))
  }

  async sync(ctx: SyncContext): Promise<SyncResult> {
    if (!this.detect()) {
      return { records: 0, sessions: 0, tools: 0, lastTs: ctx.state.lastTs, meta: ctx.state.meta }
    }

    const meta = (ctx.state.meta as Partial<DoubaoMeta> | undefined) ?? {}
    const fileStamps: Record<string, string> = { ...(meta.fileStamps ?? {}) }
    const result: SyncResult = {
      records: 0,
      sessions: 0,
      tools: 0,
      lastTs: ctx.state.lastTs,
      meta: ctx.state.meta
    }

    const sessions = new Map<string, DoubaoSessionAcc>()
    const usageRows: Parameters<StoreWriter['insertUsage']>[0] = []
    const toolRows: Parameters<StoreWriter['insertToolCalls']>[0] = []
    const seenLogIds = new Set<string>()

    const upsertSession = (
      sid: string,
      patch: { title?: string | null; cwd?: string | null; model?: string | null; ts?: number | null }
    ): void => {
      const prev = sessions.get(sid) ?? {
        sessionId: sid,
        title: null,
        cwd: null,
        model: null,
        startedAt: null,
        updatedAt: null
      }
      if (patch.title && !prev.title) prev.title = patch.title
      if (patch.cwd && !prev.cwd) prev.cwd = patch.cwd
      if (patch.model && (!prev.model || prev.model === 'doubao-work')) prev.model = patch.model
      if (patch.ts != null && patch.ts > 0) {
        if (prev.startedAt == null || patch.ts < prev.startedAt) prev.startedAt = patch.ts
        if (prev.updatedAt == null || patch.ts > prev.updatedAt) prev.updatedAt = patch.ts
      }
      sessions.set(sid, prev)
    }

    // 1. 扫描 coding/snapshot/*.json（精确的文件工具调用与项目工作区）
    for (const snapRoot of this.getSnapshotRoots()) {
      if (!existsSync(snapRoot)) continue
      const snapFiles = await collectFilesAsync(snapRoot, '.json', 6)
      for (const file of snapFiles) {
        const stamp = fileStamp(file)
        if (!stamp || fileStamps[file] === stamp) continue
        try {
          const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
            execution?: {
              executionKey?: string
              conversationId?: string
              startedAtMs?: number
              endedAtMs?: number
            }
            files?: Array<{
              absolutePath?: string
              firstSeenAtMs?: number
              firstToolName?: string
              firstToolCallId?: string
            }>
          }
          const exec = parsed.execution
          const sid = exec?.conversationId?.trim()
          if (!sid) {
            fileStamps[file] = stamp
            continue
          }
          const execKey = exec?.executionKey ?? file
          const fileList = Array.isArray(parsed.files) ? parsed.files : []
          const absPaths = fileList
            .map((f) => f.absolutePath)
            .filter((p): p is string => typeof p === 'string' && p.length > 0)
          const cwd = inferProjectRoot(absPaths)
          const baseTs = typeof exec?.startedAtMs === 'number' ? exec.startedAtMs : null

          upsertSession(sid, { cwd, ts: baseTs })
          if (typeof exec?.endedAtMs === 'number') {
            upsertSession(sid, { ts: exec.endedAtMs })
          }

          fileList.forEach((f, idx) => {
            const toolName =
              typeof f.firstToolName === 'string' && f.firstToolName.trim()
                ? f.firstToolName.trim()
                : 'Edit'
            const toolTs =
              typeof f.firstSeenAtMs === 'number' && f.firstSeenAtMs > 0
                ? f.firstSeenAtMs
                : baseTs
            const toolKey = f.firstToolCallId || `${idx}`
            toolRows.push({
              agent: this.id,
              toolName,
              ts: toolTs,
              sessionId: sid,
              dedupeKey: `doubao:tool:${execKey}:${toolKey}`
            })
            if (toolTs != null && toolTs > result.lastTs) result.lastTs = toolTs
          })

          fileStamps[file] = stamp
        } catch {
          // 跳过损坏或写入中的快照
        }
      }
    }

    // 2. 扫描 IndexedDB (.ldb / .log)，解压 Snappy 负载并提取请求/模型/context_window_usage
    for (const idbDir of this.getIndexedDbDirs()) {
      if (!existsSync(idbDir)) continue
      const dbFiles = [
        ...(await collectFilesAsync(idbDir, '.ldb', 1)),
        ...(await collectFilesAsync(idbDir, '.log', 1))
      ].sort()

      for (const file of dbFiles) {
        const stamp = fileStamp(file)
        if (!stamp || fileStamps[file] === stamp) continue
        try {
          const buf = readFileSync(file)
          const chunks: string[] = [buf.toString('utf8')]
          const scanBuffers = file.endsWith('.log') ? [buf, ...reassembleLevelDbWal(buf)] : [buf]

          for (const targetBuf of scanBuffers) {
            let pos = 0
            while ((pos = targetBuf.indexOf(SNAPPY_WRAP_MARKER, pos)) !== -1) {
              const dec = uncompressSnappy(targetBuf.subarray(pos + 3))
              if (dec) chunks.push(dec.toString('utf8'))
              pos += 3
            }
          }

          for (const text of chunks) {
            // 提取所有 inner_log_id 作为独立请求标识（兼容 JSON 键值与 Blink SerializedScriptValue 编码）
            for (const m of text.matchAll(/inner_log_id[^\x20-\x7e":]{0,4}["\s:]{1,6}(\d{14}[A-Z0-9]{8,})/g)) {
              const logId = m[1]
              if (seenLogIds.has(logId)) continue
              seenLogIds.add(logId)

              const ts = parseLogIdTimestamp(logId)
              if (ts == null) continue

              const matchIdx = m.index ?? 0
              const ctxWindow = text.slice(
                Math.max(0, matchIdx - 900),
                Math.min(text.length, matchIdx + 900)
              )

              const modelMatch = /model_item_key[^\x20-\x7e":]{0,4}["\s:]{1,6}([a-z0-9._-]+)/i.exec(ctxWindow)
              const model = normalizeDoubaoModel(modelMatch?.[1])

              const convMatch =
                /conversation_id["\s:]{1,6}(\d{12,22})/.exec(ctxWindow) ??
                /"local_conversation_id"\s*:\s*"(local_\d+)"/.exec(ctxWindow)
              const sessionId = convMatch?.[1] ?? `doubao:${new Date(ts).toISOString().slice(0, 10)}`

              const wsMatch = /"workspace"\s*:\s*"([^"]+)"/.exec(ctxWindow)
              const cwd = wsMatch?.[1]?.replace(/\\\\/g, '/') ?? null

              // 若邻近负载带 context_window_usage 则优先取实测 token
              let inputTokens = 4200
              let outputTokens = 1200
              let isEstimated = true

              const usageMatch =
                /context_window_usage[^\x20-\x7e"]*(\{[^}]*"messages"\s*:\s*\d+[^}]*\})/.exec(
                  ctxWindow
                )
              if (usageMatch) {
                try {
                  const u = JSON.parse(usageMatch[1]) as Record<string, unknown>
                  const sys = typeof u.system_prompt === 'number' ? u.system_prompt : 0
                  const msgs = typeof u.messages === 'number' ? u.messages : 0
                  const skills = typeof u.skills === 'number' ? u.skills : 0
                  const toolsTok = typeof u.tools === 'number' ? u.tools : 0
                  const totalIn = sys + msgs + skills + toolsTok
                  if (totalIn > 0) {
                    inputTokens = totalIn
                    outputTokens = Math.max(400, Math.round(msgs * 0.18))
                    isEstimated = false
                  }
                } catch {
                  // 保底走估算值
                }
              }

              upsertSession(sessionId, { cwd, model, ts })
              usageRows.push({
                agent: this.id,
                model,
                provider: 'doubao',
                ts,
                inputTokens,
                outputTokens,
                reasoningTokens: 0,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                sessionId,
                dedupeKey: `doubao:log:${logId}`,
                isEstimated
              })
              if (ts > result.lastTs) result.lastTs = ts
            }

            // 额外补充仅有 conversation_id + started_at_ms 但没有完整 inner_log_id 的会话元数据
            for (const cm of text.matchAll(/conversation_id.{0,4}?(\d{12,22})/g)) {
              const sid = cm[1]
              const idx = cm.index ?? 0
              const around = text.slice(Math.max(0, idx - 300), Math.min(text.length, idx + 450))
              const tsMatch = /"started_at_ms"\\?\s*:\s*(\d{13})/.exec(around)
              const ts = tsMatch ? Number(tsMatch[1]) : null
              const modelMatch = /"model_item_key"\s*:\s*"([a-z0-9._-]+)"/i.exec(around)
              upsertSession(sid, {
                model: modelMatch ? normalizeDoubaoModel(modelMatch[1]) : undefined,
                ts
              })
            }
          }

          fileStamps[file] = stamp
        } catch {
          // 跳过被占用或读取失败的文件
        }
      }
    }

    if (usageRows.length > 0) {
      result.records += this.store.insertUsage(usageRows)
    }
    if (toolRows.length > 0) {
      result.tools += this.store.insertToolCalls(toolRows)
    }
    if (sessions.size > 0) {
      result.sessions += this.store.upsertSessions(
        [...sessions.values()].map((s) => ({
          agent: this.id,
          sessionId: s.sessionId,
          title: s.title,
          projectDir: s.cwd,
          model: s.model ?? 'doubao-work',
          startedAt: s.startedAt,
          updatedAt: s.updatedAt
        }))
      )
    }

    result.meta = { fileStamps }
    return result
  }
}
