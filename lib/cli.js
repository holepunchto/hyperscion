const {
  command,
  flag,
  arg,
  rest,
  summary,
  description,
  hiddenFlag,
  hiddenCommand,
  sloppy,
  bail
} = require('paparam')
const z32 = require('z32')
const b4a = require('b4a')
const c = require('compact-encoding')
const fs = require('bare-fs/promises')
const path = require('bare-path')
const unixPathResolve = require('unix-path-resolve')
const process = require('bare-process')
const os = require('bare-os')
const crypto = require('hypercore-crypto')
const { spawn } = require('bare-subprocess')
const { selfCommand } = require('./self')
const Corestore = require('corestore')
const driveEntry = require('hyperdrive/lib/encoding')
const Context = require('./context')
const Repo = require('./repo')
const abi = require('./abi')
const Network = require('./net')
const hubs = require('./hubs')
const service = require('./service')
const Watcher = require('./watch')
const merge = require('./merge')
const claims = require('./claims')
const importGit = require('./import-git')
// OTA updates for `hs seed --updates`, handed in by bin.mjs (setUpdates): requiring
// ./updates here would pull pear-runtime, and a Windows-only addon, into every bundle of this
// module, including the worker threads `hs ui` runs commands on
let startUpdates = null
const { isUnavailable } = require('./workspace')
const rules = require('./rules')
const { Ignorer } = require('./ignore')
const help = require('./help')
const checks = require('./checks')
const VERSION = require('../package.json').version
const keysMod = require('./keys')
const blame = require('./blame')
const { TARGET_PROPOSAL, TARGET_CHANGESET } = keysMod

// --json commands print one object of their own: the human lines are held back (quietOut)
let QUIET = false
const out = (...a) => {
  if (!QUIET) console.log(...a)
}
const json = (obj) => console.log(JSON.stringify(obj))
const warn = (...a) => console.error(...a)

// Raw output, written as is (diffs, file bytes, the agent brief). On Windows, a write to a
// stdout pipe that a libuv parent made (node, bare: every agent harness) never completes:
// hs printed nothing and never exited. A synchronous write to fd 1 does complete. A terminal
// keeps the tty stream, which writes UTF-8 to the console correctly.
function writeRaw(data) {
  if (Bare.platform !== 'win32' || process.stdout.isTTY) return process.stdout.write(data)
  const buf = typeof data === 'string' ? b4a.from(data) : data
  const fsSync = require('bare-fs')
  for (let at = 0; at < buf.byteLength;) at += fsSync.writeSync(1, buf, at, buf.byteLength - at)
}
const short = (buf) => z32.encode(buf).slice(0, 10)

const FETCH_TIMEOUT = 15_000
// agents must not start seeds of their own (it locks their worktree): point at the team's holder
const HOLDER_HINT =
  'no online peer holds it. It comes back when the team hub (`hs seed`, run by the team ' +
  "owner) or a teammate's running `hs watch` is online; `hs doctor` shows who is reachable"

// HS_BOOTSTRAP=host:port,host:port selects a private DHT (tests, airgapped setups)
function bootstrap() {
  const env = process.env.HS_BOOTSTRAP
  if (!env) return null
  return env.split(',').map((s) => {
    const [host, port] = s.split(':')
    return { host, port: Number(port) }
  })
}

function blindPeers(config) {
  return (config.blindPeers || []).map((k) => z32.decode(k))
}

async function online(ctx, opts = {}) {
  // the command already holds a connection (mainLocal): share it; withRepo closes it
  if (ctx.net && !ctx.net.closing && !Object.keys(opts).length) return shared(ctx.net)
  if (ctx.readOnly) {
    const busy = await Context.busy(ctx.root)
    const err = new Error(
      `this needs the network, and ${busy ? '`hs ' + busy.command + '`' : 'another hs process'} ` +
        'is using this worktree; run it again when that finishes'
    )
    err.code = 'WORKTREE_BUSY'
    throw err
  }
  const net = new Network(ctx.repo, {
    bootstrap: bootstrap(),
    blindPeers: blindPeers(ctx.config),
    server: false,
    ...opts
  })
  await net.ready()
  return net
}

function shared(net) {
  return new Proxy(net, {
    get(target, prop) {
      if (prop === 'close') return () => Promise.resolve()
      const v = target[prop]
      return typeof v === 'function' ? v.bind(target) : v
    }
  })
}

async function pullMain(net, { timeout = FETCH_TIMEOUT, quiet = false } = {}) {
  if (!(await net.waitForPeers({ timeout }))) {
    dlog('pull: no peers')
    if (!quiet) warn('no peers found, using local state')
    return false
  }
  dlog(`pull: peers ${net.connections} holder=${net.holderConnected()}`)
  const settled = await net.settle()
  dlog(`pull: settled=${settled}`)
  // hold the view blocks of what was just applied, while peers are here to serve them
  const gaps = await net.fetchViews().catch(() => -1)
  dlog(`pull: view gaps ${gaps}`)
  return true
}

// pull main and make everything the sparse set needs local (see Workspace.prefetch)
async function pullAndPrefetch(ctx, ws, net, { timeout = FETCH_TIMEOUT } = {}) {
  // callers say what being unreachable means for them (sync: local main; land: local only)
  const connected = await pullMain(net, { timeout, quiet: true })
  ws.io = { timeout: FETCH_TIMEOUT }
  if (!connected) return { connected, fetched: 0, missing: [] }
  const res = await ws.prefetch({ sparse: ctx.config.sparse, timeout: FETCH_TIMEOUT })
  dlog(`prefetch: fetched ${res.fetched} missing ${res.missing.length}`)
  return { connected, ...res }
}

// nobody reachable: say what this machine knows, and what the feed has seen beyond it
async function warnUnreachable(ctx, local) {
  const fed = await Context.readNumber(ctx.root, 'watch.last')
  const ahead = fed !== null && fed > local ? ` (your feed has seen #${fed})` : ''
  warn(`!! no peers reachable: showing local main #${local}${ahead}. Retry \`hs sync\` shortly`)
  process.exitCode = 2
}

function reportMissing(missing) {
  if (!missing.length) return
  warn(`!! ${missing.length} file(s) on main could not be fetched: ${HOLDER_HINT}`)
  for (const m of missing.slice(0, 10)) {
    warn(`     ${m.path}${m.core ? '  (blobs ' + short(m.core) + ')' : ''}`)
  }
  process.exitCode = 2
}

// loud, repeated until `hs sync` restores the land
async function flipBanner(ws) {
  const f = await ws.flipped()
  if (!f) return null
  warn(
    `!! your last land was undone by a concurrent land (${f.status}). Your changes are kept: ` +
      '`hs sync` brings them back and lands them again'
  )
  return f
}

// An undone land that conflicts with what came first: maybe a teammate built the same thing
// on the other side of a split (q0bs: the advice "land it again" nearly put a duplicate over
// a final land). Name who changed those files, and offer keeping theirs.
async function supersededHint(ctx, conflicts, since) {
  if (!conflicts.length) return out('land it again: `hs land`')
  const meta = await ctx.repo.meta()
  const by = []
  for (let seq = Math.max(1, Math.min(since, meta.seq) - 20); seq <= meta.seq; seq++) {
    const cs = await ctx.repo.changeset(seq)
    if (!cs || b4a.equals(cs.writer, ctx.repo.writerKey)) continue
    const files = (cs.files || []).map((f) => f.replace(/^-/, ''))
    if (conflicts.some((p) => files.includes(p))) by.push(`#${seq} ${cs.author || ''}`.trim())
  }
  warn(
    `!! your undone land conflicts with ${by.length ? by.join(', ') : 'what landed first'} ` +
      `in ${conflicts.join(' ')}. If that does the same work, keep theirs: ` +
      `\`hs restore ${conflicts.join(' ')}\` (and drop the rest of yours). Otherwise fix the ` +
      '<<<<<<< markers and `hs land`'
  )
}

// A land reported as #11 can end up as #14 when peers meet (an offline land, or a race
// resolved in someone else's favour). Nothing is lost, but the author was told a number:
// tell them the new one, once.
async function renumberNote(ctx, ws) {
  const reported = await readReported(ctx, ws)
  if (reported === null) return
  const last = await ws.lastLand()
  if (!last || last.status !== 'accepted' || last.seq === reported) return
  out(`your land #${reported} is now #${last.seq} (reordered when peers met; nothing lost)`)
  await writeReported(ctx, ws, last.seq)
}

// the number `land` last reported, per workspace: each workspace has its own last land, so
// one number for the worktree made `ws switch` look like a renumbering
const REPORTED = 'land.reported.json'

async function readReported(ctx, ws) {
  const all = await readReportedAll(ctx)
  return typeof all[ws.name] === 'number' ? all[ws.name] : null
}

async function writeReported(ctx, ws, seq) {
  const all = await readReportedAll(ctx)
  all[ws.name] = seq
  await fs.writeFile(Context.file(ctx.root, REPORTED), JSON.stringify(all) + '\n')
}

async function readReportedAll(ctx) {
  try {
    const all = JSON.parse(await fs.readFile(Context.file(ctx.root, REPORTED), 'utf8'))
    return all && typeof all === 'object' ? all : {}
  } catch {
    return {}
  }
}

// Write the workspace to disk. Content not held locally is fetched by going online; anything
// still unavailable is marked stale (never mistaken for an edit) and reported. Files with local
// edits are never overwritten.
async function materialize(ctx, ws, net = null) {
  const first = await ctx.worktree.checkout(ws)
  dlog(`checkout: written ${first.written} missing ${first.missing.length}`)
  let stats = first

  if (first.missing.length) {
    const own = net === null
    if (own) net = await online(ctx)
    try {
      if (await net.waitForPeers({ timeout: FETCH_TIMEOUT })) {
        const again = await ctx.worktree.checkout(ws, { wait: true, timeout: FETCH_TIMEOUT })
        stats = { ...again, written: first.written + again.written }
      }
    } finally {
      if (own) await net.close()
    }
  }

  if (stats.missing.length) {
    warn(
      `!! ${stats.missing.length} file(s) are behind main (marked stale, not edits): ${HOLDER_HINT}`
    )
    for (const p of stats.missing.slice(0, 10)) warn('     ' + p)
    process.exitCode = 2
  }
  if (stats.unresolved.length) {
    warn(`!! ${stats.unresolved.length} file(s) changed on main but also edited here, left as is:`)
    for (const p of stats.unresolved.slice(0, 10)) warn('     ' + p)
    warn("   keep yours: `hs commit` then `hs sync`; take main's: `hs restore <path>`")
    process.exitCode = 2
  }
  return stats
}

function contentError(err) {
  return err && (err.code === 'CONTENT_UNAVAILABLE' || isUnavailable(err))
}

// run fn with local data first; if something isn't local, go online and retry once
async function withContent(ctx, fn) {
  try {
    return await fn({ wait: false })
  } catch (err) {
    if (!contentError(err)) throw err
  }
  const net = await online(ctx)
  try {
    if (!(await net.waitForPeers({ timeout: FETCH_TIMEOUT }))) {
      throw new Error('not local, and ' + HOLDER_HINT)
    }
    try {
      return await fn({ timeout: FETCH_TIMEOUT })
    } catch (err) {
      if (contentError(err)) throw new Error('content is not available: ' + HOLDER_HINT)
      throw err
    }
  } finally {
    await net.close()
  }
}

// HS_DEBUG_LAND=<file>: phase timings of land/sync (pull, settle, prefetch, check rounds,
// land op, push), appended one line each; the experiment wrappers set it, agents never see it
const DLOG = process.env.HS_DEBUG_LAND || null
const DLOG_T0 = Date.now()
let dlogCmd = '-'
function dlog(what) {
  if (!DLOG) return
  try {
    require('bare-fs').appendFileSync(
      DLOG,
      `${new Date().toISOString()} ${process.pid} ${dlogCmd} +${Date.now() - DLOG_T0}ms ${what}\n`
    )
  } catch {}
}

// readOnly: a command that only reads (status, log, show, ...) still runs while another hs
// command (a land) holds the worktree: on the local data, offline, and it says so
function withRepo(fn, { readOnly = false, checkMain = true } = {}) {
  return async (cmd) => {
    dlogCmd = (cmd && cmd.command && cmd.command.name) || '-'
    dlog('start')
    const ctx = await Context.open(process.cwd(), { allowReadOnly: readOnly })
    try {
      if (checkMain) await mainLocal(ctx)
    } catch (err) {
      await ctx.close().catch(() => {})
      throw err
    }
    if (ctx.readOnly) {
      const busy = await Context.busy(ctx.root)
      const what = busy ? `\`hs ${busy.command}\` (pid ${busy.pid})` : 'another hs process'
      warn(`(${what} is using this worktree: showing local data, offline)`)
    } else {
      await ctx.markBusy((cmd && cmd.command && cmd.command.name) || 'command').catch(() => {})
    }
    // a repo past this build's ABI (lib/abi.js): say so before and after the command (apply
    // can stop mid-command, e.g. during a sync); writes refuse on their own (Repo._append)
    let abiWarned = abiWarn(ctx)
    if (!abiWarned) await ctx.repo.checkGenesis()
    try {
      await fn(ctx, cmd)
      if (!abiWarned) abiWarned = abiWarn(ctx)
    } catch (err) {
      if (!abiWarned && ctx.repo.interrupted) abiWarn(ctx)
      if (err.code === 'CONTENT_UNAVAILABLE') {
        throw new Error(`${err.message}; nothing was changed. ${HOLDER_HINT}`)
      }
      // read-only (another command holds the worktree): what this needs isn't local yet, and
      // fetching it would write (q2s-claims-3: `cat` printed "Batch was not applied")
      if (ctx.readOnly && /Batch was not applied|read.?only/i.test(err.message)) {
        const busy = await Context.busy(ctx.root)
        throw new Error(
          `this needs data that isn't local yet, and ${busy ? '`hs ' + busy.command + '`' : 'another hs process'} ` +
            'is using this worktree; run it again when that finishes'
        )
      }
      throw err
    } finally {
      if (ctx.net) await ctx.net.close().catch(() => {})
      if (!ctx.readOnly) await ctx.saveBase().catch(() => {})
      await ctx.close()
    }
  }
}

const withRepoRead = (fn) => withRepo(fn, { readOnly: true })
// holders (seed, blind-peer) fetch and serve main themselves, and doctor and push are what you
// run when things are wrong: none of them should be stopped by missing view blocks
const withRepoAsIs = (fn) => withRepo(fn, { checkMain: false })

// which surface agents see (the q0 experiment's arms): 'full' (default), 'minimal' (land,
// sync, look, claims and claim; the rest hidden), 'plain' (no hs coordination at all)
function surface() {
  const s = process.env.HS_SURFACE
  return s === 'minimal' || s === 'plain' ? s : 'full'
}

// Main's index must be local before a command reads it. A fast-forward moves the view cores
// ahead of what's downloaded, and if the command that did it ends early (q2h-1: a land killed
// while the hub was down), every later read of main waited for blocks before going online, so
// the event loop drained and each command said "stalled" (a2 lost the run). Fill the gaps from
// peers first, bounded, or say plainly what's missing.
// doctor: this hs and connected peers' (hs/signal/1 hello), and who would stop applying main:
// a peer whose hs can't apply the repo's ABI now, or the next one (`hs upgrade-repo`)
async function versionReport(ctx, net) {
  const peers = [...net.peerVersions.values()]
  const counts = new Map()
  for (const p of peers) {
    const label = `${p.hsVersion || '?'} (ABI <= ${p.maxAbi || 1})`
    counts.set(label, (counts.get(label) || 0) + 1)
  }
  const list = [...counts].map(([label, n]) => (n > 1 ? `${label} x${n}` : label)).join(', ')
  out(`versions     you ${VERSION} (ABI <= ${abi.MAX})${list ? '; peers ' + list : ''}`)
  const repoAbi = (await ctx.repo.genesis()).abi || 1
  const behind = peers.filter((p) => (p.maxAbi || 1) < repoAbi).length
  if (behind) {
    warn(
      `!! ${behind} peer(s) run an hs older than this repo's ABI ${repoAbi}: they stop applying ` +
        'main until they update'
    )
  }
  const next = repoAbi + 1
  const wouldStop = peers.filter((p) => (p.maxAbi || 1) < next).length
  if (next <= abi.MAX && wouldStop) {
    out(
      `             \`hs upgrade-repo\` (to ABI ${next}) would stop ${wouldStop} peer(s) until they update`
    )
  }
}

// the repo moved past this build's ABI: apply stopped, so main here is behind until hs updates
function abiWarn(ctx) {
  const why = ctx.repo && ctx.repo.interrupted
  if (!why) return false
  warn('!! ' + Repo.abiMessage(why))
  if (!process.exitCode) process.exitCode = 2
  return true
}

async function mainLocal(ctx) {
  const missing = ctx.repo.viewCoreGap()
  // the listing reads the view: if it can't finish, treat it as missing too
  const gaps = missing ? 1 : ((await withTimeout(ctx.repo.viewGaps(), 3000)) ?? 1)
  // read-only (another command holds the worktree) can't go online; it shows local data
  if (!gaps || ctx.readOnly) return
  dlog(`main: ${gaps} view core(s) not fully local`)
  // never refuse: most commands read only blocks that are here (q2h-2: refusing when any view
  // core had a gap stopped every land through the outage). Fill what peers can serve, and
  // keep this connection for the whole command, so a read of a missing block is served
  // instead of draining the event loop ("stalled")
  const net = await online(ctx)
  ctx.net = net
  let left = gaps
  if (await net.waitForPeers({ timeout: 5000 })) {
    await net.fetchViews(5000)
    left = ctx.repo.viewCoreGap() ? 1 : ((await withTimeout(ctx.repo.viewGaps(), 3000)) ?? 1)
  }
  dlog(
    `main: view gaps ${gaps} -> ${left}, peers ${net.connections} holder=${net.holderConnected()}`
  )
}

function withTimeout(promise, ms) {
  let timer = null
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const INCOMING_MAX = 25

// how long lands may stay unsettled before feeds and status call the hub out
const HUB_CHECK_MS = 5000
const hubStallMs = () => Number(process.env.HS_HUB_STALL_S || 20) * 1000

// One line per changeset that arrived between two bases, oldest first, skipping our own.
// When there are more than fit, the busiest top-level directories (a swarm's /swarm/, say)
// fold into one summary line each, largest first, until the rest fit: teammates' changesets
// to the code you share are listed instead of hidden behind "... and 220 later". Root files
// (NOTES.md, CONTRACTS.md) and changesets spanning several directories never fold.
async function printIncoming(ctx, from, to, { skipSeq = -1 } = {}) {
  const own = ctx.repo.writerKey
  const all = (await ctx.repo.changesetsBetween(from, to)).filter(
    (cs) => cs.seq !== skipSeq && !b4a.equals(cs.writer, own)
  )
  if (!all.length) return 0
  // changesets only under paths /.hsattributes marks quiet (a swarm's) are a count, not lines
  const attrs = merge.parseAttributes(await mainText(ctx, '/.hsattributes', { wait: false }))
  const list = all.filter((cs) => !merge.quietChangeset(attrs, cs))
  const quiet = all.length - list.length
  if (!list.length) {
    out(`incoming: ${quiet} changeset(s) under quiet paths only (hs log -n ${all.length})`)
    return all.length
  }

  const groups = new Map() // top-level dir -> changesets entirely under it
  for (const cs of list) {
    const dir = topDir(cs)
    if (!dir) continue
    if (!groups.has(dir)) groups.set(dir, [])
    groups.get(dir).push(cs)
  }
  const folded = []
  let shown = list
  for (const [dir, group] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    if (shown.length <= INCOMING_MAX || group.length < 2) break
    folded.push([dir, group])
    shown = shown.filter((cs) => topDir(cs) !== dir)
  }

  out(`incoming from teammates (${list.length})${quiet ? `, +${quiet} under quiet paths` : ''}:`)
  for (const cs of shown.slice(0, INCOMING_MAX)) {
    const files = (cs.files || []).slice(0, 4).join(' ') + (cs.paths > 4 ? ' ...' : '')
    out(`  #${cs.seq} ${await who(ctx.repo, cs)} ${files} :: ${oneLine(cs.message)}`)
  }
  if (shown.length > INCOMING_MAX) {
    out(`  ... and ${shown.length - INCOMING_MAX} later (hs log -n ${all.length})`)
  }
  for (const [dir, group] of folded) {
    const writers = new Set(group.map((cs) => b4a.toString(cs.writer, 'hex'))).size
    out(
      `  ${dir}/: ${group.length} changeset(s) by ${writers} writer(s), ` +
        `#${group[0].seq}..#${group[group.length - 1].seq}, only under ${dir}/ (hs log -n ${all.length})`
    )
  }
  return list.length
}

// the top-level directory every file of a changeset is under ('/src'), or null (root files,
// several directories, or a changeset too big to list all its files)
function topDir(cs) {
  const files = cs.files || []
  if (!files.length || files.length < (cs.paths || 0)) return null
  let dir = null
  for (const f of files) {
    const m = f.replace(/^-/, '').match(/^(\/[^/]+)\//)
    if (!m || (dir && m[1] !== dir)) return null
    dir = m[1]
  }
  return dir
}

// who changed the paths a land collided on: "/NOTES.md (#5 a1)"
// A land that didn't happen: exit 1 (not done), and say where the work is and how to resume.
// `land` commits the worktree first, so the changes now sit in the workspace, not on main.
async function notLanded(ws, why, next) {
  warn(`!! not landed: ${why}`)
  const pending = (await ws.changes().catch(() => [])).map((e) => e.path)
  if (pending.length) {
    const shown =
      pending.slice(0, 6).join(' ') + (pending.length > 6 ? ` +${pending.length - 6} more` : '')
    warn(`   your ${pending.length} changed file(s) are kept, committed but not on main: ${shown}`)
  }
  warn(`   next: ${next}`)
  process.exitCode = 1
}

// merges hs did for you into files you had changed: worth a line, the result is yours to check
// (append-only files like NOTES.md are union-merged on nearly every land: not news)
async function reportMerged(ctx, merged) {
  if (!merged.length) return
  const attrs = merge.parseAttributes(await mainText(ctx, '/.hsattributes', { wait: false }))
  const shown = merged.filter((p) => merge.strategyFor(attrs, p) !== 'union')
  if (!shown.length) return
  out(`merged teammates' changes into your edits: ${await describeUpstream(ctx, shown)}`)
}

async function describeUpstream(ctx, paths) {
  const parts = []
  for (const p of paths.slice(0, 5)) {
    const cs = await ctx.repo.lastChange(p).catch(() => null)
    parts.push(cs ? `${p} (#${cs.seq} ${await who(ctx.repo, cs)})` : p)
  }
  return parts.join(', ') + (paths.length > 5 ? `, +${paths.length - 5} more` : '')
}

// --- review helpers -----------------------------------------------------------------------

const VERDICTS = { approve: 1, changes: 2, comment: 3 }
const VERDICT_NAMES = [null, 'approved', 'requested changes', 'commented']

// a changeset's verified author: the writer's handle, else the free-text author it claimed
async function who(repo, cs) {
  return (await repo.handleOf(cs.writer).catch(() => null)) || cs.author || '-'
}

function splitList(v) {
  if (!v) return []
  return []
    .concat(v)
    .join(',')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean)
}

// "A5" / "a5" (an ask) -> { proposal: 5 }, "27" / "#27" -> { seq: 27 }. Hints print the bare number:
// shells read a word starting with # as a comment (hs wait-final #4 runs as hs wait-final)
function parseTarget(s) {
  const p = String(s).match(/^[Aa](\d+)$/)
  if (p) return { proposal: Number(p[1]) }
  const n = String(s).match(/^#?(\d+)$/)
  if (n) return { seq: Number(n[1]) }
  throw new Error('expected an ask (A5) or a changeset (27), got ' + s)
}

async function namesOf(repo, list) {
  const out = []
  for (const k of list || []) out.push(await repo.nameOf(k))
  return out
}

function includesKey(list, key) {
  return (list || []).some((k) => b4a.equals(k, key))
}

// a small text file from main (e.g. /.hsowners), or '' if absent or not fetchable in time
async function mainText(ctx, file, io = { timeout: FETCH_TIMEOUT }) {
  const drive = ctx.repo.drive()
  try {
    const entry = await drive.entry(file, io)
    if (!entry) return ''
    return b4a.toString((await drive.get(file, io)) || b4a.alloc(0))
  } catch {
    return ''
  } finally {
    await drive.close()
  }
}

// owners (other than me) of the given paths, from /.hsowners: { handle: [paths] }
async function otherOwners(ctx, paths, io) {
  const ownerRules = rules.parseOwners(await mainText(ctx, '/.hsowners', io))
  if (!ownerRules.length) return {}
  const me = await ctx.repo.handleOf(ctx.repo.writerKey)
  const out = {}
  for (const p of paths) {
    const owners = rules.ownersOf(ownerRules, p)
    if (me && owners.includes(me)) continue
    for (const o of owners) (out[o] ||= []).push(p)
  }
  return out
}

// "/a" for "a", "a/" or "/a"; "a,b" is two paths (q0m: leads wrote --paths a,b and --paths a b)
function normalizePaths(list) {
  return list
    .flatMap((p) => String(p).split(','))
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => '/' + p.replace(/^\/+/, '').replace(/\/+$/, ''))
}

function oneLine(msg) {
  return (msg || '').split('\n')[0]
}

const init = command(
  'init',
  summary('Create a new repo in a directory (with --hub, also the team hub that settles lands)'),
  arg('[dir]', 'directory, defaults to cwd'),
  // encrypted by default (decided 2026-11-24, after keet: every room is): blind peers and
  // anyone without the invite see ciphertext. Chosen at creation; it can't change later
  flag(
    '--no-encrypt',
    "don't encrypt the repo's data (for a public repo, e.g. one published over git+pear): anyone with the invite, and any blind peer, can read it"
  ),
  flag('--as <handle>', 'your handle in this repo (default: $USER)'),
  flag('--hub <dir>', "create the team's hub worktree there: an indexer that settles lands"),
  async (cmd) => {
    const root = path.resolve(cmd.args.dir || process.cwd())
    if (await Context.find(root)) throw new Error('already inside a hyperscion worktree')
    const encryptionKey = cmd.flags.encrypt === false ? null : crypto.randomBytes(32)
    const handle = cmd.flags.as || (process.env.USER || '').toLowerCase()
    const named = rules.HANDLE.test(handle) ? handle : null
    if (cmd.flags.hub) {
      const hubDir = path.resolve(cmd.flags.hub)
      const invite = await initWithHub(root, hubDir, encryptionKey, named)
      out('initialized', root)
      out('repo', invite)
      if (named) out('you are', named)
      out(`hub ${hubDir}: the indexer that settles lands; run \`hs seed\` there and keep it online`)
      return
    }
    // a solo repo: its creator is a light bootstrap writer (with no indexer, settlement waits
    // for every writer); a team gets a hub with `--hub`
    const ctx = await Context.create(root, { encryptionKey, bootstrapWeight: 1 })
    try {
      await ctx.workspace()
      if (named) await ctx.repo.addWriter(ctx.repo.writerKey, { handle: named })
      await ctx.saveBase()
      out('initialized', root)
      out('repo', ctx.invite)
      if (named) out('you are', named)
      out('for a team, a hub settles lands: `hs init --hub <dir>` next time, or see docs/start.md')
    } finally {
      await ctx.close()
    }
  }
)

// A team repo (docs/history/finality-site-split.md). The hub's acks pin autobee's order only if it outweighs the
// agents, and autobee caps a grant at the granter's weight, so a throwaway genesis writer of
// weight 2 creates the repo: it grants the hub weight 2 (the indexer), names the owner (a
// plain writer who may mark people human), steps down, and its key is thrown away, so it can
// never write again. A live hub can add a replacement hub at weight 2. All three stores are
// local and replicate in-process (`handover` in lib/hubs.js, shared with `hs hubs new`).
async function initWithHub(root, hubDir, encryptionKey, handle) {
  if (await Context.find(hubDir)) {
    throw new Error(hubDir + ' is already inside a hyperscion worktree')
  }
  const genesis = await hubs.createGenesis(encryptionKey)
  const opts = { key: genesis.ctx.repo.key, encryptionKey, bootstrapWeight: 2 }
  const owner = await Context.create(root, opts)
  const hub = await Context.create(hubDir, opts)
  try {
    await owner.workspace()
    await hub.workspace()
    await hubs.handover(genesis.ctx, owner, hub, handle)
    await owner.saveBase()
    await hub.saveBase()
    return owner.invite
  } finally {
    await genesis.close()
    await hub.close()
    await owner.close()
  }
}

const status = command(
  'status',
  summary('Your edits, unlanded work, lands not yet final, and reviews waiting for you'),
  flag('--ignored', 'also list the files .gitignore and .hsignore keep out of lands'),
  withRepoRead(async (ctx, cmd) => {
    const ws = await ctx.workspace()
    await catchUp(ctx)
    await printStatusHeader(ctx, ws)
    const { rows, pending, unlanded } = await statusRows(ctx, ws)
    for (const r of rows) {
      if (r.heading) out(r.heading)
      else out(`  ${r.status.padEnd(9)} ${r.path}${r.note ? '  (' + r.note + ')' : ''}`)
    }
    if (!pending.length && !unlanded.length && !pending.stale.length) out('clean')
    if (cmd.flags.ignored) await printIgnored(ctx, ws, pending.ignored)
  })
)

// status's lines above the files: workspace, last land, warnings, lands not final, reviews
// (hs ui shows them in its Status panel; renumber: false there, the note is told once)
async function printStatusHeader(ctx, ws, { renumber = true } = {}) {
  out(`workspace ${ws.name} (base #${ws.state.base.seq})`)
  await printAhead(ctx)
  // `hs pull`/`fetch` (or a feed) moved main on, and this workspace hasn't taken it in yet
  const mainSeq = (await ctx.repo.meta()).seq
  const behind = mainSeq - ws.state.base.seq
  if (behind > 0) {
    out(`main is at #${mainSeq}: \`hs sync\` brings in ${behind} changeset(s)`)
  }

  const last = await ws.lastLand()
  if (last && last.status === 'accepted') {
    const st = await ctx.repo.landStatus(last.seq)
    if (st) {
      const by = await approvedBy(ctx.repo, last.seq)
      out(
        `last land: #${last.seq} ${describeState(st)}${by.length ? ', approved by ' + by.join(', ') : ''}`
      )
    }
  }
  await flipBanner(ws)
  if (renumber) await renumberNote(ctx, ws)
  await warnHubStall(ctx)

  const pendingFinal = await notFinal(ctx, last && last.seq)
  if (pendingFinal.length) {
    out('your lands not final yet:')
    for (const l of pendingFinal) out(l)
  }

  const review = await reviewStatus(ctx)
  if (review.length) {
    out('review:')
    for (const l of review) out(l)
  }
}

// status's file rows: edits on disk, stale copies, committed but unlanded paths, and files
// still carrying conflict markers ({ status, path, note }, and a { heading } before commits)
async function statusRows(ctx, ws) {
  const rows = []
  const pending = await ctx.worktree.status(ws)
  for (const ch of pending) rows.push({ status: ch.status, path: ch.path })
  for (const p of pending.stale) {
    rows.push({ status: 'stale', path: p, note: 'behind main, run hs sync' })
  }

  const unlanded = await ws.changes()
  if (unlanded.length) rows.push({ heading: `${unlanded.length} committed path(s) not landed` })
  for (const e of unlanded) rows.push({ status: e.value ? 'commit' : 'commit-del', path: e.path })

  const marked = await withConflictMarkers(ctx, [
    ...pending.map((ch) => ch.path),
    ...unlanded.map((e) => e.path)
  ])
  for (const p of marked) {
    rows.push({ status: 'CONFLICT', path: p, note: 'still has <<<<<<< markers' })
  }
  return { rows, pending, unlanded }
}

// what ignore rules keep out of lands, and tracked files they'd match (rules only ever skip
// untracked files: a tracked one stays until someone deletes it and lands)
async function printIgnored(ctx, ws, ignored) {
  out(ignored.length ? 'ignored (.gitignore, .hsignore):' : 'nothing ignored')
  for (const p of ignored) out(`  ${'ignored'.padEnd(9)} ${p}`)
  const ignorer = new Ignorer(ctx.root)
  const still = []
  for await (const entry of ws.drive.list('/')) {
    if (await ignorer.ignored(entry.key)) still.push(entry.key)
  }
  if (!still.length) return
  out('tracked, though ignore rules match them (delete and land to stop tracking):')
  for (const p of still) out(`  ${'tracked'.padEnd(9)} ${p}`)
}

// lands that have waited a while to settle: the hub is down or behind
async function warnHubStall(ctx) {
  const meta = await ctx.repo.meta()
  const settled = meta.settled || 0
  if (meta.seq <= settled) return
  const first = await ctx.repo.changeset(settled + 1)
  const age = first && first.time ? Date.now() - first.time : 0
  if (age < hubStallMs()) return
  warn(
    `!! hub not settling: lands after #${settled} have been provisional for ${Math.round(age / 1000)}s ` +
      '(hub down or behind). They still reach teammates and settle when it is back'
  )
  const behind = await indexersBehind(ctx.repo, settled + 1)
  if (behind.length) warn(`   waiting for: ${behind.join(', ')}. ${await replaceHint(ctx)}`)
}

// Replacing a dead hub is the team owner's call (the repo's bootstrap writer, or the writer
// `init --hub` named owner): an agent told to `hs add-writer --indexer` during a two-minute
// outage found it alarming (q2-hs-6)
async function isOwner(ctx) {
  if (b4a.equals(ctx.repo.writerKey, ctx.repo.main.key)) return true
  const w = await ctx.repo.writer(ctx.repo.writerKey)
  return !!(w && w.owner)
}

// a hub settles alone only at autobee weight 2, which only a live hub can grant
// (docs/history/finality-site-split.md): so the next hub comes before the old one goes
async function replaceHint(ctx, name = '<old>') {
  return (await isOwner(ctx))
    ? `If it is gone for good: \`hs remove-writer ${name}\`, and lands then settle on every ` +
        "writer's ack. A replacement settles alone only if a live hub adds it " +
        "(`hs add-writer <new key> --indexer` in the hub's worktree), so add the next hub " +
        'before retiring one'
    : 'Nothing to do: keep working. If it stays down for long, tell the team owner.'
}

// indexers that haven't seen #seq yet
async function indexersBehind(repo, seq) {
  const out = []
  for (const k of await repo.settlers()) {
    if ((await repo.seenBy(k)) < seq) out.push(await repo.nameOf(k))
  }
  return out
}

// files on disk that still carry merge conflict markers (a land would publish them)
async function withConflictMarkers(ctx, paths) {
  const found = []
  for (const p of new Set(paths)) {
    const buf = await fs.readFile(ctx.worktree._abs(p)).catch(() => null)
    if (buf && /^<{7} |^>{7} /m.test(b4a.toString(buf.subarray(0, 1 << 20)))) found.push(p)
  }
  return found
}

// what needs your attention in review: requests to you, your proposals, changes asked of you
async function reviewStatus(ctx) {
  const repo = ctx.repo
  const me = repo.writerKey
  const lines = []
  const mineBy = (list) => list.find((r) => b4a.equals(r.writer, me))

  for (const r of await requestsForMe(ctx)) {
    lines.push(
      `  review requested: #${r.seq} by ${await repo.nameOf(r.author)} :: ${oneLine(r.changeset && r.changeset.message)}` +
        `  (hs show ${r.seq}, then hs review approve ${r.seq}, or hs review changes ${r.seq} -m "...")`
    )
  }
  for (const r of await repo.requests()) {
    const reviews = await repo.reviews(TARGET_CHANGESET, r.seq)
    if (b4a.equals(r.author, me)) {
      for (const rv of reviews) {
        if (rv.verdict !== VERDICTS.changes) continue
        lines.push(
          `  changes requested on your #${r.seq} by ${await repo.nameOf(rv.writer)}: ${rv.comment || ''}`
        )
      }
    }
  }

  for (const p of await repo.proposals()) {
    if (p.statusName === 'landed') continue
    const reviews = await repo.reviews(TARGET_PROPOSAL, p.id)
    if (b4a.equals(p.author, me)) {
      lines.push(
        `  your ask A${p.id} (revision ${p.revision}): ${p.statusName}, ${p.approvals}/${p.quorum} approvals`
      )
      for (const rv of reviews) {
        if (rv.verdict !== VERDICTS.changes || !rv.hash || !b4a.equals(rv.hash, p.hash)) continue
        lines.push(`    changes requested by ${await repo.nameOf(rv.writer)}: ${rv.comment || ''}`)
      }
      if (p.statusName === 'approved') lines.push('    approved: hs land')
    } else if (includesKey(p.reviewers, me)) {
      const mine = mineBy(reviews)
      const current =
        mine && mine.verdict !== VERDICTS.comment && mine.hash && b4a.equals(mine.hash, p.hash)
      if (!current) {
        lines.push(
          `  asked to review: A${p.id} by ${await repo.nameOf(p.author)} :: ${oneLine(p.message)}` +
            `  (hs show A${p.id}, then hs review approve A${p.id}, or hs review changes A${p.id} -m "...")`
        )
      }
    }
  }
  return lines
}

// who approved a landed change (their latest review is an approval)
async function approvedBy(repo, seq) {
  const out = []
  for (const r of await repo.reviews(keysMod.TARGET_CHANGESET, seq).catch(() => [])) {
    if (r.verdict === 1) out.push(await repo.nameOf(r.writer))
  }
  return out
}

function describeState(st) {
  if (st.final) return 'final'
  return `${st.state}, waiting for ${st.waiting.join('; ')}`
}

// my recent lands (other than `skip`) that aren't final yet
async function notFinal(ctx, skip, { scan = 50 } = {}) {
  const me = ctx.repo.writerKey
  const lines = []
  for await (const cs of ctx.repo.log({ limit: scan })) {
    if (cs.seq === skip || !b4a.equals(cs.writer, me)) continue
    const st = await ctx.repo.landStatus(cs.seq)
    if (st && !st.final) lines.push(`  #${cs.seq} ${describeState(st)} :: ${oneLine(cs.message)}`)
  }
  return lines
}

async function commitWorktree(ctx, ws) {
  const res = await ctx.worktree.commit(ws)
  if (res.blocked.length) {
    warn(`!! ${res.blocked.length} file(s) were edited on top of a stale copy and not committed:`)
    for (const p of res.blocked) warn('     ' + p)
    warn("   run `hs sync` to bring in main's version first")
  }
  return res
}

const commitCmd = command(
  'commit',
  summary('Checkpoint your edits in the workspace without landing (land does this for you)'),
  withRepo(async (ctx) => {
    const ws = await ctx.workspace()
    const res = await commitWorktree(ctx, ws)
    out(
      res.committed
        ? `committed ${res.committed} path(s) @ ${short(ws.head().key)}:${ws.head().length}`
        : 'nothing to commit'
    )
    if (res.blocked.length) process.exitCode = 2
  })
)

function printOutcome(outcome) {
  if (outcome.status === 'conflict') {
    out(`conflict on ${outcome.conflicts.length} path(s): ${outcome.conflicts.join(' ')}`)
  } else if (outcome.status !== 'accepted' && outcome.status !== 'empty') {
    out(`rejected: ${outcome.status}${outcome.reason ? ' (' + outcome.reason + ')' : ''}`)
  }
}

const land = command(
  'land',
  summary('Commit and land your work onto main (pulls, rebases and retries, then pushes)'),
  description(
    'Touching paths a teammate owns (/.hsowners) makes it a Show to them; --reviewers picks ' +
      'who to show; --ship skips review. Waits up to 10s for the hub to settle the land.'
  ),
  flag('--message|-m <msg>', 'changeset message (teammates read these)'),
  flag(
    '--reviewers|-r <handles>',
    'Show: land now, ask these teammates to review (comma-separated)'
  ),
  flag('--ship', "Ship: don't ask owners to review even when touching their paths"),
  flag('--ask <id>', "land this approved ask (A5; default: the workspace's own)"),
  flag('--wait-final', 'wait until final, including review of a Show (exit 2 if not by --timeout)'),
  flag('--timeout <seconds>', 'with --wait-final: give up after this long (default 60)'),
  flag('--no-wait', "don't wait for the land to settle"),
  flag('--offline', 'land locally only; teammates see it after your next online command'),
  flag(
    '--check|-c <checks>',
    'check main + your changes first, land only if it passes: checks named in /.hschecks (lint,test) or a command ("npm test")'
  ),
  flag('--skip-checks', "don't run the repo's default checks (/.hschecks) this time"),
  flag('--retries <n>', 'rebase-and-retry attempts when main moved (default 3)'),
  // the minimal surface hides these: a land links itself to its task (TO-FIVE #6)
  (surface() === 'full' ? flag : hiddenFlag)(
    '--task <id>',
    'the task(s) this land completes (docs/TASKS.md; repeatable)'
  ).multiple(),
  flag('--done', 'close the task this land links itself to (the one you lead), not just add to it'),
  (surface() === 'full' ? flag : hiddenFlag)(
    '--under <id>',
    'an approved task this land is part of, without closing it (protected paths; repeatable)'
  ).multiple(),
  hiddenFlag('--online|-o', 'the default; kept so old habits still work'),
  flag(
    '--no-split',
    'when some files need approval (/.hsreview), land nothing instead of the rest (the default lands the rest and asks for review of them)'
  ),
  withRepo(landWithSplit)
)

// --split (TO-FIVE #14: every agent in q2h-3 split by hand): set the protected files aside,
// land the rest, put them back and propose them to whoever /.hsreview names
async function landWithSplit(ctx, cmd) {
  const ws = await ctx.workspace()
  const committed = await commitWorktree(ctx, ws)
  if (committed.blocked.length) {
    throw new Error('refusing to land while files are edited on top of stale copies (see above)')
  }
  for (let attempt = 0; ; attempt++) {
    ctx.aside = null
    ctx.splitItems = null
    ctx.asideProp = null
    ctx.detach = false
    try {
      await landMain(ctx, cmd, ws)
    } finally {
      // landMain set protected files aside (ctx.aside): always put them back
      if (ctx.aside) await putBack(ctx, ws, ctx.aside)
    }
    // TO-FIVE #1: undone by a concurrent land that came first (an outage): bring it back on
    // top of main and land it again, with the same message and --check
    if (ctx.landOutcome !== 'flipped' || attempt >= 2) break
    if (!(await restoreUndone(ctx, ws))) return
    out(`landing #${ctx.undoneSeq} again on top of main`)
    ctx.relanded = ctx.relanded || ctx.undoneSeq
  }
  if (ctx.landOutcome === 'accepted' && ctx.relanded) {
    out(`#${ctx.relanded} re-landed as #${ctx.landedSeq}`)
  }
  if (ctx.aside && ctx.landOutcome === 'accepted') {
    // an approved proposal that already holds exactly these files: land it next, as is (#22)
    // an approved proposal of protected files that this work went beyond (#24; q2h-7: a2's new
    // contract line re-proposed its approved P1 and reset ann's approval): land what was
    // approved first, then propose only the new lines
    const files = ctx.aside
    const items = ctx.splitItems || []
    if (ctx.asideProp && (await landApprovedFirst(ctx, ws, ctx.asideProp, files))) {
      await proposeProtected(ctx, ws, files, cmd.flags.message || '', items)
      return
    }
    if (!ctx.aside) return // landApprovedFirst tried and put the files back; it said why
    const held = ctx.asideProp && (await proposalHolds(ctx, ws, ctx.asideProp, ctx.aside))
    if (held) {
      const files = ctx.aside.map((f) => f.path).join(' ')
      out(
        held === 'approved'
          ? `A${ctx.asideProp.id} (approved) holds ${files}: \`hs land\` lands it`
          : `A${ctx.asideProp.id} holds ${files}, waiting for review: \`hs land\` once it's approved`
      )
      return
    }
    await proposeProtected(ctx, ws, ctx.aside, cmd.flags.message || '', ctx.splitItems || [])
  }
}

// lands an approved proposal's own content when the current files went beyond it; afterwards
// the files are as they were (the new lines left for a fresh proposal). False when it doesn't
// apply: not approved, not only protected files, or unchanged
async function landApprovedFirst(ctx, ws, prop, files) {
  const now = await ctx.repo.proposal(prop.id)
  if (!now || now.statusName !== 'approved') return false
  const paths = new Set(files.map((f) => f.path))
  const entries = now.entries || []
  if (!entries.length || !entries.every((e) => paths.has(e.path))) return false
  if (await proposalHolds(ctx, ws, now, files)) return false
  // the approved text, written over the new one for one land
  for (const e of entries) {
    const abs = ctx.worktree._abs(e.path)
    if (!e.value) await fs.rm(abs, { force: true })
    else await fs.writeFile(abs, await ws._read(e.value, e.path))
  }
  await commitWorktree(ctx, ws)
  out(
    `A${now.id} is approved: landing it as approved first, then asking for review of your new lines`
  )
  ctx.aside = null
  try {
    await landMain(ctx, { flags: { message: now.message || `A${now.id}` } }, ws)
  } finally {
    await putBack(ctx, ws, files)
  }
  return ctx.landOutcome === 'accepted'
}

// the one open item a land belongs to, when it names none (TO-FIVE #6): an item whose paths
// cover what the land changes, or, for items without paths (a change request), one this
// writer holds a live claim on. Exactly one candidate or nothing; it links as `under`, so a
// piece never closes a whole item (TO-FIVE #26): the lead closes it with `claim --done`
async function autoLink(ctx, net, ws) {
  const board = net.board
  await withTimeout(board.load(ctx.repo), 3000).catch(() => {})
  const changed = (await ws.changes()).map((e) => e.path)
  // a land that only posts to the team's notes isn't part of an item (q0bo-min: a note
  // saying "I step back" was linked to the item its author had lost)
  if (!changed.length || changed.every((p) => p === '/NOTES.md' || p === '/TASKS.md')) return null
  // items I lead or share, not every item I once claimed
  const me = ctx.repo.writerKey
  const mine = new Set()
  for (const it of board.items.values()) {
    const l = it.id && board.lead(it.id)
    if (!l) continue
    if (b4a.equals(l.lead.writer, me) || l.coLeads.some((p) => b4a.equals(p.writer, me))) {
      mine.add(b4a.toString(it.id, 'hex'))
    }
  }
  const hits = []
  for (const it of board.items.values()) {
    if (!it.id || it.done || it.dropped) continue
    const paths = it.paths || []
    const covers = paths.length && changed.some((p) => rules.covers(paths, p))
    const claimed = !paths.length && mine.has(b4a.toString(it.id, 'hex'))
    if (covers || claimed) hits.push(it)
  }
  if (hits.length === 1) return hits[0]
  // the land also touches a teammate's task's paths (q0m-hs-1: a contract line in a file
  // a3's subtask named): it belongs to the one task its author leads, if there is one
  const led = hits.filter((it) => mine.has(b4a.toString(it.id, 'hex')))
  return led.length === 1 ? led[0] : null
}

async function printOpenItems(ctx, net) {
  const board = net ? net.board : new claims.Board()
  await withTimeout(board.load(ctx.repo), 3000).catch(() => {})
  const open = [...board.items.values()]
    .filter((it) => it.id && it.author && !it.done && !it.dropped && !it.parent)
    .sort((a, b) => (a.time || 0) - (b.time || 0))
  for (const it of open.slice(0, 3)) {
    const l = board.lead(it.id)
    const me = ctx.repo.writerKey
    const id = claims.shortId(it.id)
    // a start may still be on its way (q0-v031-1: an agent re-ran `hs task` to see the lead)
    let who = !l
      ? `nobody on it yet (\`hs watch --task ${id} --timeout 60\` waits until someone leads it)`
      : b4a.equals(l.lead.writer, me)
        ? 'you lead'
        : `${await ctx.repo.nameOf(l.lead.writer)} leads`
    // a claim of mine that lost after the fact: peers that couldn't reach each other (a site
    // split) each saw only their own claim, and the earlier one wins when they meet (q0bs)
    if (l && l.others.some((p) => b4a.equals(p.writer, me))) {
      who += `; you started it too, later: stand down (\`hs task stop ${id}\`) or ask them to share`
    }
    out(`open task ${id} "${oneLine(it.title || '')}": ${who}`)
  }
  if (open.length > 3) out(`  and ${open.length - 3} more (hs task)`)
}

// sync the workspace so an undone land's changes are back on top of main; false on conflict
async function restoreUndone(ctx, ws) {
  const res = await ws.sync()
  if (!res.conflicts.length) return true
  await materialize(ctx, ws, null)
  warn(
    `!! your undone land conflicts with what came first: ${res.conflicts.join(' ')}. ` +
      'Fix the <<<<<<< markers, then `hs land` again'
  )
  process.exitCode = 2
  return false
}

// an open proposal that is exactly these files as they are now: its status, or null
async function proposalHolds(ctx, ws, prop, files) {
  const now = await ctx.repo.proposal(prop.id)
  if (!now || now.statusName === 'landed') return null
  // compare content hashes: the same text rewritten is a new blob (a new entry), same hash
  const hashOf = (value) => (value ? c.decode(driveEntry, value).hash : null)
  const want = new Map((now.entries || []).map((e) => [e.path, hashOf(e.value)]))
  const have = new Map((await ws.changes()).map((e) => [e.path, hashOf(e.value)]))
  if (want.size !== files.length) return null
  const same = files.every((f) => {
    const a = want.get(f.path)
    const b = have.get(f.path)
    return a && b && b4a.equals(a, b)
  })
  return same ? now.statusName : null
}

// what a land into /.hsreview-protected paths needs (TO-FIVE #14, #16, #18), decided after the
// pull (the policy can arrive in it) and before --check runs the tests: protected paths an
// approved item this land names covers go through; with no proposal attached, the rest are
// set aside and proposed after the land (split, the default) or, when nothing else would
// land, refused here. Returns false when the land is refused
async function splitProtected(ctx, cmd, ws, { proposal, items, under }) {
  const changed = (await ws.changes()).map((e) => e.path)
  const policy = rules.parseReview((await ctx.repo.policyText()) || '')
  const protectedPaths = changed.filter((p) => rules.requirement(policy, [p]))
  if (!protectedPaths.length) {
    // nothing protected: an open proposal doesn't go with it (#22; q2h-6: a2's code-only land
    // was refused twice because its proposal for CONTRACTS.md was attached)
    // only a proposal made for protected files: an ordinary Ask (owners' review) still goes
    // with every land of its workspace
    const open = proposal === null ? await openProposal(ctx, ws) : null
    if (open && (open.entries || []).some((e) => rules.requirement(policy, [e.path]))) {
      ctx.detach = true
    }
    return true
  }
  // an open proposal of this workspace (#22): it goes with the land only when the land is
  // exactly its files (the Ask route); other files land without it, and the protected ones
  // stay for it
  const prop = proposal
    ? await ctx.repo.proposal(proposal)
    : proposal === null
      ? await openProposal(ctx, ws)
      : null
  if (prop) {
    const propPaths = new Set((prop.entries || []).map((e) => e.path))
    if (changed.every((p) => propPaths.has(p))) return true
    ctx.aside = await setAside(ctx, ws, protectedPaths)
    ctx.asideProp = prop
    return true
  }
  const uncovered = []
  for (const p of protectedPaths) {
    if (!(await approvedItemFor(ctx, [...items, ...under], p))) uncovered.push(p)
  }
  if (!uncovered.length) return true
  if (uncovered.length === changed.length || cmd.flags.split === false) {
    ctx.landOutcome = 'needs-review'
    await notLanded(
      ws,
      `needs review: ${uncovered.join(' ')} need${uncovered.length === 1 ? 's' : ''} approval (/.hsreview)`,
      await planHint(ctx, changed)
    )
    return false
  }
  ctx.aside = await setAside(ctx, ws, uncovered)
  // part of the item waits for review: this land doesn't complete it (q2h-4)
  if (items.length) {
    ctx.splitItems = items.splice(0)
    under.push(...ctx.splitItems)
  }
  return true
}

async function openProposal(ctx, ws) {
  if (!ws.state.proposal) return null
  const p = await ctx.repo.proposal(ws.state.proposal)
  return p && p.statusName !== 'landed' ? p : null
}

// an approved item (of these, or of any of mine when ids is null) that lets me land into p:
// I'm its author or named lead, its approvals meet what it needs, and its paths cover p
async function approvedItemFor(ctx, ids, p) {
  const me = ctx.repo.writerKey
  for (const id of ids) {
    const it = await ctx.repo.item(id)
    if (!it || it.done || it.dropped || !it.needs || (it.approvals || 0) < it.needs) continue
    if (!(b4a.equals(it.author, me) || (it.lead && b4a.equals(it.lead, me)))) continue
    if (rules.covers(it.paths || [], p)) return it
  }
  return null
}

// protected files set aside for a split land: their edited contents kept in memory, and the
// workspace and files put back to main
async function setAside(ctx, ws, paths) {
  const files = []
  for (const p of paths) {
    files.push({ path: p, content: await fs.readFile(ctx.worktree._abs(p)).catch(() => null) })
  }
  ws.io = { timeout: FETCH_TIMEOUT }
  await ws.revert(paths)
  await ctx.worktree.restore(
    ws,
    paths.map((p) => p.slice(1))
  )
  out(
    `split: ${paths.join(' ')} need${paths.length === 1 ? 's' : ''} approval (/.hsreview): landing the rest now, asking for review of ${paths.length === 1 ? 'it' : 'them'} after (--no-split to land nothing)`
  )
  return files
}

async function putBack(ctx, ws, files) {
  for (const f of files) {
    const abs = ctx.worktree._abs(f.path)
    if (f.content === null) await fs.rm(abs, { force: true })
    else {
      await fs.mkdir(path.dirname(abs), { recursive: true })
      await fs.writeFile(abs, f.content)
    }
  }
  await commitWorktree(ctx, ws)
}

async function proposeProtected(ctx, ws, files, message, items = []) {
  const paths = files.map((f) => f.path)
  const open = await openProposal(ctx, ws)
  if (open && open.statusName === 'approved') {
    warn(`!! A${open.id} was approved; this new revision needs approval again`)
  }
  const net = await online(ctx)
  try {
    const reviewers = await policyReviewers(ctx, paths)
    const res = await ws.propose({
      message: message ? message + ' (protected part)' : 'protected part of a split land',
      author: process.env.USER || '',
      reviewers,
      quorum: 0
    })
    if (res.outcome.status !== 'accepted') {
      warn(
        `!! --split: asking for review of ${paths.join(' ')}: ${res.outcome.reason || res.outcome.status}; they are kept in your worktree: \`hs review ask\``
      )
      process.exitCode = 2
      return
    }
    const prop = await ctx.repo.proposal(res.outcome.proposal)
    const who = (await namesOf(ctx.repo, prop.reviewers)).join(', ') || 'anyone'
    out(
      `asked ${who} to review ${paths.join(' ')}: A${prop.id}${prop.revision ? ' (revision ' + prop.revision + ')' : ''}`
    )
    const held = await net.uploaded([
      ctx.repo.main.local,
      [ws.tree, ws.tree.length],
      [ws.blobs.core, ws.blobs.core.length]
    ])
    if (!held) warn('!! push timed out: run `hs push` while a holder is online')
    const close = items.length
      ? ' ' + items.map((i) => '--task ' + claims.shortId(i)).join(' ')
      : ''
    out(
      `once approved: hs land${close}   (track it with hs watch --for-me, or hs show A${prop.id})`
    )
  } finally {
    await net.close()
  }
}

// returns true when the land was accepted
async function landMain(ctx, cmd, ws) {
  {
    // with no other writers (a fresh repo) there is nothing to pull, so don't wait long for peers
    const solo = (await ctx.repo.writerCount()) <= 1
    const net = cmd.flags.offline ? null : await online(ctx)
    let connected = false
    try {
      if (net) {
        const res = await pullAndPrefetch(ctx, ws, net, { timeout: solo ? 2000 : FETCH_TIMEOUT })
        connected = res.connected
        reportMissing(res.missing)
      } else {
        ws.io = { wait: false }
      }
      if (!ctx.repo.writable) {
        const me = await ctx.repo.writer(ctx.repo.writerKey)
        throw new Error(
          me && me.removed
            ? 'your write access was revoked (`hs access` lists who can write); a writer can ' +
                'restore it with `hs add-writer ' +
                z32.encode(ctx.repo.writerKey) +
                '`'
            : 'not a writer, ask a writer to run `hs add-writer ' +
                z32.encode(ctx.repo.writerKey) +
                '`'
        )
      }
      await flipBanner(ws)
      await renumberNote(ctx, ws)

      const message = cmd.flags.message || ''
      const author = process.env.USER || ''
      const baseBefore = ws.state.base.seq

      // Ship / Show / Ask: touching paths other people own defaults to Show, to the owners
      let reviewers = splitList(cmd.flags.reviewers)
      if (!reviewers.length && !cmd.flags.ship) {
        const paths = (await ws.changes()).map((e) => e.path)
        const owners = await otherOwners(
          ctx,
          paths,
          net ? { timeout: FETCH_TIMEOUT } : { wait: false }
        )
        for (const [owner, owned] of Object.entries(owners)) {
          reviewers.push(owner)
          out(
            `showing to ${owner} (owner of ${owned.slice(0, 3).join(' ')}${owned.length > 3 ? ' ...' : ''})`
          )
        }
      }
      reviewers = [...new Set(reviewers)]
      let proposal = cmd.flags.ask ? parseTarget(cmd.flags.ask).proposal : null
      // tasks this land completes: resolved on the board (signals + records)
      const items = []
      const under = []
      for (const [list, refs] of [
        [items, cmd.flags.task || []],
        [under, cmd.flags.under || []]
      ]) {
        for (const ref of refs) {
          if (net) await net.board.load(ctx.repo)
          const it = net ? resolveItem(net.board, ref) : await ctx.repo.itemByPrefix(ref)
          if (!it) throw new Error(`no task ${ref} (hs task lists them)`)
          list.push(it.id)
        }
      }
      if (net && surface() !== 'plain') {
        await claimNotes(
          ctx,
          net,
          (await ws.changes()).map((e) => e.path)
        )
        await renewClaims(ctx, net).catch(() => {})
      }
      // TO-FIVE #6: a land that names no item links itself to the one it's part of
      if (net && !items.length && !under.length && surface() !== 'plain') {
        const linked = await autoLink(ctx, net, ws)
        if (linked) {
          // --done: this land finishes it (q0b-min-3: closing took a separate claim --done)
          if (cmd.flags.done) items.push(linked.id)
          else under.push(linked.id)
          out(`linked to ${claims.shortId(linked.id)} "${oneLine(linked.title || '')}"`)
        } else if (cmd.flags.done) {
          // q0m-hs-1: --done landed and closed nothing, silently
          warn(
            "note: --done: this land isn't linked to a task you lead, so it closes none; " +
              'name it (`hs land --task <id>`) or close it after (`hs task done <id>`)'
          )
        }
      }
      if (!(await splitProtected(ctx, cmd, ws, { proposal, items, under }))) return
      // a split land carries only unprotected files: the workspace's proposal doesn't go with it
      if (ctx.aside || ctx.detach) proposal = 0
      // teammates who stood aside for (or stepped away from) a task this land is part of
      // review it: it's a Show to them, no NOTES.md line needed (q0b runs)
      if (net && surface() !== 'plain' && (items.length || under.length)) {
        const stood = []
        for (const id of [...items, ...under]) {
          for (const cl of net.board.claimsOn(id)) {
            if (cl.state !== 'released' || b4a.equals(cl.payload.writer, ctx.repo.writerKey)) {
              continue
            }
            const h = await ctx.repo.nameOf(cl.payload.writer)
            if (rules.HANDLE.test(h) && !reviewers.includes(h)) {
              reviewers.push(h)
              stood.push(h)
            }
          }
        }
        if (stood.length) out(`showing to ${stood.join(', ')} (they stood aside for this task)`)
      }
      const landOpts = { message, author, reviewers, proposal, items, under }
      // what a re-land after an undo repeats (TO-FIVE #1)
      await fs
        .writeFile(
          Context.file(ctx.root, 'land.json'),
          JSON.stringify({
            message,
            check: cmd.flags.check || null,
            skipChecks: !!cmd.flags.skipChecks
          }) + '\n'
        )
        .catch(() => {})

      let retries = net ? Number(cmd.flags.retries ?? 3) : 0
      // --check, or the repo's default checks: bring main in first and test exactly what will land
      const check = await landChecks(
        ctx,
        ws,
        cmd.flags,
        net ? { timeout: FETCH_TIMEOUT } : { wait: false }
      )
      ctx.checkResults = []
      if (check && !(await checkMerged(ctx, ws, net, check, retries))) return
      landOpts.checks = ctx.checkResults
      dlog('land op')
      let { outcome } = await ws.land(landOpts)
      dlog(`land op: ${outcome.status} #${outcome.seq || '-'}`)

      // what a merge queue does server side, done by the lander: fetch what changed, rebase
      // (3-way / union merge) and try again, as long as the merge is clean
      while (retries-- > 0 && (outcome.status === 'conflict' || outcome.status === 'stale-base')) {
        if (outcome.status === 'conflict') {
          out(
            `main moved: ${await describeUpstream(ctx, outcome.conflicts)} changed since your last sync`
          )
        } else {
          out('main moved: the changeset your work was based on was replaced by a concurrent land')
        }
        out('rebasing onto main and retrying (this is normal)...')
        const rebasedFrom = ws.state.base.seq
        reportMissing((await pullAndPrefetch(ctx, ws, net)).missing)
        const res = await ws.sync()
        if (res.conflicts.length) {
          await materialize(ctx, ws, net)
          await notLanded(
            ws,
            `real conflicts in ${await describeUpstream(ctx, res.conflicts)}`,
            'fix the <<<<<<< markers (`hs status` lists them), then `hs land` again'
          )
          return
        }
        await reportMerged(ctx, res.merged)
        // re-check only if the rebase brought in something a check reads: a teammate's note
        // in a union-merged file changes no check's input (q0b-v032-1)
        const seen = check
          ? await checkSees(ctx, ws, rebasedFrom, ws.state.base.seq).catch(() => ['?'])
          : []
        if (check && seen.length) {
          await materialize(ctx, ws, net)
          if (!(await runCheckReport(ctx, ws, check))) return
          landOpts.checks = ctx.checkResults
        } else if (check) {
          out('rebased past changes no check reads: the checks still hold')
        }
        ;({ outcome } = await ws.land(landOpts))
      }

      ctx.landOutcome = outcome.status
      if (outcome.status === 'accepted') ctx.landedSeq = outcome.seq
      if (outcome.status === 'accepted') {
        // an indexer has seen its own land, so say so (a solo repo settles this way)
        if (await isSettler(ctx.repo)) await ctx.repo.ack()
        await materialize(ctx, ws, net)
        // what your land now sits on, before the land itself, so the order reads right
        const incoming = await printIncoming(ctx, baseBefore, ws.state.base.seq, {
          skipSeq: outcome.seq
        })
        if (incoming && !check) {
          const names = ctx.repoCheckNames || []
          out(
            names.length
              ? `  (your land sits on these untested; \`hs land --check ${names.slice(0, 3).join(',')}\` tests first)`
              : '  (your land sits on these untested; `hs land --check "npm test"` tests first)'
          )
        }
        const cs = await ctx.repo.changeset(outcome.seq)
        await writeReported(ctx, ws, outcome.seq)
        out(
          `landed ${cs && cs.proposal ? 'A' + cs.proposal + ' as ' : ''}#${outcome.seq}` +
            (net ? '' : ' (offline: local only until your next online command, e.g. hs push)')
        )
        if (cs && cs.proposal) await approvalKept(ctx, cs)
        const req = (await ctx.repo.requests()).find((r) => r.seq === outcome.seq)
        if (req) out(`review requested from ${(await namesOf(ctx.repo, req.reviewers)).join(', ')}`)
        if (items.length) {
          out(`completes ${items.map(claims.shortId).join(' ')}`)
          // the record is the land op; the signal tells the board at once
          if (net) {
            for (const item of items) {
              net.signal(signed(ctx, { item, action: claims.DONE, time: Date.now() }))
            }
          }
        }
      } else if (outcome.status === 'empty') {
        out('nothing to land')
        // --wait-final with nothing new: wait for the last land instead (q2s-hs-3: an agent
        // waiting for its land to go final after an outage had to poll `hs status`)
        const last = cmd.flags.waitFinal ? await ws.lastLand() : null
        if (last && last.status === 'accepted' && last.seq) {
          out(`waiting for your last land #${last.seq} to be final`)
          await waitFinal(ctx, last.seq, Number(cmd.flags.timeout || 60), net)
        }
      } else if (outcome.status === 'needs-review') {
        await notLanded(
          ws,
          `needs review: ${outcome.reason}`,
          outcome.proposal
            ? `see \`hs show A${outcome.proposal}\`; land once it's approved`
            : await planHint(
                ctx,
                (await ws.changes()).map((e) => e.path)
              )
        )
      } else if (outcome.status === 'needs-check') {
        await notLanded(
          ws,
          `needs checks: ${outcome.reason}`,
          '`hs land` again: it runs what /.hsreview asks for (or name them with --check)'
        )
      } else if (outcome.status === 'conflict') {
        await notLanded(
          ws,
          `${await describeUpstream(ctx, outcome.conflicts)} changed since your last sync`,
          '`hs sync` (merges them in), fix any conflict markers, then `hs land` again'
        )
      } else {
        printOutcome(outcome)
        await notLanded(ws, outcome.status, '`hs sync`, then `hs land` again')
      }

      // every op we appended (even a rejected land) must reach a peer before we exit, or
      // others wait for a block only this machine has
      if (net && !connected && outcome.status === 'accepted') {
        // nobody to push to: fine for a solo repo, worth a loud line in a team
        if (solo) out('no peers online: landed locally; it is shared once you seed or push')
        else {
          warn('!! no peers online: landed locally only. Run `hs push` once a holder is online')
          process.exitCode = 2
        }
        return
      }
      if (net && connected && outcome.status !== 'accepted' && outcome.status !== 'empty') {
        if (!(await net.uploaded())) {
          warn('!! push timed out: run `hs push` while a holder is online')
        }
      }
      if (net && outcome.status === 'accepted') {
        net.seed(ws)
        // don't exit before a holder has our content, or it is only on this machine
        const held = await net.landed(ws)
        dlog(`push: held=${held}`)
        if (held) out('pushed: a holder has the changes')
        else {
          // nobody took it: in an outage that is often because a concurrent land on the same
          // files won the order, and this one was already undone. Look before saying anything
          // that reads like success (q2s-claims-4: "landed" + "push timed out" did)
          await ctx.repo.update().catch(() => {})
          const flip = await ws.flipped().catch(() => null)
          if (flip) {
            warn(
              `!! your land #${outcome.seq} was undone: a concurrent land on the same files came ` +
                'first. Your changes are safe here'
            )
            ctx.landOutcome = 'flipped'
            ctx.undoneSeq = outcome.seq
            return
          }
          warn(
            `!! push timed out: nobody has confirmed holding #${outcome.seq} yet. Until someone does, it ` +
              'is only on this machine and may still be undone by a concurrent land: check `hs status` ' +
              'before building on it, and `hs push` once a holder is online'
          )
          process.exitCode = 2
        }
        if (cmd.flags.waitFinal) {
          await waitFinal(ctx, outcome.seq, Number(cmd.flags.timeout || 60), net)
        } else if (cmd.flags.wait !== false) {
          // no hub reachable (an outage): it can't settle now, so don't wait for it
          if (!net.holderConnected() && (await ctx.repo.indexers()).length > 0) {
            out(
              `#${outcome.seq} provisional: the hub is not reachable, so it settles once the ` +
                'hub is back (on its own; `hs wait-final` blocks until it is final)'
            )
          } else {
            await waitSettled(ctx, outcome.seq, SETTLE_WAIT_S)
          }
        }
      }
    } finally {
      if (net) await net.close()
    }
  }
  return ctx.landOutcome === 'accepted'
}

const SETTLE_WAIT_S = 10

// Sync onto main and run the check on the result. If main moves while it runs in a way the
// check could see, sync and run it again, so what lands is what was tested (up to the moment
// between the last pull and the land op, a few hundred ms). Main moving only in paths the
// check can't read (outside the sparse checkout, or marked `-check` in /.hsattributes, e.g. a
// swarm's own directory) lands on the checked state: the land's own paths are still
// concurrency-checked by every peer.
async function checkMerged(ctx, ws, net, list, attempts) {
  let reruns = 0
  // where your files were before the check brought main in: a failure names what came since
  const from = ws.state.base.seq
  for (let i = 0; ; i++) {
    if (net && i > 0) reportMissing((await pullAndPrefetch(ctx, ws, net)).missing)
    const res = await ws.sync()
    dlog(`check round ${i}: synced to #${ws.state.base.seq}`)
    await materialize(ctx, ws, net)
    dlog(`check round ${i}: materialized`)
    if (res.conflicts.length) {
      await notLanded(
        ws,
        `real conflicts in ${await describeUpstream(ctx, res.conflicts)}`,
        'fix the <<<<<<< markers (`hs status` lists them), then `hs land` again'
      )
      return false
    }
    await reportMerged(ctx, res.merged)
    if (!(await runCheckReport(ctx, ws, list, from))) return false
    dlog(`check round ${i}: check ran`)
    // nobody to pull from (offline, or a solo repo): main can't have moved under us
    if (!net || net.connections === 0) return true
    await pullMain(net)
    const checked = ws.state.base.seq
    const head = (await ctx.repo.meta()).seq
    if (head === checked) return true
    const seen = await checkSees(ctx, ws, checked, head)
    if (!seen.length) {
      out(`main moved to #${head} outside what the check reads; landing on the checked state`)
      return true
    }
    if (reruns++ >= attempts) {
      warn(`!! main moved to #${head} during every check; landing on the last checked state`)
      return true
    }
    out(`main moved to #${head} while checking (${seen.slice(0, 3).join(', ')}); checking again`)
  }
}

// changes on main after #from up to #to that a check of this worktree could see: the land's
// own paths and anything in the sparse checkout, unless marked `-check` (or merge=union). ["/src/a.js #12 a1", ...]
async function checkSees(ctx, ws, from, to) {
  const attrs = merge.parseAttributes(await mainText(ctx, '/.hsattributes', { wait: false }))
  const mine = new Set((await ws.changes().catch(() => [])).map((e) => e.path))
  const sparse = ctx.config.sparse && ctx.config.sparse.length ? ctx.config.sparse : ['/']
  const inCheckout = (p) => sparse.some((s) => s === '/' || p === s || p.startsWith(s + '/'))
  const seen = []
  for (const cs of await ctx.repo.changesetsBetween(from, to)) {
    const files = (cs.files || []).map((f) => f.replace(/^-/, ''))
    const listed = files.length >= (cs.paths || 0)
    // the land's own paths count like any other: only if a check reads them (a teammate's
    // note merged into my NOTES.md changes no check's input; q0b-v032-1)
    const hit = files.find((p) => (mine.has(p) || inCheckout(p)) && merge.checkReads(attrs, p))
    // a changeset too big to list every path could touch anything
    if (hit || !listed) seen.push(`${hit || 'many paths'} #${cs.seq} ${await who(ctx.repo, cs)}`)
  }
  return seen
}

// Run the checks on the worktree as it is (main #at + your changes), in order (`parallel` ones
// side by side), stopping at the first failure. A check that already passed on exactly this
// tree isn't run again (.hs/checks.json; opts.recheck runs it anyway). Prints one line per
// check; a failure prints what failed, what came in from teammates that the check reads, and
// `notLanded` (land) or nothing more (`hs check`, which passes keepGoing to run them all).
// Returns true when every check passed.
async function runCheckReport(ctx, ws, list, from = null, opts = {}) {
  const at = ws.state.base.seq
  out(`checking main #${at} + your changes: ${list.map(checkTitle).join(', ')}`)
  const cacheFile = Context.file(ctx.root, 'checks.json')
  const cache = checks.loadCache(cacheFile)
  let tree = null
  try {
    tree = checks.treeId(ws.state.base.hash, await ws.changes())
  } catch {}
  let failed = null
  const failures = []
  // what this round passed, for the land op (the last round before a land is what it records)
  ctx.checkResults = []
  for (const batch of checks.batches(list)) {
    const results = await Promise.all(
      batch.map(async (e) => {
        const hit = tree && !opts.recheck ? checks.cachedPass(cache, e, tree) : null
        if (hit) return { e, hit }
        return { e, res: await checks.runCheck(e, ctx.root) }
      })
    )
    for (const { e, hit, res } of results) {
      const name = e.name ? ` ${e.name}` : ''
      if (hit) {
        out(`check${name} passed on this tree ${checks.ago(Date.now() - hit.at)} (not run again)`)
        ctx.checkResults.push(checks.record(e, 0, true))
        continue
      }
      if (res.code === 0) {
        out(`check${name} passed in ${res.secs}s`)
        if (tree) checks.rememberPass(cache, e, tree, Number(res.secs))
        ctx.checkResults.push(checks.record(e, Math.round(Number(res.secs) * 1000), false))
        continue
      }
      const how = res.timedOut ? `timed out after ${res.secs}s` : `exit ${res.code}, ${res.secs}s`
      failed = failed || { e, how }
      failures.push(checks.label(e))
      // land stops here and its "not landed" line names the check; `hs check` goes on
      if (opts.keepGoing && list.length > 1) warn(`!! check ${checks.label(e)} failed (${how})`)
      const { key, tail } = checks.summarize(res.output)
      for (const l of key) warn('  ! ' + l)
      for (const l of tail) warn('  | ' + l)
    }
    if (failed && !opts.keepGoing) break
  }
  if (tree) checks.saveCache(cacheFile, cache)
  if (!failed) return true
  if (from !== null && from < at) {
    const seen = await checkSees(ctx, ws, from, at).catch(() => [])
    if (seen.length) {
      warn(
        `  new from teammates since your last sync, read by this check: ${seen.slice(0, 5).join(', ')}` +
          (seen.length > 5 ? ` and ${seen.length - 5} more` : '')
      )
    }
  }
  const which = failed.e.name ? ` ${failed.e.name}` : ''
  if (opts.keepGoing) {
    warn(`!! failed on main #${at} + your changes: ${failures.join(', ')}`)
    warn(`   next: fix, then \`hs check${which && failures.length === 1 ? which : ''}\` again`)
    process.exitCode = 1
    return false
  }
  await notLanded(
    ws,
    `check${which} failed (${failed.how}) on main #${at} + your changes`,
    'your files now include main: fix, then `hs land` again (`hs check` runs the checks without landing)'
  )
  return false
}

// "lint (npm run lint)" for a named check, the command itself otherwise
function checkTitle(e) {
  return e.name ? `${e.name} (${e.command})` : e.command
}

// /.hschecks from main (null when there is none), its mistakes printed once
async function repoChecks(ctx, io) {
  const text = await mainText(ctx, checks.FILE, io)
  if (!text) return null
  const parsed = checks.parseChecks(text)
  for (const e of parsed.errors) warn(`!! ${e}`)
  return parsed
}

// the checks /.hsreview requires of a change to these paths ([{ name, pattern, path }]),
// refusing when /.hschecks doesn't define one (nothing could run it)
async function requiredChecks(ctx, parsed, paths) {
  const required = rules.requiredChecks(
    rules.parseCheckRules((await ctx.repo.policyText().catch(() => '')) || ''),
    paths
  )
  const undefinedReq = required.filter((r) => !parsed.entries.has(r.name))
  if (undefinedReq.length) {
    const r = undefinedReq[0]
    throw new Error(
      `${r.path} needs check ${undefinedReq.map((x) => x.name).join(', ')} (${r.pattern} in ` +
        `/.hsreview), but ${checks.FILE} doesn't define it: add it there first`
    )
  }
  return required
}

// What a land checks: --check names checks or is a command; without it, the repo's default
// (/.hschecks), unless --skip-checks. Entries with paths= the land doesn't touch are left out.
// null: nothing to check.
async function landChecks(ctx, ws, flags, io) {
  const parsed = (await repoChecks(ctx, io)) || { entries: new Map(), defaults: null, errors: [] }
  // for the hint after a land that sits on teammates' untested work
  ctx.repoCheckNames = [...parsed.entries.keys()]
  const changed = (await ws.changes().catch(() => [])).map((e) => e.path)
  // what /.hsreview requires of these paths: apply refuses the land without them, so run them
  // whatever --check or --skip-checks say
  const required = await requiredChecks(ctx, parsed, changed)

  let list = []
  if (flags.check) list = checks.resolve(parsed, flags.check)
  else if (!flags.skipChecks) {
    const { run, skipped } = checks.forChanges(checks.resolve(parsed, undefined) || [], changed)
    if (skipped.length) {
      out(
        `skipping ${skipped.map((e) => e.name).join(', ')}: this change touches none of its paths=`
      )
    }
    list = run
  }
  const extra = required.filter((r) => !list.some((e) => e.name === r.name))
  if (extra.length) {
    if (flags.skipChecks && !flags.check) {
      out(
        `--skip-checks, but /.hsreview requires ${extra.map((r) => r.name).join(', ')} here: running them`
      )
    } else if (list.length || flags.check) {
      out(
        `also running ${extra.map((r) => r.name).join(', ')}: /.hsreview requires it for ${extra[0].path}`
      )
    }
    list = list.concat(extra.map((r) => parsed.entries.get(r.name)))
  }
  // say so when nothing verifies a code change (q0m-nogate: workers couldn't tell from the land
  // whether anything ran, and asked for exactly this line)
  const notesOnly = changed.every((p) => p === '/NOTES.md' || p === '/TASKS.md')
  if (!list.length && !parsed.entries.size && !flags.skipChecks && changed.length && !notesOnly) {
    out('no checks ran: this repo declares none (/.hschecks, see hs help check)')
  }
  return list.length ? list : null
}

// settlement waits for my acks (an indexer, or any writer in a repo with no indexer)
async function isSettler(repo) {
  return (await repo.settlers()).some((k) => b4a.equals(k, repo.writerKey))
}

// keep pulling until the land's status satisfies done(st), or time runs out
async function waitLand(ctx, seq, seconds, done, progress = null, tick = null) {
  const started = Date.now()
  const deadline = started + seconds * 1000
  let st = await ctx.repo.landStatus(seq)
  let told = 0
  let ticked = 0
  while (st && !done(st) && Date.now() < deadline) {
    if (progress && Date.now() - told >= PROGRESS_MS) {
      progress(st, Math.round((Date.now() - started) / 1000))
      told = Date.now()
    }
    if (tick && Date.now() - ticked >= 2000) {
      ticked = Date.now()
      await tick().catch(() => {})
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
    await ctx.repo.update()
    st = await ctx.repo.landStatus(seq)
  }
  if (!st) {
    warn(`!! #${seq} is no longer on main: run hs sync && hs land`)
    process.exitCode = 2
  }
  return st
}

// the default after a land: a short wait for the hub's ack; not settling in time isn't an error
async function waitSettled(ctx, seq, seconds) {
  const st = await waitLand(ctx, seq, seconds, (st) => st.settled)
  if (!st) return
  if (st.final) out(`#${seq} final`)
  else if (st.settled) out(`#${seq} settled; not final until ${st.waiting.join('; ')}`)
  else out(`#${seq} provisional: waiting for ${st.waiting.join('; ')} (it settles on its own)`)
}

// how often a long wait says where it stands (q0bs: two agents sat 5 minutes in a silent
// wait-final during a site split, unable to tell a partition from a slow hub)
const PROGRESS_MS = 30_000

// a wait's progress line: whether the hub is reachable from here, and what the land waits for
function finalProgress(net, seq) {
  return (st, s) => {
    if (net.holderConnected()) {
      return out(`  ${s}s: hub connected; #${seq} waits for ${st.waiting.join('; ')}`)
    }
    const peers = net.connections
    out(
      `  ${s}s: the hub is not reachable from here (${peers} teammate${peers === 1 ? '' : 's'} ` +
        `connected): #${seq} is on ${peers ? 'their' : 'your'} main and turns final once ` +
        `${peers ? 'one of you reaches' : 'you reach'} the hub, on its own. You can stop waiting ` +
        'and keep working'
    )
  }
}

// --wait-final: wait for final, review included. A long wait holds the worktree, so a feed's
// keepalive can't renew this writer's claims meanwhile: the wait renews them itself
// (q0bsl-min-1: both agents of the cut-off site waited out a 25-minute split here, and
// their claims lapsed)
async function waitFinal(ctx, seq, seconds, net = null) {
  const progress = net ? finalProgress(net, seq) : null
  const renew = net ? () => renewClaims(ctx, net) : null
  const st = await waitLand(ctx, seq, seconds, (st) => st.final, progress, renew)
  if (!st) return
  if (st.final) return out(`#${seq} final`)
  warn(`!! #${seq} not final after ${seconds}s: ${describeState(st)}`)
  process.exitCode = 2
}

// TO-FIVE #19: block until a land is final (default: your last), as `land --wait-final` does
const waitFinalCmd = command(
  'wait-final',
  summary('Wait until your last land (or #n) is final: exit 0 when it is, 2 on timeout'),
  arg('[seq]', 'a changeset number (27); default: your last land'),
  flag('--timeout <seconds>', 'give up after this long (default 120)'),
  withRepo(async (ctx, cmd) => {
    let seq = cmd.args.seq ? parseTarget(cmd.args.seq).seq : null
    if (!seq) {
      const last = await (await ctx.workspace()).lastLand()
      if (!last || last.status !== 'accepted' || !last.seq) {
        throw new Error('no land of yours to wait for (name one: hs wait-final 27)')
      }
      seq = last.seq
    }
    // say which: `hs wait-final #4` reaches hs as `hs wait-final` (the shell drops the comment),
    // and an agent waited on its last land thinking it was #4 (q0bs-min-2)
    const which = cmd.args.seq ? '' : ' (your last land; name another as a bare number: 27)'
    const net = await online(ctx)
    try {
      await pullMain(net, { quiet: true })
      out(`waiting for #${seq} to be final${which}`)
      await waitFinal(ctx, seq, Number(cmd.flags.timeout || 120), net)
    } finally {
      await net.close()
    }
  })
)

const sync = command(
  'sync',
  summary('Bring main into your files and rebase your work onto it (merges overlapping edits)'),
  flag('--offline', 'do not pull first (fails fast if needed content is not local)'),
  withRepo((ctx, cmd) => syncMain(ctx, cmd))
)

async function syncMain(ctx, cmd) {
  let relandAfter = false
  {
    const ws = await ctx.workspace()
    await commitWorktree(ctx, ws)

    const net = cmd.flags.offline ? null : await online(ctx)
    try {
      let connected = true
      if (net) {
        const pulled = await pullAndPrefetch(ctx, ws, net)
        connected = pulled.connected
        reportMissing(pulled.missing)
        await renewClaims(ctx, net).catch(() => {})
      } else ws.io = { wait: false }

      const baseBefore = ws.state.base.seq
      const res = await ws.sync()
      await materialize(ctx, ws, net)
      // without peers, "up to date" would only mean "up to date with what this machine has"
      if (!connected) await warnUnreachable(ctx, ws.state.base.seq)
      await renumberNote(ctx, ws)

      if (res.restored) {
        out(`restored your land that a concurrent land undid (${res.restored.status})`)
        // TO-FIVE #1: land it again, as `land` would have (after this connection closes)
        if (connected && ctx.repo.writable && !res.conflicts.length) relandAfter = true
        else await supersededHint(ctx, res.conflicts, baseBefore)
      }
      if (res.upToDate && connected) out(`up to date with main #${ws.state.base.seq}`)
      if (!res.upToDate) {
        out(`synced to main #${ws.state.base.seq}`)
        await printIncoming(ctx, Math.min(baseBefore, ws.state.base.seq), ws.state.base.seq)
        const kept = res.replayed + res.merged.length + res.conflicts.length
        if (kept) {
          out(
            `your unlanded changes: ${res.replayed} untouched by others, ` +
              `${res.merged.length} merged with theirs, ${res.conflicts.length} in conflict`
          )
        }
        for (const p of res.merged) out('  merged    ' + p)
        for (const p of res.conflicts) out('  CONFLICT  ' + p)
        if (res.conflicts.length) process.exitCode = 2
      }
      // the open tasks and who leads them, so starting work needs no separate `hs task`
      // (q0, q0b: agents called it 3-4 times before their first land)
      if (surface() !== 'plain') await printOpenItems(ctx, net)
    } finally {
      if (net) await net.close()
    }
  }
  if (relandAfter) {
    let last = {}
    try {
      last = JSON.parse(await fs.readFile(Context.file(ctx.root, 'land.json'), 'utf8'))
    } catch {}
    out('landing it again')
    // the number it was reported as, for "#51 re-landed as #N"
    ctx.relanded = (await readReported(ctx, await ctx.workspace())) || '?'
    await landWithSplit(ctx, {
      flags: {
        message: last.message || '',
        check: last.check || undefined,
        skipChecks: !!last.skipChecks
      }
    })
  }
}

const checkCmd = command(
  'check',
  summary("Run the repo's checks (/.hschecks) on main + your changes, without landing"),
  description(
    'With no names it runs the `default` line of /.hschecks: what every `hs land` checks. ' +
      'It brings main into your files first (like `hs sync`), so what passes here is what land ' +
      'would test; --no-sync checks your files as they are. Runs every check and exits 1 if any failed.'
  ),
  rest('[...checks]', 'checks to run by name (default: the default line), or one quoted command'),
  flag('--no-sync', "check your files as they are; don't bring main in first"),
  flag('--offline', 'bring in only what this machine already has of main'),
  flag('--list|-l', 'list the checks /.hschecks defines'),
  flag('--recheck', 'run checks that already passed on this exact tree again'),
  withRepo(checkMain)
)

async function checkMain(ctx, cmd) {
  const ws = await ctx.workspace()
  await commitWorktree(ctx, ws)
  const sync = cmd.flags.sync !== false
  const net = sync && !cmd.flags.offline ? await online(ctx) : null
  try {
    if (net) reportMissing((await pullAndPrefetch(ctx, ws, net)).missing)
    else ws.io = { wait: false }
    const parsed = (await repoChecks(ctx, net ? { timeout: FETCH_TIMEOUT } : { wait: false })) || {
      entries: new Map(),
      defaults: null,
      errors: []
    }
    if (cmd.flags.list) {
      if (!parsed.entries.size) out(`no checks: this repo has no ${checks.FILE}`)
      for (const e of parsed.entries.values()) {
        const opts = [
          e.manual && 'manual',
          e.parallel && 'parallel',
          e.timeout && `timeout=${e.timeout / 1000}s`,
          e.paths && `paths=${e.paths.join(',')}`
        ].filter(Boolean)
        out(
          `${e.name.padEnd(12)} ${e.kind} ${e.command}${opts.length ? '   (' + opts.join(' ') + ')' : ''}`
        )
      }
      if (parsed.defaults) out(`default: ${parsed.defaults.join(' ') || '(none)'}`)
      return
    }
    const words = cmd.rest || []
    const picked = checks.pick(parsed, words)
    if (picked.error) throw new Error(picked.error)
    let list = picked.list

    const from = ws.state.base.seq
    if (sync) {
      const res = await ws.sync()
      await materialize(ctx, ws, net)
      if (res.conflicts.length) {
        warn(`!! not checked: real conflicts in ${await describeUpstream(ctx, res.conflicts)}`)
        warn('   next: fix the <<<<<<< markers (`hs status` lists them), then `hs check` again')
        process.exitCode = 2
        return
      }
      if (!res.upToDate) out(`synced to main #${ws.state.base.seq}`)
      await reportMerged(ctx, res.merged)
    }

    // the default set, like land: checks whose paths= this work doesn't touch are left out
    // (nothing changed yet: run them all)
    if (!words.length) {
      const changed = (await ws.changes().catch(() => [])).map((e) => e.path)
      const { run, skipped } = checks.forChanges(list, changed.length ? changed : null)
      if (skipped.length) {
        out(
          `skipping ${skipped.map((e) => e.name).join(', ')}: your changes touch none of its paths=`
        )
      }
      list = run
      // and what /.hsreview requires of your changes, as land will run it
      const extra = (await requiredChecks(ctx, parsed, changed)).filter(
        (r) => !list.some((e) => e.name === r.name)
      )
      if (extra.length) {
        out(
          `also running ${extra.map((r) => r.name).join(', ')}: /.hsreview requires it for ${extra[0].path}`
        )
        list = list.concat(extra.map((r) => parsed.entries.get(r.name)))
      }
      if (!list.length) {
        out('nothing to check: no default check covers what you changed')
        return
      }
    }

    const sparse = ctx.config.sparse || []
    if (sparse.length && !sparse.includes('/')) {
      warn(`!! sparse checkout (${sparse.join(' ')}): checks see only these paths`)
    }

    const passed = await runCheckReport(ctx, ws, list, from, {
      keepGoing: true,
      recheck: !!cmd.flags.recheck
    })
    if (passed && list.length > 1) out(`all ${list.length} checks passed`)
  } finally {
    if (net) await net.close()
  }
}

const reviewAsk = command(
  'ask',
  summary(
    'Ask before landing: publish your changes for review (asking again makes a new revision)'
  ),
  flag('--message|-m <msg>', 'what and why, for reviewers'),
  flag('--reviewers|-r <handles>', 'comma-separated reviewers (default: owners from /.hsowners)'),
  flag('--quorum|-q <n>', 'approvals needed (default 1)'),
  withRepo(async (ctx, cmd) => {
    const ws = await ctx.workspace()
    const committed = await commitWorktree(ctx, ws)
    if (committed.blocked.length) {
      throw new Error('refusing to ask for review of stale copies (see above)')
    }

    const net = await online(ctx)
    try {
      reportMissing((await pullAndPrefetch(ctx, ws, net)).missing)
      let reviewers = splitList(cmd.flags.reviewers)
      if (!reviewers.length) {
        reviewers = await askDefaults(
          ctx,
          (await ws.changes()).map((e) => e.path)
        )
      }
      const res = await ws.propose({
        message: cmd.flags.message || '',
        author: process.env.USER || '',
        reviewers,
        quorum: cmd.flags.quorum ? Number(cmd.flags.quorum) : 0
      })
      if (res.outcome.status === 'empty') return out('nothing to ask for review of')
      if (res.outcome.status !== 'accepted') {
        printOutcome(res.outcome)
        process.exitCode = 2
        return
      }
      const prop = await ctx.repo.proposal(res.outcome.proposal)
      const who = (await namesOf(ctx.repo, prop.reviewers)).join(', ') || 'anyone'
      out(
        `asked for review: A${prop.id}${prop.revision ? ' (revision ' + prop.revision + ', earlier approvals reset)' : ''}: ` +
          `${prop.entries.length} path(s), needs ${prop.quorum} approval(s), asked ${who}`
      )
      // reviewers must be able to read it after we exit
      const held = await net.uploaded([
        ctx.repo.main.local,
        [ws.tree, ws.tree.length],
        [ws.blobs.core, ws.blobs.core.length]
      ])
      out(
        held
          ? 'pushed: a holder has it'
          : '!! push timed out: run `hs push` while a holder is online'
      )
      out(`once approved: hs land   (track it with hs watch --for-me, or hs show A${prop.id})`)
    } finally {
      await net.close()
    }
  })
)

// `hs review approve|changes|comment <target>`: an ask (A5), a landed change (27) or a task
// (T1a2b3c). An ask's review pins its current revision: if it changes before this lands, the
// review is stale
function reviewVerdict(name, about, verdict) {
  return command(
    name,
    summary(about),
    arg(
      name === 'approve' ? '[target]' : '<target>',
      'A5 (an ask), 27 (a landed change) or T1a2b3c (a task)'
    ),
    flag(
      '--message|-m <text>',
      'what you checked or want changed (start with path:line to point at a spot)'
    ),
    ...(name === 'approve'
      ? [flag('--all', 'approve every task waiting on you (not asks or changes: read those first)')]
      : []),
    withRepo(async (ctx, cmd) => {
      if (!ctx.repo.writable) throw new Error('not a writer')
      if (cmd.flags.all) return reviewInbox(ctx, { approveAll: true })
      if (!cmd.args.target) throw new Error('name what to approve: A5, 27 or T1a2b3c (or --all)')
      if (isItemRef(cmd.args.target)) {
        return reviewItems(ctx, [cmd.args.target], verdict, cmd.flags.message || null)
      }
      const target = parseTarget(cmd.args.target)

      const net = await online(ctx)
      try {
        await pullMain(net)
        const op = { verdict, comment: cmd.flags.message || null, time: Date.now() }
        if (target.proposal) {
          const prop = await ctx.repo.proposal(target.proposal)
          if (!prop) throw new Error('no ask A' + target.proposal)
          op.proposal = prop.id
          op.hash = prop.hash // what we saw: if it changes before this lands, the review is stale
        } else {
          op.seq = target.seq
        }
        // a teammate's approval may already have made it final (q0b-to5-3)
        const before = target.seq ? await ctx.repo.landStatus(target.seq).catch(() => null) : null
        const priorApprovers = before && before.final ? await approvedBy(ctx.repo, target.seq) : []
        const { outcome } = await ctx.repo.review(op)
        if (outcome.status !== 'accepted') {
          printOutcome(outcome)
          process.exitCode = 2
          return
        }
        if (target.proposal) {
          const prop = await ctx.repo.proposal(target.proposal)
          out(
            `A${prop.id}: ${VERDICT_NAMES[verdict]}; ${prop.approvals}/${prop.quorum} approvals, ${ASK_STATES[prop.statusName] || prop.statusName}`
          )
        } else {
          // what the review did to the land: final now, or what it still waits for
          const st = await ctx.repo.landStatus(target.seq).catch(() => null)
          const already = before && before.final
          const by = priorApprovers.length ? ` (approved by ${priorApprovers.join(', ')})` : ''
          const now = st
            ? st.final
              ? already
                ? `already final${by}; your review is recorded`
                : 'now final'
              : describeState(st)
            : ''
          out(`#${target.seq}: ${VERDICT_NAMES[verdict]}${now ? '; ' + now : ''}`)
        }
        out((await net.uploaded()) ? 'pushed' : '!! push timed out, run `hs push`')
      } finally {
        await net.close()
      }
    })
  )
}

const reviewApprove = reviewVerdict(
  'approve',
  'Approve an ask (A5), a landed change (27) or a task (T1a2b3c)',
  VERDICTS.approve
)
const reviewChanges = reviewVerdict(
  'changes',
  'Submit feedback suggesting changes',
  VERDICTS.changes
)
const reviewComment = reviewVerdict(
  'comment',
  'Comment on an ask, a landed change or a task, without approving or asking for changes',
  VERDICTS.comment
)

// how an ask's state reads (internally a proposal is open, approved, landed or closed)
const ASK_STATES = { open: 'open', approved: 'approved', landed: 'landed', closed: 'closed' }

// TO-FIVE #20: a proposal landed with teammates' changes merged into a protected file it
// approved: say the approval was kept because the author's lines are the ones approved
async function approvalKept(ctx, cs) {
  const prop = await ctx.repo.proposal(cs.proposal)
  if (!prop) return
  const policy = rules.parseReview((await ctx.repo.policyText()) || '')
  for (const e of prop.entries || []) {
    if (!e.value || !rules.requirement(policy, [e.path])) continue
    const now = await ctx.repo.main.view.get(keysMod.files.encode(e.path)).catch(() => null)
    if (!now || b4a.equals(now.value, e.value)) continue
    const by = []
    for (const other of await ctx.repo.changesetsBetween(prop.base.seq, cs.seq - 1)) {
      if ((other.files || []).includes(e.path)) by.push('#' + other.seq)
    }
    out(
      `approval of A${prop.id} kept for ${e.path}: your lines are the ones approved; ` +
        `teammates' changes merged in${by.length ? ' (' + by.join(' ') + ')' : ''}`
    )
  }
}

// for a one-change wait from your synced base on exact paths: the newest earlier change to one
// of them, if any ("#58 pm /CHANGE-REQUEST.md")
async function alreadyHere(repo, cmd, waiting, since, me) {
  if (!waiting || since === null || !cmd.flags.path) return null
  for (const raw of cmd.flags.path) {
    const p = unixPathResolve('/', raw)
    const cs = await repo.lastChange(p).catch(() => null)
    if (!cs || cs.seq > since || (me && b4a.equals(cs.writer, me))) continue
    return `#${cs.seq} ${await repo.nameOf(cs.writer)} ${p}`
  }
  return null
}

// what to do about a land refused by /.hsreview: an item of yours (author or named lead) that
// names the paths lands it once approved; otherwise propose, to whoever the rule names
async function planHint(ctx, paths) {
  const me = ctx.repo.writerKey
  const policy = rules.parseReview((await ctx.repo.policyText()) || '')
  const req = rules.requirement(policy, paths)
  // some changes aren't protected: they can land now, the rest goes to review (#14)
  const free = paths.filter((p) => !rules.requirement(policy, [p])).length
  const split = free
    ? `; or \`hs land\` without --no-split lands your ${free} other file(s) now and asks for review of the protected one(s)`
    : ''
  for (const it of await ctx.repo.items()) {
    if (it.done || it.dropped || !it.needs) continue
    if (!(b4a.equals(it.author, me) || (it.lead && b4a.equals(it.lead, me)))) continue
    if (req && !req.paths.every((p) => rules.covers(it.paths || [], p))) continue
    const id = claims.shortId(it.id)
    if ((it.approvals || 0) >= it.needs) {
      return `\`hs land --task ${id}\` (or --under ${id}): ${id} is approved`
    }
    return (
      `${id} "${oneLine(it.title)}" ${await approvalText(ctx.repo, it)}: keep working; ` +
      `the feed says when it's approved, then \`hs land --task ${id}\` (or --under ${id})` +
      split
    )
  }
  if (free) {
    return `\`hs land\` without --no-split: lands your ${free} other file(s) now and asks their reviewers to review the protected one(s)`
  }
  const who = (await policyReviewers(ctx, paths)).join(',') || '<handles>'
  return `\`hs review ask -m "..." --reviewers ${who}\`, then \`hs land\` once approved`
}

// who `review ask` asks when -r names nobody: owners of the paths (other than me), then whoever
// /.hsreview says must approve them (@humans: each person)
async function askDefaults(ctx, paths, io) {
  const reviewers = Object.keys(await otherOwners(ctx, paths, io))
  for (const h of await policyReviewers(ctx, paths)) {
    if (!reviewers.includes(h)) reviewers.push(h)
  }
  return reviewers
}

// the handles a /.hsreview rule names for these paths, with @humans expanded
async function policyReviewers(ctx, paths) {
  const req = rules.requirement(rules.parseReview((await ctx.repo.policyText()) || ''), paths)
  if (!req) return []
  const out = []
  for (const r of req.reviewers) {
    if (r === '@humans') {
      for (const k of await ctx.repo.humans()) out.push(await ctx.repo.nameOf(k))
    } else out.push(r.replace(/^@/, ''))
  }
  return out
}

// "T1a2b3c": a task (docs/TASKS.md)
function isItemRef(s) {
  return /^[Tt][0-9a-fA-F]{2,64}$/.test(String(s))
}

// review items (phase 2): the op pins the item's current hash, so an approval is of what the
// approver saw; approvals count once they come from the item's reviewers
async function reviewItems(ctx, refs, verdict, comment) {
  const net = await online(ctx)
  try {
    await pullMain(net)
    for (const ref of refs) {
      const it = await ctx.repo.itemByPrefix(ref)
      if (!it) {
        warn(`no task ${ref} in main yet (hs task lists them; it may still be on its way)`)
        process.exitCode = 2
        continue
      }
      const short = claims.shortId(it.id)
      const me = ctx.repo.writerKey
      if (verdict === VERDICTS.approve && b4a.equals(it.author, me)) {
        warn(`${short}: your own task, your approval doesn't count`)
      } else if (verdict === VERDICTS.approve && !mayApprove(it, me)) {
        warn(
          `${short}: only ${(await namesOf(ctx.repo, it.reviewers)).join(', ')} can approve it; recorded as a comment-weight review`
        )
      }
      const op = { item: it.id, hash: it.hash, verdict, comment, time: Date.now() }
      const { outcome } = await ctx.repo.review(op)
      if (outcome.status !== 'accepted') {
        warn(`${short}: ${outcome.reason || outcome.status}`)
        process.exitCode = 2
        continue
      }
      const now = await ctx.repo.item(it.id)
      out(
        `${short} "${oneLine(now.title)}": ${VERDICT_NAMES[verdict]} by you${now.needs ? '; ' + (await approvalText(ctx.repo, now)) : ''}`
      )
    }
    out((await net.uploaded()) ? 'pushed' : '!! push timed out, run `hs push`')
  } finally {
    await net.close()
  }
}

// can this writer's approval count for the item?
function mayApprove(it, me) {
  if (it.author && b4a.equals(it.author, me)) return false
  return !(it.reviewers || []).length || includesKey(it.reviewers, me)
}

// "needs 1 approval (0/1, from @ann)" / "approved (1/1)", or '' for items with no requirement
async function approvalText(repo, it) {
  if (!it || !it.needs) return ''
  const have = it.approvals || 0
  if (have >= it.needs) return `approved (${have}/${it.needs})`
  const from = (it.reviewers || []).length
    ? `, from ${(await namesOf(repo, it.reviewers)).join(', ')}`
    : ''
  return `needs ${it.needs} approval${it.needs === 1 ? '' : 's'} (${have}/${it.needs}${from})`
}

// the inbox: tasks whose approval you can give (oldest first), then open asks you haven't
// approved as they stand: those naming you, then those naming nobody (anyone may review them,
// so they belong in everyone's inbox, marked forAnyone, or they wait unseen) (hs review inbox,
// hs ui's Review panel)
async function inboxEntries(ctx) {
  const me = ctx.repo.writerKey
  const items = (await ctx.repo.items())
    .filter((it) => it.needs && (it.approvals || 0) < it.needs && !it.done && !it.dropped)
    .filter((it) => mayApprove(it, me))
    .sort((a, b) => (a.time || 0) - (b.time || 0))
  const named = []
  const unassigned = []
  for (const p of await ctx.repo.proposals()) {
    if (p.statusName !== 'open' || b4a.equals(p.author, me)) continue
    const forAnyone = !(p.reviewers || []).length
    if (!forAnyone && !includesKey(p.reviewers, me)) continue
    const mine = (await ctx.repo.reviews(TARGET_PROPOSAL, p.id)).find((r) =>
      b4a.equals(r.writer, me)
    )
    if (
      mine &&
      mine.verdict === VERDICTS.approve &&
      mine.hash &&
      p.hash &&
      b4a.equals(mine.hash, p.hash)
    ) {
      continue
    }
    if (forAnyone) unassigned.push({ ...p, forAnyone })
    else named.push(p)
  }
  return { items, proposals: [...named, ...unassigned] }
}

// landed changes someone asked you to review (a Show) that you haven't reviewed yet
async function requestsForMe(ctx) {
  const me = ctx.repo.writerKey
  const out = []
  for (const r of await ctx.repo.requests()) {
    if (!includesKey(r.reviewers, me)) continue
    const reviews = await ctx.repo.reviews(TARGET_CHANGESET, r.seq)
    if (reviews.some((rv) => b4a.equals(rv.writer, me))) continue
    out.push({ ...r, changeset: await ctx.repo.changeset(r.seq) })
  }
  return out
}

// a task, as hs ui shows it: who filed it, what it covers, its approvals and reviews
async function renderTask(repo, it) {
  let text = `task ${claims.shortId(it.id)}${it.kind ? ' [' + it.kind + ']' : ''} by ${await repo.nameOf(it.author)}, ${ago(it.time)}\n`
  text += `${it.done ? 'done' : it.dropped ? 'dropped' : 'open'}`
  const approval = await approvalText(repo, it)
  text += approval ? `, ${approval}\n\n` : '\n\n'
  text +=
    '    ' +
    String(it.title || '')
      .split('\n')
      .join('\n    ') +
    '\n\n'
  if ((it.paths || []).length) text += `paths: ${it.paths.join(' ')}\n\n`
  const reviews = await repo.itemReviews(it.id)
  if (reviews.length) {
    text += 'reviews:\n'
    for (const r of reviews) {
      text += `  ${await repo.nameOf(r.writer)} ${VERDICT_NAMES[r.verdict]}`
      text += r.comment ? `: ${r.comment}\n` : '\n'
    }
  }
  return text
}

// what waits on you: tasks to approve, then asks naming you (`hs review`, `hs review inbox`)
async function reviewInbox(ctx, flags) {
  if (!flags.offline && !ctx.readOnly) {
    const net = await online(ctx)
    try {
      await pullMain(net)
    } finally {
      await net.close()
    }
  }
  const { items, proposals } = await inboxEntries(ctx)
  for (const it of items) {
    const short = claims.shortId(it.id)
    const by = await ctx.repo.nameOf(it.author)
    const kind = it.kind ? ` [${it.kind}]` : ''
    const paths = (it.paths || []).length ? ` paths ${it.paths.join(' ')}` : ''
    const text = `${short}${kind} "${oneLine(it.title)}" by ${by}, ${ago(it.time)}: ${await approvalText(ctx.repo, it)}${paths}`
    if (flags.json) {
      out(
        JSON.stringify({
          type: 'task',
          task: short,
          kind: it.kind || '',
          title: it.title,
          author: by,
          paths: it.paths || [],
          needs: it.needs,
          approvals: it.approvals || 0,
          text
        })
      )
    } else out(text)
  }
  for (const p of proposals) {
    const by = await ctx.repo.nameOf(p.author)
    const anyone = p.forAnyone ? ', unassigned (anyone may review)' : ''
    const text = `A${p.id} ${p.approvals}/${p.quorum} by ${by}${anyone} :: ${oneLine(p.message)}`
    if (flags.json) {
      out(
        JSON.stringify({
          type: 'ask',
          ask: 'A' + p.id,
          author: by,
          unassigned: !!p.forAnyone,
          text
        })
      )
    } else out(text)
  }
  if (!items.length && !proposals.length) {
    if (!flags.json) out('nothing waiting on you')
    return
  }
  if (!flags.json && !flags.approveAll) {
    const first = items[0] && claims.shortId(items[0].id)
    const prop = proposals[0] && proposals[0].id
    if (first) {
      out(`approve: hs review approve ${first} (or every listed task: hs review approve --all)`)
    }
    if (prop) {
      out(
        `review: hs show A${prop}, then hs review approve A${prop} (or hs review changes A${prop} -m "...")`
      )
    }
  }
  if (flags.approveAll && items.length) {
    if (ctx.readOnly) throw new Error('read-only: cannot approve')
    await reviewItems(
      ctx,
      items.map((it) => claims.shortId(it.id)),
      VERDICTS.approve,
      null
    )
  }
}

const reviewInboxCmd = command(
  'inbox',
  summary('What waits on you: tasks to approve, then asks to review (also: hs review)'),
  description(
    'Tasks whose /.hsreview rule needs approvals you can give, oldest first, then open asks ' +
      'that name you, then unassigned asks (they name nobody, so anyone may review them). ' +
      'Approve with `hs review approve T1a2b3c`, or every listed task with ' +
      '`hs review approve --all`.'
  ),
  flag('--json', 'one JSON object per line'),
  flag('--offline', "don't pull first"),
  withRepoRead((ctx, cmd) => reviewInbox(ctx, cmd.flags))
)

const reviewList = command(
  'list',
  summary("Every open ask: waiting for you, yours, or anyone's"),
  flag('--all', 'include landed ones'),
  flag('--offline', "don't pull first"),
  withRepoRead(async (ctx, cmd) => {
    if (!cmd.flags.offline && !ctx.readOnly) {
      const net = await online(ctx)
      try {
        await pullMain(net)
      } finally {
        await net.close()
      }
    }
    const me = ctx.repo.writerKey
    let any = false
    for (const p of await ctx.repo.proposals()) {
      if (!cmd.flags.all && p.statusName === 'landed') continue
      any = true
      const role = b4a.equals(p.author, me)
        ? 'yours'
        : includesKey(p.reviewers, me)
          ? 'for you'
          : ''
      out(
        `A${p.id} ${p.statusName.padEnd(8)} ${p.approvals}/${p.quorum} by ${await ctx.repo.nameOf(p.author)}` +
          ` for ${(await namesOf(ctx.repo, p.reviewers)).join(',') || 'anyone'}` +
          `${role ? ' [' + role + ']' : ''} :: ${oneLine(p.message)}`
      )
    }
    if (!any) out('no open asks')
  })
)

// `hs review` alone shows the inbox, as `hs task` shows the board; surfaces hide subcommands by
// path
function reviewNs(hidden) {
  const subs = [reviewInboxCmd, reviewAsk, reviewApprove, reviewChanges, reviewComment, reviewList]
  return command(
    'review',
    summary("Ask before landing, review teammates' work, approve tasks; alone: what waits on you"),
    ...subs.filter((c) => !hidden.has('review ' + c.name)),
    withRepoRead((ctx) => reviewInbox(ctx, {}))
  )
}

const diff = command(
  'diff',
  summary('Show what `land` would send: your edits and commits, as a unified diff'),
  flag('--stat', 'only list the paths (A added, M modified, D deleted)'),
  withRepoRead(async (ctx, cmd) => {
    const ws = await ctx.workspace()
    const text = await withContent(ctx, (io) => renderDiff(ctx, ws, io, { stat: cmd.flags.stat }))
    writeRaw(text)
  })
)

// committed changes since the fork point, overlaid with uncommitted edits in the worktree
async function renderDiff(ctx, ws, io, { stat = false } = {}) {
  let text = ''
  for (const f of await diffFiles(ctx, ws, io, { stat })) {
    text += stat ? `${f.kind} ${f.path}\n` : f.diff
  }
  return text
}

// what `land` would send, per file: { path, kind (A, M or D), diff } (no diff with stat)
async function diffFiles(ctx, ws, io, { stat = false } = {}) {
  ws.io = io
  const after = new Map()
  for (const e of await ws.changes()) after.set(e.path, { value: e.value })
  for (const ch of await ctx.worktree.status(ws)) {
    const content =
      ch.status === 'deleted' ? null : ch.content || (await fs.readFile(ctx.worktree._abs(ch.path)))
    after.set(ch.path, { content })
  }

  const fork = ws.bee.checkout({ ...ws.state.fork, ...io })
  const files = []
  try {
    for (const p of [...after.keys()].sort()) {
      const node = await fork.get(keysMod.files.encode(p))
      const before = node ? await readEntry(ws.drive, node.value, io) : null
      const rec = after.get(p)
      const now = 'content' in rec ? rec.content : await readEntry(ws.drive, rec.value, io)
      if (before && now && b4a.equals(before, now)) continue
      if (!before && !now) continue
      const kind = !before ? 'A' : now ? 'M' : 'D'
      files.push({ path: p, kind, diff: stat ? null : merge.unifiedDiff(p, before, now) })
    }
  } finally {
    await fork.close()
  }
  return files
}

const LOG_FILES = 8

// local commands read local main; your feed may already know main is further ahead
async function printAhead(ctx) {
  const local = (await ctx.repo.meta()).seq
  const fed = await Context.readNumber(ctx.root, 'watch.last')
  if (fed !== null && fed > local) {
    warn(
      `main is at #${fed} or later (from your feed); this shows #${local}. \`hs sync\` to update`
    )
  }
}

// Local commands read this machine's copy of main, which can lag behind what the feed has
// seen (new lands, or lands that settled since). When it does, catch up first, so `status`,
// `log` and `cat` never contradict the feed.
async function catchUp(ctx) {
  if (ctx.readOnly) return // the command holding the worktree is the one pulling
  const meta = await ctx.repo.meta()
  const fedSeq = await Context.readNumber(ctx.root, 'watch.last')
  const fedSettled = await Context.readNumber(ctx.root, 'watch.settled')
  // reviews too: the feed showed "@ #3 approved by a3" while status still waited on it
  // (q0b-to5-2)
  const fedEvents = await Context.readNumber(ctx.root, 'watch.events')
  // withTimeout clears its timer (a bare sleep kept every status, log and cat alive 2s longer)
  const behind =
    (fedSeq !== null && fedSeq > meta.seq) ||
    (fedSettled !== null && fedSettled > (meta.settled || 0)) ||
    (fedEvents !== null && fedEvents > (meta.events || 0)) ||
    ((await withTimeout(ctx.repo.viewGaps(), 2000).catch(() => 0)) ?? 1) > 0 // reads of main would need the network
  if (!behind) return
  // the network stays up until the command ends (withRepo closes it): what it reads next may
  // still need a block a peer has to serve
  if (!ctx.net) ctx.net = await online(ctx)
  await pullMain(ctx.net, { quiet: true })
}

// a path equal to, or inside, one of the prefixes
function underAny(p, prefixes) {
  return prefixes.some((x) => x === '/' || p === x || p.startsWith(x.replace(/\/$/, '') + '/'))
}

// the checks a changeset's lander ran before landing: "lint 6.3s, test (cached)", or '' for
// none. long: with times; short: names (a command, cut) only
function checksText(cs, { long = false } = {}) {
  const list = cs.checks || []
  if (!list.length) return ''
  return list
    .map((r) => {
      const name = r.name || (r.command.length > 40 ? r.command.slice(0, 39) + '…' : r.command)
      if (!long) return name
      return r.cached
        ? `${name} (passed earlier on this tree)`
        : `${name} ${(r.ms / 1000).toFixed(1)}s`
    })
    .join(long ? ', ' : ',')
}

async function printChangeset(repo, cs, { files = false, under = null, oneline = false } = {}) {
  const when = cs.time ? new Date(cs.time).toISOString() : ''
  const st = await repo.landStatus(cs.seq)
  const tag = st ? ` [${st.state}]` : ''
  const checked = checksText(cs)
  if (oneline) {
    return out(
      `#${cs.seq} ${await who(repo, cs)}${tag} ${oneLine(cs.message)}${checked ? `  (checked: ${checked})` : ''}`
    )
  }
  out(`#${cs.seq} ${short(cs.hash)} ${await who(repo, cs)} ${when} ${cs.paths} path(s)${tag}`)
  if (cs.message) out('    ' + cs.message.split('\n').join('\n    '))
  if (checked) out(`    checked: ${checked}`)
  if (files) {
    // with a path filter, only the matching files; otherwise the first few
    const all = cs.files || []
    const shown = under ? all.filter((f) => f.replace(/^-/, '') === under) : all.slice(0, LOG_FILES)
    for (const f of shown) out('      ' + f)
    const more = (cs.paths || all.length) - shown.length
    if (more > 0) out(`      ... ${more} ${under ? 'other path(s)' : 'more'}`)
  }
}

const log = command(
  'log',
  summary('Landed changesets with their files and state, optionally for one path'),
  arg('[path]', 'only changesets touching this path'),
  flag('--limit|-n <n>', 'max entries (default 20)'),
  flag('--oneline', 'one line per changeset: number, author, state, message'),
  flag('--mine', 'only your own lands'),
  hiddenFlag('--files|-f', 'the default'),
  withRepoRead(async (ctx, cmd) => {
    const limit = cmd.flags.limit ? Number(cmd.flags.limit) : 20
    const p = cmd.args.path ? '/' + cmd.args.path.replace(/^\/+/, '') : null
    await catchUp(ctx)
    await printAhead(ctx)
    const me = ctx.repo.writerKey
    let shown = 0
    // --mine counts only your lands toward the limit, so it reads further back
    for await (const cs of ctx.repo.log({ path: p, limit: cmd.flags.mine ? Infinity : limit })) {
      if (cmd.flags.mine && !b4a.equals(cs.writer, me)) continue
      if (++shown > limit) break
      await printChangeset(ctx.repo, cs, {
        files: !cmd.flags.oneline,
        oneline: !!cmd.flags.oneline,
        under: p
      })
    }
  })
)

// read a hyperdrive entry buffer's content through the main drive (foreign blobs resolved)
async function readEntry(drive, value, io) {
  if (!value) return null
  const entry = c.decode(driveEntry, value)
  if (!entry.blob) return b4a.alloc(0)
  const blobs = await drive.getBlobsFor(entry.blob)
  const res = await blobs.get(entry.blob, io)
  if (res === null) {
    const err = new Error('block not available')
    err.code = 'BLOCK_NOT_AVAILABLE'
    throw err
  }
  return res
}

async function renderReviews(repo, kind, id, snap) {
  let text = ''
  for (const r of await repo.reviews(kind, id, snap)) {
    text += `  ${await repo.nameOf(r.writer, snap)} ${VERDICT_NAMES[r.verdict]}`
    text += r.comment ? `: ${r.comment}\n` : '\n'
  }
  return text
}

async function renderProposal(repo, id, io, { stat = false, paths = null } = {}) {
  const snap = repo.main.view.snapshot(io)
  const drive = repo.drive(snap.snapshot())
  try {
    const p = await repo.proposal(id, snap)
    if (!p) throw new Error('no ask A' + id)
    let text = `ask A${p.id} revision ${p.revision} by ${await repo.nameOf(p.author, snap)}: ${p.statusName}, `
    text += `${p.approvals}/${p.quorum} approvals, reviewers ${(await namesOf(repo, p.reviewers)).join(', ') || 'anyone'}\n`
    text += `based on main #${p.base.seq}${p.landed ? ', landed as #' + p.landed : ''}\n\n`
    if (p.message) text += '    ' + p.message.split('\n').join('\n    ') + '\n\n'
    const reviews = await renderReviews(repo, TARGET_PROPOSAL, p.id, snap)
    if (reviews) text += 'reviews:\n' + reviews + '\n'
    for (const e of p.entries || []) {
      if (paths && !underAny(e.path, paths)) continue
      // against main as the proposal saw it, so teammates' later lands don't show up as
      // deletions (landing merges those in)
      const before = await repo.entryAt(e.path, p.base.seq, snap)
      if (stat) {
        text += `  ${before ? (e.value ? 'M' : 'D') : 'A'} ${e.path}\n`
        continue
      }
      text += merge.unifiedDiff(
        e.path,
        await readEntry(drive, before, io),
        await readEntry(drive, e.value, io)
      )
    }
    return text
  } finally {
    await snap.close()
    await drive.close()
  }
}

async function renderShow(repo, seq, io, { stat = false, paths = null, context = 3 } = {}) {
  const snap = repo.main.view.snapshot(io)
  const drive = repo.drive()
  try {
    const res = await repo.show(seq, snap)
    if (!res) throw new Error('no changeset #' + seq)
    const { cs } = res
    let text = `changeset #${cs.seq} ${short(cs.hash)}\n`
    text += `author ${await who(repo, cs)}  ${cs.time ? new Date(cs.time).toISOString() : ''}  base #${cs.base.seq}\n\n`
    if (cs.message) text += '    ' + cs.message.split('\n').join('\n    ') + '\n\n'
    if (cs.proposal) text += `landed ask A${cs.proposal}\n\n`
    const checked = checksText(cs, { long: true })
    if (checked) {
      text += `checked before landing, on main #${cs.base.seq} + these changes: ${checked}\n\n`
    }
    const req = (await repo.requests(snap)).find((r) => r.seq === cs.seq)
    if (req) text += `review requested from ${(await namesOf(repo, req.reviewers)).join(', ')}\n`
    const reviews = await renderReviews(repo, TARGET_CHANGESET, cs.seq, snap)
    if (reviews) text += 'reviews:\n' + reviews
    if (req || reviews) text += '\n'
    const files = paths ? res.files.filter((f) => underAny(f.path, paths)) : res.files
    if (paths && files.length < res.files.length) {
      text += `(${res.files.length - files.length} other path(s) not shown, drop --path for all)\n`
    }
    for (const f of files) {
      if (f.prev === undefined && f.next === undefined) {
        text += `--- ${f.path} (no diff: landed before hs recorded history values)\n`
        continue
      }
      if (stat) {
        text += `  ${f.prev ? (f.next ? 'M' : 'D') : 'A'} ${f.path}\n`
        continue
      }
      const before = await readEntry(drive, f.prev, io)
      const after = await readEntry(drive, f.next, io)
      text += merge.unifiedDiff(f.path, before, after, { context })
    }
    if (res.truncated) text += `... ${cs.paths - res.files.length} more path(s) not shown\n`
    return text
  } finally {
    await snap.close()
    await drive.close()
  }
}

const show = command(
  'show',
  summary('Show a changeset (#27) or ask (A5): message, reviews and a unified diff'),
  arg('<target>', 'a changeset number (27) or an ask (A5)'),
  flag('--stat', 'only list the files'),
  flag('--path|-p <prefix>', 'only these files or folders (repeatable)').multiple(),
  flag('--unified|-U <n>', 'lines of context around each change (default 3; 0: changes only)'),
  withRepoRead(async (ctx, cmd) => {
    const target = parseTarget(cmd.args.target)
    const paths = cmd.flags.path ? normalizePaths(cmd.flags.path) : null
    // a teammate's new proposal or changeset may not be pulled yet
    const known = target.proposal
      ? await ctx.repo.proposal(target.proposal)
      : await ctx.repo.changeset(target.seq)
    if (!known) {
      const net = await online(ctx)
      try {
        await pullMain(net)
      } finally {
        await net.close()
      }
    }
    const text = await withContent(ctx, (io) =>
      target.proposal
        ? renderProposal(ctx.repo, target.proposal, io, { stat: cmd.flags.stat, paths })
        : renderShow(ctx.repo, target.seq, io, {
            stat: cmd.flags.stat,
            paths,
            context: cmd.flags.unified !== undefined ? Number(cmd.flags.unified) : 3
          })
    )
    writeRaw(text)
  })
)

// `hs blame`: who wrote each line, from main's path history (lib/blame.js). In a worktree it
// blames your file: lines you haven't landed show as such, the rest as of the main your
// worktree is synced to (its base), so a worktree behind main isn't misattributed
const blameCmd = command(
  'blame',
  summary('Show which changeset and author last changed each line of a file'),
  arg('<path>', 'file'),
  flag('--at <seq>', 'blame main as it was at this changeset (ignores your worktree)'),
  flag('--main', "blame main's latest version (ignores your worktree)"),
  flag('-L <range>', 'only these lines: 40,60 or 40,+20'),
  flag('--json', 'one JSON object per line'),
  withRepoRead(async (ctx, cmd) => {
    const range = parseLineRange(cmd.flags.L)
    let at = null
    if (cmd.flags.at !== undefined) {
      at = Number(String(cmd.flags.at).replace(/^#/, ''))
      if (!Number.isInteger(at) || at < 0) throw new Error('--at takes a changeset number')
    }
    await catchUp(ctx)
    const res = await blameData(ctx, cmd.args.path, { at, main: !!cmd.flags.main, range })
    if (res.worktree && res.at < res.head) {
      warn(
        `blame ${res.path} as of #${res.at}, your worktree's base (main is at #${res.head}: \`hs sync\`, or --main)`
      )
    }
    if (res.boundary) {
      warn(`older history not shown (^#${res.boundary.seq}): ${res.boundary.reason}`)
    }
    printBlame(res.rows, { json: !!cmd.flags.json })
  })
)

// blame as data, for `hs blame` and hs ui: { path, at, head, worktree, boundary, rows }, rows
// [{ line, text, seq, landed, boundary?, author, time, state, message }]. With at null and
// not main, the worktree's file as of its base; otherwise main as of at (default: its head)
async function blameData(
  ctx,
  file,
  { at = null, main = false, range = { from: 1, to: Infinity } } = {}
) {
  const p = '/' + file.replace(/^\/+/, '')
  const head = (await ctx.repo.meta()).seq
  const ws = at === null && !main ? await ctx.workspace() : null
  if (ws) at = ws.state.base.seq
  if (at === null) at = head
  if (at > head) throw new Error(`no changeset #${at} yet (main is at #${head})`)
  const res = await blameContent(ctx, (io, tolerate) =>
    blameFile(ctx, p, { at, ws, range, io, tolerate })
  )
  const rows = await blameRows(ctx.repo, res.lines)
  return { path: p, at, head, worktree: !!ws, boundary: res.boundary, rows }
}

function parseLineRange(spec) {
  if (spec === undefined) return { from: 1, to: Infinity }
  const m = String(spec).match(/^(\d+)(?:,(\+?)(\d+))?$/)
  if (!m || Number(m[1]) < 1) throw new Error('-L takes a line range: 40,60 or 40,+20')
  const from = Number(m[1])
  if (m[3] === undefined) return { from, to: from }
  const to = m[2] ? from + Number(m[3]) - 1 : Number(m[3])
  if (to < from) throw new Error('-L: the range ends before it starts')
  return { from, to }
}

// blame reads old content that may only live on the hub: local first; if that misses, online.
// Past the file's current version, content no online peer holds stops the walk (a ^ boundary)
// instead of failing, as does having no peers at all
async function blameContent(ctx, fn) {
  try {
    return await fn({ wait: false }, () => false)
  } catch (err) {
    if (!contentError(err)) throw err
  }
  let net = null
  try {
    net = await online(ctx)
  } catch {}
  try {
    if (net && (await net.waitForPeers({ timeout: FETCH_TIMEOUT }))) {
      return await fn({ timeout: FETCH_TIMEOUT }, contentError)
    }
    return await fn({ wait: false }, contentError)
  } catch (err) {
    if (contentError(err)) throw new Error('content is not available: ' + HOLDER_HINT)
    throw err
  } finally {
    if (net) await net.close()
  }
}

async function blameFile(ctx, p, { at, ws, range, io, tolerate }) {
  const repo = ctx.repo
  const snap = repo.main.view.snapshot(io)
  const drive = repo.drive()
  try {
    const hist = await repo.pathHistory(p, { at }, snap)
    const mine = ws ? await worktreeContent(ctx, ws, p, io) : undefined
    const lines = (buf, newest) => {
      if (buf === null) return null
      if (!merge.isText(buf)) {
        if (newest) throw new Error('binary file: ' + p)
        return null // text since it stopped being binary: as if created then
      }
      return merge.textLines(buf)
    }
    const states = blame.fromHistory(hist, async (entry, i) =>
      lines(await readEntry(drive, entry, io), i === 0 && mine === undefined)
    )
    if (mine !== undefined) {
      states.unshift({ seq: null, origin: 'worktree', load: () => lines(mine, true) })
    }
    if (!states.length) throw new Error(`no such file: ${p}${ws ? '' : ' on main #' + at}`)
    if (states[0].unknown) {
      throw new Error(`${p} landed before hs recorded history values; blame has nothing to read`)
    }
    const res = await blame(states, { ...range, tolerate })
    if (res === null) throw new Error(`no such file: ${p} (deleted${ws ? '' : ' as of #' + at})`)
    if (range.from > 1 && !res.lines.length) throw new Error(`-L: ${p} has fewer lines`)
    return res
  } finally {
    await snap.close()
    await drive.close()
  }
}

// the file as this worktree has it: an uncommitted edit, else the workspace's committed
// version. undefined: the same as main at the worktree's base. null: deleted here
async function worktreeContent(ctx, ws, p, io) {
  ws.io = io
  for (const ch of await ctx.worktree.status(ws)) {
    if (ch.path !== p) continue
    if (ch.status === 'deleted') return null
    return ch.content || (await fs.readFile(ctx.worktree._abs(p)))
  }
  for (const e of await ws.changes()) {
    if (e.path === p) return e.value ? readEntry(ws.drive, e.value, io) : null
  }
  return undefined
}

// each blamed line with its changeset's author, time, state and message (looked up once each)
async function blameRows(repo, lines) {
  const info = new Map()
  const about = async (seq) => {
    if (!info.has(seq)) {
      const cs = await repo.changeset(seq)
      const st = await repo.landStatus(seq)
      info.set(seq, {
        author: cs ? await who(repo, cs) : '-',
        time: cs && cs.time ? cs.time : null,
        message: cs ? oneLine(cs.message) : '',
        state: st ? st.state : null
      })
    }
    return info.get(seq)
  }
  const rows = []
  for (const l of lines) {
    const row = { line: l.line, text: l.text, seq: l.seq, landed: l.origin !== 'worktree' }
    if (l.boundary) row.boundary = true
    if (!row.landed) {
      Object.assign(row, { author: null, time: null, message: null, state: 'not landed' })
    } else Object.assign(row, await about(l.seq))
    rows.push(row)
  }
  return rows
}

// git blame's layout: changeset, author, date, state, line number, text
function blameText(rows) {
  const label = (r) => (!r.landed ? '-' : (r.boundary ? '^#' : '#') + r.seq)
  const wSeq = Math.max(0, ...rows.map((r) => label(r).length))
  const wWho = Math.max(0, ...rows.map((r) => (r.author || '').length))
  const wState = Math.max(0, ...rows.map((r) => (r.state || '').length))
  const wLine = String(rows.length ? rows[rows.length - 1].line : 0).length
  return rows.map((r) => {
    const date = r.time ? new Date(r.time).toISOString().slice(0, 10) : ''
    return (
      `${label(r).padEnd(wSeq)} ${(r.author || '').padEnd(wWho)} ${date.padEnd(10)} ` +
      `${(r.state || '').padEnd(wState)} ${String(r.line).padStart(wLine)}| ${r.text}`
    )
  })
}

function printBlame(rows, { json = false } = {}) {
  if (!json) {
    for (const l of blameText(rows)) out(l)
    return
  }
  for (const r of rows) {
    const rec = { line: r.line, seq: r.seq, landed: r.landed }
    if (r.boundary) rec.boundary = true
    Object.assign(rec, { author: r.author, time: r.time, state: r.state, message: r.message })
    rec.text = r.text
    out(JSON.stringify(rec))
  }
}

const ls = command(
  'ls',
  summary('List files without a checkout (main, or the workspace with --ws)'),
  arg('[prefix]', 'folder'),
  flag('--ws', 'list the workspace instead of main'),
  withRepoRead(async (ctx, cmd) => {
    // "the latest landed version": catch up if the feed has seen more than this machine
    if (!cmd.flags.ws) {
      await catchUp(ctx)
      await printAhead(ctx)
    }
    const drive = cmd.flags.ws ? (await ctx.workspace()).drive : ctx.repo.drive()
    try {
      for await (const e of drive.list(cmd.args.prefix || '/')) {
        out(`${e.value.blob ? e.value.blob.byteLength : 0}`.padStart(10) + ' ' + e.key)
      }
    } finally {
      if (!cmd.flags.ws) await drive.close()
    }
  })
)

const cat = command(
  'cat',
  summary('Print a file without a checkout (main, or the workspace with --ws)'),
  arg('<path>', 'file'),
  flag('--ws', 'read from the workspace instead of main'),
  withRepoRead(async (ctx, cmd) => {
    const drive = cmd.flags.ws ? (await ctx.workspace()).drive : ctx.repo.drive()
    try {
      const buf = await withContent(ctx, async (io) => {
        const entry = await drive.entry(cmd.args.path, io)
        if (!entry) return null
        return drive.get(cmd.args.path, io)
      })
      if (buf === null) throw new Error('no such file: ' + cmd.args.path)
      writeRaw(buf)
    } finally {
      if (!cmd.flags.ws) await drive.close()
    }
  })
)

const exportCmd = command(
  'export',
  summary('Write main as it was at a changeset into a directory (like git archive)'),
  arg('<dir>', 'target directory, created if missing; must be empty'),
  flag('--at <seq>', 'the changeset to export (default: main now)'),
  withRepoRead(async (ctx, cmd) => {
    const dir = path.resolve(cmd.args.dir)
    const at = cmd.flags.at
      ? Number(String(cmd.flags.at).replace(/^#/, ''))
      : (await ctx.repo.meta()).seq
    if (!Number.isInteger(at) || at < 0) throw new Error('--at takes a changeset number')
    await fs.mkdir(dir, { recursive: true })
    if ((await fs.readdir(dir)).length) throw new Error(dir + ' is not empty')
    const n = await withContent(ctx, async (io) => {
      const snap = ctx.repo.main.view.snapshot(io)
      const drive = ctx.repo.drive(snap.snapshot())
      try {
        const tree = await ctx.repo.treeAt(at, snap)
        for (const { path: p, value } of tree) {
          const file = path.join(dir, p)
          await fs.mkdir(path.dirname(file), { recursive: true })
          await fs.writeFile(file, await readEntry(drive, value, io))
        }
        return tree.length
      } finally {
        await drive.close()
        await snap.close()
      }
    })
    out(`exported #${at}: ${n} file(s) into ${dir}`)
  })
)

const restore = command(
  'restore',
  summary('Discard your unlanded changes to files (committed or not): back to main at your sync'),
  rest('[...paths]', 'files to restore'),
  flag('--all', 'every file `hs status` lists: edits put back, new files deleted'),
  withRepo(async (ctx, cmd) => {
    let paths = cmd.rest || []
    if (cmd.flags.all && paths.length) throw new Error('name files or use --all, not both')
    if (!paths.length && !cmd.flags.all) {
      throw new Error('name the files to restore (or --all for every change `hs status` lists)')
    }
    const ws = await ctx.workspace()
    if (cmd.flags.all) {
      // what status lists: edits on disk and committed, unlanded paths (ignored files never)
      const pending = await ctx.worktree.status(ws)
      const unlanded = await ws.changes()
      paths = [...new Set([...pending.map((ch) => ch.path), ...unlanded.map((e) => e.path)])].sort()
      if (!paths.length) return out('nothing to restore: no unlanded changes')
    }
    const net = await online(ctx)
    try {
      ws.io = { timeout: FETCH_TIMEOUT }
      // `land` commits your edits into the workspace before landing, so rewriting the file
      // from the workspace would bring the edit back: put the workspace entries back to main
      // at your last sync first, then the files
      const reset = await ws.revert(paths.map((p) => unixPathResolve('/', p)))
      for (const p of await ctx.worktree.restore(ws, paths)) out('restored ' + p)
      if (reset) out(`(also dropped ${reset} committed, unlanded change(s) to these files)`)
    } finally {
      await net.close()
    }
  })
)

const checkout = command(
  'checkout',
  summary('Materialize files on disk, optionally only some prefixes (sparse)'),
  rest('[...paths]', 'prefixes to materialize, defaults to the current sparse set'),
  withRepo(async (ctx, cmd) => {
    const paths = cmd.rest || []
    if (paths.length) {
      ctx.config.sparse = normalizePaths(paths)
      ctx.worktree.sparse = ctx.config.sparse
      await ctx.save()
    }
    const ws = await ctx.workspace()
    const stats = await materialize(ctx, ws)
    out(
      `checkout ${ctx.config.sparse.join(' ')}: ${stats.written} written, ${stats.skipped} unchanged, ${stats.removed} removed`
    )
  })
)

const wsNew = command(
  'new',
  summary('Fork a new workspace from main and switch to it'),
  arg('<name>', 'workspace name'),
  withRepo(async (ctx, cmd) => {
    const cur = await ctx.worktree.status(await ctx.workspace())
    if (cur.length) throw new Error('uncommitted changes, run `hs commit` first')
    const ws = await ctx.switch(cmd.args.name)
    await materialize(ctx, ws)
    out(`workspace ${ws.name} forked at #${ws.state.base.seq}`)
  })
)

const wsSwitch = command(
  'switch',
  summary('Switch to an existing workspace'),
  arg('<name>', 'workspace name'),
  withRepo(async (ctx, cmd) => {
    const cur = await ctx.worktree.status(await ctx.workspace())
    if (cur.length) throw new Error('uncommitted changes, run `hs commit` first')
    const ws = await ctx.repo.workspace(cmd.args.name, { create: false })
    if (!ws) throw new Error('no such workspace: ' + cmd.args.name)
    await ctx.switch(cmd.args.name)
    await materialize(ctx, ws)
    out('switched to ' + ws.name)
  })
)

const wsList = command(
  'list',
  summary('List workspaces'),
  withRepoRead(async (ctx) => {
    for (const name of await ctx.repo.listWorkspaces()) {
      out((name === ctx.config.workspace ? '* ' : '  ') + name)
    }
  })
)

const ws = command('ws', summary('Manage workspaces'), wsNew, wsSwitch, wsList)

const clone = command(
  'clone',
  summary('Join a repo and check out main (sparse with --sparse)'),
  arg('<invite>', 'repo invite from `hs info` (repo key, plus encryption key if encrypted)'),
  arg('[dir]', 'directory, defaults to the first 8 chars of the key'),
  flag('--sparse|-s <path>', 'only materialize this prefix (repeatable)').multiple(),
  flag('--as <handle>', 'your handle, asked for with --admit (default: the directory name)'),
  flag('--admit <dir>', "request write access: drop this peer's key into a seed's --admit dir"),
  async (cmd) => {
    const root = path.resolve(cmd.args.dir || cmd.args.invite.slice(0, 8))
    const sparse = normalizePaths(cmd.flags.sparse || ['/'])
    const { key, encryptionKey, bootstrapWeight } = Context.parseInvite(cmd.args.invite)
    const ctx = await Context.create(root, { key, encryptionKey, sparse, bootstrapWeight })
    try {
      const net = await online(ctx)
      try {
        if (!(await net.waitForPeers({ timeout: 30_000 }))) {
          throw new Error('no peers found for ' + ctx.config.key)
        }
        await net.settle()
        const ws = await ctx.workspace()
        ws.io = { timeout: FETCH_TIMEOUT }
        const meta = await ctx.repo.meta()
        const stats = await materialize(ctx, ws, net)
        await ctx.saveBase()
        out(`cloned ${ctx.config.key} at #${meta.seq} into ${root}: ${stats.written} file(s)`)
        const writer = z32.encode(ctx.repo.writerKey)
        if (cmd.flags.admit) {
          const handle = (cmd.flags.as || path.basename(root)).toLowerCase()
          if (!rules.HANDLE.test(handle)) {
            throw new Error('invalid handle ' + handle + ', pass --as')
          }
          const file = path.join(path.resolve(cmd.flags.admit), handle + '.key')
          await fs.writeFile(file, writer + '\n')
          out(`requested write access via ${file}; \`hs fetch\` once the seed has admitted it`)
        } else {
          out('writer key (share with a writer to get access):', writer)
        }
      } finally {
        await net.close()
      }
    } finally {
      await ctx.close()
    }
  }
)

const fetchCmd = command(
  'fetch',
  summary('Download main and everything your files need, without changing them (sync does that)'),
  withRepo(fetchMain)
)
// the old name: git's pull changes files, ours never did
const pull = hiddenCommand('pull', summary('old name for fetch'), withRepo(fetchMain))

async function fetchMain(ctx) {
  const ws = await ctx.workspace()
  const before = await ctx.repo.meta()
  const net = await online(ctx)
  let res = null
  try {
    res = await pullAndPrefetch(ctx, ws, net)
  } finally {
    await net.close()
  }
  const after = await ctx.repo.meta()
  out(
    (after.seq === before.seq ? `main at #${after.seq}` : `main #${before.seq} -> #${after.seq}`) +
      (res.fetched ? `, fetched ${res.fetched} file(s)` : '')
  )
  await flipBanner(ws)
  await renumberNote(ctx, ws)
  reportMissing(res.missing)
}

const push = command(
  'push',
  summary('Make sure a holder has everything you landed (after an offline land or a timeout)'),
  withRepoAsIs((ctx) => pushAll(ctx))
)

// `hs push`, and the end of `hs import-git`: every workspace's landed content to a holder
async function pushAll(ctx) {
  const net = await online(ctx)
  try {
    const wss = []
    for (const name of await ctx.repo.listWorkspaces()) wss.push(await ctx.repo.workspace(name))
    for (const w of wss) net.seed(w)
    if (!(await net.waitForPeers())) {
      warn(
        '!! no peers reachable: nothing pushed. Your lands are safe on this machine; ' +
          '`hs push` again when the hub or a teammate (any running `hs watch`) is online'
      )
      process.exitCode = 2
      return
    }
    // bring main up to date first: whether a land was undone is only known once the lands
    // that came first are here
    await pullMain(net, { quiet: true })
    // our oplog, plus the content of every workspace whose land is on main. An undone land
    // is on no holder's list and never will be (q0bp: push timed out seven times after a
    // partition): it comes back with `hs sync`
    const cores = [ctx.repo.main.local]
    for (const w of wss) {
      if (!w.state.landed) continue
      if (await w.flipped().catch(() => null)) {
        warn(
          `!! your last land in workspace ${w.name} was undone by a concurrent land: ` +
            '`hs sync` brings it back on top of main and lands it again'
        )
        continue
      }
      cores.push(w.tree, w.blobs.core)
    }
    const ok = await net.uploaded(cores.filter((core) => core.length > 0))
    out(ok ? 'pushed: a holder has everything we landed' : 'push timed out')
    if (!ok) process.exitCode = 2
  } finally {
    await net.close()
  }
}

const seed = command(
  'seed',
  summary("Seed this repo: hold and serve everything landed (in the hub's worktree: run the hub)"),
  flag('--no-mirror', "only replicate what peers ask for; don't download all landed content"),
  flag('--admit <dir>', 'admit writers whose keys are dropped into this directory'),
  flag('--updates', 'apply peer-to-peer OTA updates of hs while seeding'),
  flag('--gip', 'also publish main as a git+pear repo and serve it (see `hs gip publish`)'),
  flag('--public', 'with --gip: publish an encrypted repo in the clear anyway'),
  withRepoAsIs(async (ctx, cmd) => {
    if (cmd.flags.gip) gipGuard(ctx, cmd.flags.public)
    const mirror = cmd.flags.mirror !== false
    const net = await online(ctx, { mirror, role: 'holder', ack: true, keepAlive: true })
    out(`seeding ${ctx.config.key}${mirror ? ' (mirror)' : ''}, ctrl+c to stop`)
    const stopGip = cmd.flags.gip ? await startGipPublisher(ctx, net) : null
    net.on('mirrored', (cs) => out(`mirrored #${cs.seq}`))
    net.on('mirrored-proposal', (p) => out(`mirrored A${p.id} revision ${p.revision}`))
    if (cmd.flags.updates && !startUpdates) throw new Error('updates are not available here')
    const updater = cmd.flags.updates ? await startUpdates(out) : null
    const signal = { stopped: false }
    let admitting = null
    if (cmd.flags.admit) {
      const dir = path.resolve(cmd.flags.admit)
      await fs.mkdir(dir, { recursive: true })
      admitting = hubs.admitLoop(ctx.repo, dir, signal, out)
      out(`admitting writer keys dropped into ${dir}`)
    }
    await new Promise((resolve) => {
      process.once('SIGINT', resolve)
      process.once('SIGTERM', resolve)
    })
    signal.stopped = true
    if (admitting) await admitting
    if (stopGip) await stopGip()
    if (updater) await updater.close()
    await net.close()
  })
)

// --- hubs: one hub process for many repos (lib/hubs.js) ------------------------------------

const homeFlag = () =>
  flag(
    '--home <dir>',
    'the hub home (default: $HS_HUB_HOME, this directory if it is one, else the one `hs hubs init` made)'
  )

// which hub home a `hs hubs` command means: --home, $HS_HUB_HOME, this directory if it is one,
// or the one `hs hubs init` recorded as this machine's default
async function hubHome(cmd) {
  const named = cmd.flags.home || process.env.HS_HUB_HOME
  if (named) {
    const home = new hubs.HubHome(named)
    home.origin = cmd.flags.home ? '--home' : 'HS_HUB_HOME'
    return home
  }
  const here = new hubs.HubHome(process.cwd())
  if (await here.exists()) {
    here.origin = 'this directory'
    return here
  }
  const recorded = await hubs.HubHome.recordedDefault()
  if (recorded) {
    const home = new hubs.HubHome(recorded)
    // a default that is gone (a deleted folder, or a scratch home that replaced the real one):
    // say where it came from, and never recreate a home there
    if (!(await home.exists())) {
      throw new Error(
        `this machine's default hub home is ${home.dir} (recorded in ` +
          `${hubs.HubHome.defaultFile()}), and it isn't a hub home any more: ` +
          '`hs hubs init <dir>` records the right one (or pass --home <dir>)'
      )
    }
    home.origin = "this machine's default"
    return home
  }
  throw new Error('no hub home yet: `hs hubs init` makes one (in ~/hubs, or `hs hubs init <dir>`)')
}

const hubsInit = command(
  'init',
  summary("Make a hub home (default ~/hubs) and this machine's default; repos come with hubs new"),
  arg('[dir]', 'where (default: ~/hubs)'),
  flag('--default', "make it this machine's default even if another home is (--no-default: never)"),
  async (cmd) => {
    const home = new hubs.HubHome(cmd.args.dir || '~/hubs')
    const fresh = await home.init()
    out(`${fresh ? 'made' : 'already'} a hub home: ${home.dir}`)
    // a working default stays unless asked (another session's scratch `hubs init` replaced a
    // real hub's default, and the real one's service install then failed). --default: true,
    // --no-default: false, neither: null
    const asked = 'default' in cmd.indices.flags ? !!cmd.flags.default : null
    const recorded = await hubs.HubHome.recordedDefault()
    const current = recorded && path.resolve(recorded) !== home.dir && new hubs.HubHome(recorded)
    if (asked === false) {
      // a home on the side: the default doesn't change
    } else if (asked === null && current && (await current.exists())) {
      out(
        `this machine's default stays ${current.dir}: use --home ${home.dir} with hs hubs ` +
          `commands, or \`hs hubs init ${home.dir} --default\` to switch`
      )
    } else {
      await home.recordDefault()
      out("it's this machine's default: `hs hubs` commands use it without --home")
    }
    out('next: `hs hubs service install` runs it, and `hs hubs new <repo>` adds a repo to it')
  }
)

const hubsNew = command(
  'new',
  summary('Create a repo hubbed by this hub home, with its owner worktree; prints the invite'),
  arg('<name>', 'repo name: lowercase letters, digits, ".", "_" and "-"'),
  homeFlag(),
  flag('--as <handle>', "the owner's handle (default: $USER)"),
  flag(
    '--no-encrypt',
    "don't encrypt the repo's data (for a public repo, e.g. one published over git+pear): anyone with the invite, and any blind peer, can read it"
  ),
  flag(
    '--dir <folder>',
    'make your worktree in this folder instead of <home>/owners/<name>; its files stay, unlanded'
  ),
  flag('--gip', 'also publish its main as a git+pear repo git users can clone (`hs hubs gip`)'),
  flag('--public', 'with --gip: publish its main in the clear anyway (or create it --no-encrypt)'),
  async (cmd) => {
    const home = await hubHome(cmd)
    const name = cmd.args.name
    const asked = (cmd.flags.as || process.env.USER || '').toLowerCase()
    const opts = {
      encrypt: cmd.flags.encrypt !== false,
      handle: rules.HANDLE.test(asked) ? asked : null
    }
    if (cmd.flags.gip) opts.gip = { public: !!cmd.flags.public }
    // absolute: the server that makes it runs elsewhere
    if (cmd.flags.dir) opts.dir = path.resolve(hubs.expandHome(cmd.flags.dir))
    let res
    if (await home.server()) {
      // the server holds the store: it makes the repo and starts serving it
      res = await home.request({ op: 'new', name, ...opts })
    } else {
      const root = home.openStore()
      try {
        const { entry, hub } = await home.createRepo(root, name, opts)
        await hub.close()
        res = { invite: hubs.HubHome.invite(entry), owner: entry.worktree }
        if (entry.gip) res.gip = { link: await hubsGipLink(home, root, entry) }
      } finally {
        await root.close()
      }
    }
    out(`created repo ${name} in the hub home ${home.dir}`)
    out('repo', res.invite)
    out(`your worktree ${res.owner}`)
    // a git checkout comes in with its history (docs/from-git.md); landing the files first
    // would put a snapshot under it
    const gitCheckout =
      cmd.flags.dir &&
      (await fs.stat(path.join(res.owner, '.git')).then(
        () => true,
        () => false
      ))
    if (gitCheckout) {
      out(
        "its files aren't on main yet, and it's a git checkout: `hs import-git` there brings in " +
          'its history (`--tip`: only its files), or `hs land -m "first"` lands the files as they are'
      )
    } else if (cmd.flags.dir && (await hasFiles(res.owner))) {
      out(
        `its files aren't on main yet: \`hs diff\` there shows them, \`hs land -m "first"\` lands them`
      )
    }
    out(
      `admit ${home.file('admit', name)}  (teammates: hs clone <invite> <dir> --as <handle> --admit <this>)`
    )
    if (res.gip) out(`git+pear ${res.gip.link}  (git clone it, with gip installed)`)
    if (!(await home.server())) {
      out(
        'serve it: `hs hubs service install` runs it as a service (or `hs hubs serve`, in the foreground)'
      )
    }
  }
)

// whether a folder has anything in it besides hs's and git's own directories
async function hasFiles(dir) {
  const names = await fs.readdir(dir).catch(() => [])
  return names.some((n) => n !== '.hs' && n !== '.git')
}

// a hubbed repo's git+pear link, from the store (`root`, opened by the caller)
async function hubsGipLink(home, root, entry) {
  const remote = home.gipRemote(root.namespace(entry.ns), entry)
  try {
    await remote.ready()
    return require('./gip').link(remote)
  } finally {
    await remote.close()
  }
}

const hubsGip = command(
  'gip',
  summary("Publish a repo's main as a git+pear repo git users can clone (--off: stop)"),
  arg('<name>', 'the repo'),
  homeFlag(),
  flag('--off', 'stop publishing it (the git+pear repo stays in the store, as it was)'),
  flag('--name <name>', "the git+pear repo's name (default: the repo's)"),
  flag('--public', 'publish an encrypted repo in the clear anyway'),
  async (cmd) => {
    const home = await hubHome(cmd)
    const name = cmd.args.name
    const opts = cmd.flags.off
      ? { off: true }
      : { gipName: cmd.flags.name || null, public: !!cmd.flags.public }
    const server = await home.server()
    let link = null
    if (server) {
      const res = await home.request({ op: 'gip', name, ...opts })
      link = res.gip && res.gip.link
    } else {
      const entry = await home.setGip(name, opts)
      if (entry.gip) {
        const root = home.openStore()
        try {
          link = await hubsGipLink(home, root, entry)
        } finally {
          await root.close()
        }
      }
    }
    if (cmd.flags.off) {
      out(`${name}: not published to git+pear any more`)
      return
    }
    out(`${name}: main is published as each changeset settles`)
    out(`git+pear ${link}  (git clone it, with gip installed)`)
    if (!server) {
      out(
        'once served: `hs hubs service install` runs it as a service (or `hs hubs serve`, in the foreground)'
      )
    }
  }
)

const hubsServe = command(
  'serve',
  summary('Hub every repo of this hub home from one process: hold, settle, admit'),
  homeFlag(),
  flag('--updates', 'apply peer-to-peer OTA updates of hs while serving'),
  flag(
    '--restart-on-update',
    'exit at a quiet moment once an update is applied, for a service manager to restart (hs hubs service install sets it)'
  ),
  async (cmd) => {
    const home = await hubHome(cmd)
    const running = await home.server()
    if (running) throw new Error(`${home.dir} is already served (pid ${running.pid})`)
    if (cmd.flags.updates && !startUpdates) throw new Error('updates are not available here')
    const server = new hubs.HubServer(home, {
      bootstrap: bootstrap(),
      log: out,
      restartOnUpdate: !!cmd.flags.restartOnUpdate
    })
    await server.start()
    const updater = cmd.flags.updates
      ? await startUpdates(out, { onapplied: () => server.updateApplied() })
      : null
    out(`hubs serving ${server.repos.size} repo(s) from ${home.dir}, ctrl+c to stop`)
    if (!server.repos.size) out('no repos yet: `hs hubs new <repo>` adds one, served at once')
    // until ctrl+c, the service manager stopping it, or a restart (an update, `hs hubs restart`)
    const signal = new Promise((resolve) => {
      process.once('SIGINT', resolve)
      process.once('SIGTERM', resolve)
    })
    const why = await Promise.race([signal.then(() => null), server.exiting])
    if (updater) await updater.close()
    await server.stop()
    if (why && why.restart) out(`stopped for a restart (${why.reason})`)
  }
)

const hubsRestart = command(
  'restart',
  summary('Restart the hub server at the next quiet moment (its service starts it again)'),
  homeFlag(),
  flag('--now', "don't wait for a quiet moment"),
  async (cmd) => {
    const home = await hubHome(cmd)
    if (!(await home.server())) throw new Error(`${home.dir} is not served (\`hs hubs serve\`)`)
    const res = await home.request({
      op: 'restart',
      name: 'hub',
      reason: 'asked',
      now: !!cmd.flags.now
    })
    if (res.already) {
      out(`a restart is already pending (${res.reason})`)
    } else if (cmd.flags.now) {
      out('the hub server is stopping now')
    } else {
      out('the hub server stops at the next quiet moment: every repo settled, no land for a minute')
    }
    out(
      (await service.installed(home))
        ? 'its service starts it again'
        : 'no service runs it (`hs hubs service install`): start `hs hubs serve` again yourself'
    )
  }
)

const hubsList = command(
  'list',
  summary('The repos this hub home serves: invite, main, how far settled'),
  homeFlag(),
  flag('--json', 'one JSON object'),
  async (cmd) => {
    const home = await hubHome(cmd)
    if (!(await home.exists())) throw new Error(`${home.dir} is not a hub home (no hubs.json)`)
    const { repos } = await home.config()
    const server = await home.server()
    let status = null
    if (server) {
      status = JSON.parse(await fs.readFile(home.file('status.json'), 'utf8').catch(() => 'null'))
    } else {
      status = { repos: await hubsReadState(home, repos) }
    }
    const rows = Object.entries(repos).map(([name, entry]) => ({
      name,
      invite: hubs.HubHome.invite(entry),
      owner: entry.owner,
      ...((status && status.repos && status.repos[name]) || {})
    }))
    if (cmd.flags.json) {
      return out(
        JSON.stringify({
          home: home.dir,
          served: server
            ? {
                pid: server.pid,
                version: status && status.version,
                connections: status && status.connections,
                update: status && status.update,
                restarting: status && status.restarting
              }
            : null,
          repos: rows
        })
      )
    }
    out(
      server
        ? `${home.dir}: served by pid ${server.pid}` +
            (status
              ? `, ${status.connections} connection(s), ${Math.round((status.rss || 0) / 1e6)} MB, as of ${Math.round((Date.now() - status.updated) / 1000)}s ago`
              : '')
        : `${home.dir}: not served (\`hs hubs serve\`)`
    )
    if (status && status.version) out(`  hs ${status.version}`)
    if (status && status.restarting) {
      out(`  restarting (${status.restarting.reason}) at the next quiet moment`)
    } else if (status && status.update) {
      out('  !! an update is applied: `hs hubs restart` runs it (a service restarts by itself)')
    }
    for (const r of rows) {
      const where = r.seq === undefined ? 'not served yet' : `main #${r.seq}, settled #${r.settled}`
      out(`  ${r.name.padEnd(20)} ${where}  ${r.invite}`)
      if (r.gip) {
        const how = r.gip.error
          ? `!! ${r.gip.error}`
          : r.gip.published === undefined
            ? 'published once served'
            : `published #${r.gip.published}`
        out(`  ${''.padEnd(20)} git+pear ${r.gip.link}  ${how}`)
      }
    }
  }
)

// main and settlement of each repo, read from the store (when no server holds it)
async function hubsReadState(home, repos) {
  const root = home.openStore()
  const out = {}
  try {
    for (const [name, entry] of Object.entries(repos)) {
      const repo = home.repoOf(root, entry)
      await repo.ready()
      const meta = await repo.meta()
      out[name] = { seq: meta.seq || 0, settled: meta.settled || 0 }
      await repo.close()
      if (entry.gip) out[name].gip = { link: await hubsGipLink(home, root, entry) }
    }
  } finally {
    await root.close()
  }
  return out
}

const hubsAdopt = command(
  'adopt',
  summary("Move an existing repo's hub into this hub home (the replacement procedure)"),
  arg('<name>', 'the name to hub it under here'),
  arg('<hub-dir>', "the repo's current hub worktree, its `hs seed` stopped"),
  homeFlag(),
  async (cmd) => {
    const home = await hubHome(cmd)
    const name = cmd.args.name
    const from = path.resolve(cmd.args['hub-dir'] || cmd.args.hubDir)
    let res
    if (await home.server()) {
      res = await home.request({ op: 'adopt', name, from })
    } else {
      const root = home.openStore()
      try {
        const { entry, hub } = await home.adoptRepo(root, name, from, { log: out })
        await hub.close()
        res = { invite: hubs.HubHome.invite(entry) }
      } finally {
        await root.close()
      }
    }
    out(`adopted ${name}: hubbed by ${home.dir} now; teammates change nothing`)
    out('repo', res.invite)
    out(`${from} is retired: never run \`hs seed\` there again; delete it once this home serves`)
    out(`admit ${home.file('admit', name)}`)
    if (!(await home.server())) {
      out(
        'serve it: `hs hubs service install` runs it as a service (or `hs hubs serve`, in the foreground)'
      )
    }
  }
)

const hubsAddWriter = command(
  'add-writer',
  summary("Add a writer to one of this home's repos, as its hub (--indexer: its next hub)"),
  arg('<name>', 'the repo'),
  arg('<key>', 'writer key (from `hs info` on the other peer)'),
  homeFlag(),
  flag('--as <handle>', "the writer's handle"),
  flag('--indexer', 'make it a hub of the repo (to move the repo out of this home)'),
  async (cmd) => {
    const home = await hubHome(cmd)
    const opts = { handle: cmd.flags.as || null, indexer: !!cmd.flags.indexer }
    if (opts.handle && !rules.HANDLE.test(opts.handle)) {
      throw new Error('bad handle: ' + opts.handle)
    }
    if (!cmd.flags.as) warn('no --as <handle>: teammates cannot name this writer')
    const name = cmd.args.name
    let res
    if (await home.server()) {
      res = await home.request({ op: 'add-writer', name, key: cmd.args.key, ...opts })
    } else {
      const root = home.openStore()
      try {
        res = await home.addWriter(root, name, cmd.args.key, opts)
      } finally {
        await root.close()
      }
    }
    out(
      `added ${opts.handle || cmd.args.key.slice(0, 8)} to ${name}${opts.indexer ? ' as a hub' : ''}`
    )
    if (res.shared === false || res.shared === undefined) {
      warn('!! no teammate has it yet: it reaches them once this home serves and one is online')
      process.exitCode = 2
    }
  }
)

const hubsRemove = command(
  'remove',
  summary('Stop hubbing a repo here; its hub here steps down first'),
  arg('<name>', 'the repo'),
  homeFlag(),
  flag(
    '--force',
    "remove even when this home is the repo's only hub (it then settles on every writer)"
  ),
  async (cmd) => {
    const home = await hubHome(cmd)
    const name = cmd.args.name
    await home.entry(name)
    if (!(await home.server())) {
      throw new Error('removing tells teammates this hub stepped down: run `hs hubs serve` first')
    }
    const res = await home.request({ op: 'remove', name, force: !!cmd.flags.force })
    out(`removed ${name} from ${home.dir}`)
    if (res.fallback) out('it has no hub now: lands settle once every writer has seen them')
    if (!res.shared) {
      warn(
        '!! no teammate heard this hub step down: until one gets it from a peer that has it, ' +
          "they keep waiting for this hub's acks"
      )
      process.exitCode = 2
    }
    out(`its hub data stays in ${home.file('store')} (not reclaimed yet)`)
  }
)

const serviceInstall = command(
  'install',
  summary('Run this hub home as a user service: started at login, restarted when it exits'),
  homeFlag(),
  flag('--name <name>', 'the service name (default: hs-hubs)'),
  flag('--print', 'print the service file instead of installing it'),
  async (cmd) => {
    const home = await hubHome(cmd)
    if (!(await home.exists())) {
      throw new Error(
        `${home.dir} (from ${home.origin}) is not a hub home yet: \`hs hubs init ${home.dir}\` makes one`
      )
    }
    const name = cmd.flags.name || service.DEFAULT_NAME
    if (cmd.flags.print) {
      const p = service.plan(home.dir, { name })
      out(`# ${p.file}`)
      return out(p.text)
    }
    if (await service.installed(home)) {
      throw new Error(`${home.dir} already has a service (\`hs hubs service status\`)`)
    }
    const running = await home.server()
    if (running) {
      throw new Error(
        `${home.dir} is served by pid ${running.pid}: stop that \`hs hubs serve\` first (ctrl+c); ` +
          'the service runs it from now on'
      )
    }
    const res = await service.install(home, { name })
    out(`installed ${res.kind} service ${res.name}: ${res.file}`)
    // up once it serves every repo: its status file says so
    let up = null
    for (let i = 0; i < 150 && !up; i++) {
      const running = await home.server()
      const st = await fs.readFile(home.file('status.json'), 'utf8').catch(() => null)
      if (running && st && JSON.parse(st).pid === running.pid) up = running
      else await new Promise((resolve) => setTimeout(resolve, 200))
    }
    if (up) out(`running: pid ${up.pid}. It starts at login and again whenever it exits`)
    else warn('!! not running yet: `hs hubs service status` and `hs hubs service logs` say why')
    for (const note of res.notes) out('note: ' + note)
    out('updates are applied by themselves; the hub restarts for them at a quiet moment')
  }
)

const serviceUninstall = command(
  'uninstall',
  summary("Stop this hub home's service and remove it"),
  homeFlag(),
  async (cmd) => {
    const home = await hubHome(cmd)
    const r = await service.uninstall(home)
    out(`removed ${r.kind} service ${r.name}; nothing serves ${home.dir} now (\`hs hubs serve\`)`)
  }
)

const serviceStatus = command(
  'status',
  summary("Whether this hub home's service is installed and running"),
  homeFlag(),
  async (cmd) => {
    const home = await hubHome(cmd)
    const st = await service.status(home)
    if (!st) return out(`${home.dir} has no service (\`hs hubs service install\`)`)
    out(`${st.kind} service ${st.name}: ${st.file}`)
    out(st.text)
  }
)

const serviceLogs = command(
  'logs',
  summary("Show this hub home's service log"),
  homeFlag(),
  flag('--follow|-f', 'keep printing new lines'),
  flag('--lines|-n <n>', 'how many lines (default 50)'),
  async (cmd) => {
    const home = await hubHome(cmd)
    const r = await service.recorded(home)
    if (!r) throw new Error(`${home.dir} has no service (\`hs hubs service install\`)`)
    const [exe, args] = service.logsCommand(r, home, {
      follow: !!cmd.flags.follow,
      lines: Number(cmd.flags.lines || 50)
    })
    const res = await service.run(exe, args, { stdio: 'inherit' })
    if (res.code) process.exitCode = res.code
  }
)

const hubsService = command(
  'service',
  summary('Run this hub home as a service: install, uninstall, status, logs'),
  serviceInstall,
  serviceUninstall,
  serviceStatus,
  serviceLogs
)

const hubsCmd = command(
  'hubs',
  summary('Host many repos from one hub process (a hub home)'),
  hubsInit,
  hubsNew,
  hubsServe,
  hubsList,
  hubsAdopt,
  hubsAddWriter,
  hubsGip,
  hubsRemove,
  hubsRestart,
  hubsService
)

async function printWatchChangeset(repo, cs, json) {
  const author = await who(repo, cs)
  const files = (cs.files || []).concat(cs.paths > (cs.files || []).length ? ['...'] : [])
  if (json) {
    out(
      JSON.stringify({
        type: 'changeset',
        seq: cs.seq,
        hash: z32.encode(cs.hash),
        author,
        time: cs.time,
        message: cs.message,
        files,
        checks: (cs.checks || []).map((r) => r.name || r.command)
      })
    )
  } else {
    out(`#${cs.seq} ${author} ${files.join(' ')} :: ${oneLine(cs.message)}`)
  }
}

async function quietRules(repo) {
  return merge.parseAttributes(await mainText({ repo }, '/.hsattributes', { wait: false }))
}

// does a review event concern this writer (as reviewer, author of the target, or requester)?
async function involves(repo, ev, me) {
  if (b4a.equals(ev.actor, me)) return false
  if (includesKey(ev.reviewers, me)) return true
  if (ev.proposal) {
    const p = await repo.proposal(ev.proposal)
    if (p && (b4a.equals(p.author, me) || includesKey(p.reviewers, me))) return true
  }
  if (ev.seq) {
    const cs = await repo.changeset(ev.seq)
    if (cs && b4a.equals(cs.writer, me)) return true
  }
  if (ev.item && (ev.type === 'item-review' || ev.type === 'item-approved')) {
    const it = await repo.item(ev.item)
    if (it && (b4a.equals(it.author, me) || (it.lead && b4a.equals(it.lead, me)))) return true
  }
  if (ev.type === 'item-request' && !(ev.reviewers || []).length) return true
  return false
}

// the feed's JSON names for task and ask events (internally: items, claims and proposals)
const FEED_TYPES = {
  proposal: 'ask',
  'proposal-updated': 'ask-updated',
  item: 'task',
  claim: 'start',
  release: 'stop',
  'item-request': 'task-request',
  'item-review': 'task-review',
  'item-approved': 'task-approved',
  'parts-done': 'subtasks-done'
}

async function printEvent(repo, ev, json) {
  const actor = await repo.nameOf(ev.actor)
  const target = ev.proposal ? 'A' + ev.proposal : '#' + ev.seq
  const reviewers = await namesOf(repo, ev.reviewers)
  const p = ev.proposal ? await repo.proposal(ev.proposal) : null
  let text = ''
  if (ev.type === 'proposal' || ev.type === 'proposal-updated') {
    const what = ev.type === 'proposal' ? 'asked for review' : 'updated (approvals reset)'
    text = `@ ${target} ${what} by ${actor} for ${reviewers.join(',') || 'anyone'} :: ${oneLine(p && p.message)}`
  } else if (ev.type === 'review') {
    text =
      `@ ${target} ${VERDICT_NAMES[ev.verdict]} by ${actor}` +
      (ev.comment ? ` :: ${oneLine(ev.comment)}` : '')
    if (p) text += ` (${p.approvals}/${p.quorum})`
  } else if (ev.type === 'approved') {
    // no count: this line is history, and a later revision may have reset the approvals
    text = `@ ${target} approved: its author can land it (\`hs show ${target}\` for its state now)`
  } else if (ev.type === 'landed') {
    text = `@ ${target} landed as #${ev.seq} by ${actor}`
  } else if (ev.type === 'request') {
    text = `@ #${ev.seq} by ${actor}: review requested from ${reviewers.join(',')} (\`hs show ${ev.seq}\`, \`hs review approve ${ev.seq}\`)`
  } else if (ev.item) {
    text = await itemEventText(repo, ev, actor)
  } else {
    text = `@ ${ev.type} ${target} by ${actor}`
  }
  if (!json) return out(text)
  out(
    JSON.stringify({
      type: FEED_TYPES[ev.type] || ev.type,
      n: ev.n,
      ask: ev.proposal ? 'A' + ev.proposal : null,
      seq: ev.seq || null,
      actor,
      verdict: ev.verdict ? VERDICT_NAMES[ev.verdict] : null,
      comment: ev.comment || null,
      reviewers,
      task: ev.item ? claims.shortId(ev.item) : null,
      text
    })
  )
}

// claims (docs/TASKS.md): items, claims, releases and completions as feed lines
async function itemEventText(repo, ev, actor) {
  const id = claims.shortId(ev.item)
  const it = await repo.item(ev.item)
  const title = it && it.title ? ` "${oneLine(it.title)}"` : ''
  if (ev.type === 'item' && it && it.parent) {
    // a subtask: say whose task it splits, so the lead sees it in the feed
    const board = new claims.Board()
    await board.load(repo)
    const l = board.lead(it.parent)
    const lead = l ? `, led by ${await repo.nameOf(l.lead.writer)}` : ''
    return `@ subtask ${id}${title} of ${claims.shortId(it.parent)}${lead}, split off by ${actor}: \`hs task start ${id}\``
  }
  if (ev.type === 'item') return `@ task ${id}${title} by ${actor}: \`hs task start ${id}\``
  if (ev.type === 'claim') {
    // with who leads now, so nobody needs `hs task` to find out (q0-min, q0bo)
    const board = new claims.Board()
    await board.load(repo)
    const l = board.lead(ev.item)
    const lead = l ? await repo.nameOf(l.lead.writer) : null
    const line = `@ ${id}${title} started by ${actor}${lead ? `; ${lead === actor ? 'they lead' : lead + ' leads'}` : ''}`
    // my own claim that doesn't lead (it lost a race, or an earlier claim arrived after a split)
    const mine = l && l.others.some((p) => b4a.equals(p.writer, repo.writerKey))
    if (!mine || lead === actor || actor !== (await repo.nameOf(repo.writerKey))) return line
    return `${line}: you don't lead it; stand down (\`hs task stop ${id}\`) or ask ${lead} to share`
  }
  if (ev.type === 'take') return `@ ${id}${title} taken over by ${actor}`
  if (ev.type === 'release') {
    const board = new claims.Board()
    await board.load(repo)
    const l = board.lead(ev.item)
    return `@ ${id}${title} released by ${actor}${l ? `; ${await repo.nameOf(l.lead.writer)} leads it` : ': open again'}`
  }
  if (ev.type === 'drop') return `@ ${id}${title} dropped by ${actor}`
  if (ev.type === 'done') return `@ ${id}${title} done by ${actor} in #${ev.seq}`
  if (ev.type === 'item-request') {
    const who = (await namesOf(repo, ev.reviewers)).join(', ') || 'a teammate'
    return `@ ${id}${title} by ${actor} needs approval from ${who}: \`hs review approve ${id}\` (hs review shows what waits)`
  }
  if (ev.type === 'item-review') {
    const n = it && it.needs ? ` (${it.approvals || 0}/${it.needs})` : ''
    return `@ ${id}${title} ${VERDICT_NAMES[ev.verdict]} by ${actor}${ev.comment ? ' :: ' + oneLine(ev.comment) : ''}${n}`
  }
  if (ev.type === 'item-approved') {
    return `@ ${id}${title} approved: its author or lead can land it (--task ${id}, or --under ${id} for a piece)`
  }
  if (ev.type === 'parts-done') {
    return `@ all subtasks of ${id}${title} are done: its lead closes it with \`hs task done ${id}\` (or a land with --task ${id})`
  }
  return `@ ${ev.type} ${id} by ${actor}`
}

// one of your lands settled (seq), or, without --for-me, the settled point moved (through)
async function printSettled(repo, seq, through, json) {
  if (through !== null) {
    if (json) {
      return out(
        JSON.stringify({ type: 'settled', seq: through, text: `@ settled through #${through}` })
      )
    }
    return out(`@ settled through #${through}`)
  }
  const st = await repo.landStatus(seq)
  const text = st.final
    ? `@ #${seq} final`
    : `@ #${seq} settled; not final until ${st.waiting.join('; ')}`
  if (json) {
    return out(
      JSON.stringify({ type: st.final ? 'final' : 'settled', seq, waiting: st.waiting, text })
    )
  }
  out(text)
}

async function printReorg(repo, { seq, before, after }, json) {
  // the same land (writer and oplog node) still on main under another number: peers met and
  // ordered concurrent lands, nothing was undone (q2s-hs-3: this read like an undo)
  const found = await repo.changesetAt(before.writer, before.node)
  const moved = found && found.seq !== seq ? found.seq : null
  if (moved) {
    const by = await who(repo, before)
    if (json) {
      out(
        JSON.stringify({ type: 'renumbered', seq, now: moved, author: by, message: before.message })
      )
    } else {
      out(
        `#${seq} ${by} "${oneLine(before.message)}" is now #${moved} (renumbered when peers met; nothing lost)`
      )
    }
    return
  }
  const wasBy = await who(repo, before)
  const nowBy = after ? await who(repo, after) : null
  if (json) {
    const brief = (cs, by) => (cs ? { author: by, message: cs.message } : null)
    out(JSON.stringify({ type: 'reorg', seq, was: brief(before, wasBy), now: brief(after, nowBy) }))
    return
  }
  const was = `${wasBy} "${oneLine(before.message)}"`
  const now = after ? `${nowBy} "${oneLine(after.message)}"` : 'nothing'
  out(`!! reorg: #${seq} was ${was}, now ${now}. If that was your land: hs sync && hs land`)
}

async function stopWatcher(root) {
  const pid = await Context.readNumber(root, 'watch.pid')
  if (!pid || !alive(pid)) {
    await fs.rm(Context.file(root, 'watch.pid'), { force: true })
    out('no background watcher running for this worktree')
    return
  }
  os.kill(pid, os.constants.signals.SIGTERM)
  for (let i = 0; i < 100 && alive(pid); i++) await sleep(100)
  await fs.rm(Context.file(root, 'watch.pid'), { force: true })
  out(`stopped watcher ${pid}`)
}

function alive(pid) {
  try {
    os.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const watch = command(
  'watch',
  summary('Stream lands, reviews and settlement as they happen (wait with --path/--count)'),
  flag('--path|-p <prefix>', 'only changesets touching this path (repeatable)').multiple(),
  flag(
    '--since <seq>',
    'start after this changeset (default: a feed resumes where it stopped; --count starts at your synced base)'
  ),
  flag('--count|-c <n>', 'exit after n changesets (with --for-me: n review events)'),
  flag('--new', 'with --count: only lands after the wait starts (default: since your last sync)'),
  flag('--author|-a <handle>', "only this teammate's changesets (repeatable)").multiple(),
  flag('--timeout <seconds>', 'give up after this long (exit code 2)'),
  flag('--json', 'one JSON object per line'),
  flag('--all', 'include changesets under paths /.hsattributes marks quiet (left out by default)'),
  flag('--patch', 'include unified diffs'),
  flag('--stop', "stop this worktree's background feed"),
  flag('--for-me', 'only review activity that involves you (requests, reviews of your work)'),
  flag('--sync', 'with --count: when the wait ends, sync what arrived into your files'),
  flag(
    '--task <id>',
    'wait until someone leads this task (or it is closed): exit 0, or 2 on --timeout'
  ),
  flag('--until <lead|done>', 'with --task: what to wait for (default: lead)'),
  flag(
    '--new-task',
    'wait until an open task nobody leads is on the board (at once if one is), print it; with --sync, sync too'
  ),
  async (cmd) => {
    // waiting for a change request without guessing its file (q0b-to5-3)
    if (cmd.flags.newTask || cmd.flags['new-task']) {
      await withRepo(watchNewTask)(cmd)
      if (cmd.flags.sync && !process.exitCode) {
        await withRepo(syncMain)({ flags: {}, command: { name: 'sync' } })
      }
      return
    }
    // a task, not changesets (q0-v030-1: "no way to wait until someone takes a task")
    if (cmd.flags.task) {
      await withRepo(watchTask)(cmd)
      // --until done --sync: a reviewer takes the closing land in, in one command (q0-v031-1)
      if (cmd.flags.sync && cmd.flags.until === 'done' && !process.exitCode) {
        await withRepo(syncMain)({ flags: {}, command: { name: 'sync' } })
      }
      return
    }
    const { root, config } = await Context.load(process.cwd())
    if (cmd.flags.stop) return stopWatcher(root)

    // a feed (no --count) runs in the background and resumes where it stopped; a wait
    // (--count) starts from the base the worktree last synced to, so changes that already
    // landed but haven't been synced count too
    const waiting = cmd.flags.count !== undefined
    let since = null
    let sinceWhy = ''
    if (cmd.flags.since !== undefined) {
      since = Number(String(cmd.flags.since).replace(/^#/, ''))
    } else if (waiting && cmd.flags.new) {
      sinceWhy = ' (new lands only)'
    } else if (waiting) {
      since = await Context.readNumber(root, 'base')
      if (since !== null) sinceWhy = ' (your synced base)'
    } else {
      since = await Context.readNumber(root, 'watch.last')
      if (since !== null) sinceWhy = ' (resuming where the last feed stopped)'
    }

    // a separate observer store, so watch never holds the worktree's store lock; a second
    // concurrent watcher (e.g. a blocking --count 1 next to a background feed) gets a
    // throwaway store
    const opts = {
      key: z32.decode(config.key),
      encryptionKey: config.encryptionKey ? z32.decode(config.encryptionKey) : null,
      bootstrapWeight: Context.bootstrapWeightOf(config)
    }
    let dir = path.join(root, '.hs', 'watch')
    let temp = false
    let store = new Corestore(dir)
    let repo = new Repo(store, opts)
    try {
      await repo.ready()
    } catch (err) {
      if (!/could not be locked/i.test(err.message)) throw err
      await store.close().catch(() => {})
      dir = path.join(root, '.hs', 'watch-' + b4a.toString(crypto.randomBytes(4), 'hex'))
      temp = true
      store = new Corestore(dir)
      repo = new Repo(store, opts)
      await repo.ready()
    }
    // a feed is a long-lived peer: it announces, holds every landed file (so teammates can
    // still sync from it while the hub is down) and rejoins when it loses everyone. Waits
    // (--count) are short and stay client-only.
    const net = new Network(repo, {
      bootstrap: bootstrap(),
      blindPeers: blindPeers(config),
      role: waiting ? 'command' : 'feed',
      mirror: !waiting,
      keepAlive: !waiting
    })
    await net.ready()

    // feeds register themselves so `hs watch --stop` can stop exactly this worktree's feed
    let ownsPid = false
    if (!waiting) {
      const existing = await Context.readNumber(root, 'watch.pid')
      if (existing && alive(existing) && existing !== os.pid()) {
        warn(`watch: another feed (pid ${existing}) is already running for this worktree`)
      } else {
        await Context.writeNumber(root, 'watch.pid', os.pid())
        ownsPid = true
      }
    }

    // the review log resumes like the changeset feed: waits start from your last command,
    // feeds from where the last feed stopped
    const forMe = !!cmd.flags['for-me'] || !!cmd.flags.forMe
    const me = await Context.readWriter(root)
    if (forMe && !me) throw new Error('run any hs command in this worktree first (e.g. hs status)')
    // --for-me resumes from the last event it showed you: a sync can pull an approval in
    // without printing it, and starting from the sync's position would skip it forever
    const forMeSeen = forMe ? await Context.readNumber(root, 'forme.seen') : null
    const eventsSince =
      cmd.flags.since !== undefined
        ? 0
        : forMeSeen !== null
          ? forMeSeen
          : waiting
            ? await Context.readNumber(root, 'events')
            : await Context.readNumber(root, 'watch.events')
    const watcher = new Watcher(repo, {
      since,
      paths: cmd.flags.path || [],
      authors: cmd.flags.author || [],
      eventsSince,
      exclude: waiting && !forMe ? me : null
    })
    let lastSettled = 0
    let printedThrough = since || 0 // the last changeset this feed showed
    let pendingSettled = 0 // settlement reported before its changeset arrived
    const announced = new Set() // lands already reported final (status is read as of now)
    const limit = waiting ? Number(cmd.flags.count) : Infinity
    const json = !!cmd.flags.json
    let seen = 0
    let hubTimer = null
    let lastKeepalive = Date.now()
    let unsettledSince = null
    let lastSettledSeen = -1
    let hubStalled = false
    let outageSettled = null // settled point when this feed's outage links appeared
    const checkHub = async () => {
      const m = await repo.meta()
      const settled = m.settled || 0
      await Context.writeNumber(root, 'watch.settled', settled).catch(() => {})
      // a reorg can shorten main (lands undone when sites meet): commands read this number as
      // "main is at #n or later", so bring it down too (q0bsl-min-1: "main is at #6" stuck
      // after main became #4)
      const fed = await Context.readNumber(root, 'watch.last')
      if (fed !== null && m.seq < fed) {
        await Context.writeNumber(root, 'watch.last', m.seq).catch(() => {})
      }
      if (settled !== lastSettledSeen) {
        const recovered = hubStalled && lastSettledSeen >= 0 && settled > lastSettledSeen
        lastSettledSeen = settled
        unsettledSince = m.seq > settled ? Date.now() : null
        if (recovered) {
          hubStalled = false
          if (json) out(JSON.stringify({ type: 'hub', state: 'settling', settled }))
          else warn(`watch: hub settling again: settled through #${settled}`)
        }
      }
      // the outage mesh did its job: once the hub settles again (settlement moved past where
      // it stood when the outage links appeared), back to the star. Retried each check, since
      // the hub may reconnect to this feed after settling news arrives. Not "while the hub
      // isn't flagged stalled": that is also the first HS_HUB_STALL_S of every outage, and
      // dropping the links then cut teammates' lands off from every feed (q2-hs-3)
      if (net.hasOutageLinks()) {
        if (outageSettled === null) outageSettled = settled
        if (settled > outageSettled) {
          const closed = net.dropOutageLinks()
          if (closed && !json) warn(`watch: closed ${closed} outage link(s) to teammates' feeds`)
          if (!net.hasOutageLinks()) outageSettled = null
        }
      } else {
        outageSettled = null
      }
      if (m.seq <= settled) {
        unsettledSince = null
        return
      }
      if (unsettledSince === null) unsettledSince = Date.now()
      if (!hubStalled && Date.now() - unsettledSince >= hubStallMs()) {
        hubStalled = true
        if (json) {
          out(
            JSON.stringify({
              type: 'hub',
              state: 'stalled',
              settled,
              head: m.seq,
              hint: 'keep working: lands still reach teammates and settle when the hub is back'
            })
          )
        } else {
          warn(
            `!! watch: hub not settling: lands after #${settled} stay provisional (hub down or ` +
              'behind). They still reach teammates and settle when it is back'
          )
        }
      }
    }
    let startHead = Infinity
    let have = null
    let notedOld = false
    let timedOut = false
    let queue = Promise.resolve()
    let timer = null

    const stop = new Promise((resolve) => {
      process.once('SIGINT', resolve)
      process.once('SIGTERM', resolve)
      if (cmd.flags.timeout) {
        timer = setTimeout(
          () => {
            timedOut = true
            resolve()
          },
          Number(cmd.flags.timeout) * 1000
        )
      }
      // --count counts changesets; review events count only for --for-me, which is about them
      const emitLine = async (fn, n) => {
        if (seen >= limit) return
        if (!forMe) return fn()
        seen++
        await fn()
        if (n) await Context.writeNumber(root, 'forme.seen', n).catch(() => {})
        if (seen >= limit) resolve()
      }
      watcher.on('event', (ev) => {
        queue = queue.then(async () => {
          if (seen >= limit) return
          if (!waiting) await Context.writeNumber(root, 'watch.events', ev.n).catch(() => {})
          // a path- or author-filtered watch is about those changesets only
          if (!forMe && (cmd.flags.path || cmd.flags.author)) return

          if (ev.type === 'settled') {
            const from = lastSettled
            lastSettled = Math.max(lastSettled, ev.seq)
            // a wait is for changesets; settlement lines would only be noise there
            if (!forMe) {
              if (waiting) return
              // never announce settlement of a changeset the feed hasn't shown yet
              if (ev.seq > printedThrough) pendingSettled = Math.max(pendingSettled, ev.seq)
              else await printSettled(repo, null, ev.seq, json)
              return
            }
            // your own lands that just settled (and maybe became final)
            for (let seq = from + 1; seq <= ev.seq; seq++) {
              const cs = await repo.changeset(seq)
              if (!cs || !b4a.equals(cs.writer, me) || announced.has(seq)) continue
              const st = await repo.landStatus(seq)
              if (st && st.final) announced.add(seq)
              await emitLine(() => printSettled(repo, seq, null, json), ev.n)
            }
            return
          }

          if (forMe && !(await involves(repo, ev, me))) return
          await emitLine(() => printEvent(repo, ev, json), ev.n)

          // an approval can be what makes your settled Show land final
          if (forMe && ev.type === 'review' && ev.seq) {
            const cs = await repo.changeset(ev.seq)
            const st = cs && b4a.equals(cs.writer, me) && (await repo.landStatus(ev.seq))
            if (st && st.final && !announced.has(ev.seq)) {
              announced.add(ev.seq)
              await emitLine(() => printSettled(repo, ev.seq, null, json), ev.n)
            }
          }
        })
      })
      // quiet paths (/.hsattributes, e.g. a swarm's /swarm/) stay out of the feed unless asked
      // for by --path or --all; re-read when a changeset touches /.hsattributes
      const showQuiet = !!cmd.flags.all || (cmd.flags.path || []).length > 0
      let attrs = null
      watcher.on('changeset', (cs) => {
        queue = queue.then(async () => {
          if (seen >= limit || forMe) return
          if (attrs === null) attrs = showQuiet ? [] : await quietRules(repo)
          if (!showQuiet && (cs.files || []).includes('/.hsattributes')) {
            attrs = await quietRules(repo)
          }
          if (!showQuiet && merge.quietChangeset(attrs, cs)) {
            if (!waiting) await Context.writeNumber(root, 'watch.last', cs.seq).catch(() => {})
            printedThrough = Math.max(printedThrough, cs.seq)
            return
          }
          seen++
          // a wait answered by something that landed before it started: say so, it's easy to
          // read as "it just landed" or as the wait not working
          if (waiting && cs.seq <= startHead && !notedOld) {
            notedOld = true
            // --sync takes it in when the wait ends: no "run hs sync" (q0-v031-1)
            warn(
              'watch: already on main before this wait (landed after your last sync)' +
                (cmd.flags.sync
                  ? '; --sync brings it into your files'
                  : '; `hs sync` brings it in, `--new` waits only for new lands')
            )
          }
          await printWatchChangeset(repo, cs, json)
          if (cmd.flags.patch) {
            const text = await renderShow(repo, cs.seq, { timeout: FETCH_TIMEOUT }).catch(
              (err) => `(diff unavailable: ${err.message})\n`
            )
            out(text)
          }
          if (!waiting) await Context.writeNumber(root, 'watch.last', cs.seq).catch(() => {})
          printedThrough = Math.max(printedThrough, cs.seq)
          if (pendingSettled) {
            await printSettled(repo, null, Math.min(pendingSettled, printedThrough), json)
            if (pendingSettled <= printedThrough) pendingSettled = 0
          }
          if (seen >= limit) resolve()
        })
      })
      watcher.on('reorg', (ev) => {
        queue = queue.then(() => printReorg(repo, ev, json))
      })
      watcher.on('error', (err) => warn('watch: ' + err.message))
      // a feed says when it can't reach anyone, so silence never looks like "nothing landed"
      net.on('offline', () => {
        queue = queue.then(() => {
          if (json) out(JSON.stringify({ type: 'offline', at: new Date().toISOString() }))
          else warn('!! watch: no peers reachable (hub down or network lost); reconnecting...')
        })
      })
      // the hub (indexer) being down doesn't stop teammates reaching each other, so the feed
      // stays online; what shows it is lands staying provisional. Say so after a while.
      if (!waiting) {
        hubTimer = setInterval(() => {
          queue = queue.then(() => checkHub()).catch(() => {})
          // keep this writer's claims live, and ack for it where every writer settles (an
          // older repo: docs/history/finality-site-split.md). The feed has its own observer store and key, so it
          // can't sign as the writer: a short `hs keepalive` in the worktree does it
          if (Date.now() - lastKeepalive >= KEEPALIVE_MS) {
            lastKeepalive = Date.now()
            queue = queue.then(() => keepalive(root, repo, me)).catch(() => {})
          }
        }, HUB_CHECK_MS)
      }
      net.on('online', () => {
        queue = queue.then(() => {
          if (json) out(JSON.stringify({ type: 'online', at: new Date().toISOString() }))
          else warn('watch: peers reachable again')
        })
      })
    })

    try {
      if (!(await net.waitForPeers({ timeout: waiting ? 30_000 : 10_000 }))) {
        if (waiting) warn('watch: no peers yet, waiting...')
        else net.markOffline()
      }
      await net.settle({ timeout: 10_000 })
      // where settlement stood at the watch's starting point, so only newly settled lands show
      // (computed after settling, before any events are delivered)
      const startEvent = eventsSince === null ? await repo.eventCount() : eventsSince
      if (startEvent > 0) {
        for (const ev of await repo.events({ since: 0, limit: startEvent })) {
          if (ev.type === 'settled') lastSettled = Math.max(lastSettled, ev.seq)
        }
      }
      // main as the wait starts: a counted changeset at or below this was already there
      startHead = (await repo.meta()).seq
      // TO-FIVE #21: the newest teammate change to the path you already have, named if the
      // wait times out (returning early on it misfired in q2-hs-7: it can't tell an old
      // version from the one you're waiting for)
      have = await alreadyHere(repo, cmd, waiting, since, me)
      await watcher.start()
      if (!json) {
        const what =
          (cmd.flags.path ? ' for ' + cmd.flags.path.join(' ') : '') +
          (cmd.flags.author ? ' by ' + cmd.flags.author.join(' ') : '')
        warn(`watching main after #${watcher.last}${sinceWhy}${what}`)
      }
      await stop
      await queue
      if (timedOut) {
        const what = forMe ? 'event(s) for you' : 'matching changeset(s)'
        warn(`watch: timed out after ${cmd.flags.timeout}s with ${seen} ${what}`)
        if (have && !seen) warn(`  (already in your files: ${have}, from before your last sync)`)
        process.exitCode = 2
      }
    } finally {
      if (timer) clearTimeout(timer)
      if (hubTimer) clearInterval(hubTimer)
      if (!waiting) {
        await Context.writeNumber(root, 'watch.last', watcher.last).catch(() => {})
        await Context.writeNumber(root, 'watch.events', watcher.lastEvent).catch(() => {})
      }
      await watcher.close()
      await net.close()
      await repo.close()
      await store.close()
      if (temp) await fs.rm(dir, { recursive: true, force: true })
      if (ownsPid) await fs.rm(Context.file(root, 'watch.pid'), { force: true })
    }
    // --sync (TO-FIVE #11): waiting for a teammate and taking their work in, one command
    if (cmd.flags.sync && waiting && !process.exitCode) {
      await withRepo(syncMain)({ flags: {}, command: { name: 'sync' } })
    }
  }
)

const doctor = command(
  'doctor',
  summary(
    'Check peers and whether a holder serves main (fetches your sparse set as a side effect)'
  ),
  withRepoAsIs(async (ctx) => {
    const ws = await ctx.workspace()
    const net = await online(ctx)
    try {
      const connected = await net.waitForPeers({ timeout: FETCH_TIMEOUT })
      out(`peers        ${net.connections}${connected ? '' : ' (none found)'}`)
      if (connected) await net.settle()
      await versionReport(ctx, net)
      const meta = await ctx.repo.meta()
      out(`main         #${meta.seq} ${short(meta.hash)}`)
      out(
        `settled      through #${meta.settled || 0}${(meta.settled || 0) < meta.seq ? ` (${meta.seq - (meta.settled || 0)} provisional)` : ''}`
      )
      const settlers = await ctx.repo.settlers()
      const indexers = await ctx.repo.indexers()
      // a hub with autobee weight 1 (granted by a light owner: a solo repo that added a hub
      // later) doesn't outweigh the agents, so only every writer's ack pins the order
      // (docs/history/finality-site-split.md)
      if (indexers.length && !settlers.every((k) => indexers.some((x) => b4a.equals(x, k)))) {
        out(
          "settles on   every writer: this repo's hub does not outweigh the agents (a light owner " +
            'added it), so one offline writer holds up final (running feeds ack). The ' +
            'owner can step out of that: `hs remove-writer <owner>` while the hub remains. A new ' +
            'repo (hs init --hub) settles on its hub alone'
        )
      }
      for (const k of settlers) {
        const seenSeq = await ctx.repo.seenBy(k)
        const lag =
          seenSeq < meta.seq ? `  !! behind: lands won't settle until it acks (is it online?)` : ''
        out(`indexer      ${await ctx.repo.nameOf(k)} has seen #${seenSeq}${lag}`)
        if (lag) out('             ' + (await replaceHint(ctx, await ctx.repo.nameOf(k))))
      }
      out(`writer       ${ctx.repo.writable ? 'yes' : 'no (ask for hs add-writer)'}`)
      out(`blind peers  ${(ctx.config.blindPeers || []).length || 'none configured'}`)

      const views = await ctx.repo.main.view.cores({ local: false })
      let held = 0
      for (const key of views) {
        const core = ctx.repo.store.get({ key, encryption: ctx.repo.getEncryption() })
        await core.ready()
        if (core.length > 0 && core.peers.some((p) => p.remoteContiguousLength >= core.length)) {
          held++
        }
        await core.close()
      }
      out(
        `main tree    ${views.length ? `${held}/${views.length} remote view cores fully held by a connected peer` : 'all local'}`
      )

      if (connected) {
        const res = await ws.prefetch({ sparse: ctx.config.sparse, timeout: FETCH_TIMEOUT })
        if (res.missing.length) {
          out(`content      ${res.missing.length} file(s) unobtainable`)
          reportMissing(res.missing)
        } else {
          out('content      everything in your sparse set is obtainable')
          out('verdict      ok: a holder is online')
        }
      } else {
        out('verdict      offline: no peers. ' + HOLDER_HINT)
        process.exitCode = 2
      }
      await flipBanner(ws)
      await renumberNote(ctx, ws)
    } finally {
      await net.close()
    }
  })
)

const importCmd = command(
  'import-git',
  summary("Replay a git branch's first-parent history onto main (--tip: only its files)"),
  arg('[gitdir]', 'path to a git repository (default: this folder)'),
  flag('--branch|-b <ref>', 'branch or ref to import (default HEAD)'),
  flag('--limit|-n <n>', 'only the first n commits'),
  flag('--tip', "only the branch's files as they are now, as one changeset (no history)"),
  flag('--offline', "don't push the imported changesets to the hub"),
  withRepo(async (ctx, cmd) => {
    if (!ctx.repo.writable) throw new Error('not a writer')
    const started = Date.now()
    const stats = await importGit(ctx.repo, path.resolve(cmd.args.gitdir || ctx.root), {
      branch: cmd.flags.branch || 'HEAD',
      limit: cmd.flags.limit ? Number(cmd.flags.limit) : Infinity,
      tip: !!cmd.flags.tip,
      onprogress(s) {
        if (s.commits % 100 === 0) out(`  ${s.commits} commits, ${s.paths} paths`)
      }
    })
    await ackIfSettler(ctx.repo)
    const secs = (Date.now() - started) / 1000
    out(
      `imported ${stats.commits} commits as ${stats.changesets} changesets, ${stats.paths} path changes, ${(stats.bytes / 1e6).toFixed(1)} MB in ${secs.toFixed(1)}s`
    )
    if (stats.skipped) out(`skipped ${stats.skipped} symlinks/submodules`)
    // teammates clone from the hub: until it has the import, they'd clone an empty repo
    if (!stats.changesets) return
    if (cmd.flags.offline || (await isSettler(ctx.repo))) {
      out('`hs sync` brings the files into this worktree')
      return
    }
    await pushAll(ctx)
    out('`hs sync` brings the files into this worktree')
  })
)

const exportGitCmd = command(
  'export-git',
  summary('Write the changesets landed since a git import as commits on a new git branch'),
  arg('<branch>', 'the git branch to create'),
  flag('--git-dir <dir>', 'the git repository to write to (default: this folder)'),
  flag('--since <n>', 'export the changesets after #n (default: the last `hs import-git`)'),
  flag('--onto <ref>', 'the parent of the first commit (default: the commit that was imported)'),
  flag('--force', 'replace the branch if it exists'),
  flag('--offline', 'export what this machine has, without bringing main up to date first'),
  withRepo(async (ctx, cmd) => {
    const exportGit = require('./export-git')
    const since = cmd.flags.since ? Number(String(cmd.flags.since).replace(/^#/, '')) : null
    if (since !== null && (!Number.isInteger(since) || since < 0)) {
      throw new Error('--since takes a changeset number')
    }
    const gitDir = path.resolve(cmd.flags.gitDir || ctx.root)
    const opts = {
      branch: cmd.args.branch,
      since,
      onto: cmd.flags.onto || null,
      force: !!cmd.flags.force
    }
    let s = null
    if (cmd.flags.offline) {
      s = await exportGit(ctx.repo, gitDir, { ...opts, io: { wait: false } }).catch((err) => {
        if (contentError(err)) throw new Error('content is not on this machine: drop --offline')
        throw err
      })
    } else {
      // main as the hub has it (what teammates landed since this worktree last synced), and
      // their content, which this machine may never have fetched
      const net = await online(ctx)
      try {
        await pullMain(net)
        // the hub may not have acked the newest lands yet: give it what a land gives it
        const head = (await ctx.repo.meta()).seq
        if (head > 0) await waitLand(ctx, head, SETTLE_WAIT_S, (st) => st.settled)
        s = await exportGit(ctx.repo, gitDir, { ...opts, io: { timeout: FETCH_TIMEOUT } })
      } catch (err) {
        if (contentError(err)) throw new Error('content is not available: ' + HOLDER_HINT)
        throw err
      } finally {
        await net.close()
      }
    }
    if (!s.commits) out(`nothing to export: no settled changesets after #${s.base}`)
    else {
      out(
        `wrote #${s.from}..#${s.to} as ${s.commits} commit(s) on ${s.branch}, on top of ${s.onto.slice(0, 7)}`
      )
      out(
        `git log ${s.onto.slice(0, 7)}..${s.branch}   # review; then push it or merge it as usual`
      )
    }
    if (s.provisional) {
      warn(`!! ${s.provisional} changeset(s) after #${s.to} are not settled yet and were left out`)
    }
  })
)

// --- git+pear (gip): main as a git branch others can `git clone git+pear://…` (lib/gip.js) -----

// the gip repo's name: --name, the one used before, or the worktree's folder name
function gipName(ctx, name) {
  return name || (ctx.config.gip && ctx.config.gip.name) || path.basename(ctx.root)
}

// a git+pear repo is readable by anyone with its link: an encrypted repo is published only
// when asked for in so many words
function gipGuard(ctx, allowPublic) {
  if (ctx.config.encryptionKey && !allowPublic) {
    throw new Error(
      'this repo is encrypted, and a git+pear repo is readable by anyone with its link: ' +
        'pass --public to publish main in the clear anyway'
    )
  }
}

// a peer that settles (a solo repo's owner, the hub) acks what it has, so the lands it made
// itself (imports) are final and can be published
async function ackIfSettler(repo) {
  if (repo.writable && (await isSettler(repo))) {
    await repo.ack()
    await repo.update()
  }
}

async function gipPublishOnce(ctx, remote) {
  const g = require('./gip')
  await ackIfSettler(ctx.repo)
  const res = await g.publish(ctx.repo, remote)
  const meta = await ctx.repo.meta()
  return { ...res, unsettled: meta.seq - res.to }
}

const gipPublish = command(
  'publish',
  summary('Publish main as a git+pear repo git users can clone'),
  flag('--name <name>', "the git+pear repo's name (default: this folder's name; remembered)"),
  flag('--public', 'publish an encrypted repo in the clear anyway'),
  withRepo(async (ctx, cmd) => {
    gipGuard(ctx, cmd.flags.public)
    const g = require('./gip')
    const name = gipName(ctx, cmd.flags.name)
    const remote = g.open(ctx.repo.store, name)
    try {
      const res = await gipPublishOnce(ctx, remote)
      if (!ctx.config.gip || ctx.config.gip.name !== name) {
        ctx.config.gip = { name }
        await ctx.save()
      }
      out(
        res.commits
          ? `published #${res.from + 1}..#${res.to} as ${res.commits} commit(s)`
          : `up to date at #${res.to}`
      )
      if (res.unsettled) out(`${res.unsettled} changeset(s) not settled yet: published once final`)
      out(g.link(remote))
      out('serve it with `hs seed --gip`; with gip installed, `git clone <link>` gets it')
    } finally {
      await remote.close()
    }
  })
)

const gipImport = command(
  'import',
  summary('Land commits git users pushed to their own git+pear repo'),
  arg('<link>', 'git+pear://<key>/<name> of the gip repo holding the commits'),
  flag('--branch|-b <name>', 'branch to import from (default main)'),
  withRepo(async (ctx, cmd) => {
    if (!ctx.repo.writable) throw new Error('not a writer')
    const g = require('./gip')
    const net = await online(ctx)
    const source = g.openLink(ctx.repo.store, cmd.args.link)
    let topic = null
    try {
      await source.ready()
      // finish the lookup (and the dials it starts) before asking for the length: a peer
      // already connected, like a hub that once replicated a copy, may hold an older one
      topic = net.swarm.join(source.discoveryKey, { server: false, client: true })
      const found = topic.flushed().then(() => net.swarm.flush())
      await withDeadline(found, FETCH_TIMEOUT).catch(noop)
      const reached = source.availablePeers > 0
      if (reached) {
        await withDeadline(source.core.update({ wait: true }), FETCH_TIMEOUT).catch(noop)
      }
      await source.update() // the db view follows the core asynchronously
      if (source.core.length === 0) {
        throw new Error(`no peer has ${cmd.args.link} (is \`gip seed\` running where it lives?)`)
      }
      if (!reached) warn(`no peer has ${cmd.args.link} right now: using the copy this machine has`)

      const res = await g.importFrom(ctx.repo, source, {
        branch: cmd.flags.branch || g.BRANCH,
        onprogress: (r) => {
          const last = r.imported[r.imported.length - 1]
          if (last) out(`landed ${last.oid.slice(0, 10)} as #${last.seq}`)
        }
      })
      if (res.skipped) out(`skipped ${res.skipped} symlink/submodule change(s)`)
      if (res.conflicts.length) {
        out(`stopped at ${res.stopped.slice(0, 10)}: it conflicts with main in`)
        for (const p of res.conflicts) out('  ' + p)
        out('rebase it onto the latest published main (git pull) and push again')
        process.exitCode = 1
      } else if (res.imported.length === 0) {
        out(`nothing new on ${cmd.flags.branch || g.BRANCH} since #${res.fork}`)
      }
      if (res.imported.length) {
        await ackIfSettler(ctx.repo)
        out((await net.uploaded()) ? 'pushed' : '!! push timed out, run `hs push`')
        out('`hs sync` brings them into this worktree')
      }
    } finally {
      if (topic) await topic.destroy().catch(noop)
      await source.close()
      await net.close()
    }
  })
)

const gipCmd = command(
  'gip',
  summary('Publish main to git+pear, and land commits made with git (gip)'),
  gipPublish,
  gipImport
)

// hs seed --gip: publish once now and again whenever more of main settles, and announce the
// gip repo so git+pear clients find it here. Returns a stop function
async function startGipPublisher(ctx, net) {
  const g = require('./gip')
  const remote = g.open(ctx.repo.store, gipName(ctx, null))
  const publisher = new g.Publisher(ctx.repo, remote, {
    swarm: net.swarm,
    net,
    before: () => ackIfSettler(ctx.repo),
    log: out,
    warn
  })
  await publisher.start()
  out(`git+pear: ${publisher.link}`)
  return () => publisher.close()
}

function noop() {}

function withDeadline(promise, ms) {
  let timer = null
  return Promise.race([
    promise,
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timed out')), ms)
    })
  ]).finally(() => clearTimeout(timer))
}

const blindPeer = command(
  'blind-peer',
  summary('Add a blind peer to keep this repo available (encrypted at rest on the peer)'),
  arg('<key>', 'blind peer public key'),
  flag('--remove', 'remove instead of add'),
  withRepoAsIs(async (ctx, cmd) => {
    const set = new Set(ctx.config.blindPeers || [])
    if (cmd.flags.remove) set.delete(cmd.args.key)
    else set.add(cmd.args.key)
    ctx.config.blindPeers = [...set]
    await ctx.save()
    out('blind peers:', ctx.config.blindPeers.join(' ') || '(none)')
  })
)

const info = command(
  'info',
  summary('Show repo key, writer key and main head'),
  flag('--json', 'one JSON object'),
  withRepoRead(async (ctx, cmd) => {
    const meta = await ctx.repo.meta()
    if (cmd.flags.json) {
      const handle = ctx.repo.writable ? await ctx.repo.nameOf(ctx.repo.writerKey) : null
      return json({
        repo: ctx.config.key,
        encrypted: !!ctx.config.encryptionKey,
        invite: ctx.invite,
        writer: z32.encode(ctx.repo.writerKey),
        writable: !!ctx.repo.writable,
        handle,
        main: { seq: meta.seq, hash: meta.hash ? z32.encode(meta.hash) : null },
        abi: meta.abi || null,
        maxAbi: abi.MAX,
        workspace: ctx.config.workspace,
        sparse: ctx.config.sparse
      })
    }
    out('repo     ', ctx.config.key, ctx.config.encryptionKey ? '(encrypted)' : '')
    out('invite   ', ctx.invite)
    out(
      'writer   ',
      z32.encode(ctx.repo.writerKey),
      ctx.repo.writable ? '(writable)' : '(read-only)'
    )
    out('main     ', `#${meta.seq} ${short(meta.hash)}`)
    out(
      'abi      ',
      `${meta.abi || '-'} (this hs supports up to ${abi.MAX}${(meta.abi || 1) < abi.MAX ? '; `hs upgrade-repo` moves it on' : ''})`
    )
    out('workspace', ctx.config.workspace)
    out('sparse   ', ctx.config.sparse.join(' '))
  })
)

// handle or z32 key -> writer key
async function writerKeyArg(repo, arg) {
  const byHandle = await repo.keyOf(arg)
  if (byHandle) return byHandle
  try {
    return z32.decode(arg)
  } catch {
    throw new Error(`no writer named ${arg}`)
  }
}

const removeWriter = command(
  'remove-writer',
  summary('Take a writer out: a hub that is gone for good, a lost key (settlement stops waiting)'),
  arg('<writer>', 'handle or writer key'),
  flag('--offline', "don't wait for a peer to receive it"),
  withRepo(async (ctx, cmd) => {
    const key = await writerKeyArg(ctx.repo, cmd.args.writer)
    const name = await ctx.repo.nameOf(key)
    warn(
      `removing ${name}: its future ops are ignored. Only remove a writer that is gone for ` +
        'good; if it was a hub, add its replacement first (hs add-writer <key> --indexer)'
    )
    const { outcome } = await ctx.repo.removeWriter(key)
    out(
      `remove-writer ${name}: ${outcome.status}${outcome.reason ? ' (' + outcome.reason + ')' : ''}`
    )
    if (outcome.status !== 'accepted') {
      process.exitCode = 1
      return
    }
    if (cmd.flags.offline) return
    const net = await online(ctx)
    try {
      const ok = (await net.waitForPeers({ timeout: 5000 })) && (await net.uploaded())
      if (ok) out('pushed: a peer has it')
      else out('no peers online yet: it is shared when you next go online (hs push)')
    } finally {
      await net.close()
    }
  })
)

const upgradeRepo = command(
  'upgrade-repo',
  summary('Move the repo to its next ABI (owner only): turns on rules this hs ships'),
  description(
    "Every peer judges ops by the repo's ABI, not by its own hs version, so a newer hs changes " +
      'nothing until an owner moves the repo on. Peers whose hs is older than the new ABI stop ' +
      'applying main (their writes are refused) until they update. One ABI at a time.'
  ),
  flag('--offline', "don't wait for a peer to receive it"),
  withRepo(async (ctx, cmd) => {
    const g = await ctx.repo.genesis()
    const cur = g.abi || 1
    if (cur >= abi.MAX) {
      return out(`the repo is at ABI ${cur}, the newest this hs supports: nothing to do`)
    }
    const to = cur + 1
    warn(
      `moving the repo from ABI ${cur} to ${to}: teammates on an hs that only supports ${cur} ` +
        'stop applying main until they update'
    )
    const { outcome } = await ctx.repo.upgrade(to)
    out(`upgrade-repo: ${outcome.status}${outcome.reason ? ' (' + outcome.reason + ')' : ''}`)
    if (outcome.status !== 'accepted') {
      process.exitCode = 1
      return
    }
    out(`the repo is at ABI ${to}`)
    if (cmd.flags.offline) return
    const net = await online(ctx)
    try {
      const ok = (await net.waitForPeers({ timeout: 5000 })) && (await net.uploaded())
      out(
        ok
          ? 'pushed: a peer has it'
          : 'no peers online yet: it travels when you next go online (hs push)'
      )
    } finally {
      await net.close()
    }
  })
)

const addWriter = command(
  'add-writer',
  summary('Allow another peer to land changes'),
  arg('<key>', 'writer key (from `hs info` on the other peer)'),
  flag('--as <handle>', "the writer's handle, how teammates name them as reviewers and owners"),
  flag('--indexer', 'make the writer an indexer (lands settle only once every indexer acks)'),
  flag('--human', 'a person, not an agent: counts for @humans in /.hsreview (team owner only)'),
  flag('--offline', "don't wait for a peer to receive it"),
  withRepo(async (ctx, cmd) => {
    const key = z32.decode(cmd.args.key)
    if (!cmd.flags.as) warn('no --as <handle>: teammates cannot name this writer as a reviewer')
    const { outcome } = await ctx.repo.addWriter(key, {
      indexer: !!cmd.flags.indexer,
      handle: cmd.flags.as || null,
      human: !!cmd.flags.human
    })
    out(`add-writer: ${outcome.status}${outcome.reason ? ' (' + outcome.reason + ')' : ''}`)
    if (outcome.status !== 'accepted' || cmd.flags.offline) return
    const net = await online(ctx)
    try {
      const ok = (await net.waitForPeers({ timeout: 5000 })) && (await net.uploaded())
      if (ok) out('pushed: a peer has it; the new writer can land once they pull')
      else out('no peers online yet: it reaches the new writer when you next go online (hs push)')
    } finally {
      await net.close()
    }
  })
)

// --- access: who can write, and what reading takes -------------------------------------

// a writer's role, for `hs access`: the owner, a hub (an indexer: settles lands), a person
// (--human) or an agent
function roleOf(w) {
  if (w.owner) return 'owner'
  if (w.indexer) return 'hub'
  if (w.human) return 'human'
  return 'agent'
}

const access = command(
  'access',
  summary('Who can write to this repo (and who was removed), and what reading it takes'),
  flag('--json', 'one JSON object'),
  withRepoRead(async (ctx, cmd) => {
    const fresh = await pullWriters(ctx)
    const repo = ctx.repo
    const lands = await lastLands(repo)
    const rows = []
    for (const w of await repo.writers()) {
      // a hub repo's throwaway genesis (docs/history/finality-site-split.md): stepped down, never a person
      if (w.bootstrap && w.removed && !w.handle) continue
      rows.push({
        handle: w.handle,
        key: z32.encode(w.key),
        role: roleOf(w),
        status: w.removed ? 'removed' : 'active',
        // how far main was when this writer last wrote (a land, a review, an ack): a hint of
        // who's active, not how far they've pulled (reading writes nothing)
        lastWrite: await repo.seenBy(w.key),
        lastLand: lands.get(b4a.toString(w.key, 'hex')) || null,
        you: b4a.equals(w.key, repo.writerKey)
      })
    }
    const encrypted = !!ctx.config.encryptionKey
    const gipLink = ctx.config.gip ? await gipLinkOf(ctx).catch(() => null) : null
    const blindPeers = (ctx.config.blindPeers || []).length
    if (cmd.flags.json) {
      return out(JSON.stringify({ writers: rows, read: { encrypted, gip: gipLink, blindPeers } }))
    }
    const width = Math.max(6, ...rows.map((r) => (r.handle || '').length))
    out(`${'handle'.padEnd(width)}  key       role    status   last active`)
    for (const r of rows) {
      const name = (r.handle || '(none)').padEnd(width)
      // a writer's last land; a hub lands nothing, it acks
      const seen = r.lastLand
        ? `landed #${r.lastLand.seq}${r.lastLand.time ? ', ' + since(r.lastLand.time) : ''}`
        : r.role === 'hub' && r.lastWrite
          ? `acked #${r.lastWrite}`
          : '-'
      const status = r.status.padEnd(7)
      out(
        `${name}  ${r.key.slice(0, 8)}  ${r.role.padEnd(6)}  ${status}  ${seen.padEnd(20)}${r.you ? '  (you)' : ''}`.trimEnd()
      )
    }
    out('')
    out(
      encrypted
        ? 'read: anyone with the invite (encrypted: the invite carries its key; blind peers hold it unreadable)'
        : 'read: anyone with the invite (not encrypted)'
    )
    if (gipLink) out(`git+pear: ${gipLink} (anyone with the link can read main)`)
    if (blindPeers) out(`blind peers: ${blindPeers} hold an encrypted copy`)
    if (!fresh) out("(offline: as of this machine's copy of main)")
    out('`hs revoke <handle>` takes a writer out')
  })
)

// each writer's latest changeset on main ({ seq, time } by hex writer key), from the newest
// back: at most LAST_LANDS_SCAN changesets, so a huge history stays quick
const LAST_LANDS_SCAN = 5000
async function lastLands(repo) {
  const out = new Map()
  for await (const cs of repo.log({ limit: LAST_LANDS_SCAN })) {
    const k = b4a.toString(cs.writer, 'hex')
    if (!out.has(k)) out.set(k, { seq: cs.seq, time: cs.time || 0 })
  }
  return out
}

// "3m ago", "5h ago", "2d ago"
function since(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 90) return `${s}s ago`
  if (s < 90 * 60) return `${Math.round(s / 60)}m ago`
  if (s < 36 * 3600) return `${Math.round(s / 3600)}h ago`
  return `${Math.round(s / 86400)}d ago`
}

// who the writers are changes on the hub (admissions), not here: ask the peers first. False
// when nobody was reachable (or another command holds the worktree): local data only
async function pullWriters(ctx) {
  if (ctx.readOnly) return false
  if (!ctx.net) ctx.net = await online(ctx)
  return pullMain(ctx.net, { quiet: true })
}

// this worktree's git+pear link (`hs gip publish` remembered its name), if its store has it
async function gipLinkOf(ctx) {
  const g = require('./gip')
  const remote = g.open(ctx.repo.store, gipName(ctx, null))
  try {
    await remote.ready()
    return g.link(remote)
  } finally {
    await remote.close()
  }
}

const revoke = command(
  'revoke',
  summary("Take a writer's write access away: their later changes are ignored by everyone"),
  arg('<writer>', 'handle or writer key (`hs access` lists them)'),
  flag('--force', 'also revoke an owner'),
  flag('--offline', "don't wait for a peer to receive it"),
  withRepo(async (ctx, cmd) => {
    if (!ctx.repo.writable) throw new Error('not a writer: ask a teammate who is to revoke')
    if (!cmd.flags.offline) await pullWriters(ctx)
    const key = await writerKeyArg(ctx.repo, cmd.args.writer)
    const name = await ctx.repo.nameOf(key)
    const w = (await ctx.repo.writers()).find((x) => b4a.equals(x.key, key))
    if (!w) throw new Error(`${name} is not a writer of this repo`)
    if (w.removed) {
      out(`${name} was already removed`)
      return
    }
    if (b4a.equals(key, ctx.repo.writerKey)) {
      throw new Error("that's you: another writer revokes you, if it must")
    }
    if (w.indexer) {
      throw new Error(
        `${name} is a hub: replace it instead (docs/hub.md, "Replacing a hub"), then \`hs remove-writer ${name}\``
      )
    }
    if (w.owner && !cmd.flags.force) {
      throw new Error(`${name} is an owner: pass --force to revoke them anyway`)
    }
    const { outcome } = await ctx.repo.removeWriter(key)
    if (outcome.status !== 'accepted') {
      throw new Error(`could not revoke ${name}: ${outcome.reason || outcome.status}`)
    }
    out(`revoked ${name}: from this change on, everyone ignores what they write`)
    if (!cmd.flags.offline) {
      const net = ctx.net
      const ok = (await net.waitForPeers({ timeout: 5000 })) && (await net.uploaded())
      if (ok) out('pushed: a peer has it')
      else {
        warn('!! no peer has it yet: it takes effect for the team once you are online (hs push)')
        process.exitCode = 2
      }
    }
    out('what revoking does not do:')
    out('  - they keep the history they already have, and anyone with the invite can still read')
    out('  - a hub admit folder they can still write to lets them back in with a new key: close it')
    out('  - `hs add-writer` lets this key back in, if you change your mind')
  })
)

// --- claims (docs/TASKS.md) ------------------------------------------------------------

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  return s < 90 ? `${s}s ago` : `${Math.round(s / 60)}m ago`
}

// go online, catch up, load what main recorded, and wait for the signal channel (whose
// snapshot brings the live board)
// hs watch --task: block until the task has a lead (--until lead) or is closed (--until done).
// Starts travel as signals in milliseconds; done comes with the land that closed it
async function watchTask(ctx, cmd) {
  const until = cmd.flags.until || 'lead'
  if (!['lead', 'done'].includes(until)) throw new Error('--until is lead or done')
  const deadline = cmd.flags.timeout ? Date.now() + Number(cmd.flags.timeout) * 1000 : Infinity
  const net = await claimBoard(ctx)
  try {
    const ref = cmd.flags.task
    let said = false
    while (Date.now() < deadline) {
      await withTimeout(net.board.load(ctx.repo), 3000).catch(() => {})
      const it = resolveItem(net.board, ref)
      const short = it ? claims.shortId(it.id) : ref
      if (!said) {
        warn(`watching ${short} until ${until === 'done' ? 'it is closed' : 'someone leads it'}`)
        said = true
      }
      if (it && (it.done || it.dropped)) {
        const closer = it.done > 0 ? it.done : null
        out(
          `${short} ${it.dropped ? 'dropped' : 'done' + (closer ? ' in #' + closer : '')}` +
            (it.dropped ? '' : cmd.flags.sync ? '' : ': `hs sync` brings it into your files') +
            (closer && !it.dropped ? ` (\`hs show ${closer}\` for the diff)` : '')
        )
        return
      }
      const l = it && net.board.lead(it.id)
      if (until === 'lead' && l) {
        const who = b4a.equals(l.lead.writer, ctx.repo.writerKey)
          ? 'you lead it'
          : `${await ctx.repo.nameOf(l.lead.writer)} leads it (started ${ago(l.lead.time)})`
        out(`${short} taken: ${who}`)
        return
      }
      await sleep(500)
    }
    warn(`!! watch: timed out waiting for ${ref} (${until})`)
    process.exitCode = 2
  } finally {
    await closeBoard(net)
  }
}

const NEW_TASK_GRACE = 15_000

// hs watch --new-task: block until there is an open task nobody leads, then print it
async function watchNewTask(ctx, cmd) {
  const deadline = cmd.flags.timeout ? Date.now() + Number(cmd.flags.timeout) * 1000 : Infinity
  const net = await claimBoard(ctx)
  try {
    let said = false
    while (Date.now() < deadline) {
      await withTimeout(net.board.load(ctx.repo), 3000).catch(() => {})
      const free = [...net.board.items.values()]
        .filter((it) => !(it.done || it.dropped) && !net.board.lead(it.id))
        .sort((a, b) => (a.time || 0) - (b.time || 0))
      if (free.length) {
        for (const it of free) {
          if (cmd.flags.json) {
            json(await taskJson(ctx, net.board, it))
            continue
          }
          const short = claims.shortId(it.id)
          const by = it.author ? await ctx.repo.nameOf(it.author) : '?'
          out(`${short} "${oneLine(it.title || '')}" (filed by ${by}, nobody leads it)`)
          if ((it.paths || []).length) out(`  paths: ${it.paths.join(' ')}`)
          if (it.note) out(`  spec: ${it.note}`)
          out(`  start it: hs task start ${short}`)
        }
        // a task is often filed just before its files land: with --sync, give main a moment to
        // move past your synced base so the sync that follows brings them (q0b-to5-4)
        if (cmd.flags.sync) {
          const base = await Context.readNumber(ctx.root, 'base')
          const until = Math.min(deadline, Date.now() + NEW_TASK_GRACE)
          while (Date.now() < until) {
            if (base === null || (await ctx.repo.meta()).seq > base) break
            await withTimeout(pullMain(net, { quiet: true, timeout: 2000 }), 4000).catch(() => {})
            if ((await ctx.repo.meta()).seq > base) break
            await sleep(500)
          }
        }
        return
      }
      if (!said) {
        warn('no open task nobody leads yet; waiting for one')
        said = true
      }
      await sleep(500)
    }
    warn('!! watch: timed out waiting for a new task')
    process.exitCode = 2
  } finally {
    await closeBoard(net)
  }
}

async function claimBoard(ctx) {
  const net = await online(ctx)
  if (await net.waitForPeers({ timeout: FETCH_TIMEOUT })) {
    await net.settle()
    await net.signalsReady()
    await sleep(300) // the snapshot is one round trip behind the channel opening
  }
  await net.board.load(ctx.repo)
  return net
}

// a task by a unique id prefix (`T1a2b3c` in any case, or hex), from the board: signals and records, so
// an item announced during an outage can be claimed before its record reaches us
function resolveItem(board, prefix) {
  const p = String(prefix).replace(/^T/i, '').toLowerCase()
  if (!/^[0-9a-f]{2,64}$/.test(p)) return null
  const hits = [...board.items.values()].filter((it) => b4a.toString(it.id, 'hex').startsWith(p))
  return hits.length === 1 ? hits[0] : null
}

function signed(ctx, payload) {
  return claims.sign(
    { ...payload, writer: ctx.repo.writerKey, at: payload.at || Date.now() },
    ctx.repo.main.local.keyPair
  )
}

// announce (signal) and record (op) one item payload
async function announce(ctx, net, payload) {
  const p = signed(ctx, payload)
  net.signal(p)
  await keepOwnSignals(ctx.root, [p])
  const { outcome } = await ctx.repo.itemOp(p)
  if (outcome.status !== 'accepted') {
    warn(`!! recording ${claims.shortId(p.item)}: ${outcome.reason || outcome.status}`)
  }
  return p
}

async function newItem(
  ctx,
  net,
  { title, parent = null, kind = '', paths = [], lead = null, note = '' }
) {
  const time = Date.now()
  const item = claims.itemId({ writer: ctx.repo.writerKey, time, title, parent })
  await announce(ctx, net, {
    item,
    action: claims.NEW,
    time,
    at: time,
    title,
    parent,
    kind,
    paths,
    lead,
    note
  })
  net.board.add({
    item,
    action: claims.NEW,
    writer: ctx.repo.writerKey,
    time,
    title,
    parent,
    kind,
    paths,
    lead,
    note
  })
  return item
}

// a land into paths a task a teammate is on names: a note, never a refusal
async function claimNotes(ctx, net, paths) {
  if (!paths.length) return
  for (const { payload, item, path: p } of net.board.claimsTouching(paths, ctx.repo.writerKey)) {
    const title = item && item.title ? ` "${oneLine(item.title)}"` : ''
    out(
      `note: ${p} is in ${claims.shortId(payload.item)}${title}, which ${await ctx.repo.nameOf(payload.writer)} is on ` +
        `(active ${ago(payload.at || payload.time)})`
    )
  }
}

// This writer's latest claim payload per item, kept on this machine: renewals (heartbeats)
// travel only as signals, so a feed restarted after a long split, or a command run after the
// feed that renewed, would otherwise see a live claim as lapsed (main's record has the claim's
// first renewal time only)
const OWN_SIGNALS = 'claims.json'

async function keepOwnSignals(root, payloads) {
  if (!root || !payloads.length) return
  const file = Context.file(root, OWN_SIGNALS)
  let kept = {}
  try {
    kept = JSON.parse(await fs.readFile(file, 'utf8'))
  } catch {}
  for (const p of payloads) {
    kept[b4a.toString(p.item, 'hex')] = b4a.toString(claims.encode(p), 'hex')
  }
  await fs.writeFile(file, JSON.stringify(kept)).catch(() => {})
}

async function loadOwnSignals(root, board) {
  if (!root) return
  let kept = {}
  try {
    kept = JSON.parse(await fs.readFile(Context.file(root, OWN_SIGNALS), 'utf8'))
  } catch {
    return
  }
  for (const hex of Object.values(kept)) {
    let p
    try {
      p = claims.decode(b4a.from(hex, 'hex'))
    } catch {
      continue
    }
    if (claims.verify(p) && board.remember(p)) board.add(p)
  }
}

// The agent instructions, bundled (lib/agents-doc.js, generated from docs/): an agent with
// only `hs` installed has no repo to read them from
// a person's view, so agents' surfaces (minimal, plain) leave it out
const uiCmd = command(
  'ui',
  summary('Browse your changes, the log and diffs, and land, in a terminal UI (lazygit style)'),
  async () => {
    await require('./ui').run()
  }
)

const agentsCmd = command(
  'agents',
  summary('Instructions for an AI agent using hs: print them (or save them as AGENTS.md)'),
  flag('--full', 'the full playbook instead of the short brief'),
  flag('--write', "save it as AGENTS.md in this worktree's root (never over an existing file)"),
  async (cmd) => {
    const docs = require('./agents-doc')
    // the task-board arm has no claims: its playbook says how to coordinate without them
    const text = surface() === 'plain' ? docs.plain : cmd.flags.full ? docs.full : docs.brief
    if (!cmd.flags.write) return writeRaw(text)
    const root = (await Context.find(process.cwd())) || process.cwd()
    const file = path.join(root, 'AGENTS.md')
    const exists = await fs.access(file).then(
      () => true,
      () => false
    )
    if (exists) {
      warn(`${file} already exists; not overwriting it (\`hs agents\` prints the instructions)`)
      process.exitCode = 2
      return
    }
    await fs.writeFile(file, text)
    out(`wrote ${file}: agent tools read it as instructions; land it to share it with the team`)
  }
)

// how often a feed runs `hs keepalive`: well inside a claim's lease
const KEEPALIVE_MS = Math.min(5 * 60_000, claims.TTL_MS / 4)

// run `hs keepalive` in the worktree when there's something to keep: a claim of ours kept on
// this machine, or acks that settlement waits for (untraced: it's the feed's, not the agent's)
async function keepalive(root, repo, me) {
  const claimsKept = await fs
    .readFile(Context.file(root, OWN_SIGNALS), 'utf8')
    .then((t) => Object.keys(JSON.parse(t)).length > 0)
    .catch(() => false)
  const settler = !!me && (await repo.settlers()).some((k) => b4a.equals(k, me))
  if (!claimsKept && !settler) return
  const env = { ...process.env }
  delete env.HS_TRACE
  await new Promise((resolve) => {
    const [exe, args] = selfCommand(['keepalive'])
    const child = spawn(exe, args, { cwd: root, env, stdio: 'ignore' })
    const timer = setTimeout(() => child.kill(), 60_000)
    child.on('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

const keepaliveCmd = command(
  'keepalive',
  summary(
    'Internal (a running feed calls it): keep your started tasks live, and ack if lands wait for you'
  ),
  withRepo(async (ctx) => {
    const net = await online(ctx)
    try {
      // renew even with nobody to hear it: the renewal is kept on this machine, so the claim is
      // still live when peers meet again (a site split longer than the lease)
      const peers = await net.waitForPeers({ timeout: 5_000 })
      await renewClaims(ctx, net)
      if (!peers) return
      const meta = await ctx.repo.meta()
      const settler = (await ctx.repo.settlers()).some((k) => b4a.equals(k, ctx.repo.writerKey))
      if (settler && meta.seq > (await ctx.repo.seenBy(ctx.repo.writerKey))) {
        await ctx.repo.ack()
        await net.uploaded(undefined, { timeout: 10_000 })
      }
      await sleep(500) // let the heartbeat signals go out
    } finally {
      await net.close()
    }
  })
).hide()

// renew this writer's live claims (land, sync and a feed's keepalive do it, so an active agent
// stays live)
async function renewClaims(ctx, net) {
  if (!ctx.repo.writable || ctx.readOnly) return
  await loadOwnSignals(ctx.root, net.board)
  const now = Date.now()
  const sent = []
  for (const p of net.board.liveClaimsOf(ctx.repo.writerKey, now)) {
    // renew well inside the lease: a quarter of it, at most once a minute
    if (now - (p.at || 0) < Math.min(60_000, (p.ttl || claims.TTL_MS) / 4)) continue
    const beat = signed(ctx, {
      item: p.item,
      action: claims.HEARTBEAT,
      time: p.time,
      at: now,
      ttl: claims.TTL_MS,
      note: p.note,
      with: p.with,
      paths: p.paths
    })
    net.signal(beat)
    sent.push(beat)
  }
  await keepOwnSignals(ctx.root, sent)
}

// items and claims are recorded in our oplog too: wait (briefly) until a holder has it, so a
// teammate who wasn't online for the signal, or a person approving, finds it in main
async function closeBoard(net) {
  try {
    if (!(await net.uploaded(undefined, { timeout: 5000 }))) {
      warn(
        net.connections
          ? '!! not pushed yet: teammates online have the signal; run `hs push` to record it'
          : '!! not pushed: nobody online heard it; `hs push` once you are back online'
      )
    }
  } finally {
    await net.close()
  }
}

function partsOf(board, id) {
  return [...board.items.values()].filter(
    (x) => x.parent && b4a.equals(x.parent, id) && !x.done && !x.dropped
  )
}

// open items whose titles share at least two significant words with this one
function similarItems(board, title) {
  const words = (t) =>
    new Set(
      String(t)
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 3)
    )
  const mine = words(title)
  return [...board.items.values()].filter((it) => {
    if (it.done || it.dropped) return false
    let n = 0
    for (const w of words(it.title || '')) if (mine.has(w)) n++
    return n >= 2
  })
}

async function printLead(ctx, board, id) {
  const it = board.item(id)
  const short = claims.shortId(id)
  const l = board.lead(id)
  if (!l) return out(`${short}: nobody on it`)
  const me = ctx.repo.writerKey
  const name = async (p) => (b4a.equals(p.writer, me) ? 'you' : await ctx.repo.nameOf(p.writer))
  if (b4a.equals(l.lead.writer, me)) {
    out(`you lead ${short}${it && it.title ? ` "${oneLine(it.title)}"` : ''}`)
    if (it && it.lead && !b4a.equals(it.lead, me)) {
      out(
        `  the task names ${await ctx.repo.nameOf(it.lead)} as lead: you lead until they start it`
      )
    }
    // parts teammates hold: reuse them, or tell them you've got that piece (q2s-claims-1: the
    // lead built flight minutes itself while two parts built them too)
    for (const part of partsOf(board, id)) {
      const pl = board.lead(part.id)
      const by = pl ? await name(pl.lead) : 'nobody yet'
      out(`  subtask ${claims.shortId(part.id)} "${oneLine(part.title)}": ${by}`)
    }
    out(
      surface() === 'full'
        ? `  split it for teammates: hs task split ${short} "<piece>" (they see it in their feed)`
        : '  build it and land as usual: the land links itself to it'
    )
  } else if (l.coLeads.some((p) => b4a.equals(p.writer, me))) {
    // shared: agree with the lead who does which piece (it can split subtasks for you)
    out(`you share ${short} with ${await name(l.lead)} (co-lead): agree who does which piece`)
  } else {
    const mine = l.others.find((p) => b4a.equals(p.writer, me))
    const margin = mine
      ? ` (started ${((mine.time - l.lead.time) / 1000).toFixed(1)} s before you)`
      : ''
    out(`${await name(l.lead)} leads ${short}${margin}`)
  }
  for (const p of l.coLeads) {
    if (!b4a.equals(p.writer, me)) out(`  co-lead: ${await name(p)}`)
  }
  const iLead = b4a.equals(l.lead.writer, me)
  for (const p of l.others) {
    if (b4a.equals(p.writer, me)) continue
    // q0-v030-1: "also on it: a2" didn't say a2 had been told it doesn't lead
    if (iLead) {
      const gap = ((p.time - l.lead.time) / 1000).toFixed(1)
      out(
        `  also started it: ${await name(p)}, ${gap} s after you: they're told you lead, so they ` +
          'step away or take a piece'
      )
    } else out(`  also on it: ${await name(p)} (${ago(p.time)})`)
  }
  for (const cl of board.claimsOn(id)) {
    if (cl.state !== 'released' || b4a.equals(cl.payload.writer, me)) continue
    out(`  standing by to review: ${await name(cl.payload)}`)
  }
  if (!b4a.equals(l.lead.writer, me) && !l.coLeads.some((p) => b4a.equals(p.writer, me))) {
    // what to do instead: a subtask the lead split off, sharing, or reviewing; never building
    // the same thing alongside
    const lead = await name(l.lead)
    const open = partsOf(board, id).filter((x) => !board.lead(x.id))
    for (const part of open.slice(0, 5)) {
      out(
        `  open subtask: ${claims.shortId(part.id)} "${oneLine(part.title)}" (hs task start ${claims.shortId(part.id)})`
      )
    }
    out(
      surface() === 'full'
        ? `  don't build it too. ${open.length ? 'Start an open subtask, or ' : ''}ask ${lead} for a piece ` +
            `(${lead} splits it: hs task split ${short} "..."), share it: hs task start ${short} --with ${lead}, ` +
            `or review ${lead}'s land when it comes`
        : `  don't build it too: ask ${lead} for a piece in NOTES.md, or review ${lead}'s land when it comes`
    )
  }
}

// a teammate leads the task: say so and make no claim (nothing to take back later). Exit 2,
// or 0 with --if-free, which asked for exactly this
async function standAside(ctx, net, id, cmd, waited) {
  const board = net.board
  const l = board.lead(id)
  if (!l) return false
  const me = ctx.repo.writerKey
  if (b4a.equals(l.lead.writer, me) || l.coLeads.some((p) => b4a.equals(p.writer, me))) return false
  // short (q0b-to5-1: three suggested options read as noise to someone who just stood aside)
  const short = claims.shortId(id)
  const it = board.item(id)
  const lead = await ctx.repo.nameOf(l.lead.writer)
  out(
    `${lead} leads ${short}${it && it.title ? ` "${oneLine(it.title)}"` : ''}: you're not on it ` +
      `(${waited ? 'they started it while you waited your turn' : 'it already had a lead'}; no claim of yours was made)`
  )
  // stood aside: recorded (a release), so the land that closes the task asks you to review it
  // (q0b runs: every non-lead landed a NOTES.md line to say "I'll review")
  if (cmd.flags.review !== false) {
    const now = Date.now()
    await announce(ctx, net, { item: id, action: claims.RELEASE, time: now, at: now })
    out(
      `  you review it: ${lead}'s land that closes it will ask you. Nothing else to do until then`
    )
    out(`  wait for it: hs watch --task ${short} --until done --sync`)
  } else {
    out(`  nothing to do on it; \`hs task\` lists what's still open`)
  }
  // a normal outcome, not a failure: no claim was made and you know your part (two agents in
  // q0b-to5-2 read exit 2 as an error). Exit 2 stays for a claim that lost a true tie
  process.exitCode = 0
  return true
}

// Tasks (docs/TASKS.md): who builds what. A task is filed with `task new`, and whoever starts it
// first leads it; everyone else sees that at once (a signal) and in main (a record), so two
// teammates don't build the same thing. Nothing here blocks a land.

// a task by its id (T1a2b3c, any case, or a unique prefix)
function taskArg(board, ref) {
  const it = resolveItem(board, ref || '')
  if (!it) throw new Error(`no task ${ref || ''} (hs task lists them)`)
  return it
}

const taskList = command(
  'list',
  summary('The board: open tasks and who is on each'),
  flag('--all', 'include done and dropped tasks'),
  flag('--json', 'one JSON object per task, per line'),
  flag('--mine', "only tasks you're on: lead, co-lead, started after the lead, or gone quiet"),
  withRepoRead((ctx, cmd) => printTasks(ctx, cmd.flags.all, cmd.flags.json, cmd.flags.mine))
)

// one task as JSON (task list --json, watch --new-task --json): a stable shape for scripts
async function taskJson(ctx, board, it, now = Date.now()) {
  const name = (k) => (k ? ctx.repo.nameOf(k) : null)
  const l = it.done || it.dropped ? null : board.lead(it.id, now)
  const standingBy = []
  const stale = []
  if (!it.done && !it.dropped) {
    for (const cl of board.claimsOn(it.id, now)) {
      if (cl.state === 'released') standingBy.push(await name(cl.payload.writer))
      if (cl.state === 'stale') stale.push(await name(cl.payload.writer))
    }
  }
  return {
    role: taskRole(ctx, board, it, now),
    id: claims.shortId(it.id),
    title: it.title || '',
    kind: it.kind || null,
    state: it.dropped ? 'dropped' : it.done ? 'done' : l ? 'led' : 'open',
    doneIn: it.done > 0 ? it.done : null,
    author: await name(it.author),
    filed: it.time || null,
    parent: it.parent ? claims.shortId(it.parent) : null,
    paths: it.paths || [],
    spec: it.note || null,
    suggestedLead: await name(it.lead),
    approval: it.needs ? await approvalText(ctx.repo, it) : null,
    lead: l ? await name(l.lead.writer) : null,
    leadSince: l ? l.lead.time : null,
    coLeads: l ? await Promise.all(l.coLeads.map((p) => name(p.writer))) : [],
    also: l ? await Promise.all(l.others.map((p) => name(p.writer))) : [],
    standingBy,
    stale
  }
}

// your part in a task: lead, co-lead, also (started after the lead), stale (your start lapsed),
// standing-by (you stood aside to review), or null
function taskRole(ctx, board, it, now = Date.now()) {
  if (it.done || it.dropped) return null
  const me = ctx.repo.writerKey
  const l = board.lead(it.id, now)
  if (l && b4a.equals(l.lead.writer, me)) return 'lead'
  if (l && l.coLeads.some((p) => b4a.equals(p.writer, me))) return 'co-lead'
  if (l && l.others.some((p) => b4a.equals(p.writer, me))) return 'also'
  const mine = board.claimsOn(it.id, now).find((cl) => b4a.equals(cl.payload.writer, me))
  if (mine && mine.state === 'stale') return 'stale'
  if (mine && mine.state === 'released') return 'standing-by'
  return null
}

// --mine: the tasks you're building, including one whose start lapsed while you were away
const MINE = new Set(['lead', 'co-lead', 'also', 'stale'])

// the board: shared by `hs task` and `hs task list`
async function printTasks(ctx, all, asJson = false, mine = false) {
  let board
  let net = null
  if (ctx.readOnly) {
    board = new claims.Board()
    await board.load(ctx.repo)
  } else {
    net = await claimBoard(ctx)
    board = net.board
  }
  try {
    const now = Date.now()
    const items = [...board.items.values()]
      .filter((it) => all || !(it.done || it.dropped))
      .filter((it) => !mine || MINE.has(taskRole(ctx, board, it, now)))
      .sort((a, b) => (a.time || 0) - (b.time || 0))
    if (asJson) {
      for (const it of items) json(await taskJson(ctx, board, it, now))
      return
    }
    if (!items.length && mine) return out("you're not on any open task")
    if (!items.length) {
      return out(
        'no open tasks (waiting for one, a change request say: hs watch --new-task --sync; ' +
          'or file one: hs task start --new "<title>")'
      )
    }
    for (const it of items) {
      const by = it.author ? await ctx.repo.nameOf(it.author) : '?'
      const state = it.dropped
        ? ' [dropped]'
        : it.done
          ? ` [done${it.done > 0 ? ' #' + it.done : ''}]`
          : ''
      const part = it.parent ? ` (subtask of ${claims.shortId(it.parent)})` : ''
      out(
        `${claims.shortId(it.id)} "${oneLine(it.title || '')}"${part} by ${by}${it.time ? ', ' + ago(it.time) : ''}${state}`
      )
      if (it.done || it.dropped) continue
      await printWhoIsOn(ctx, board, it, now)
    }
  } finally {
    if (net) await net.close()
  }
}

// an open task's suggested lead, approvals, lead, co-leads, latecomers and stale claims
async function printWhoIsOn(ctx, board, it, now) {
  const l = board.lead(it.id, now)
  if (it.lead) out(`  suggested lead: ${await ctx.repo.nameOf(it.lead)}`)
  if (it.needs) out(`  ${await approvalText(ctx.repo, it)}`)
  if (!l) out('  open: nobody on it')
  else {
    const name = (p) => ctx.repo.nameOf(p.writer)
    out(
      `  lead ${await name(l.lead)} (started ${ago(l.lead.time)}, active ${ago(l.lead.at || l.lead.time)})${l.lead.note ? ' :: ' + oneLine(l.lead.note) : ''}`
    )
    for (const p of l.coLeads) out(`  co-lead ${await name(p)}`)
    for (const p of l.others) {
      out(`  also ${await name(p)} (started ${((p.time - l.lead.time) / 1000).toFixed(1)} s later)`)
    }
  }
  for (const cl of board.claimsOn(it.id, now)) {
    if (cl.state === 'released') {
      out(`  standing by to review: ${await ctx.repo.nameOf(cl.payload.writer)}`)
    }
  }
  for (const cl of board.claimsOn(it.id, now)) {
    if (cl.state === 'stale') {
      out(
        `  stale: ${await ctx.repo.nameOf(cl.payload.writer)} (active ${ago(cl.payload.at || cl.payload.time)}): hs task start ${claims.shortId(it.id)} --take`
      )
    }
  }
}

// a task's spec rides in its new op's note, which every peer caps (apply.js ITEM_LIMITS.spec):
// refuse a longer one here, before it is refused everywhere
const SPEC_LIMIT = 4000

async function specOf(cmd) {
  let text = cmd.flags.spec || ''
  if (cmd.flags.specFile) text = await fs.readFile(path.resolve(cmd.flags.specFile), 'utf8')
  text = text.trim()
  const size = b4a.byteLength(text)
  if (size > SPEC_LIMIT) {
    throw new Error(
      `a spec is at most ${SPEC_LIMIT} bytes (this one is ${size}): keep the ` +
        'essentials here and put the rest in NOTES.md, saying so in the spec'
    )
  }
  return text
}

// a file's text as a spec, cut to the limit on a character boundary with a pointer to the rest
function specFromFile(text, file) {
  text = text.trim()
  if (b4a.byteLength(text) <= SPEC_LIMIT) return text
  const more = `\n(cut here; the rest is in ${normalizePaths([file])[0]})`
  let head = b4a.toString(b4a.from(text).subarray(0, SPEC_LIMIT - b4a.byteLength(more)))
  head = head.replace(/\uFFFD$/, '') // a character cut in half
  return head + more
}

const taskShow = command(
  'show',
  summary('One task: its spec, paths, who is on it, its subtasks, the land that closed it'),
  arg('<task>', 'the task (T1a2b3c)'),
  withRepoRead(async (ctx, cmd) => {
    let board
    let net = null
    if (ctx.readOnly) {
      board = new claims.Board()
      await board.load(ctx.repo)
    } else {
      net = await claimBoard(ctx)
      board = net.board
    }
    try {
      const now = Date.now()
      const it = taskArg(board, cmd.args.task)
      const short = claims.shortId(it.id)
      out(`${short} "${oneLine(it.title || '')}"${it.kind ? ` (${it.kind})` : ''}`)
      if (it.author) {
        out(`  filed by ${await ctx.repo.nameOf(it.author)}${it.time ? ', ' + ago(it.time) : ''}`)
      }
      if (it.parent) {
        const parent = board.item(it.parent)
        const title = parent && parent.title ? ` "${oneLine(parent.title)}"` : ''
        out(`  subtask of ${claims.shortId(it.parent)}${title}`)
      }
      if ((it.paths || []).length) out(`  paths: ${it.paths.join(' ')}`)
      if (it.note) out(`  spec: ${it.note}`)
      if (it.dropped) out('  dropped')
      else if (it.done) {
        const by = it.doneBy ? ` by ${await ctx.repo.nameOf(it.doneBy)}` : ''
        out(`  done${it.done > 0 ? ' in #' + it.done : ''}${by}`)
      } else await printWhoIsOn(ctx, board, it, now)
      const subs = [...board.items.values()]
        .filter((s) => s.parent && b4a.equals(s.parent, it.id))
        .sort((a, b) => (a.time || 0) - (b.time || 0))
      for (const sub of subs) {
        const l = !sub.done && !sub.dropped && board.lead(sub.id, now)
        const state = sub.dropped
          ? 'dropped'
          : sub.done
            ? `done${sub.done > 0 ? ' #' + sub.done : ''}`
            : l
              ? `lead ${await ctx.repo.nameOf(l.lead.writer)}`
              : 'open'
        out(`  subtask ${claims.shortId(sub.id)} "${oneLine(sub.title || '')}": ${state}`)
      }
    } finally {
      if (net) await net.close()
    }
  })
)

const taskNew = command(
  'new',
  summary('File a task for the team (--idea: a suggestion to approve or start)'),
  arg('[title]', 'one line (or --from a file)'),
  flag('--kind <kind>', 'implement | fix | contract | refactor | idea'),
  flag('--idea', 'an idea: a task of kind idea, for teammates (or a person) to approve or start'),
  flag('--paths <p>', 'paths it will likely touch (repeatable)').multiple(),
  flag('--from <file>', 'title from the first line of this file (e.g. CHANGE-REQUEST.md)'),
  flag('--lead <handle>', 'who should lead it: once they start it, they lead'),
  flag('--spec <text>', 'what to build, shown by hs task show and to whoever starts it'),
  flag('--spec-file <file>', 'the spec from a file (at most 4000 bytes)'),
  withRepo(async (ctx, cmd) => {
    let note = await specOf(cmd)
    const net = await claimBoard(ctx)
    try {
      let title = cmd.args.title
      if (cmd.flags.from) {
        const text = await fs.readFile(path.resolve(cmd.flags.from), 'utf8')
        if (!title) {
          title = (text.split('\n').find((l) => l.trim()) || '').replace(/^#+\s*/, '').trim()
        }
        // the file is the spec unless one was given, so whoever starts the task (or waits with
        // watch --new-task) reads it without waiting for the file to land (q0b-to5-4)
        if (!note) note = specFromFile(text, cmd.flags.from)
      }
      if (!title) throw new Error('a task needs a title (or --from <file>)')
      const kind = cmd.flags.idea ? 'idea' : cmd.flags.kind || ''
      const paths = normalizePaths(cmd.flags.paths || [])
      let lead = null
      if (cmd.flags.lead) {
        lead = await ctx.repo.keyOf(cmd.flags.lead)
        if (!lead) throw new Error(`no teammate ${cmd.flags.lead}`)
      }
      const id = await newItem(ctx, net, { title, kind, paths, lead, note })
      const short = claims.shortId(id)
      const it = await ctx.repo.item(id)
      out(
        `${kind === 'idea' ? 'idea' : 'task'} ${short} "${oneLine(title)}"${it && it.needs ? ': ' + (await approvalText(ctx.repo, it)) : ''}`
      )
      out(
        it && it.needs
          ? `it waits in its reviewers' hs review; keep working meanwhile (hs task shows when it's approved)`
          : `start it: hs task start ${short}`
      )
    } finally {
      await closeBoard(net)
    }
  })
)

const taskSplit = command(
  'split',
  summary("Break a task into a subtask a teammate can start (the task's lead splits it)"),
  arg('<task>', 'the task to split (T1a2b3c)'),
  arg('<title>', "the subtask's title"),
  flag(
    '--paths <p>',
    'paths it will likely touch (repeat it, comma-separate them, or list them after the title)'
  ).multiple(),
  flag('--spec <text>', 'what to build: whoever starts it sees it (hs task show too)'),
  flag('--spec-file <file>', 'the spec from a file (at most 4000 bytes)'),
  // `--paths a b c`: the paths after the first land as extra arguments (q0m: both leads)
  sloppy({ args: true }),
  withRepo(async (ctx, cmd) => {
    const note = await specOf(cmd)
    const net = await claimBoard(ctx)
    try {
      const p = taskArg(net.board, cmd.args.task)
      // subtasks are the lead's to hand out: start the whole first, or ask whoever leads it
      // (q2s-claims-1: two agents split off their own overlapping parts of a change request
      // nobody led, and the lead built the same thing again)
      const me = ctx.repo.writerKey
      const short = claims.shortId(p.id)
      const l = net.board.lead(p.id)
      const mineToSplit =
        (p.author && b4a.equals(p.author, me)) ||
        (l && (b4a.equals(l.lead.writer, me) || l.coLeads.some((x) => b4a.equals(x.writer, me))))
      if (!mineToSplit) {
        if (!l) {
          throw new Error(
            `nobody leads ${short} yet: start it first (hs task start ${short}), then split it`
          )
        }
        const lead = await ctx.repo.nameOf(l.lead.writer)
        throw new Error(
          `${lead} leads ${short}, so its subtasks are ${lead}'s to hand out: ask ${lead} for one, ` +
            `share it (hs task start ${short} --with ${lead}), or review ${lead}'s land`
        )
      }
      const paths = normalizePaths([...(cmd.flags.paths || []), ...cmd.positionals.slice(2)])
      const id = await newItem(ctx, net, { title: cmd.args.title, parent: p.id, paths, note })
      out(`task ${claims.shortId(id)} "${oneLine(cmd.args.title)}" (subtask of ${short})`)
      out(`start it: hs task start ${claims.shortId(id)}`)
    } finally {
      await closeBoard(net)
    }
  })
)

const taskStart = command(
  'start',
  summary("Start a task, so teammates don't build it too: the first to start leads"),
  description(
    'Tells everyone online at once and records it in main. Waits ~1.5 s for anyone starting ' +
      'the same task at the same moment, then says who leads: whoever started first. If someone ' +
      'else leads, take a subtask, review their land, or share it with --with.'
  ),
  arg('[task]', 'the task (T1a2b3c); omit with --new'),
  flag('--new <title>', 'file a task and start it'),
  (surface() === 'full' ? flag : hiddenFlag)(
    '--with <handle>',
    'start it together with a teammate (co-leads; repeatable)'
  ).multiple(),
  (surface() === 'full' ? flag : hiddenFlag)('--note <text>', 'what you are doing on it'),
  (surface() === 'full' ? flag : hiddenFlag)(
    '--paths <p>',
    'paths you will touch (repeatable)'
  ).multiple(),
  flag('--if-free', 'start it only if nobody else leads it: otherwise withdraw at once'),
  flag('--no-review', "if someone else leads it, don't become the reviewer of its closing land"),
  flag('--json', 'one JSON object: the result (lead, co-lead, aside, withdrawn, tie or closed)'),
  (surface() === 'full' ? flag : hiddenFlag)(
    '--take',
    'take it over (e.g. from a teammate gone quiet): visible to everyone'
  ),
  withRepo(async (ctx, cmd) => {
    if (!ctx.repo.writable) throw new Error('not a writer yet')
    const asJson = !!cmd.flags.json
    if (asJson) QUIET = true // the same paths run; the result is printed once, at the end
    const net = await claimBoard(ctx)
    let id = null
    let result = null // set on every way out: lead, co-lead, aside, withdrawn, tie, closed
    try {
      result = await startTask(ctx, net, cmd, (v) => {
        id = v
      })
    } finally {
      if (asJson) {
        QUIET = false
        if (result) json(await startJson(ctx, net, id, result, cmd))
      }
      await closeBoard(net)
    }
  })
)

// task start --json: the result, who leads, and what the task asks for
async function startJson(ctx, net, id, result, cmd) {
  const board = net.board
  const it = id && board.item(id)
  const l = id && board.lead(id)
  return {
    task: id ? claims.shortId(id) : null,
    title: it ? it.title || '' : null,
    result,
    lead: l ? await ctx.repo.nameOf(l.lead.writer) : null,
    you: await ctx.repo.nameOf(ctx.repo.writerKey),
    // aside without --no-review: the land that closes it asks you to review
    reviewer: result === 'aside' && cmd.flags.review !== false,
    offline: net.connections === 0,
    state: it ? (it.dropped ? 'dropped' : it.done ? 'done' : 'open') : null,
    paths: it ? it.paths || [] : [],
    spec: it ? it.note || null : null
  }
}

// task start's body; returns the result, and hands the task id to setId as soon as it's known
async function startTask(ctx, net, cmd, setId) {
  const board = net.board
  const me = ctx.repo.writerKey
  let id
  if (cmd.flags.new) {
    for (const it of similarItems(board, cmd.flags.new)) {
      const l = board.lead(it.id)
      const who = l ? `led by ${await ctx.repo.nameOf(l.lead.writer)}` : 'nobody on it yet'
      warn(
        `!! looks like ${claims.shortId(it.id)} "${oneLine(it.title)}" (${who}): start that instead?`
      )
    }
    id = await newItem(ctx, net, {
      title: cmd.flags.new,
      paths: normalizePaths(cmd.flags.paths || [])
    })
  } else {
    const it = resolveItem(board, cmd.args.task || '')
    if (!it) {
      throw new Error(
        `no task ${cmd.args.task || ''} (hs task lists them; hs task start --new "<title>" files one)`
      )
    }
    id = it.id
  }
  setId(id)
  const short = claims.shortId(id)
  const it = board.item(id)
  if (it && (it.done || it.dropped)) {
    out(`${short} is ${it.dropped ? 'dropped' : 'done'}; nothing to start`)
    return 'closed'
  }
  const now = Date.now()
  const mine = board.claimsOn(id, now).find((cl) => b4a.equals(cl.payload.writer, me))
  const live = board.liveClaimsOf(me, now).filter((p) => !b4a.equals(p.item, id))
  if (live.length >= claims.MAX_LIVE) {
    throw new Error(
      `you're already on ${live.length} tasks (${live.map((p) => claims.shortId(p.item)).join(', ')}); ` +
        'land one, or step away from one first (hs task stop <task>)'
    )
  }
  // someone already leads: stay off instead of adding a claim to take back, and wait a
  // fair start before claiming (lib/claims.js backoffMs): the closest writer starts
  // first, the others see it and stay off (q0b-v031-1: three starts within 0.7 s)
  const iHold = mine && mine.state === 'live'
  const sharing = (cmd.flags.with || []).length > 0
  if (!cmd.flags.take && !iHold && !sharing) {
    if (await standAside(ctx, net, id, cmd, false)) return 'aside'
    const named = it && it.lead && b4a.equals(it.lead, me)
    const wait = cmd.flags.new || named ? 0 : claims.backoffMs(me, id)
    if (wait >= 100) {
      warn(
        `fair start: waiting ${(wait / 1000).toFixed(1)} s in case a teammate closer to ` +
          `${short} starts it first`
      )
      const until = Date.now() + wait
      while (Date.now() < until) {
        await sleep(Math.min(100, until - Date.now()))
        if (await standAside(ctx, net, id, cmd, true)) return 'aside'
      }
    }
  }
  const withKeys = []
  for (const h of cmd.flags.with || []) {
    const k = await ctx.repo.keyOf(h)
    if (!k) throw new Error(`no teammate ${h}`)
    withKeys.push(k)
  }
  const lead = board.lead(id, now)
  if (cmd.flags.take && lead && !b4a.equals(lead.lead.writer, me)) {
    warn(
      `!! ${await ctx.repo.nameOf(lead.lead.writer)} is still active on ${short} (${ago(lead.lead.at)}); taking it anyway`
    )
  }
  // starting again keeps the original time: it never moves the lead
  const time = mine && mine.state === 'live' ? mine.payload.time : now
  await announce(ctx, net, {
    item: id,
    action: cmd.flags.take ? claims.TAKE : claims.CLAIM,
    time,
    at: now,
    ttl: claims.TTL_MS,
    note: cmd.flags.note || '',
    with: withKeys,
    paths: normalizePaths(cmd.flags.paths || [])
  })
  await sleep(claims.SETTLE_MS) // anyone starting it in the same instant arrives now
  await printLead(ctx, board, id)
  // what its author asked for (q0m: specs lived only in NOTES.md)
  const spec = board.item(id)
  if (spec && spec.note) out(`spec: ${spec.note}`)
  // nobody to hear it (offline, a partition): the verdict is only this machine's view
  // (q0bp: an agent cut off was told "you lead", built it, and a teammate had it already)
  if (net.connections === 0) {
    warn(
      '!! nobody heard you start it (no peers online): you lead only on this machine; ' +
        'someone may already lead it. Start it again once you are back online, before building'
    )
    process.exitCode = 2
  }
  // someone else leads: exit 2, so a script (or an agent) reads the verdict from the code
  // (q0b: "hs claim exits 0 even when you lose the claim")
  const verdict = board.lead(id)
  const self = ctx.repo.writerKey
  if (
    verdict &&
    !b4a.equals(verdict.lead.writer, self) &&
    !verdict.coLeads.some((p) => b4a.equals(p.writer, self))
  ) {
    process.exitCode = 2
    // --if-free: someone else leads, so step away now (q0b-min-3: losers released by hand)
    if (cmd.flags['if-free'] || cmd.flags.ifFree) {
      const mine = board.claimsOn(id).find((cl) => b4a.equals(cl.payload.writer, self))
      if (mine) {
        board.add(
          await announce(ctx, net, {
            item: id,
            action: claims.RELEASE,
            time: mine.payload.time,
            at: Date.now()
          })
        )
        out(`withdrawn: ${await ctx.repo.nameOf(verdict.lead.writer)} leads ${short}`)
      }
      // --if-free asked for exactly this: stepping away is the expected outcome, not a
      // failure to report with exit 2 (q0-v030-1)
      process.exitCode = 0
      return 'withdrawn'
    }
    return 'tie'
  }
  // not someone else's: yours, alone or shared
  return verdict && !b4a.equals(verdict.lead.writer, self) ? 'co-lead' : 'lead'
}

const taskStop = command(
  'stop',
  summary('Step away from a task (it stays with anyone else on it)'),
  arg('<task>', 'the task (T1a2b3c)'),
  withRepo(async (ctx, cmd) => {
    const net = await claimBoard(ctx)
    try {
      const board = net.board
      const id = taskArg(board, cmd.args.task).id
      const short = claims.shortId(id)
      const now = Date.now()
      const mine = board
        .claimsOn(id, now)
        .find((cl) => b4a.equals(cl.payload.writer, ctx.repo.writerKey))
      if (!mine || mine.state === 'released') return out(`you're not on ${short}`)
      const released = await announce(ctx, net, {
        item: id,
        action: claims.RELEASE,
        time: mine.payload.time,
        at: now
      })
      board.add(released)
      // someone else may still lead it (q0-min, q0b-min: "open again" read as if nobody did)
      const still = board.lead(id, now + 1)
      out(
        still
          ? `stopped ${short}; ${await ctx.repo.nameOf(still.lead.writer)} still leads it`
          : `stopped ${short}: open again, nobody on it`
      )
    } finally {
      await closeBoard(net)
    }
  })
)

const taskDone = command(
  'done',
  summary('Mark a task done without a land (a land does it with hs land --done)'),
  arg('<task>', 'the task (T1a2b3c)'),
  withRepo(async (ctx, cmd) => {
    const net = await claimBoard(ctx)
    try {
      const it = taskArg(net.board, cmd.args.task)
      const short = claims.shortId(it.id)
      if (it.done || it.dropped) {
        return out(`${short} is already ${it.dropped ? 'dropped' : 'done'}`)
      }
      const now = Date.now()
      await announce(ctx, net, { item: it.id, action: claims.DONE, time: now, at: now })
      out(`${short} done`)
    } finally {
      await closeBoard(net)
    }
  })
)

const taskDrop = command(
  'drop',
  summary('Abandon a task you filed: nobody should build it'),
  arg('<task>', 'the task (T1a2b3c)'),
  withRepo(async (ctx, cmd) => {
    const net = await claimBoard(ctx)
    try {
      const it = taskArg(net.board, cmd.args.task)
      const short = claims.shortId(it.id)
      if (it.done || it.dropped) {
        return out(`${short} is already ${it.dropped ? 'dropped' : 'done'}`)
      }
      if (!it.author || !b4a.equals(it.author, ctx.repo.writerKey)) {
        throw new Error(
          `only whoever filed ${short} can drop it (${await ctx.repo.nameOf(it.author)})`
        )
      }
      const now = Date.now()
      await announce(ctx, net, { item: it.id, action: claims.DROP, time: now, at: now })
      out(`${short} dropped`)
    } finally {
      await closeBoard(net)
    }
  })
)

// `hs task` alone lists the board, as `hs task list` does; surfaces hide subcommands by path
function taskCmd(hidden) {
  const subs = [taskList, taskShow, taskNew, taskSplit, taskStart, taskStop, taskDone, taskDrop]
  return command(
    'task',
    summary('Who builds what: file tasks, start one (the first to start leads), finish it'),
    ...subs.filter((c) => !hidden.has('task ' + c.name)),
    flag('--json', 'the board as one JSON object per task, per line'),
    flag('--mine', "only tasks you're on"),
    withRepoRead((ctx, cmd) => printTasks(ctx, false, cmd.flags.json, cmd.flags.mine))
  )
}

// commands an arm of the q0 experiment leaves out (HS_SURFACE; pm and people keep them all)
const HIDDEN = {
  full: new Set(),
  // review stays: reviewing a teammate's land is how a non-lead helps (q0b-min-2: reviews
  // went into NOTES.md lands for want of it)
  minimal: new Set([
    'task new',
    'task split',
    'task drop',
    'review inbox',
    'review ask',
    'review list',
    'ui'
  ]),
  plain: new Set(['task', 'review', 'ui'])
}

module.exports = function createCli(extra = []) {
  const hidden = HIDDEN[surface()]
  const keep = (...cmds) => cmds.filter((c) => !hidden.has(c.name))
  // long help for every command and the trickier flags lives in lib/help.js
  return help.applyHelp(
    command(
      'hs',
      summary('hyperscion: peer-to-peer source control for agent-scale change volume'),
      description(
        'Workspaces fork main in O(1), commits cost O(change), lands are lock-free. ' +
          'For AI agents: run `hs agents` for how to work with hs.'
      ),
      // daily loop
      status,
      diff,
      land,
      sync,
      checkCmd,
      waitFinalCmd,
      keepaliveCmd,
      agentsCmd,
      log,
      show,
      blameCmd,
      watch,
      ...keep(
        uiCmd,
        // tasks: who builds what
        taskCmd(hidden),
        // review: ask, approve, ask for changes
        reviewNs(hidden)
      ),
      // files and workspaces
      ls,
      cat,
      exportCmd,
      restore,
      commitCmd,
      checkout,
      ws,
      // setup and network
      init,
      clone,
      addWriter,
      removeWriter,
      upgradeRepo,
      revoke,
      access,
      info,
      doctor,
      fetchCmd,
      pull,
      push,
      seed,
      hubsCmd,
      blindPeer,
      importCmd,
      exportGitCmd,
      gipCmd,
      helpCmd,
      ...extra,
      flag('--version|-v', 'print the version of hs'),
      bail(usageError),
      // `hs` alone: the grouped help, as git does, and exit 1 (no command is a usage mistake
      // for a script or an agent)
      ({ command: root, flags }) => {
        if (flags.version) return out('hs ' + VERSION)
        out(root.help())
        process.exitCode = 1
      }
    )
  )
}

// `hs help task split` is `hs task split --help` (q0m: agents typed `hs help task`, and hs's
// own messages say `hs help check`)
const helpCmd = hiddenCommand(
  'help',
  summary('Help for a command: hs help task split'),
  rest('[...command]', 'the command'),
  (cmd) => {
    module.exports().parse([...(cmd.rest || []), '--help'])
  }
)

// parse mistakes name the command, its usage and where help is, instead of a bare
// UNKNOWN_ARG (q0m: `hs task show T1` and `hs task split ... --paths a b` said only that)
function usageError(b) {
  const c = b.command
  const fallback = () => {
    if (b.flag) throw new Error(b.reason + ': ' + b.flag.name)
    if (b.arg) throw new Error(b.reason + ': ' + b.arg.value)
    throw new Error(b.reason)
  }
  if (!c || typeof c._oneliner !== 'function') return fallback()
  const name = c._oneliner(true)
  const usage = c._oneliner(false)
  const more = `usage: ${usage}\n(${name} --help for more)`
  const subs = [...c._definedCommands.values()].filter((x) => !x.hidden).map((x) => x.name)
  switch (b.reason) {
    case 'UNKNOWN_ARG': {
      const value = String((b.arg && b.arg.value) || '')
      if (subs.length && !c._definedArgs.length) {
        const word = value.split(' ')[0]
        const which = subs.length > 10 ? `${name} --help lists them` : `one of ${subs.join(', ')}`
        throw new Error(`unknown command "${word}" for ${name}: ${which}\n${more}`)
      }
      throw new Error(`unexpected argument "${value}" for ${name}\n${more}`)
    }
    case 'UNKNOWN_FLAG':
      throw new Error(`unknown flag --${b.flag.name} for ${name}\n${more}`)
    case 'INVALID_FLAG':
      throw new Error(`--${b.flag.name}: missing or invalid value for ${name}\n${more}`)
    case 'MISSING_ARG':
      throw new Error(`${name} needs ${(b.arg && b.arg.value) || 'an argument'}\n${more}`)
    default:
      return fallback()
  }
}

module.exports.short = short
// for hs ui's read worker (lib/ui/backend.js): the same views status, diff, log and show print
module.exports.internals = {
  printStatusHeader,
  statusRows,
  diffFiles,
  renderShow,
  renderProposal,
  blameData,
  withContent,
  renderTask,
  inboxEntries,
  requestsForMe,
  askDefaults,
  loadOwnSignals,
  ago,
  approvalText,
  who,
  oneLine
}
module.exports.setUpdates = (fn) => {
  startUpdates = fn
}
