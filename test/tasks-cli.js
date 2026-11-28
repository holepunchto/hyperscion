// Tasks through the real `hs` (docs/history/tasks-design.md, phase 1): two agents start the same task in
// the same instant and agree who leads; the board, land notes, completing a task with
// `land --task`, the 3-task limit and stopping.
const test = require('brittle')
const fs = require('bare-fs')
const { team } = require('./helpers/team')

test('tasks: a race has one lead, the board shows it, a land completes the task', async (t) => {
  t.timeout(240_000)
  const tm = await team(t, { files: { 'src/a.js': 'a\n', 'NOTES.md': '# notes\n' } })
  await tm.as('a1', ['sync'])
  await tm.as('a2', ['sync'])

  // nothing open: the board says how to wait for work (q0b-to5-3)
  const empty = await tm.as('a2', ['task'])
  t.ok(/no open tasks .*hs watch --new-task --sync/.test(empty.stdout), empty.stdout)

  const made = await tm.as('a1', [
    'task',
    'new',
    'CR-1: price per flight minute',
    '--paths',
    'src/pricing.js'
  ])
  t.is(made.code, 0, made.stderr)
  const id = made.stdout.match(/task (T[0-9a-f]{6})/)[1]

  // waiting for work: returns with the task nobody leads, no file name to guess
  const work = await tm.as('a2', ['watch', '--new-task', '--timeout', '30'])
  t.is(work.code, 0, work.stderr)
  t.ok(
    new RegExp(`${id} "CR-1: price per flight minute" \\(filed by a1, nobody leads it\\)`).test(
      work.stdout
    ),
    work.stdout
  )
  t.ok(
    new RegExp(`paths: /src/pricing.js[\\s\\S]*start it: hs task start ${id}`).test(work.stdout),
    work.stdout
  )

  // the race at time zero: both claim at once
  const [c1, c2] = await Promise.all([
    tm.as('a1', ['task', 'start', id]),
    tm.as('a2', ['task', 'start', id])
  ])
  const leads = [c1, c2].filter((r) => /you lead/.test(r.stdout))
  t.is(leads.length, 1, 'exactly one leads:\n' + c1.stdout + '\n' + c2.stdout)
  const lead = leads[0] === c1 ? 'a1' : 'a2'
  const other = lead === 'a1' ? 'a2' : 'a1'
  const loser = leads[0] === c1 ? c2 : c1
  t.ok(new RegExp(`${lead} leads ${id}`).test(loser.stdout), loser.stdout)

  // a fair start (lib/claims.js backoffMs): the later writer sees the lead's start while it
  // waits its turn and makes no claim; only when both turns end within network latency do
  // both claim, and then the lead hears who started after it (q0-v030-1)
  const stoodAside =
    /you're not on it \((they started it while you waited your turn|it already had a lead)/.test(
      loser.stdout
    )
  const tie = new RegExp(
    `also started it: ${other}, [0-9.]+ s after you: they're told you lead`
  ).test(leads[0].stdout)
  t.ok(stoodAside || tie, 'stood aside, or a true tie:\n' + loser.stdout + '\n' + leads[0].stdout)
  // standing aside is a normal outcome (exit 0); only a claim that lost a true tie exits 2
  t.alike([c1.code, c2.code].sort(), stoodAside ? [0, 0] : [0, 2], c1.stderr + c2.stderr)
  if (stoodAside) {
    t.ok(/you review it: .* will ask you/.test(loser.stdout), loser.stdout)
  } else {
    t.ok(
      new RegExp(`don't build it too\\. .*ask ${lead} for a piece`).test(loser.stdout),
      loser.stdout
    )
  }

  // parts are the lead's to hand out (q2s-claims-1); the item's author (a1) may split it too
  const notMine = await tm.as(other, ['task', 'split', id, 'flight minutes helper'])
  if (other === 'a1') {
    t.is(notMine.code, 0, 'the author can split its own item: ' + notMine.stderr)
  } else {
    t.not(notMine.code, 0)
    t.ok(
      new RegExp(`${lead} leads ${id}, so its subtasks are ${lead}'s to hand out`).test(
        notMine.stderr
      ),
      notMine.stderr
    )
  }
  const part = await tm.as(lead, ['task', 'split', id, 'flight minutes per stop (scheduler)'])
  t.is(part.code, 0, part.stderr)
  const partId = part.stdout.match(/task (T[0-9a-f]{6})/)[1]
  const again = await tm.as(lead, ['task', 'start', id]) // the lead's verdict lists its subtasks
  t.ok(
    new RegExp(`subtask ${partId} "flight minutes per stop \\(scheduler\\)": nobody yet`).test(
      again.stdout
    ),
    again.stdout
  )
  t.ok(/you lead/.test(again.stdout), 'renewing keeps the lead')

  // an unclaimed item can't be split by just anyone; a look-alike --new gets a warning
  const fresh = await tm.as(lead, ['task', 'new', 'cache the distance matrix'])
  const freshId = fresh.stdout.match(/task (T[0-9a-f]{6})/)[1]
  const early = await tm.as(other, ['task', 'split', freshId, 'half of it'])
  t.ok(new RegExp(`nobody leads ${freshId} yet: start it first`).test(early.stderr), early.stderr)
  const lookalike = await tm.as(other, ['task', 'start', '--new', 'distance matrix cache for geo'])
  t.ok(
    new RegExp(`looks like ${freshId} "cache the distance matrix"`).test(lookalike.stderr),
    lookalike.stderr
  )

  const board = await tm.as(other, ['task'])
  t.ok(new RegExp(`lead ${lead}`).test(board.stdout), board.stdout)
  if (stoodAside) {
    t.absent(
      new RegExp(`also ${other}`).test(board.stdout),
      'no claim to take back: ' + board.stdout
    )
  }

  // the other lands into the item's paths: a note, not a refusal
  tm.write(other, 'src/pricing.js', '// mine\n')
  const noted = await tm.as(other, ['land', '-m', 'pricing too'])
  t.ok(/landed #\d+/.test(noted.stdout), noted.stdout + noted.stderr)
  t.ok(
    new RegExp(`note: /src/pricing.js is in ${id} "[^"]*", which ${lead} is on`).test(noted.stdout),
    noted.stdout
  )

  // the lead completes it
  await tm.as(lead, ['sync'])
  tm.write(lead, 'src/pricing.js', '// per minute\n')
  const done = await tm.as(lead, ['land', '-m', 'CR-1 per minute', '--task', id])
  t.ok(new RegExp(`completes ${id}`).test(done.stdout), done.stdout + done.stderr)
  if (stoodAside) {
    // the one who stood aside reviews the closing land, and its approval makes it final
    t.ok(
      new RegExp(`showing to ${other} \\(they stood aside for this task\\)`).test(done.stdout),
      done.stdout
    )
    const seqDone = done.stdout.match(/landed #(\d+)/)[1]
    await tm.as(other, ['sync'])
    const approved = await tm.as(other, ['review', 'approve', seqDone])
    t.ok(
      new RegExp(`#${seqDone}: approved; (now final|settled)`).test(approved.stdout),
      approved.stdout
    )
    if (/now final/.test(approved.stdout)) {
      // approving a land that is final already says so, instead of "now final" (q0b-to5-3)
      const twice = await tm.as(other, ['review', 'approve', seqDone])
      t.ok(
        new RegExp(
          `#${seqDone}: approved; already final \\(approved by ${other}\\); your review is recorded`
        ).test(twice.stdout),
        twice.stdout + twice.stderr
      )
    }
    await tm.as(lead, ['sync'])
    const st = await tm.as(lead, ['status'])
    t.ok(new RegExp(`approved by ${other}`).test(st.stdout), st.stdout)
  }
  const after = await tm.as(other, ['task', 'list', '--all'])
  t.ok(new RegExp(`${id} .*\\[done #\\d+\\]`).test(after.stdout), after.stdout)
  const open = (await tm.as(other, ['task'])).stdout
  t.absent(new RegExp(`^${id} `, 'm').test(open), 'the completed item is no longer open: ' + open)

  // 3 live claims at most; release frees one
  for (const x of (await tm.as('a1', ['task'])).stdout.matchAll(
    /(T[0-9a-f]{6}) "[^"]*"[^\n]*\n\s+lead a1/g
  )) {
    await tm.as('a1', ['task', 'stop', x[1]])
  }
  for (const n of [1, 2, 3]) {
    t.is((await tm.as('a1', ['task', 'start', '--new', `task ${n}`])).code, 0)
  }
  const fourth = await tm.as('a1', ['task', 'start', '--new', 'task 4'])
  t.not(fourth.code, 0)
  t.ok(/already on 3 tasks/.test(fourth.stderr), fourth.stderr)
  const listed = (await tm.as('a1', ['task'])).stdout
  const task1 = listed.match(/(T[0-9a-f]{6}) "task 1"/)[1]
  const released = await tm.as('a1', ['task', 'stop', task1])
  t.ok(/stopped/.test(released.stdout), released.stdout)
  t.ok(/open: nobody on it/.test((await tm.as('a2', ['task'])).stdout), 'open again')
})

test('tasks phase 2: a person approves a gated task from hs inbox, and its author lands it', async (t) => {
  t.timeout(240_000)
  const path = require('bare-path')
  const tm = await team(t, { agents: ['a1', 'ann'], files: { 'src/a.js': 'a\n' } })
  const owner = path.join(tm.dir, 'owner')
  const annKey = (await tm.as('ann', ['info'])).stdout.match(/^writer\s+(\S+)/m)[1]

  // only the team owner can say a writer is a person
  const notOwner = await tm.as('a1', ['add-writer', annKey, '--as', 'ann', '--human', '--offline'])
  t.ok(/only an owner adds writers/.test(notOwner.stdout + notOwner.stderr), notOwner.stdout)
  const marked = await tm.hs(owner, ['add-writer', annKey, '--as', 'ann', '--human'], 'owner')
  t.ok(/add-writer: accepted/.test(marked.stdout), marked.stdout + marked.stderr)

  await tm.hs(owner, ['sync'], 'owner')
  fs.writeFileSync(
    path.join(owner, '.hsreview'),
    '/src/api/* approvals=1 reviewers=@humans\ntask kind=contract approvals=1 reviewers=@humans\n'
  )
  const policy = await tm.hs(owner, ['land', '-m', 'policy'], 'owner')
  t.ok(/landed #\d+/.test(policy.stdout), policy.stdout + policy.stderr)

  await tm.as('a1', ['sync'])
  const made = await tm.as('a1', [
    'task',
    'new',
    'rename the api',
    '--kind',
    'contract',
    '--paths',
    'src/api'
  ])
  t.is(made.code, 0, made.stderr)
  const id = made.stdout.match(/task (T[0-9a-f]{6})/)[1]
  const board = await tm.as('a1', ['task'])
  t.ok(/needs 1 approval \(0\/1, from ann\)/.test(board.stdout), board.stdout)

  // an idea with no rule for it is just an item to claim
  const idea = await tm.as('a1', ['task', 'new', '--idea', 'cache the distance matrix'])
  t.ok(/idea T[0-9a-f]{6} "cache the distance matrix"/.test(idea.stdout), idea.stdout)
  t.ok(/start it: hs task start/.test(idea.stdout), idea.stdout)

  // the person's inbox lists it; a1's doesn't (its own item)
  const mine = await tm.as('a1', ['review', 'inbox'])
  t.ok(/nothing waiting on you/.test(mine.stdout), mine.stdout)
  const inbox = await tm.as('ann', ['review', 'inbox'])
  t.ok(
    new RegExp(`${id} \\[contract\\] "rename the api" by a1, .*needs 1 approval`).test(
      inbox.stdout
    ),
    inbox.stdout
  )
  const json = await tm.as('ann', ['review', 'inbox', '--json', '--offline'])
  t.is(JSON.parse(json.stdout.trim().split('\n')[0]).task, id, json.stdout)

  // a1's own approval doesn't count
  const self = await tm.as('a1', ['review', 'approve', id])
  t.ok(/your own task/.test(self.stderr), self.stderr)
  t.ok(/needs 1 approval \(0\/1/.test(self.stdout), self.stdout)

  const approved = await tm.as('ann', ['review', 'approve', '--all'])
  t.ok(
    new RegExp(`${id} "rename the api": approved by you; approved \\(1/1\\)`).test(approved.stdout),
    approved.stdout + approved.stderr
  )
  const after = await tm.as('ann', ['review', 'inbox'])
  t.ok(/nothing waiting on you/.test(after.stdout), after.stdout)

  // a land that names no item links itself to the approved item covering its paths (TO-FIVE
  // #6), as a piece (`under`): the item stays open
  tm.write('a1', 'src/api/v1.js', '// v1\n')
  const linked = await tm.as('a1', ['land', '-m', 'api v1'])
  t.ok(
    new RegExp(`linked to ${id} "rename the api"`).test(linked.stdout),
    linked.stdout + linked.stderr
  )
  t.ok(/landed #\d+/.test(linked.stdout), linked.stdout)
  // --under does the same by hand
  tm.write('a1', 'src/api/v1b.js', '// v1b\n')
  const piece = await tm.as('a1', ['land', '-m', 'api v1b', '--under', id])
  t.ok(/landed #\d+/.test(piece.stdout), piece.stdout + piece.stderr)
  const open = await tm.as('a1', ['task'])
  t.ok(new RegExp(`${id} "rename the api"`).test(open.stdout), open.stdout)
  t.absent(/\[done/.test(open.stdout), 'still open after pieces')

  // the plan is approved: its author lands into the protected paths it names
  tm.write('a1', 'src/api/v2.js', '// v2\n')
  // a proposal made as a fallback doesn't get in the way of the approved item (q2h-2)
  const fallback = await tm.as('a1', ['review', 'ask', '-m', 'api v2, in case'])
  t.ok(/asked for review: A\d+.*asked ann/.test(fallback.stdout), fallback.stdout + fallback.stderr)
  const landed = await tm.as('a1', ['land', '-m', 'api v2', '--task', id])
  // the item carried it, and the fallback proposal is done with it
  t.ok(/landed A\d+ as #\d+/.test(landed.stdout), landed.stdout + landed.stderr)
  const fallbackId = fallback.stdout.match(/: (A\d+)\b/)[1]
  const props = await tm.as('a1', ['review', 'list'])
  t.absent(new RegExp(`${fallbackId} (open|approved)`).test(props.stdout), props.stdout)

  // split by default (TO-FIVE #14, #16): a land that is only partly protected lands the rest
  tm.write('a1', 'src/api/v3.js', '// v3\n')
  tm.write('a1', 'src/b.js', 'b\n')
  const split = await tm.as('a1', ['land', '-m', 'v3 and b'])
  t.ok(/split: \/src\/api\/v3\.js needs approval/.test(split.stdout), split.stdout + split.stderr)
  t.ok(/landed #\d+/.test(split.stdout), split.stdout + split.stderr)
  t.ok(/asked ann to review \/src\/api\/v3\.js: A\d+/.test(split.stdout), split.stdout)
  t.is(tm.read('a1', 'src/api/v3.js'), '// v3\n', 'the protected file is back in the worktree')
  const pid = split.stdout.match(/: (A\d+)\b/)[1]
  const ok = await tm.as('ann', ['review', 'approve', pid])
  t.is(ok.code, 0, ok.stdout + ok.stderr)
  const last = await tm.as('a1', ['land'])
  t.ok(new RegExp(`landed ${pid} as #\\d+`).test(last.stdout), last.stdout + last.stderr)

  // all protected, nothing approved: refused before --check runs the tests (#16)
  tm.write('a1', 'src/api/v9.js', '// v9\n')
  const early = await tm.as('a1', ['land', '-m', 'v9', '--check', 'echo RAN-THE-CHECK'])
  t.not(early.code, 0)
  t.absent(/RAN-THE-CHECK|checking main/.test(early.stdout), early.stdout)
  t.ok(/needs approval/.test(early.stdout + early.stderr), early.stdout + early.stderr)
  await tm.as('a1', ['restore', 'src/api/v9.js'])

  // --item with a split (#18): the item's paths land under it, the rest is proposed, and the
  // item stays open until that proposal lands with --item
  const made2 = await tm.as('a1', [
    'task',
    'new',
    'v4 endpoint',
    '--kind',
    'contract',
    '--paths',
    'src/api/v4.js'
  ])
  const id2 = made2.stdout.match(/task (T[0-9a-f]{6})/)[1]
  await tm.as('ann', ['review', 'approve', id2])
  tm.write('a1', 'src/api/v4.js', '// v4\n')
  tm.write('a1', 'src/api/v5.js', '// v5\n')
  tm.write('a1', 'src/c.js', 'c\n')
  const mix = await tm.as('a1', ['land', '-m', 'v4 v5 c', '--task', id2])
  t.ok(/split: \/src\/api\/v5\.js needs approval/.test(mix.stdout), mix.stdout + mix.stderr)
  t.ok(/landed #\d+/.test(mix.stdout), mix.stdout + mix.stderr)
  t.absent(/completes/.test(mix.stdout), 'the item is not complete yet')
  t.ok(new RegExp(`once approved: hs land --task ${id2}`).test(mix.stdout), mix.stdout)
  const open2 = await tm.as('a1', ['task'])
  t.ok(new RegExp(`${id2} "v4 endpoint"`).test(open2.stdout), open2.stdout)
  const pid2 = mix.stdout.match(/: (A\d+)\b/)[1]
  await tm.as('ann', ['review', 'approve', pid2])
  const fin = await tm.as('a1', ['land', '--task', id2])
  t.ok(/landed (A\d+ as )?#\d+/.test(fin.stdout), fin.stdout + fin.stderr)
  t.ok(new RegExp(`completes ${id2}`).test(fin.stdout), fin.stdout)
})

test('approvals bind to my lines: a teammate approved section merging in keeps mine approved (TO-FIVE #17)', async (t) => {
  t.timeout(240_000)
  const path = require('bare-path')
  const tm = await team(t, {
    agents: ['a1', 'a2', 'ann'],
    files: { 'CONTRACTS.md': '# contracts\n\n## a1\n\n## a2\n\n## end\n' }
  })
  const owner = path.join(tm.dir, 'owner')
  const annKey = (await tm.as('ann', ['info'])).stdout.match(/^writer\s+(\S+)/m)[1]
  await tm.hs(owner, ['add-writer', annKey, '--as', 'ann', '--human'], 'owner')
  await tm.hs(owner, ['sync'], 'owner')
  fs.writeFileSync(path.join(owner, '.hsreview'), '/CONTRACTS.md approvals=1 reviewers=@humans\n')
  await tm.hs(owner, ['land', '-m', 'policy'], 'owner')
  await tm.as('a1', ['sync'])
  await tm.as('a2', ['sync'])

  tm.write('a1', 'CONTRACTS.md', '# contracts\n\n## a1\nloadDay(file) -> Day\n\n## a2\n\n## end\n')
  tm.write('a2', 'CONTRACTS.md', '# contracts\n\n## a1\n\n## a2\nplan(day) -> Plan\n\n## end\n')
  const p1 = await tm.as('a1', ['review', 'ask', '-m', 'a1 section'])
  const p2 = await tm.as('a2', ['review', 'ask', '-m', 'a2 section'])
  const id1 = p1.stdout.match(/: (A\d+)\b/)[1]
  const id2 = p2.stdout.match(/: (A\d+)\b/)[1]
  t.ok(/asked ann/.test(p2.stdout), p2.stdout)
  await tm.as('ann', ['review', 'approve', id1])
  await tm.as('ann', ['review', 'approve', id2])

  const l1 = await tm.as('a1', ['land'])
  t.ok(new RegExp(`landed ${id1} as #\\d+`).test(l1.stdout), l1.stdout + l1.stderr)
  // a2's file now merges a1's section in: its own line is what ann approved
  const l2 = await tm.as('a2', ['land'])
  t.ok(new RegExp(`landed ${id2} as #\\d+`).test(l2.stdout), l2.stdout + l2.stderr)
  // and it says why (TO-FIVE #20)
  t.ok(
    new RegExp(`approval of ${id2} kept for /CONTRACTS.md: .*merged in \\(#\\d+\\)`).test(
      l2.stdout
    ),
    l2.stdout
  )

  // wait for the last land to be final (#19), and wait for a teammate's file with --sync (#11)
  const wf = await tm.as('a2', ['wait-final', '--timeout', '30'])
  t.is(wf.code, 0, wf.stdout + wf.stderr)
  t.ok(/#\d+ final/.test(wf.stdout), wf.stdout)
  const waiting = tm.bgAs('a2', [
    'watch',
    '--path',
    'src/x.js',
    '--count',
    '1',
    '--new',
    '--sync',
    '--timeout',
    '60'
  ])
  const { waitFor } = require('./helpers/team')
  // the waiter has its starting point (a --new wait counts only what lands after it)
  await waitFor(() => /watching main/.test(waiting.output()), 60_000)
  tm.write('a1', 'src/x.js', 'x\n')
  await tm.as('a1', ['land', '-m', 'x'])
  await waitFor(() => waiting.exited(), 60_000)
  t.is(tm.read('a2', 'src/x.js'), 'x\n', waiting.output())

  t.is(
    tm.read('a2', 'CONTRACTS.md'),
    '# contracts\n\n## a1\nloadDay(file) -> Day\n\n## a2\nplan(day) -> Plan\n\n## end\n'
  )

  // a line ann never saw is still caught
  tm.write(
    'a1',
    'CONTRACTS.md',
    '# contracts\n\n## a1\nloadDay(file) -> Day\nextra\n\n## a2\n\n## end\n'
  )
  await tm.as('a1', ['sync'])
  const p3 = await tm.as('a1', ['review', 'ask', '-m', 'a1 extra'])
  const id3 = p3.stdout.match(/: (A\d+)\b/)[1]
  await tm.as('ann', ['review', 'approve', id3])
  tm.write(
    'a1',
    'CONTRACTS.md',
    '# contracts\n\n## a1\nloadDay(file) -> Day\nextra\nsneaky\n\n## a2\nplan(day) -> Plan\n\n## end\n'
  )
  const l3 = await tm.as('a1', ['land'])
  t.absent(/landed A/.test(l3.stdout), l3.stdout)
  t.ok(/content changed since/.test(l3.stdout + l3.stderr), l3.stdout + l3.stderr)
  // a wait for a file you already have waits for a newer change, and its timeout names the
  // one you have (#21; returning early on it misfired in q2-hs-7)
  const here = await tm.as('a2', ['watch', '--path', 'src/x.js', '--count', '1', '--timeout', '4'])
  t.is(here.code, 2, here.stdout + here.stderr)
  t.ok(/already in your files: #\d+ a1 \/src\/x\.js/.test(here.stderr), here.stderr)

  // an open proposal doesn't hold back other files (#22)
  tm.write(
    'a2',
    'CONTRACTS.md',
    tm.read('a2', 'CONTRACTS.md').replace('plan(day) -> Plan', 'plan(day) -> Plan\nplan.trips[]')
  )
  const p4 = await tm.as('a2', ['review', 'ask', '-m', 'trips'])
  const id4 = p4.stdout.match(/: (A\d+)\b/)[1]
  tm.write('a2', 'src/y.js', 'y\n')
  const other = await tm.as('a2', ['land', '-m', 'y'])
  t.ok(/landed #\d+/.test(other.stdout), other.stdout + other.stderr)
  t.ok(
    new RegExp(`${id4} holds /CONTRACTS.md, waiting for review`).test(other.stdout),
    other.stdout
  )
  t.ok(
    tm.read('a2', 'CONTRACTS.md').includes('plan.trips[]'),
    'the proposed edit is still in the worktree'
  )

  // an approved proposal this work went beyond: what was approved lands first, then only the
  // new lines are proposed (#24)
  await tm.as('ann', ['review', 'approve', id4])
  tm.write(
    'a2',
    'CONTRACTS.md',
    tm.read('a2', 'CONTRACTS.md').replace('plan.trips[]', 'plan.trips[]\nplan.unassigned[]')
  )
  tm.write('a2', 'src/z.js', 'z\n')
  const beyond = await tm.as('a2', ['land', '-m', 'z'])
  t.ok(
    new RegExp(`${id4} is approved: landing it as approved first`).test(beyond.stdout),
    beyond.stdout + beyond.stderr
  )
  t.ok(new RegExp(`landed ${id4} as #\\d+`).test(beyond.stdout), beyond.stdout)
  t.ok(/asked ann to review \/CONTRACTS\.md: A\d+/.test(beyond.stdout), beyond.stdout)
  await tm.as('a1', ['sync'])
  const onMain = tm.read('a1', 'CONTRACTS.md')
  t.ok(onMain.includes('plan.trips[]') && !onMain.includes('plan.unassigned[]'), onMain)

  // a failed --check says what failed and which teammates' changes it read (#25)
  await tm.as('a2', ['restore', 'CONTRACTS.md'])
  tm.write('a2', 'src/v.js', 'v\n')
  await tm.as('a2', ['land', '-m', 'v'])
  tm.write('a1', 'src/w.js', 'w\n')
  const failed = await tm.as('a1', [
    'land',
    '-m',
    'w',
    '--check',
    'echo "    at frame (x.js:1:1)"; echo "not ok 1 - boom"; exit 1'
  ])
  t.not(failed.code, 0)
  t.ok(/ ! not ok 1 - boom/.test(failed.stderr), failed.stderr)
  t.absent(/at frame/.test(failed.stderr), 'stack frames left out')
  t.ok(
    /new from teammates since your last sync, read by this check: .*#\d+ a2/.test(failed.stderr),
    failed.stderr
  )
})

// q0m friction: a lead splits with several paths and a spec, the worker sees the spec when it
// starts, `hs task show` has the whole picture, and help and parse mistakes say what to type
test('tasks: split with several paths and a spec, task show, hs help, usage errors (q0m)', async (t) => {
  t.timeout(240_000)
  const tm = await team(t, { files: { 'src/a.js': 'a\n', 'NOTES.md': '# notes\n' } })
  await tm.as('a1', ['sync'])
  await tm.as('a2', ['sync'])

  const made = await tm.as('a1', ['task', 'new', 'CR-2: pricing v2'])
  const id = made.stdout.match(/task (T[0-9a-f]{6})/)[1]
  await tm.as('a1', ['task', 'start', id])
  // `--paths a b,c`: the leads in q0m typed it both ways
  const split = await tm.as('a1', [
    'task',
    'split',
    id,
    'pricing',
    '--paths',
    'src/pricing.js',
    'src/report.js,src/cli.js',
    '--spec',
    'weight: 0.40/kg to 2 kg, 1.00/kg above'
  ])
  t.is(split.code, 0, split.stdout + split.stderr)
  const sub = split.stdout.match(/task (T[0-9a-f]{6})/)[1]

  const long = await tm.as('a1', ['task', 'split', id, 'too much', '--spec', 'x'.repeat(4001)])
  t.is(long.code, 1)
  t.ok(/at most 4000 bytes/.test(long.stderr), long.stderr)

  await tm.as('a2', ['sync'])
  const started = await tm.as('a2', ['task', 'start', sub])
  t.ok(/you lead/.test(started.stdout), started.stdout + started.stderr)
  t.ok(/spec: weight: 0\.40\/kg to 2 kg/.test(started.stdout), started.stdout)

  // --json for scripts (basket-qvac): the board, a start's result, and info
  const board = (await tm.as('a1', ['task', 'list', '--json'])).stdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  const subRow = board.find((r) => r.id === sub)
  t.is(subRow.state, 'led', JSON.stringify(subRow))
  t.is(subRow.lead, 'a2')
  t.alike(subRow.paths, ['/src/pricing.js', '/src/report.js', '/src/cli.js'])
  t.ok(/^weight: 0\.40/.test(subRow.spec), subRow.spec)
  const bare = (await tm.as('a1', ['task', '--json'])).stdout.trim().split('\n')
  t.is(bare.length, board.length, 'hs task --json lists the same board')
  const aside = await tm.as('a1', ['task', 'start', sub, '--if-free', '--no-review', '--json'])
  t.is(aside.code, 0, aside.stderr)
  const res = JSON.parse(aside.stdout)
  t.is(res.task, sub)
  t.is(res.result, 'aside', aside.stdout)
  t.is(res.lead, 'a2')
  t.is(res.reviewer, false)
  t.is(res.you, 'a1')
  // --mine: restart recovery finds the tasks you're on (basket-qvac)
  const mineA2 = (await tm.as('a2', ['task', 'list', '--mine', '--json'])).stdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
  t.ok(
    mineA2.some((r) => r.id === sub && r.role === 'lead'),
    JSON.stringify(mineA2)
  )
  t.ok(mineA2.every((r) => ['lead', 'co-lead', 'also', 'stale'].includes(r.role)))
  const mineA1 = await tm.as('a1', ['task', '--mine'])
  t.absent(new RegExp(sub).test(mineA1.stdout), 'a1 is not on it: ' + mineA1.stdout)
  // a failure with --json still prints an object on stdout
  const bad = await tm.as('a1', ['task', 'start', 'Tffffff', '--json'])
  t.is(bad.code, 1)
  t.ok(/^no task Tffffff/.test(JSON.parse(bad.stdout).error), bad.stdout)
  const renew = JSON.parse((await tm.as('a2', ['task', 'start', sub, '--json'])).stdout)
  t.is(renew.result, 'lead', JSON.stringify(renew))
  const infoJson = JSON.parse((await tm.as('a1', ['info', '--json'])).stdout)
  t.is(infoJson.writable, true)
  t.is(infoJson.handle, 'a1')
  t.ok(
    infoJson.main.seq >= 1 && typeof infoJson.main.hash === 'string',
    JSON.stringify(infoJson.main)
  )
  t.ok(infoJson.invite && infoJson.repo, JSON.stringify(infoJson))

  // q0-v030-1's asks: wait until someone takes a task; a teammate who started after you, or
  // stepped away, is named as such; --if-free stepping away is exit 0
  await tm.as('a1', ['sync'])
  const taken = await tm.as('a1', ['watch', '--task', sub, '--timeout', '20'])
  t.is(taken.code, 0, taken.stderr)
  t.ok(new RegExp(`${sub} taken: a2 leads it`).test(taken.stdout), taken.stdout)
  // it already has a lead: no claim at all, and --if-free makes that exit 0
  const freeOnly = await tm.as('a1', ['task', 'start', sub, '--if-free'])
  t.is(freeOnly.code, 0, 'staying off is what --if-free asked for: ' + freeOnly.stderr)
  t.ok(/you're not on it \(it already had a lead/.test(freeOnly.stdout), freeOnly.stdout)
  // a co-lead who steps away is named as such
  t.is((await tm.as('a1', ['task', 'start', sub, '--with', 'a2'])).code, 0)
  await tm.as('a1', ['task', 'stop', sub])
  const again = await tm.as('a2', ['task', 'start', sub])
  t.ok(
    /standing by to review: a1/.test(again.stdout),
    'the lead sees who stands by: ' + again.stdout
  )

  const shown = await tm.as('a2', ['task', 'show', sub])
  t.is(shown.code, 0, shown.stderr)
  t.ok(
    /paths: \/src\/pricing\.js \/src\/report\.js \/src\/cli\.js/.test(shown.stdout),
    shown.stdout
  )
  t.ok(new RegExp(`subtask of ${id} "CR-2: pricing v2"`).test(shown.stdout), shown.stdout)
  t.ok(/spec: weight/.test(shown.stdout), shown.stdout)
  t.ok(/lead a2/.test(shown.stdout), shown.stdout)

  // no /.hschecks here: the land says nothing verified it (q0m-nogate)
  tm.write('a2', 'src/pricing.js', '// v2\n')
  const landed = await tm.as('a2', ['land', '-m', 'pricing v2', '--done'])
  t.ok(/no checks ran: this repo declares none/.test(landed.stdout), landed.stdout)
  t.ok(new RegExp(`completes ${sub}`).test(landed.stdout), landed.stdout + landed.stderr)
  const seq = landed.stdout.match(/landed #(\d+)/)[1]
  // a reviewer waits for the closing land and takes it in, in one command (q0-v031-1)
  const closed = await tm.as('a1', [
    'watch',
    '--task',
    sub,
    '--until',
    'done',
    '--sync',
    '--timeout',
    '20'
  ])
  t.ok(
    new RegExp(`${sub} done in #${seq} \\(\`hs show ${seq}\` for the diff\\)`).test(closed.stdout),
    closed.stdout + closed.stderr
  )
  t.is(tm.read('a1', 'src/pricing.js'), '// v2\n', 'and synced it in')
  // log --mine: only your own lands
  const mineLog = (await tm.as('a2', ['log', '--mine', '--oneline'])).stdout.trim().split('\n')
  t.ok(mineLog.length >= 1 && mineLog.every((l) => / a2 /.test(l)), mineLog.join('\n'))

  await tm.as('a1', ['sync'])
  const parent = await tm.as('a1', ['task', 'show', id])
  t.ok(new RegExp(`subtask ${sub} "pricing": done #${seq}`).test(parent.stdout), parent.stdout)
  t.ok(/lead a1/.test(parent.stdout), parent.stdout)
  // the spec is on main too, not just in the signal that carried it
  const fromMain = await tm.as('a1', ['task', 'show', sub])
  t.ok(/spec: weight/.test(fromMain.stdout), fromMain.stdout)
  t.ok(new RegExp(`done in #${seq} by a2`).test(fromMain.stdout), fromMain.stdout)

  const helped = await tm.as('a1', ['help', 'task', 'split'])
  t.is(helped.code, 0, helped.stderr)
  t.ok(/hs task split \[flags\] <task> <title>/.test(helped.stdout), helped.stdout)
  const missing = await tm.as('a1', ['task', 'show'])
  t.is(missing.code, 1)
  t.ok(/hs task show needs <task>/.test(missing.stderr), missing.stderr)
  t.ok(/usage: hs task show \[flags\] <task>/.test(missing.stderr), missing.stderr)
  // the repo ABI (lib/abi.js): shown by info; upgrade-repo has nothing to do at the newest
  const info = await tm.as('a1', ['info'])
  t.ok(/^abi\s+1 \(this hs supports up to 1\)/m.test(info.stdout), info.stdout)
  // doctor names this hs's version and each connected peer's (the hs/signal/1 hello)
  const doc = await tm.as('a1', ['doctor'])
  t.ok(/^versions\s+you \S+ \(ABI <= 1\); peers \S+ \(ABI <= 1\)/m.test(doc.stdout), doc.stdout)
  const up = await tm.as('a1', ['upgrade-repo', '--offline'])
  t.ok(/newest this hs supports: nothing to do/.test(up.stdout), up.stdout + up.stderr)
  // --from: the file's text is the spec, so a teammate reads it before the file lands, and
  // watch --new-task prints it (q0b-to5-4)
  tm.write('a1', 'CR-9.md', '# CR-9: weights\n\nPrice by the kilogram.\n')
  const cr = await tm.as('a1', ['task', 'new', '--from', 'CR-9.md'])
  const crId = cr.stdout.match(/task (T[0-9a-f]{6}) "CR-9: weights"/)[1]
  const waited = await tm.as('a2', ['watch', '--new-task', '--timeout', '30'])
  t.ok(
    new RegExp(
      `${crId} "CR-9: weights"[\\s\\S]*spec: # CR-9: weights[\\s\\S]*Price by the kilogram`
    ).test(waited.stdout),
    waited.stdout + waited.stderr
  )
  const asJson = await tm.as('a2', ['watch', '--new-task', '--json', '--timeout', '30'])
  const row = asJson.stdout
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .find((r) => r.id === crId)
  t.ok(row && row.state === 'open' && /Price by the kilogram/.test(row.spec), asJson.stdout)
  const unknown = await tm.as('a1', ['task', 'frob'])
  t.ok(/unknown command "frob" for hs task: one of list, show/.test(unknown.stderr), unknown.stderr)
})
