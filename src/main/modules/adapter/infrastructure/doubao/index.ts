// 豆包工作（DoubaoWork / Doubao Desktop）适配器（诚实口径 v3，2026-12-26）：
// 1. LevelDB SSTable `.ldb` 块解压 + WAL `.log` 32KB 分片重组 + Chromium IndexedDBValueWrapper 解包
//    （兼容 0xff 0x11 0x02 二次 Snappy 与 0xff 0x11 0x01 未压缩 Blink SerializedScriptValue），
//    同时解码 UTF-8 / UTF-16LE（0x22 单字节与 0x63 双字节 Blink 字符串），扫描 **全部** 豆包 IndexedDB
//    （chat / text-picker / launcher / background / pip，旧版 chat 也可能残留实测快照）提取：
//    - 真实会话与名称（过滤 local_* / 伪日会话，关联真实项目名）
//    - 实测 context_window_usage（system_prompt + messages + skills + tools，跳过 Blink 长度字节），
//      按 reply_unique_key / logId 去重取最大快照，标记 isEstimated: false
// 2. 采集 %LOCALAPPDATA%/DoubaoWork/User Data/sdk_storage/log/saman_frontend_*.log：
//    - before_message_sending / on_message_session_end：真实调用的模型展示名（model_name，
//      如 "DeepSeek V4.1 Flash" / "Kimi K3.1 Pro"）+ model_item_key → 展示名映射（不再用 slug）
//    - update_message_attr_notify 的 commerce_model_data_v1：创作类调用模型（如 "Seedream 5.5"）
//    - update_section_notify：会话小节名 → 补全缺失的会话标题
//    - cua_agent_tool_call_delivery（精确工具调用 toolName、toolCallID、conversationId 与时间戳）
// 3. 采集 %LOCALAPPDATA%/DoubaoWork/User Data/coding/snapshot/**/*.json（历史 Write/Edit 工具与本地项目目录）。
// 注：豆包工作按「额度点」在云端计费（官方不提供 token 级计量）。实测 context_window_usage 由服务端随回复
//     下发并持久化进 chat / launcher 等 IndexedDB（LevelDB 压缩后旧快照会被丢弃，新回复到来即重新写入，
//     故必须持续全量扫描这些库、按回复取最大快照）。本适配器严格宁缺毋滥：
//     token 只写实测上下文快照，绝不写入硬编码假 token 或伪造模型名。

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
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
  /** 已记录的实测上下文快照最大输入 token，避免重复同步倒退 */
  windowMax?: Record<string, number>
}

interface DoubaoSessionAcc {
  sessionId: string
  title: string | null
  cwd: string | null
  model: string | null
  startedAt: number | null
  updatedAt: number | null
}

interface ContextWindowSnapshot {
  key: string
  logId: string | null
  replyKey: string | null
  convId: string | null
  ts: number
  inputTokens: number
  modelHint: string | null
}

const SNAPPY_WRAP_MARKER = Buffer.from([0xff, 0x11, 0x02])
const SSTABLE_MAGIC_HEX = '57fb808b247547db'

function readVarint64(buf: Buffer, offset: number): [number, number] {
  let val = 0
  let shift = 0
  let pos = offset
  while (pos < buf.length && shift < 56) {
    const b = buf[pos++]
    val += (b & 0x7f) * 2 ** shift
    if ((b & 0x80) === 0) return [val, pos]
    shift += 7
  }
  return [val, pos]
}

function uncompressSnappy(src: Buffer): Buffer | null {
  let pos = 0
  let len = 0
  let shift = 0
  while (pos < src.length && shift < 35) {
    const b = src[pos++]
    len |= (b & 0x7f) * 2 ** shift
    if ((b & 0x80) === 0) break
    shift += 7
  }
  if (len <= 0 || len > 64 * 1024 * 1024) return null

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

function readSstableBlock(buf: Buffer, off: number, size: number): Buffer | null {
  if (off < 0 || size < 0 || off + size >= buf.length) return null
  const type = buf[off + size]
  const payload = buf.subarray(off, off + size)
  if (type === 0) return payload
  if (type === 1) return uncompressSnappy(payload)
  return null
}

/** 完整解析 LevelDB SSTable `.ldb`（同时解压压缩块 type=1 与读取未压缩块 type=0） */
function parseLdbValues(buf: Buffer): Buffer[] {
  if (buf.length < 48) return []
  if (buf.subarray(buf.length - 8).toString('hex') !== SSTABLE_MAGIC_HEX) return []

  const footerPos = buf.length - 48
  const [, p1] = readVarint64(buf, footerPos)
  const [, p2] = readVarint64(buf, p1)
  const [idxOff, p3] = readVarint64(buf, p2)
  const [idxSize] = readVarint64(buf, p3)
  const idxRaw = readSstableBlock(buf, idxOff, idxSize)
  if (!idxRaw || idxRaw.length < 4) return []

  const nIdxRestarts = idxRaw.readUInt32LE(idxRaw.length - 4)
  const idxEnd = idxRaw.length - 4 - nIdxRestarts * 4
  if (idxEnd < 0) return []

  const handles: Array<{ off: number; size: number }> = []
  let iq = 0
  while (iq < idxEnd) {
    const [, q1] = readVarint64(idxRaw, iq)
    const [ns, q2] = readVarint64(idxRaw, q1)
    const [vl, q3] = readVarint64(idxRaw, q2)
    if (q3 + ns + vl > idxEnd) break
    const handleBuf = idxRaw.subarray(q3 + ns, q3 + ns + vl)
    iq = q3 + ns + vl
    const [bOff, h1] = readVarint64(handleBuf, 0)
    const [bSize] = readVarint64(handleBuf, h1)
    handles.push({ off: bOff, size: bSize })
  }

  const values: Buffer[] = []
  for (const h of handles) {
    const blk = readSstableBlock(buf, h.off, h.size)
    if (!blk || blk.length < 4) continue
    const nRestarts = blk.readUInt32LE(blk.length - 4)
    const dEnd = blk.length - 4 - nRestarts * 4
    if (dEnd < 0) continue
    let q = 0
    while (q < dEnd) {
      const [, q1] = readVarint64(blk, q)
      const [ns, q2] = readVarint64(blk, q1)
      const [vl, q3] = readVarint64(blk, q2)
      if (q3 + ns + vl > dEnd) break
      values.push(blk.subarray(q3 + ns, q3 + ns + vl))
      q = q3 + ns + vl
    }
  }
  return values
}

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

/** 解包 Chromium IndexedDBValueWrapper：支持二次 Snappy (0xff 0x11 0x02) 与原始 Blink 值 */
function unwrapIdbValues(val: Buffer): Buffer[] {
  const out: Buffer[] = []
  let pos = 0
  while ((pos = val.indexOf(SNAPPY_WRAP_MARKER, pos)) !== -1) {
    const dec = uncompressSnappy(val.subarray(pos + 3))
    if (dec) out.push(dec)
    pos += 3
  }
  return out.length > 0 ? out : [val]
}

/** 从 Blink SerializedScriptValue 读取紧随键名后的字符串（0x22 单字节 / 0x63 双字节 UTF-16LE） */
function readBlinkStringAfter(buf: Buffer, offset: number): string | null {
  let p = offset
  if (p < buf.length && buf[p] === 0x00) p++
  if (p >= buf.length) return null
  const tag = buf[p++]
  if (tag === 0x22) {
    const [len, next] = readVarint64(buf, p)
    if (len <= 0 || len > 512 || next + len > buf.length) return null
    return buf.subarray(next, next + len).toString('latin1')
  }
  if (tag === 0x63) {
    const [byteLen, next] = readVarint64(buf, p)
    if (byteLen <= 0 || byteLen > 512 || byteLen % 2 !== 0 || next + byteLen > buf.length) return null
    return buf.subarray(next, next + byteLen).toString('utf16le')
  }
  return null
}

/** 归一化豆包模型标识（拒绝纯数字/噪声键名，无法识别时返回 null 而非伪造 doubao-work） */
function normalizeDoubaoModel(raw: string | null | undefined): string | null {
  if (!raw) return null
  let s = raw.trim().toLowerCase()
  if (!s || s.length < 3 || /^\d+$/.test(s)) return null
  if (/^(namec|item_id|officeo|creationo|default_mode|reasoning_effort|auto_tier)/.test(s)) {
    return null
  }
  s = s.replace(/^person-/, '').replace(/-\d{6}$/, '').replace(/-ga$/, '')
  s = s.replace(/_/g, '-')
  s = s.replace(/\s+/g, '-')
  s = s.replace(/v(\d+)-(\d+)/g, 'v$1.$2')
  s = s.replace(/glm-(\d+)-(\d+)/g, 'glm-$1.$2')
  s = s.replace(/qwen(\d+)-(\d+)/g, 'qwen$1.$2')
  s = s.replace(/kimi-k(\d+)-(\d+)/g, 'kimi-k$1.$2')
  s = s.replace(/mimo-v(\d+)-(\d+)/g, 'mimo-v$1.$2')
  s = s.replace(/seedream-(\d+)-(\d+)/g, 'seedream-$1.$2')
  if (!/[a-z]/.test(s) || !/\d|pro|flash|max|mini|lite|preview/.test(s)) return null
  return s
}

/** 官方展示名清洗（日志 model_name / commerce model_names，如 "DeepSeek V4.1 Flash"），原样保留大小写与空格 */
function cleanModelDisplay(raw: string | null | undefined): string | null {
  if (!raw) return null
  const s = raw.trim().replace(/\s+/g, ' ')
  if (s.length < 2 || s.length > 60) return null
  if (/^\d+$/.test(s)) return null
  if (!/[A-Za-z\u4e00-\u9fff]/.test(s)) return null
  if (/^(new chat|untitled|unknown)$/i.test(s)) return null
  return s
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

/** 解析 saman_frontend_YYYY.MMDD.N.log 中的行首时间戳 `[pid:tid:MMDD/HHmmss.SSS:...]` */
function parseFrontendLogTimestamp(line: string, year: number): number | null {
  const m = /:(\d{2})(\d{2})\/(\d{2})(\d{2})(\d{2})\.(\d{3}):/.exec(line)
  if (!m) return null
  const ms = new Date(
    year,
    Number(m[1]) - 1,
    Number(m[2]),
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
    return parts.slice(0, Math.min(2, parts.length - 1)).join('/')
  }
  return dirname(first)
}

function isValidSessionTitle(title: string | null): title is string {
  if (!title) return false
  const t = title.trim()
  if (t.length < 2 || t.length > 80) return false
  if (/^[A-Z0-9]+_[A-Z0-9_]+$/.test(t)) return false // 过滤 ACCESS_COARSE_LOCATION 等全大写常量
  if (/^https?:\/\//i.test(t)) return false
  return true
}

/** 在 Blink buffer 中稳健提取 context_window_usage 的 JSON（兼容 0x5b `[` / 0x5e `^` 等可见 ASCII 长度字节） */
function extractContextWindowJson(s: string, keyPos: number): Record<string, unknown> | null {
  const tail = s.slice(keyPos + 20, keyPos + 260)
  const braceStart = tail.indexOf('{')
  if (braceStart === -1 || braceStart > 12) return null
  const braceEnd = tail.indexOf('}', braceStart)
  if (braceEnd === -1) return null
  try {
    const parsed = JSON.parse(tail.slice(braceStart, braceEnd + 1)) as Record<string, unknown>
    if (typeof parsed.messages === 'number') return parsed
  } catch {
    // 忽略畸形片段
  }
  return null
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

  /** 扫描两代豆包客户端的全部 IndexedDB（chat / text-picker / launcher / background / pip） */
  private getIndexedDbDirs(): string[] {
    const out: string[] = []
    const roots = [
      join(this.localApp, 'DoubaoWork', 'User Data', 'Default', 'IndexedDB'),
      join(this.localApp, 'Doubao', 'User Data', 'Default', 'IndexedDB')
    ]
    for (const root of roots) {
      if (!existsSync(root)) continue
      try {
        for (const name of readdirSync(root)) {
          // chrome_doubaowork-* 与旧版 chrome_doubao-*；排除扩展与无关库
          if (/^chrome_doubao(?:work)?-.+\.indexeddb\.leveldb$/i.test(name)) {
            out.push(join(root, name))
          }
        }
      } catch {
        // 目录不可读：跳过
      }
    }
    return out
  }

  private getFrontendLogDirs(): string[] {
    return [
      join(this.localApp, 'DoubaoWork', 'User Data', 'sdk_storage', 'log'),
      join(this.localApp, 'Doubao', 'User Data', 'sdk_storage', 'log')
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

    const prevMeta = (ctx.state.meta as Partial<DoubaoMeta> | undefined) ?? {}
    const prevStamps: Record<string, string> = { ...(prevMeta.fileStamps ?? {}) }
    const nextStamps: Record<string, string> = {}
    const windowMax: Record<string, number> = { ...(prevMeta.windowMax ?? {}) }

    const result: SyncResult = {
      records: 0,
      sessions: 0,
      tools: 0,
      lastTs: ctx.state.lastTs,
      meta: ctx.state.meta
    }

    const sessions = new Map<string, DoubaoSessionAcc>()
    const convModelMap = new Map<string, string>()
    const logModelMap = new Map<string, string>()
    const logConvMap = new Map<string, string>()
    const localToRemoteConv = new Map<string, string>()
    const toolRows: Parameters<StoreWriter['insertToolCalls']>[0] = []
    const windowSnapshots = new Map<string, ContextWindowSnapshot>()
    const modelEventsByTs: Array<{ ts: number; model: string; creation?: boolean }> = []
    /** 日志学到的 model_item_key → 官方展示名（如 "person-kimi-k3-1-pro-261111" → "Kimi K3.1 Pro"） */
    const keyToName = new Map<string, string>()

    /** key 优先查日志展示名映射；未收录时回退归一化 slug（不再拼造 doubao-work 之类伪模型） */
    const displayForKey = (raw: string | null | undefined): string | null => {
      if (!raw) return null
      const k = raw.trim()
      if (!k) return null
      const known = keyToName.get(k)
      if (known) return known
      return normalizeDoubaoModel(k)
    }

    const resolveConvId = (rawId: string | null | undefined): string | null => {
      if (!rawId) return null
      const trimmed = rawId.trim()
      if (!trimmed) return null
      return localToRemoteConv.get(trimmed) ?? trimmed
    }

    const upsertSession = (
      rawSid: string,
      patch: { title?: string | null; cwd?: string | null; model?: string | null; ts?: number | null }
    ): void => {
      const sid = resolveConvId(rawSid)
      if (!sid) return
      const prev = sessions.get(sid) ?? {
        sessionId: sid,
        title: null,
        cwd: null,
        model: null,
        startedAt: null,
        updatedAt: null
      }
      if (isValidSessionTitle(patch.title ?? null) && !prev.title) prev.title = (patch.title as string).trim()
      if (patch.cwd && !prev.cwd) prev.cwd = patch.cwd
      if (patch.model) {
        prev.model = patch.model
        convModelMap.set(sid, patch.model)
      }
      if (patch.ts != null && patch.ts > 0) {
        if (prev.startedAt == null || patch.ts < prev.startedAt) prev.startedAt = patch.ts
        if (prev.updatedAt == null || patch.ts > prev.updatedAt) prev.updatedAt = patch.ts
      }
      sessions.set(sid, prev)
    }

    // 1. 扫描 sdk_storage/log/saman_frontend_*.log（最新 SSE 工具调用、真实模型名与会话关联）
    //    注意：优先扫描以便先建立准确的 convModelMap / modelEventsByTs 供 IndexedDB 窗口快照关联
    const frontendLogFiles: string[] = []
    for (const logDir of this.getFrontendLogDirs()) {
      if (!existsSync(logDir)) continue
      for (const f of await collectFilesAsync(logDir, '.log', 1)) {
        if (/saman_frontend_\d{4}\.\d{4}\.\d+\.log$/i.test(f)) {
          frontendLogFiles.push(f)
        }
      }
    }
    frontendLogFiles.sort()

    let idbHasChanges = false
    const idbFiles: string[] = []
    for (const idbDir of this.getIndexedDbDirs()) {
      if (!existsSync(idbDir)) continue
      const list = [
        ...(await collectFilesAsync(idbDir, '.ldb', 1)),
        ...(await collectFilesAsync(idbDir, '.log', 1))
      ].sort()
      for (const f of list) {
        idbFiles.push(f)
        const stamp = fileStamp(f)
        if (stamp) {
          nextStamps[f] = stamp
          if (prevStamps[f] !== stamp) idbHasChanges = true
        }
      }
    }

    for (const file of frontendLogFiles) {
      const stamp = fileStamp(file)
      if (!stamp) continue
      nextStamps[file] = stamp
      const changed = prevStamps[file] !== stamp
      // 若 IndexedDB 有更新，则轻量复扫已存在的 frontend 日志仅用于构建内存模型映射
      if (!changed && !idbHasChanges) continue

      const yearMatch = /saman_frontend_(\d{4})\./i.exec(file)
      const year = yearMatch ? Number(yearMatch[1]) : new Date().getFullYear()

      try {
        const text = readFileSync(file, 'utf8')
        const lines = text.split(/\r?\n/)
        for (const line of lines) {
          // 1a. 真实工具调用（cua_agent_tool_call_delivery 含 conversationId + toolCallID + toolName）
          if (changed && line.includes('cua_agent_tool_call_delivery')) {
            const idM = /"toolCallID":"([^"]+)"/.exec(line)
            const nameM = /"toolName":"([^"]+)"/.exec(line)
            const convM = /"conversationId":"(\d{12,22})"/.exec(line)
            if (idM && nameM) {
              const ts = parseFrontendLogTimestamp(line, year)
              const sid = convM?.[1] ?? null
              toolRows.push({
                agent: this.id,
                toolName: nameM[1],
                ts,
                sessionId: sid,
                dedupeKey: `doubao:sse:${idM[1]}`
              })
              if (sid) upsertSession(sid, { ts })
              if (ts != null && ts > result.lastTs) result.lastTs = ts
            }
            continue
          }

          // 1b. 真实模型调用（before_message_sending 发送 / on_message_session_end 完成）：
          //     model_name 即官方展示名（"DeepSeek V4.1 Flash" / "Kimi K3.1 Pro"），并用 model_item_key 建映射
          if (
            line.includes('"eventName":"before_message_sending"') ||
            line.includes('"eventName":"on_message_session_end"')
          ) {
            const mn = cleanModelDisplay(/"model_name":"([^"]*)"/.exec(line)?.[1])
            const mk = /"model_item_key":"([^"]+)"/.exec(line)?.[1] ?? null
            if (mn && mk) keyToName.set(mk, mn)
            const tsRaw = /"query_send_timestamp":(\d{13})/.exec(line)?.[1]
            const ts = tsRaw ? Number(tsRaw) : parseFrontendLogTimestamp(line, year)
            const convId = /"conversation_id":"(\d{12,22})"/.exec(line)?.[1] ?? null
            const model = mn ?? displayForKey(mk)
            if (model) {
              if (convId) {
                const existing = convModelMap.get(convId)
                if (!existing || !/^seedream/i.test(model)) convModelMap.set(convId, model)
                if (changed) upsertSession(convId, { model: convModelMap.get(convId), ts })
              }
              if (ts != null) modelEventsByTs.push({ ts, model })
            }
            if (changed && convId && ts != null) {
              upsertSession(convId, { ts })
              if (ts > result.lastTs) result.lastTs = ts
            }
            continue
          }

          // 1c. 创作类调用（commerce_model_data_v1，如 "Seedream 5.5"）：建立 model_key → 展示名映射
          if (line.includes('update_message_attr_notify') && line.includes('commerce_model_data_v1')) {
            const cmRaw = /"commerce_model_data_v1":"((?:[^"\\]|\\.)*)"/.exec(line)?.[1]
            const convId = /"conv_id":"(\d{12,22})"/.exec(line)?.[1] ?? null
            const tsRaw = /"receivedAtMs":(\d{13})/.exec(line)?.[1]
            const ts = tsRaw ? Number(tsRaw) : null
            if (cmRaw) {
              try {
                const cm = JSON.parse(`"${cmRaw}"`) as {
                  items?: Array<{ value?: string }>
                  tracking_params?: { model_keys?: string[] }
                  model_names?: string[]
                }
                const names = Array.isArray(cm.model_names)
                  ? cm.model_names
                      .map((s) => cleanModelDisplay(s))
                      .filter((s): s is string => s !== null)
                  : []
                const primary =
                  names[0] ??
                  cleanModelDisplay(cm.items?.find((it) => typeof it?.value === 'string')?.value) ??
                  null
                const keys = cm.tracking_params?.model_keys
                if (primary && Array.isArray(keys)) {
                  for (const k of keys) {
                    if (typeof k === 'string' && k.trim()) keyToName.set(k.trim(), primary)
                  }
                }
                if (primary) {
                  if (convId) {
                    // 仅当会话还没有文本模型时补位，避免生图模型覆盖文本模型
                    if (!convModelMap.get(convId)) convModelMap.set(convId, primary)
                    if (changed) upsertSession(convId, { model: convModelMap.get(convId), ts })
                  }
                  if (ts != null) modelEventsByTs.push({ ts, model: primary, creation: true })
                }
              } catch {
                // commerce 属性 JSON 解析失败：忽略该行
              }
            }
            continue
          }

          // 1d. 会话小节名（update_section_notify）→ 补全缺失的会话标题
          if (changed && line.includes('update_section_notify')) {
            const convId = /"conversation_id":"(\d{12,22})"/.exec(line)?.[1]
            const nm = /"section_name":"((?:[^"\\]|\\.)*)"/.exec(line)?.[1]
            if (convId && nm) {
              const clean = nm.replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
              if (isValidSessionTitle(clean)) upsertSession(convId, { title: clean })
            }
            continue
          }

          // 1e. 兜底：其余含 model_item_key / model_name / model_keys 的日志行
          if (
            line.includes('model_item_key') ||
            line.includes('model_name') ||
            line.includes('model_keys')
          ) {
            const ts = parseFrontendLogTimestamp(line, year)
            const convM = /"(?:conversation_id|conv_id)":"(\d{12,22})"/.exec(line)
            const keyM =
              /"model_item_key":"([a-zA-Z0-9._-]+)"/.exec(line) ??
              /model_keys\\?":\[\\?"([^"\\]+)/.exec(line)
            const nameM = /"model_name":"([^"]+)"/.exec(line)
            const display = cleanModelDisplay(nameM?.[1])
            if (display && keyM?.[1]) keyToName.set(keyM[1], display)
            const model = display ?? displayForKey(keyM?.[1])
            if (model) {
              if (convM?.[1]) {
                // 不覆盖为非文本生图模型，除非该会话尚未记录文本模型
                const existing = convModelMap.get(convM[1])
                if (!existing || !/^seedream/i.test(model)) {
                  convModelMap.set(convM[1], model)
                }
                if (changed) {
                  upsertSession(convM[1], {
                    model: convModelMap.get(convM[1]),
                    ts
                  })
                }
              }
              if (ts != null) {
                modelEventsByTs.push({ ts, model })
              }
            }
          }
        }
      } catch {
        // 跳过读取失败或轮转中的日志
      }
    }

    // 2. 扫描 coding/snapshot/*.json（历史 Write/Edit 工具调用与项目目录）
    for (const snapRoot of this.getSnapshotRoots()) {
      if (!existsSync(snapRoot)) continue
      const snapFiles = await collectFilesAsync(snapRoot, '.json', 6)
      for (const file of snapFiles) {
        const stamp = fileStamp(file)
        if (!stamp) continue
        nextStamps[file] = stamp
        if (prevStamps[file] === stamp) continue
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
          if (!sid) continue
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
        } catch {
          // 跳过写入中或损坏快照
        }
      }
    }

    // 3. 完整解析 IndexedDB SSTable (.ldb) 与 WAL (.log)（含块 Snappy 解压、Blink 解包与 UTF-16LE）
    for (const file of idbFiles) {
      if (!idbHasChanges) break
      const stamp = nextStamps[file]
      if (!stamp) continue
      // 若没有任何 .ldb/.log 变化则跳过；否则全量重建当前 IndexedDB 视图以保证跨文件关联正确
      try {
        const buf = readFileSync(file)
        const payloadBuffers: Buffer[] = []

        if (file.endsWith('.ldb')) {
          for (const val of parseLdbValues(buf)) {
            for (const dec of unwrapIdbValues(val)) {
              payloadBuffers.push(dec)
            }
          }
        } else {
          for (const rec of reassembleLevelDbWal(buf)) {
            for (const dec of unwrapIdbValues(rec)) {
              payloadBuffers.push(dec)
            }
          }
        }

        const nameKeyBuf = Buffer.from([0x22, 0x04, 0x6e, 0x61, 0x6d, 0x65]) // "name"
        const convKeyBuf = Buffer.from('conversation_id')

        for (const pBuf of payloadBuffers) {
          const utf8 = pBuf.toString('utf8')

          // 3a. 提取会话列表里的真实分组/会话名称（如 MEMORA / DeepSeek casual chat / 抖音账号涨粉运营）
          if (utf8.includes('conversationsA') || utf8.includes('conversation-list-data')) {
            let nPos = 0
            while ((nPos = pBuf.indexOf(nameKeyBuf, nPos)) !== -1) {
              const title = readBlinkStringAfter(pBuf, nPos + nameKeyBuf.length)
              if (isValidSessionTitle(title)) {
                const cIdx = pBuf.indexOf(convKeyBuf, nPos + nameKeyBuf.length)
                if (cIdx !== -1 && cIdx - nPos < 260) {
                  const slice = pBuf.subarray(cIdx, Math.min(pBuf.length, cIdx + 60)).toString('latin1')
                  const cm = /(\d{12,22})/.exec(slice)
                  if (cm?.[1]) upsertSession(cm[1], { title })
                }
              }
              nPos += nameKeyBuf.length
            }
          }

          // 3b. 收集 local_conversation_id ↔ numeric conversation_id 映射、inner_log_id → model/conv 映射
          const textsToScan: string[] = [utf8]
          if (pBuf.includes(Buffer.from('i\0n\0n\0e\0r\0_\0l\0o\0g\0_\0i\0d\0', 'latin1'))) {
            textsToScan.push(pBuf.toString('utf16le'))
            if (pBuf.length > 1) textsToScan.push(pBuf.subarray(1).toString('utf16le'))
          }

          for (const text of textsToScan) {
            for (const pair of text.matchAll(
              /conversation_id[^\d]{0,8}(\d{12,22})[\s\S]{0,400}?local_conversation_id[\s\S]{0,8}?(local_\d+)/g
            )) {
              localToRemoteConv.set(pair[2], pair[1])
            }
            for (const pair of text.matchAll(
              /local_conversation_id[\s\S]{0,8}?(local_\d+)[\s\S]{0,400}?conversation_id[^\d]{0,8}(\d{12,22})/g
            )) {
              localToRemoteConv.set(pair[1], pair[2])
            }

            // 收集 inner_log_id 对应的真实模型与会话元数据（不再写入 4200/1200 假 token）
            for (const lm of text.matchAll(
              /inner_log_id[^\d]{0,8}(\d{14}[A-Z0-9]{10,})/g
            )) {
              const logId = lm[1]
              const idx = lm.index ?? 0
              const around = text.slice(Math.max(0, idx - 1200), Math.min(text.length, idx + 1200))
              const ts = parseLogIdTimestamp(logId)
              const mkMatch = /model_item_key[^a-zA-Z]{0,8}([a-zA-Z][a-zA-Z0-9._-]{3,50})/.exec(around)
              const model = displayForKey(mkMatch?.[1])
              if (model) logModelMap.set(logId, model)

              const convMatch =
                /conversation_id[^\d]{0,8}(\d{12,22})/.exec(around) ??
                /local_conversation_id[\s\S]{0,8}?(local_\d+)/.exec(around)
              const sid = resolveConvId(convMatch?.[1])
              if (sid) {
                logConvMap.set(logId, sid)
                upsertSession(sid, { model, ts })
              }
            }

            // 3c. 提取实测 context_window_usage 快照（修复 Blink 0x5b/0x5e 长度字节正则 Bug）
            let uPos = 0
            while ((uPos = text.indexOf('context_window_usage', uPos)) !== -1) {
              const u = extractContextWindowJson(text, uPos)
              uPos += 20
              if (!u) continue

              const sys = typeof u.system_prompt === 'number' ? u.system_prompt : 0
              const msgs = typeof u.messages === 'number' ? u.messages : 0
              const skills = typeof u.skills === 'number' ? u.skills : 0
              const toolsTok = typeof u.tools === 'number' ? u.tools : 0
              const totalIn = sys + msgs + skills + toolsTok
              if (totalIn <= 0) continue

              // 消息 ext 为按键名排序的大 JSON 字符串（context_window_usage 与 inner_log_id 可相距数万字符），
// 需在 ±60KB 窗口内按「最近距离」归属 inner_log_id / reply_unique_key / conversation_id
              const wStart = Math.max(0, uPos - 60000)
              const wEnd = Math.min(text.length, uPos + 60000)
              const wide = text.slice(wStart, wEnd)
              const center = uPos - wStart
              const nearestByRe = (re: RegExp): string | null => {
                let best: { v: string; d: number } | null = null
                let m: RegExpExecArray | null
                re.lastIndex = 0
                while ((m = re.exec(wide)) !== null) {
                  const d = Math.abs(m.index - center)
                  if (!best || d < best.d) best = { v: m[1], d }
                  if (m.index === re.lastIndex) re.lastIndex++
                }
                return best?.v ?? null
              }
              const logId = nearestByRe(/inner_log_id[^\d]{0,8}(\d{14}[A-Z0-9]{10,})/g)
              const replyKey = nearestByRe(/reply_unique_key[^0-9a-f]{0,8}([0-9a-f-]{36})/g)
              const convRaw = nearestByRe(/conversation_id[^\d]{0,8}(\d{12,22})/g)
              const convId = resolveConvId(convRaw ?? (logId ? logConvMap.get(logId) : null))
              const ts = (logId ? parseLogIdTimestamp(logId) : null) ?? Date.now()
              const key = replyKey ?? logId ?? `ts:${Math.floor(ts / 1000)}`
              const mkM = /model_item_key[^a-zA-Z]{0,8}([a-zA-Z][a-zA-Z0-9._-]{3,50})/.exec(wide)
              const modelHint = displayForKey(mkM?.[1])

              const prevSnap = windowSnapshots.get(key)
              if (!prevSnap || totalIn > prevSnap.inputTokens) {
                windowSnapshots.set(key, {
                  key,
                  logId,
                  replyKey,
                  convId,
                  ts,
                  inputTokens: totalIn,
                  modelHint
                })
              }
            }

            // 3d. 补充仅有 conversation_id + started_at_ms 的会话元数据
            for (const cm of text.matchAll(/conversation_id[^\d]{0,8}(\d{12,22})/g)) {
              const sid = resolveConvId(cm[1])
              if (!sid) continue
              const idx = cm.index ?? 0
              const around = text.slice(Math.max(0, idx - 300), Math.min(text.length, idx + 450))
              const tsMatch = /"started_at_ms"\\?\s*:\s*(\d{13})/.exec(around)
              const wsMatch = /"workspace"\\?\s*:\s*\\?"([^"\\]+(?:\\\\[^"\\]+)*)/.exec(around)
              const mkMatch = /model_item_key[^a-zA-Z]{0,8}([a-zA-Z][a-zA-Z0-9._-]{3,50})/.exec(around)
              const ts = tsMatch ? Number(tsMatch[1]) : null
              const cwd = wsMatch?.[1]?.replace(/\\\\/g, '/') ?? null
              const model = displayForKey(mkMatch?.[1])
              upsertSession(sid, { cwd, model, ts })
            }
          }
        }
      } catch {
        // 跳过写入中或被独占的文件
      }
    }

    // 4. 将实测 context_window_usage 写入 usage_records（匹配真实模型名，outputTokens 如实置 0）
    const resolveNearestModelByTs = (ts: number): string | null => {
      let best: { diff: number; model: string } | null = null
      for (const ev of modelEventsByTs) {
        if (ev.creation || /^seedream/i.test(ev.model)) continue
        const diff = Math.abs(ev.ts - ts)
        if (diff <= 30 * 60_000 && (!best || diff < best.diff)) {
          best = { diff, model: ev.model }
        }
      }
      return best?.model ?? null
    }

    const usageRows: Parameters<StoreWriter['insertUsage']>[0] = []
    for (const snap of windowSnapshots.values()) {
      const prevMax = windowMax[snap.key] ?? 0
      if (snap.inputTokens <= prevMax) continue
      windowMax[snap.key] = snap.inputTokens

      const resolvedModel =
        snap.modelHint ??
        (snap.logId ? logModelMap.get(snap.logId) ?? null : null) ??
        (snap.convId ? convModelMap.get(snap.convId) ?? null : null) ??
        resolveNearestModelByTs(snap.ts) ??
        'unknown'

      if (snap.convId) {
        upsertSession(snap.convId, { model: resolvedModel === 'unknown' ? null : resolvedModel, ts: snap.ts })
      }

      // 固定 dedupeKey：同一 reply_unique_key / logId 绝不重复记账
      usageRows.push({
        agent: this.id,
        model: resolvedModel,
        provider: 'doubao',
        ts: snap.ts,
        inputTokens: snap.inputTokens,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        sessionId: snap.convId,
        dedupeKey: `doubao:ctx:${snap.key}`,
        isEstimated: false
      })
      if (snap.ts > result.lastTs) result.lastTs = snap.ts
    }

    if (usageRows.length > 0) {
      result.records += this.store.insertUsage(usageRows)
    }
    if (toolRows.length > 0) {
      result.tools += this.store.insertToolCalls(toolRows)
    }
    if (sessions.size > 0) {
      result.sessions += this.store.upsertSessions(
        [...sessions.values()]
          .filter((s) => !s.sessionId.startsWith('local_') && !s.sessionId.startsWith('doubao:'))
          .map((s) => ({
            agent: this.id,
            sessionId: s.sessionId,
            title: s.title,
            projectDir: s.cwd,
            model: s.model ?? convModelMap.get(s.sessionId) ?? null,
            startedAt: s.startedAt,
            updatedAt: s.updatedAt
          }))
      )
    }

    result.meta = { fileStamps: nextStamps, windowMax }
    return result
  }
}
