import { atom, Badge, Button, Callout, Card, Heading, Input, Row, Select, Stack, Switch,
  Text, Textarea, env, plugin, read, set, update, type PanelContext } from 'orca'
import { localeFor, strings } from './i18n'
import type { Agent, BindingCard, BindingView, Code, Language, Preview, Result, Snapshot } from './types'
import './protocol'

const state = atom<Snapshot | null>(null)
const pending = atom(false)
const notice = atom<Code | 'done' | 'bound' | null>(null)
const botDraft = atom('')
const folderDraft = atom('')
const agentDraft = atom<Agent>('codex')
const ownerDraft = atom('')
const tokenDraft = atom('')
const textDraft = atom('')
const fileDraft = atom('')
const confirmOwnerDraft = atom('')
const selection = atom<{ selection: string; bot: string; folder: string; agent: Agent } | null>(null)
const selected = atom<string | null>(null)
const card = atom<BindingCard | null>(null)
type FilePreview = { file: Preview; deadline: number }
const preview = atom<FilePreview | null>(null)
const secondsLeft = atom(0)
const confirmation = atom<'revoke' | 'reset' | null>(null)
const renderNonce = atom(0)
const viewGeneration = atom(0)
const stateSequence = atom(0)
const expiry = atom<ReturnType<typeof setTimeout> | null>(null)

function scrub(): void {
  set(tokenDraft, '')
  set(textDraft, '')
  set(ownerDraft, '')
  set(confirmOwnerDraft, '')
  set(fileDraft, '')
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

function clearAction(): void {
  update(viewGeneration, (value) => value + 1)
  set(pending, false)
  scrub()
  dropPreview()
  set(selection, null)
  set(card, null)
  set(confirmation, null)
}

function clearSetup(): void {
  clearAction()
  set(botDraft, '')
  set(folderDraft, '')
  set(agentDraft, 'codex')
}

function rpcFailed(code: Code): void {
  clearSetup()
  const current = read(state)
  if (current && code === 'review_required') set(state, { ...current, compatibility: 'review_required' })
  set(notice, code)
}

function edit(nonce: number, apply: () => void): void {
  if (nonce === read(renderNonce)) apply()
}

function setState(next: Snapshot): void {
  const prior = read(state)
  update(stateSequence, (value) => value + 1)
  set(state, next)
  if (next.compatibility !== 'ready' && prior?.compatibility === 'ready') {
    clearSetup()
  }
  const id = read(selected)
  if (id && !next.bindings.some((binding) => binding.id === id)) {
    clearAction()
    set(selected, null)
  }
  const wasRunning = prior?.bindings.some((binding) => binding.id === id && binding.verified)
  const stillRunning = next.bindings.some((binding) => binding.id === id && binding.verified)
  const wasUpload = prior?.bindings.some((binding) => binding.id === id && binding.upload)
  const stillUpload = next.bindings.some((binding) => binding.id === id && binding.upload)
  if ((wasRunning && !stillRunning) || (wasUpload && !stillUpload)) clearAction()
}

function takeToken(): string {
  const value = read(tokenDraft)
  scrub()
  return value
}

function chooseBinding(id: string): void {
  clearAction()
  set(selection, null)
  set(selected, id)
}

async function action<T>(run: () => Promise<Result<T>>, receive?: (value: T) => void, quiet = false, urgent = false): Promise<void> {
  if (read(pending) && !urgent) return
  const generation = read(viewGeneration)
  if (!urgent) set(pending, true)
  set(notice, null)
  try {
    const result = await run()
    if (generation !== read(viewGeneration)) return
    if (result.ok) {
      receive?.(result.value)
      if (!quiet) set(notice, 'done')
    } else {
      rpcFailed(result.code)
    }
  } catch {
    if (generation === read(viewGeneration)) rpcFailed('review_required')
  } finally {
    if (!urgent && generation === read(viewGeneration)) set(pending, false)
  }
}

export function setup(ctx: PanelContext): () => void {
  let current = true
  let received = false
  ctx.subscriptions.push(plugin.on('private.changed', (next) => {
    if (!current || ctx.signal.aborted) return
    received = true
    setState(next)
  }))
  void Promise.resolve().then(() => plugin.request('private.state')).then((reply) => {
    if (!current || received || ctx.signal.aborted) return
    if (reply.ok) setState(reply.value)
    else rpcFailed(reply.code)
  }).catch(() => {
    if (current && !received && !ctx.signal.aborted) rpcFailed('review_required')
  })
  const cleanup = () => {
    if (!current) return
    current = false
    ctx.signal.removeEventListener('abort', cleanup)
    clearSetup()
    set(state, null)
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
  const run = { id: binding.id, revision: binding.revision }
  const stopped = binding.state === 'stopped' || binding.state === 'blocked'
  const ready = read(state)?.compatibility === 'ready'
  return (
    <Card title={t.binding}>
      <Stack gap="sm">
        <Badge>{t.statuses[binding.state]}</Badge>
        {binding.pendingCount > 0 ? <Text>{t.pending} {binding.pendingCount}</Text> : null}
        {binding.lastCode ? <Callout tone="warning">{t.messages[binding.lastCode]}</Callout> : null}
        {binding.state === 'listening' ? <Text>{t.waiting}</Text> : null}
        {binding.hasSession ? <Text>{t.chat}</Text> : null}
        <Row gap="sm">
          {stopped && ready ? <Button disabled={busy} onPress={() =>
            action(() => plugin.request('private.review', { id: binding.id }), (value) => set(card, value), true)} >{t.review}</Button> : null}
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
                if (read(card) !== review) return
                const ownerId = read(confirmOwnerDraft)
                clearAction()
                return action(() => plugin.request('private.start', { id: binding.id, ticket: review.ticket, ownerId }))
              }} >{t.approve}</Button>
              <Button onPress={clearAction} >{t.cancel}</Button>
            </Row>
          </Stack>
        ) : null}
        {binding.verified && ready ? (
          <Stack key={'entry-' + nonce} gap="sm">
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
              onChange={(on) => action(() => plugin.request('private.setSync', { ...run, on }), undefined, true, true)} />
            <Switch label={t.mirror} checked={binding.mirror} disabled={!binding.sync}
              onChange={(on) => action(() => plugin.request('private.setMirror', { ...run, on }), undefined, true, true)} />
            {binding.sync ? <Button disabled={busy} onPress={() =>
              action(() => plugin.request('private.syncNow', run))} >{t.syncNow}</Button> : null}
            <Textarea label={t.manual} maxLength={16384} onChange={(value) => edit(nonce, () => set(textDraft, value))} />
            <Button disabled={busy} onPress={() => {
              const text = read(textDraft)
              scrub()
              return action(() => plugin.request('private.sendText', { ...run, text }))
            }} >{t.send}</Button>
            <Switch label={t.upload} checked={binding.upload} onChange={(on) => {
              if (!on) clearAction()
              return action(() => plugin.request('private.setUpload', { ...run, on }), undefined, true, true)
            }} />
            {binding.upload ? (
              <Stack gap="sm">
                <Input label={t.file} maxLength={120} onChange={(value) => edit(nonce, () => set(fileDraft, value))} />
                <Button disabled={busy} onPress={() => {
                  const name = read(fileDraft)
                  scrub()
                  dropPreview()
                  const view = read(viewGeneration)
                  const requestedAt = performance.now()
                  return action(async () => {
                    const result = await plugin.request('private.prepareFile', { ...run, name })
                    if (result.ok && view !== read(viewGeneration)) cancelTicket(result.value.ticket)
                    return result
                  }, (value) => {
                    if (read(selected) !== binding.id || !read(state)?.bindings.some((entry) => entry.id === binding.id && entry.upload)) {
                      cancelTicket(value.ticket)
                      return
                    }
                    // Charge the whole RPC to the displayed budget because the worker has its own clock.
                    const display = { file: value, deadline: requestedAt + value.ttlMs }
                    set(preview, display)
                    countDown(display)
                  }, true)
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
                      return action(() => plugin.request('private.confirmFile', { ticket: file.ticket }))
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
  const current = read(state)
  const language = current?.language ?? 'auto'
  const t = strings(localeFor(language, env.locale))
  const busy = read(pending)
  const message = read(notice)
  const choice = read(selection)
  const chosen = current?.bindings.find((binding) => binding.id === read(selected))
  const nonce = read(renderNonce)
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
      {current ? (
        <Stack gap="sm">
          <Text>{current.compatibility === 'ready' ? t.ready : current.compatibility === 'unchecked' ? t.unchecked : t.incompatible}</Text>
          {current.lastCode ? <Text>{t.messages[current.lastCode]}</Text> : null}
          <Row gap="sm">
            <Button disabled={busy} onPress={() => {
              clearSetup()
              const observed = read(stateSequence)
              return action(async () => {
                const checked = await plugin.request('private.preflight')
                if (!checked.ok) return checked
                return plugin.request('private.state')
              }, (next) => { if (observed === read(stateSequence)) setState(next) }, true)
            }} >{current.compatibility === 'ready' ? t.retest : t.check}</Button>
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
          {current.compatibility === 'ready' ? (
            <Card title={t.add}>
              <Stack gap="sm">
                <Input label={t.bot} maxLength={100} value={read(botDraft)} onChange={(value) => { clearAction(); set(botDraft, value) }} />
                <Input label={t.folder} maxLength={64} value={read(folderDraft)} onChange={(value) => { clearAction(); set(folderDraft, value) }} />
                <Select label={t.provider} value={read(agentDraft)} options={[
                  { value: 'codex', label: 'Codex' }, { value: 'claude', label: 'Claude' }
                ]} onChange={(value) => { clearAction(); set(agentDraft, value === 'claude' ? 'claude' : 'codex') }} />
                <Button disabled={busy} onPress={() => {
                  scrub()
                  set(selection, null)
                  return action(() => plugin.request('private.resolveBot', {
                    bot: read(botDraft), folder: read(folderDraft), agent: read(agentDraft)
                  }), (value) => set(selection, value), true)
                }} >{t.choose}</Button>
                {choice ? (
                  <Stack key={'bind-' + nonce} gap="sm">
                    <Text>{choice.bot} · {choice.folder} · {choice.agent}</Text>
                    <Input label={t.owner} maxLength={16} onChange={(value) => edit(nonce, () => set(ownerDraft, value))} />
                    <Input label={t.token} type="password" maxLength={145} onChange={(value) => edit(nonce, () => set(tokenDraft, value))} />
                    <Row gap="sm">
                      <Button disabled={busy} onPress={() => {
                        if (read(selection) !== choice) return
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
                        }, true)
                      }} >{t.bind}</Button>
                      <Button onPress={clearAction} >{t.cancel}</Button>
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
