import { execFile } from 'node:child_process'
import { readFileSync, readdirSync, readlinkSync } from 'node:fs'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const LOOKUP_TIMEOUT_MS = 2500

export type CallerRole = 'human' | 'agent'

export interface LocalCallerResult {
  role: CallerRole
  reason: string
  pid?: number
}

export interface LocalCallerInspector {
  classifyTcpCaller(remotePort: number, localPort: number): Promise<LocalCallerResult>
}

interface ProcInfo {
  pid: number
  ppid: number
  command: string
}

async function inspectMacOs(remotePort: number, servicePid: number): Promise<LocalCallerResult> {
  // Find process(es) holding the client end of the local TCP connection.
  const { stdout: lsofOut } = await execFileAsync(
    'lsof',
    ['-nP', '-a', '-iTCP', '-sTCP:ESTABLISHED', '-F', 'pn'],
    { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 2 * 1024 * 1024 },
  )

  const portToken = `:${remotePort}->`
  const candidatePids: number[] = []
  let currentPid: number | null = null
  for (const line of lsofOut.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1))
      currentPid = Number.isInteger(parsed) ? parsed : null
    } else if (line.startsWith('n') && currentPid !== null && line.includes(portToken)) {
      if (currentPid !== servicePid && !candidatePids.includes(currentPid)) {
        candidatePids.push(currentPid)
      }
    }
  }

  if (candidatePids.length === 0) {
    return { role: 'agent', reason: 'peer-not-found-fail-closed' }
  }

  const { stdout: psOut } = await execFileAsync(
    'ps',
    ['-ax', '-o', 'pid=,ppid=,command='],
    { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
  )
  const procs = new Map<number, ProcInfo>()
  for (const rawLine of psOut.split('\n')) {
    const match = rawLine.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)
    if (!match) continue
    const pid = Number(match[1])
    const ppid = Number(match[2])
    procs.set(pid, { pid, ppid, command: match[3] || '' })
  }

  for (const startPid of candidatePids) {
    let cursor: number | undefined = startPid
    const visited = new Set<number>()
    while (cursor !== undefined && cursor > 1 && !visited.has(cursor)) {
      visited.add(cursor)
      if (cursor === servicePid) {
        return { role: 'agent', reason: 'descendant-of-dao-service', pid: startPid }
      }
      const info = procs.get(cursor)
      if (!info) break
      if (info.command.includes('DAO_AGENT_RUN=')) {
        return { role: 'agent', reason: 'agent-command-marker', pid: startPid }
      }
      cursor = info.ppid
    }
  }

  return { role: 'human', reason: 'external-local-process', pid: candidatePids[0] }
}

function findLinuxSocketInode(remotePort: number, localPort: number): string | null {
  const remoteHex = remotePort.toString(16).toUpperCase().padStart(4, '0')
  const localHex = localPort.toString(16).toUpperCase().padStart(4, '0')
  for (const tablePath of ['/proc/net/tcp', '/proc/net/tcp6']) {
    try {
      const content = readFileSync(tablePath, 'utf8')
      for (const line of content.split('\n').slice(1)) {
        const cols = line.trim().split(/\s+/)
        if (cols.length < 10) continue
        const srcPort = cols[1]?.split(':')[1]?.toUpperCase()
        const dstPort = cols[2]?.split(':')[1]?.toUpperCase()
        // Client side has local_address = remotePort, rem_address = localPort.
        if (srcPort === remoteHex && dstPort === localHex) {
          return cols[9] || null
        }
      }
    } catch {
      // Ignore missing IPv6 table.
    }
  }
  return null
}

function inspectLinux(remotePort: number, localPort: number, servicePid: number): LocalCallerResult {
  const inode = findLinuxSocketInode(remotePort, localPort)
  if (!inode) return { role: 'agent', reason: 'inode-not-found-fail-closed' }

  const targetLink = `socket:[${inode}]`
  let matchedPid: number | null = null
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (pid === servicePid) continue
    try {
      for (const fd of readdirSync(`/proc/${entry}/fd`)) {
        try {
          if (readlinkSync(`/proc/${entry}/fd/${fd}`) === targetLink) {
            matchedPid = pid
            break
          }
        } catch { /* ignore */ }
      }
    } catch { /* ignore inaccessible pid */ }
    if (matchedPid !== null) break
  }

  if (matchedPid === null) {
    return { role: 'agent', reason: 'pid-not-found-fail-closed' }
  }

  // Check process environment for DAO_AGENT_RUN marker (survives setsid/double-fork).
  try {
    const envRaw = readFileSync(`/proc/${matchedPid}/environ`, 'utf8')
    if (envRaw.split('\0').some(v => v.startsWith('DAO_AGENT_RUN='))) {
      return { role: 'agent', reason: 'agent-env-marker', pid: matchedPid }
    }
  } catch { /* ignore */ }

  // Walk process tree upward to see if descended from Dao service.
  let cursor = matchedPid
  const visited = new Set<number>()
  while (cursor > 1 && !visited.has(cursor)) {
    visited.add(cursor)
    if (cursor === servicePid) {
      return { role: 'agent', reason: 'descendant-of-dao-service', pid: matchedPid }
    }
    try {
      const stat = readFileSync(`/proc/${cursor}/stat`, 'utf8')
      const afterComm = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)
      const ppid = Number(afterComm[1])
      if (!Number.isInteger(ppid) || ppid <= 1) break
      cursor = ppid
    } catch {
      break
    }
  }

  return { role: 'human', reason: 'external-local-process', pid: matchedPid }
}

export function createLocalCallerInspector(options: { enabled?: boolean; servicePid?: number } = {}): LocalCallerInspector {
  const enabled = options.enabled ?? true
  const servicePid = options.servicePid ?? process.pid

  return {
    async classifyTcpCaller(remotePort: number, localPort: number): Promise<LocalCallerResult> {
      if (!enabled) return { role: 'human', reason: 'check-disabled' }
      try {
        if (process.platform === 'darwin') {
          return await inspectMacOs(remotePort, servicePid)
        }
        if (process.platform === 'linux') {
          return inspectLinux(remotePort, localPort, servicePid)
        }
        return { role: 'agent', reason: 'unsupported-platform-fail-closed' }
      } catch {
        // Fail-Closed: if kernel lookup errors or times out, downgrade to agent role.
        return { role: 'agent', reason: 'lookup-error-fail-closed' }
      }
    },
  }
}
