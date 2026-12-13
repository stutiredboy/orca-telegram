import { atom, Badge, Button, Callout, Card, Heading, Input, Row, Select, Stack, Switch,
  Text, Textarea, env, plugin, read, set, update, type PanelContext, type ReadonlyAtom } from 'orca'
import { localeFor, strings } from './i18n'
import type { Agent, BindingCard, BindingView, Code, Language, Preview, Result, SetupSelection, Snapshot } from './types'
import './protocol'

type ActionScope = { kind: 'preflight' } | { kind: 'issue' | 'submit'; slot?: string } | { kind: 'run' | 'file'; slot: string }
const state = atom<Snapshot | null>(null)
const pending = atom(false)
const pendingAction = atom<{ scope?: ActionScope } | null>(null)
const notice = atom<Code | 'done' | 'bound' | null>(null)
const botDraft = atom('')
const folderDraft = atom('')
const agentDraft = atom<Agent | ''>('')
const ownerDraft = atom('')
const tokenDraft = atom('')
const textDraft = atom('')
const fileDraft = atom('')
const confirmOwnerDraft = atom('')
const selection = atom<SetupSelection | null>(null)
const selected = atom<string | null>(null)
const card = atom<BindingCard | null>(null)
type FilePreview = { file: Preview; deadline: number }
const preview = atom<FilePreview | null>(null)
const secondsLeft = atom(0)
const confirmation = atom<'revoke' | 'reset' | null>(null)
const renderNonce = atom(0)
const runNonce = atom(0)
const fileNonce = atom(0)
const viewGeneration = atom(0)
const stateSequence = atom(0)
const expiry = atom<ReturnType<typeof setTimeout> | null>(null)
type SetupTicket = { id: string; slot?: string; deadline: number; controlsRevokedAt: number; timer?: ReturnType<typeof setTimeout> }
const setupTicket = atom<SetupTicket | null>(null)
const compatibilityLocked = atom(false)
const initialRead = atom(false)
const visibility = atom<ReadonlyAtom<boolean> | null>(null)

function discardSetup(ticket: string): void {
  void Promise.resolve().then(() => plugin.request('private.discardSetup', { ticket })).catch(() => {})
}

function dropSetupTicket(keep?: string): void {
  const ticket = read(setupTicket)
  if (ticket && ticket.id !== keep) {
    clearTimeout(ticket.timer)
    set(setupTicket, null)
    discardSetup(ticket.id)
  }
}

function usableSetup(id: string): boolean {
  const ticket = read(setupTicket)
  return ticket?.id === id && currentSetup(ticket)
}

function currentSetup(ticket: SetupTicket): boolean {
  if (read(setupTicket) !== ticket) return false
  const now = performance.now()
  if (Number.isFinite(now) && now < ticket.deadline && now >= ticket.deadline - 60000) return true
  clearSetupGrant()
  set(notice, 'expired')
  return false
}

function scheduleSetup(ticket: SetupTicket): void {
  const remaining = ticket.deadline - performance.now()
  const timer = setTimeout(() => {
    if (ticket.timer !== timer || !currentSetup(ticket)) return
    scheduleSetup(ticket)
  }, Math.max(1, remaining))
  ticket.timer = timer
}

function setupRevocation(snapshot: Snapshot | null, slot?: string): number {
  const binding = slot === undefined ? undefined : snapshot?.bindings.find((entry) => entry.id === slot)
  return Math.max(snapshot?.controlsRevokedAt ?? 0, binding?.reviewRevokedAt ?? 0)
}

function showSetup(id: string, requestedAt: number, observed: number, revokedAt?: number, slot?: string): boolean {
  dropSetupTicket()
  const deadline = requestedAt + 60000
  const remaining = deadline - performance.now()
  const current = read(state)
  const controlsRevokedAt = revokedAt === undefined ? observed : revokedAt
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > 60000 ||
      !Number.isSafeInteger(controlsRevokedAt) || controlsRevokedAt < setupRevocation(current, slot) ||
      (slot !== undefined && !current?.bindings.some((binding) => binding.id === slot))) {
    discardSetup(id)
    set(notice, 'expired')
    return false
  }
  const ticket: SetupTicket = { id, slot, deadline, controlsRevokedAt }
  set(setupTicket, ticket)
  scheduleSetup(ticket)
  return true
}

function scrubSetup(): void {
  set(tokenDraft, '')
  set(ownerDraft, '')
  set(confirmOwnerDraft, '')
  update(renderNonce, (value) => value + 1)
}

function dropPreview(notify = true): void {
  const value = read(preview)
  const timer = read(expiry)
  if (timer) clearTimeout(timer)
  set(expiry, null)
  set(preview, null)
  set(secondsLeft, 0)
  if (value && notify) cancelTicket(value.file.ticket)
}

function expirePreview(): void {
  dropPreview()
  set(notice, 'expired')
}

function countDown(value: FilePreview): void {
  if (read(preview) !== value) return
  const remaining = value.deadline - performance.now()
  if (!Number.isFinite(remaining) || remaining <= 0) {
    expirePreview()
    return
  }
  const seconds = Math.ceil(remaining / 1000)
  set(secondsLeft, seconds)
  set(expiry, setTimeout(() => countDown(value), Math.max(1, remaining - (seconds - 1) * 1000)))
}

function cancelTicket(ticket: string): void {
  void Promise.resolve().then(() => plugin.request('private.cancelFile', { ticket })).catch(() => {})
}

function clearPending(): void {
  set(pending, false)
  set(pendingAction, null)
}

function clearSetupGrant(keepTicket?: string): void {
  if (read(pendingAction)?.scope?.kind === 'submit') clearPending()
  scrubSetup()
  dropSetupTicket(keepTicket)
  set(selection, null)
  set(card, null)
}

function clearFile(slot: string | null): void {
  const scope = read(pendingAction)?.scope
  if (scope?.kind === 'file' && scope.slot === slot) clearPending()
  set(fileDraft, '')
  update(fileNonce, (value) => value + 1)
  dropPreview()
}

function clearRun(slot: string | null): void {
  const scope = read(pendingAction)?.scope
  if (scope?.kind === 'run' && scope.slot === slot) clearPending()
  set(textDraft, '')
  update(runNonce, (value) => value + 1)
  clearFile(slot)
  set(confirmation, null)
}

function clearAction(keepTicket?: string): void {
  update(viewGeneration, (value) => value + 1)
  clearPending()
  clearSetupGrant(keepTicket)
  clearRun(read(selected))
}

function clearSetup(): void {
  clearAction()
  set(botDraft, '')
  set(folderDraft, '')
  set(agentDraft, '')
}

function rpcFailed(code: Code, initial = false, scope?: ActionScope): void {
  const known = Object.hasOwn(strings('en').messages, code)
  if (initial || code === 'review_required' || !known) {
    set(compatibilityLocked, true)
    clearSetup()
    set(notice, known ? code : 'review_required')
    return
  }
  if (scope?.kind === 'file') clearFile(scope.slot)
  else if (scope?.kind === 'run') clearRun(scope.slot)
  else clearAction()
  set(notice, code)
}

function edit(nonce: number, apply: () => void): void {
  if (nonce === read(renderNonce)) apply()
}

function validSequencePosition(position: number | undefined, sequence: number | undefined): boolean {
  return position === undefined || (sequence !== undefined && Number.isSafeInteger(position) && position >= 0 && position <= sequence)
}

function setState(next: Snapshot, fresh = false): void {
  const prior = read(state)
  if (!next || typeof next.revision !== 'string' ||
      !['unchecked', 'ready', 'review_required'].includes(next.compatibility) ||
      !['auto', 'en', 'zh'].includes(next.language) || !Array.isArray(next.bindings) ||
      (next.lastCode !== null && !Object.hasOwn(strings('en').messages, next.lastCode))) {
    rpcFailed('review_required')
    return
  }
  if (next.sequence !== undefined && (!Number.isSafeInteger(next.sequence) || next.sequence < 0)) {
    rpcFailed('review_required')
    return
  }
  if (prior?.sequence !== undefined && (next.sequence === undefined || next.sequence < prior.sequence)) return
  const revokedAt = next.controlsRevokedAt
  const priorRevocation = prior?.controlsRevokedAt
  if (!validSequencePosition(revokedAt, next.sequence) || next.bindings.some((binding) =>
       !binding || !validSequencePosition(binding.reviewRevokedAt, next.sequence) ||
       !validSequencePosition(binding.filesRevokedAt, next.sequence) || !validSequencePosition(binding.runStartedAt, next.sequence)) ||
      (priorRevocation !== undefined && (revokedAt === undefined || revokedAt < priorRevocation)) ||
      (prior?.sequence !== undefined && next.sequence === prior.sequence &&
       (next.revision !== prior.revision || revokedAt !== priorRevocation))) {
    rpcFailed('review_required')
    return
  }
  const scope = read(pendingAction)?.scope
  const checkRevoked = scope?.kind === 'preflight' && prior !== null && (revokedAt ?? 0) > (priorRevocation ?? 0)
  update(stateSequence, (value) => value + 1)
  set(state, next)
  if (checkRevoked) clearPending()
  if (fresh && !checkRevoked && next.compatibility === 'ready') set(compatibilityLocked, false)
  if (next.compatibility === 'review_required' && (prior?.compatibility !== 'review_required' || fresh) ||
      next.compatibility !== 'ready' && prior?.compatibility === 'ready') {
    set(compatibilityLocked, true)
    clearSetup()
  }
  const ticket = read(setupTicket)
  if (ticket && (ticket.controlsRevokedAt < setupRevocation(next, ticket.slot) ||
      (ticket.slot !== undefined && !next.bindings.some((binding) => binding.id === ticket.slot)))) clearSetupGrant()
  if (scope?.kind === 'issue' && (setupRevocation(next, scope.slot) > setupRevocation(prior, scope.slot) ||
      (scope.slot !== undefined && !next.bindings.some((binding) => binding.id === scope.slot)))) {
    // Let the user replace the request, but let its reply prove it was issued after this revocation.
    set(pending, false)
  }
  const slot = read(selected)
  if (!slot) return
  const previous = prior?.bindings.find((binding) => binding.id === slot)
  const binding = next.bindings.find((entry) => entry.id === slot)
  // A reset can replace a verified run between two delivered snapshots.
  if (!binding || (previous?.verified && (!binding.verified || binding.runStartedAt !== previous.runStartedAt))) {
    clearRun(slot)
    if (!binding) set(selected, null)
  } else if (previous?.upload && (!binding.upload || (binding.filesRevokedAt ?? 0) > (previous.filesRevokedAt ?? 0))) {
    clearFile(slot)
  }
}

function takeToken(): string {
  const value = read(tokenDraft)
  scrubSetup()
  return value
}

function chooseBinding(id: string): void {
  clearAction()
  set(selection, null)
  set(selected, id)
}

async function action<T>(run: () => Promise<Result<T>>, receive?: (value: T) => void, quiet = false, urgent = false,
  scope?: ActionScope, onLate?: (value: T) => void): Promise<void> {
  if (read(pending) && !urgent) return
  const generation = read(viewGeneration)
  const active = { scope }
  const current = () => generation === read(viewGeneration) && (urgent || read(pendingAction) === active)
  if (!urgent) {
    set(pendingAction, active)
    set(pending, true)
  }
  set(notice, null)
  try {
    const result = await run()
    if (!current()) {
      if (result.ok) onLate?.(result.value)
      return
    }
    if (result.ok) {
      receive?.(result.value)
      if (!quiet) set(notice, 'done')
    } else if (scope?.kind !== 'issue' || read(pending) || !['stopped', 'expired'].includes(result.code)) {
      rpcFailed(result.code, false, scope)
    }
  } catch {
    if (current()) rpcFailed('review_required')
  } finally {
    if (!urgent && current()) clearPending()
  }
}

function checkCompatibility(): Promise<void> {
  clearSetup()
  const observed = read(stateSequence)
  return action(async () => {
    const checked = await plugin.request('private.preflight')
    if (!checked.ok) return checked
    return plugin.request('private.state')
  }, (next) => {
    const current = read(state)
    if (observed === read(stateSequence) || next.revision === current?.revision ||
        (next.sequence !== undefined && current?.sequence !== undefined && next.sequence >= current.sequence)) setState(next, true)
  }, true, false, { kind: 'preflight' })
}

export function setup(ctx: PanelContext): () => void {
  let current = true
  let received = false
  set(initialRead, true)
  set(visibility, ctx.visible)
  ctx.subscriptions.push(plugin.on('private.changed', (next) => {
    if (!current || ctx.signal.aborted) return
    received = true
    setState(next)
  }))
  void Promise.resolve().then(() => plugin.request('private.state')).then((reply) => {
    if (!current || ctx.signal.aborted) return
    if (!reply.ok) rpcFailed(reply.code, true)
    else if (!received) setState(reply.value)
    set(initialRead, false)
  }).catch(() => {
    if (current && !ctx.signal.aborted) {
      rpcFailed('review_required', true)
      set(initialRead, false)
    }
  })
  const cleanup = () => {
    if (!current) return
    current = false
    ctx.signal.removeEventListener('abort', cleanup)
    clearSetup()
    set(state, null)
    set(visibility, null)
    set(initialRead, false)
    set(compatibilityLocked, false)
    set(selected, null)
    set(notice, null)
  }
  ctx.signal.addEventListener('abort', cleanup, { once: true })
  if (ctx.signal.aborted) cleanup()
  return cleanup
}

function BindingControls({ binding, language }: { binding: BindingView; language: Language }) {
  const t = strings(localeFor(language, env.locale))
  const busy = read(pending)
  const review = read(card)
  const pendingFile = read(preview)
  const file = pendingFile?.file
  const remaining = read(secondsLeft)
  const confirm = read(confirmation)
  const nonce = read(renderNonce)
  const runDraft = read(runNonce)
  const fileInput = read(fileNonce)
  const runScope = { kind: 'run', slot: binding.id } as const
  const fileScope = { kind: 'file', slot: binding.id } as const
  const run = { id: binding.id, revision: binding.revision }
  const stopped = binding.state === 'stopped' || binding.state === 'blocked'
  const ready = read(state)?.compatibility === 'ready' && !read(compatibilityLocked) && !read(initialRead)
  return (
    <Card title={t.binding}>
      <Stack gap="sm">
        <Badge>{t.statuses[binding.state]}</Badge>
        {binding.pendingCount > 0 ? <Text>{t.pending} {binding.pendingCount}</Text> : null}
        {binding.lastCode ? <Callout tone="warning">{t.messages[binding.lastCode]}</Callout> : null}
        {binding.state === 'listening' ? <Text>{t.waiting}</Text> : null}
        {binding.hasSession ? <Text>{t.chat}</Text> : null}
        <Row gap="sm">
          {stopped && ready ? <Button disabled={busy} onPress={() => {
            if (nonce !== read(renderNonce) || read(pending) || read(compatibilityLocked)) return
            clearAction()
            const requestedAt = performance.now()
            const observed = setupRevocation(read(state), binding.id)
            return action(() => plugin.request('private.review', { id: binding.id }), (value) => {
              if (value.id !== binding.id) discardSetup(value.ticket)
              else if (showSetup(value.ticket, requestedAt, observed, value.controlsRevokedAt, binding.id)) set(card, value)
            }, true, false, { kind: 'issue', slot: binding.id }, (value) => discardSetup(value.ticket))
          }} >{t.review}</Button> : null}
          {!stopped ? <Button onPress={() => {
            clearAction()
            return action(() => plugin.request('private.stop', { id: binding.id }), undefined, false, true)
          }} >{t.stop}</Button> : null}
          <Button onPress={() => { clearAction(); set(confirmation, 'revoke') }} >{t.revoke}</Button>
        </Row>
        {confirm === 'revoke' ? (
          <Row gap="sm">
            <Button tone="danger" onPress={() => {
              clearAction()
              return action(() => plugin.request('private.revoke', { id: binding.id }), undefined, false, true)
            }} >{t.revokeConfirm}</Button>
            <Button onPress={clearAction} >{t.cancel}</Button>
          </Row>
        ) : null}
        {review?.id === binding.id ? (
          <Stack key={'review-' + nonce} gap="sm">
            <Text>{review.bot} · {review.folder} · {review.agent}</Text>
            <Text>{t.owner} {review.ownerId}</Text>
            <Text>{t.tgBot} {review.tgBotId}</Text>
            <Text>{t.drain}</Text>
            <Input label={t.confirmOwner} maxLength={16} onChange={(value) => edit(nonce, () => set(confirmOwnerDraft, value))} />
            <Row gap="sm">
              <Button disabled={busy} onPress={() => {
                if (read(card) !== review || read(pending) || nonce !== read(renderNonce) || !usableSetup(review.ticket)) return
                const ownerId = read(confirmOwnerDraft)
                clearAction(review.ticket)
                return action(() => plugin.request('private.start', { id: binding.id, ticket: review.ticket, ownerId }),
                  () => dropSetupTicket(), false, false, { kind: 'submit', slot: binding.id })
              }} >{t.approve}</Button>
              <Button onPress={() => edit(nonce, () => clearAction())} >{t.cancel}</Button>
            </Row>
          </Stack>
        ) : null}
        {binding.verified && ready ? (
          <Stack gap="sm">
            {binding.chatWindow === 'near' ? <Callout tone="warning">{t.chatNearLimit}</Callout> : null}
            {binding.chatWindow === 'full' ? <Callout tone="warning">{t.chatAtLimit}</Callout> : null}
            <Button disabled={busy} onPress={() => set(confirmation, 'reset')} >{t.newChat}</Button>
            {confirm === 'reset' ? (
              <Stack gap="sm">
                <Text>{t.resetWarning}</Text>
                <Row gap="sm">
                  <Button onPress={() => {
                    clearAction()
                    return action(() => plugin.request('private.resetChat', run), undefined, false, true)
                  }} >{t.reset}</Button>
                  <Button onPress={clearAction} >{t.cancel}</Button>
                </Row>
              </Stack>
            ) : null}
            <Switch label={t.sync} checked={binding.sync} disabled={!binding.hasSession}
              onChange={(on) => action(() => plugin.request('private.setSync', { ...run, on }), undefined, true, true, runScope)} />
            <Switch label={t.mirror} checked={binding.mirror} disabled={!binding.sync}
              onChange={(on) => action(() => plugin.request('private.setMirror', { ...run, on }), undefined, true, true, runScope)} />
            {binding.sync ? <Button disabled={busy} onPress={() =>
              action(() => plugin.request('private.syncNow', run), undefined, false, false, runScope)} >{t.syncNow}</Button> : null}
            <Textarea key={'text-' + runDraft} label={t.manual} maxLength={16384} onChange={(value) => {
              if (runDraft === read(runNonce)) set(textDraft, value)
            }} />
            <Button disabled={busy} onPress={() => {
              if (runDraft !== read(runNonce) || read(pending)) return
              const text = read(textDraft)
              set(textDraft, '')
              update(runNonce, (value) => value + 1)
              return action(() => plugin.request('private.sendText', { ...run, text }), undefined, false, false, runScope)
            }} >{t.send}</Button>
            <Switch label={t.upload} checked={binding.upload} onChange={(on) => {
              if (!on) clearFile(binding.id)
              return action(() => plugin.request('private.setUpload', { ...run, on }), undefined, true, true, fileScope)
            }} />
            {binding.upload ? (
              <Stack key={'file-' + fileInput} gap="sm">
                <Input label={t.file} maxLength={120} onChange={(value) => {
                  if (fileInput === read(fileNonce)) set(fileDraft, value)
                }} />
                <Button disabled={busy} onPress={() => {
                  if (fileInput !== read(fileNonce) || read(pending)) return
                  const name = read(fileDraft)
                  clearFile(binding.id)
                  const requestedAt = performance.now()
                  return action(() => plugin.request('private.prepareFile', { ...run, name }), (value) => {
                    if (read(selected) !== binding.id || !read(state)?.bindings.some((entry) => entry.id === binding.id && entry.upload)) {
                      cancelTicket(value.ticket)
                      return
                    }
                    // Charge the whole RPC to the displayed budget because the worker has its own clock.
                    const display = { file: value, deadline: requestedAt + value.ttlMs }
                    set(preview, display)
                    countDown(display)
                  }, true, false, fileScope, (value) => cancelTicket(value.ticket))
                }} >{t.prepare}</Button>
              </Stack>
            ) : null}
            {file && binding.upload ? (
              <Card title={t.prepare}>
                <Stack gap="sm">
                  <Text>{file.name} · {file.size} {t.bytes}</Text>
                  <Text>{file.bot} · {t.tgBot} {file.tgBotId}</Text>
                  <Text>{t.fullRecipient} {file.ownerId}</Text>
                  <Text>{t.fileNotice}</Text>
                  <Text>{t.fileRemaining(remaining)}</Text>
                  <Row gap="sm">
                    <Button disabled={busy || remaining <= 0} onPress={() => {
                      if (!pendingFile || read(preview) !== pendingFile || read(pending)) return
                      if (performance.now() >= pendingFile.deadline) {
                        expirePreview()
                        return
                      }
                      dropPreview(false)
                      return action(() => plugin.request('private.confirmFile', { ticket: file.ticket }), undefined, false, false, fileScope)
                    }} >{t.confirm}</Button>
                    <Button onPress={() => { if (read(preview) === pendingFile) dropPreview() }} >{t.cancel}</Button>
                  </Row>
                </Stack>
              </Card>
            ) : null}
          </Stack>
        ) : null}
      </Stack>
    </Card>
  )
}

export default function Panel() {
  const visible = read(visibility)
  const ticket = read(setupTicket)
  if (visible && read(visible) && ticket && performance.now() >= ticket.deadline) {
    void Promise.resolve().then(() => { if (read(visibility) === visible) currentSetup(ticket) })
  }
  const current = read(state)
  const language = current?.language ?? 'auto'
  const t = strings(localeFor(language, env.locale))
  const busy = read(pending)
  const message = read(notice)
  const choice = read(selection)
  const chosen = current?.bindings.find((binding) => binding.id === read(selected))
  const nonce = read(renderNonce)
  const ready = current?.compatibility === 'ready' && !read(compatibilityLocked) && !read(initialRead)
  return (
    <Stack gap="md">
      <Heading>{t.title}</Heading>
      <Select label={t.language} value={language} options={[
        { value: 'auto', label: 'Auto' }, { value: 'en', label: 'English' }, { value: 'zh', label: '简体中文' }
      ]} onChange={(value) => action(() => plugin.request('private.setLanguage', { language: value as Language }), undefined, true)} />
      {message ? <Callout tone={message === 'done' || message === 'bound' ? 'success' : 'warning'}>
        {message === 'done' ? t.done : message === 'bound' ? t.bound : t.messages[message]}
      </Callout> : null}
      {!current ? <Text>{t.loading}</Text> : null}
      {!current && read(compatibilityLocked) ? <Button disabled={busy || read(initialRead)} onPress={checkCompatibility}>{t.check}</Button> : null}
      {current ? (
        <Stack gap="sm">
          <Text>{ready ? t.ready : current.compatibility === 'unchecked' && !read(compatibilityLocked) ? t.unchecked : t.incompatible}</Text>
          {current.lastCode ? <Text>{t.messages[current.lastCode]}</Text> : null}
          <Row gap="sm">
            <Button disabled={busy || read(initialRead)} onPress={checkCompatibility} >{ready ? t.retest : t.check}</Button>
            <Button onPress={() => {
              clearAction()
              set(selection, null)
              return action(() => plugin.request('private.stopAll'), undefined, false, true)
            }} >{t.stopAll}</Button>
          </Row>
          {current.bindings.length ? <Select label={t.binding} value={chosen?.id} options={
            current.bindings.map((binding, index) => ({ value: binding.id, label: t.binding + ' ' + (index + 1) + ' · ' + t.statuses[binding.state] }))
          } onChange={chooseBinding} /> : null}
          {chosen ? <BindingControls binding={chosen} language={language} /> : null}
          {ready ? (
            <Card title={t.add}>
              <Stack gap="sm">
                <Input label={t.bot} maxLength={100} value={read(botDraft)} onChange={(value) => { clearAction(); set(botDraft, value) }} />
                <Input label={t.folder} maxLength={64} value={read(folderDraft)} onChange={(value) => { clearAction(); set(folderDraft, value) }} />
                <Select label={t.provider} value={read(agentDraft) || 'unselected'} options={[
                  { value: 'unselected', label: t.selectProvider },
                  { value: 'codex', label: 'Codex' }, { value: 'claude', label: 'Claude' }
                ]} onChange={(value) => { clearAction(); set(agentDraft, value === 'claude' || value === 'codex' ? value : '') }} />
                <Button disabled={busy || read(agentDraft) === ''} onPress={() => {
                  const agent = read(agentDraft)
                  if (!agent || nonce !== read(renderNonce) || read(pending) || read(compatibilityLocked)) return
                  clearAction()
                  const requestedAt = performance.now()
                  const observed = setupRevocation(read(state))
                  return action(() => plugin.request('private.resolveBot', {
                    bot: read(botDraft), folder: read(folderDraft), agent
                  }), (value) => {
                    if (showSetup(value.selection, requestedAt, observed, value.controlsRevokedAt)) set(selection, value)
                  }, true, false, { kind: 'issue' }, (value) => discardSetup(value.selection))
                }} >{t.choose}</Button>
                {choice ? (
                  <Stack key={'bind-' + nonce} gap="sm">
                    <Text>{choice.bot} · {choice.folder} · {choice.agent}</Text>
                    <Input label={t.owner} maxLength={16} onChange={(value) => edit(nonce, () => set(ownerDraft, value))} />
                    <Input label={t.token} type="password" maxLength={145} onChange={(value) => edit(nonce, () => set(tokenDraft, value))} />
                    <Row gap="sm">
                      <Button disabled={busy} onPress={() => {
                        if (read(selection) !== choice || read(pending) || nonce !== read(renderNonce) || !usableSetup(choice.selection)) return
                        const ownerId = read(ownerDraft)
                        const token = takeToken()
                        set(selection, null)
                        if (!ownerId || !token) {
                          rpcFailed('invalid_input')
                          return
                        }
                        return action(() => plugin.request('private.bind', { selection: choice.selection, ownerId, token }), (value) => {
                          chooseBinding(value.id)
                          set(notice, 'bound')
                        }, true, false, { kind: 'submit' })
                      }} >{t.bind}</Button>
                      <Button onPress={() => edit(nonce, () => clearAction())} >{t.cancel}</Button>
                    </Row>
                  </Stack>
                ) : null}
              </Stack>
            </Card>
          ) : null}
        </Stack>
      ) : null}
    </Stack>
  )
}
