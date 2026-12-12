import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import { BridgeEngine, type BridgeDeps } from './bridge-engine'
import { VerifiedCli } from './cli-transport'
import { LocalOrca } from './orca-cli'
import { parseAgent, parseBot, parseFolder, slotId } from './private-state'
import { HttpTelegramClient } from './telegram-api'
import { ownerId, textInput, tokenBotId } from './telegram-input'
import { codeOf, exact, fail, type Language } from './types'
import './protocol'

const PANEL = 'telegram-private'
type Caller = { panel: string; signal: AbortSignal }

function panelOf(context: PanelRequestContext): Caller {
  if (context.panel.surface !== 'panel' || context.panel.contributionId !== PANEL ||
      typeof context.panel.id !== 'string' || !context.panel.id || context.signal.aborted) fail('denied')
  return { panel: context.panel.id, signal: context.signal }
}

function noInput(input: unknown): void {
  if (input !== null && input !== undefined) fail('invalid_input')
}

function ticket(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{32}(?![\s\S])/u.test(value)) fail('invalid_input')
  return value
}

function readOwner(value: unknown): string {
  return ownerId(value) ?? fail('invalid_input')
}

function str(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.length || value.length > max) fail('invalid_input')
  return value
}

function lang(value: unknown): Language {
  if (value !== 'auto' && value !== 'en' && value !== 'zh') fail('invalid_input')
  return value
}

export function createWorker(dependencies?: BridgeDeps) {
  let engine: BridgeEngine | undefined
  let disconnect: (() => void) | undefined

  function activate(orca: OrcaWorkerApi): Promise<void> {
    const retired = new Set<string>()
    const cli = new VerifiedCli(process.ppid, () => active.pulse(), () => active.invalidate())
    const active: BridgeEngine = new BridgeEngine(orca, dependencies ?? {
      telegram: new HttpTelegramClient(), orca: new LocalOrca(cli, retired, new Set()), retired
    })
    engine = active
    disconnect = () => active.invalidate()
    process.on('disconnect', disconnect)
    const ready = active.init()
    const register = <K extends keyof PluginRequests>(
      name: K,
      run: (input: PluginRequestInput<K>, caller: Caller) => unknown | Promise<unknown>,
      immediate = false
    ) => {
      orca.panels.handle(name, async (input, context) => {
        try {
          const caller = panelOf(context)
          if (!immediate) await ready
          if (caller.signal.aborted) fail('stopped')
          const value = await run(input, caller)
          if (caller.signal.aborted) fail('stopped')
          return { ok: true, value: value ?? null } as PluginRequestOutput<K>
        } catch (error) {
          return { ok: false, code: codeOf(error, 'storage_failed') } as PluginRequestOutput<K>
        }
      })
    }

    register('private.state', (input) => {
      noInput(input)
      return active.state()
    })
    register('private.preflight', (input, caller) => {
      noInput(input)
      return active.preflight(caller)
    })
    register('private.resolveBot', (input, caller) => {
      const value = exact(input, ['bot', 'folder', 'agent'])
      return active.resolveBot(parseBot(value.bot), parseFolder(value.folder), parseAgent(value.agent), caller)
    })
    register('private.bind', (input, caller) => {
      const value = exact(input, ['selection', 'ownerId', 'token'])
      const token = str(value.token, 145)
      if (!tokenBotId(token)) fail('invalid_input')
      return active.bind(ticket(value.selection), readOwner(value.ownerId), token, caller)
    })
    register('private.review', (input, caller) => active.review(slotId(exact(input, ['id']).id), caller))
    register('private.start', (input, caller) => {
      const value = exact(input, ['id', 'ticket', 'ownerId'])
      return active.start(slotId(value.id), ticket(value.ticket), readOwner(value.ownerId), caller)
    })
    register('private.stop', (input) => active.stop(slotId(exact(input, ['id']).id)), true)
    register('private.revoke', async (input) => {
      const id = slotId(exact(input, ['id']).id)
      active.stop(id)
      await ready
      await active.revoke(id)
    }, true)
    register('private.stopAll', (input) => {
      noInput(input)
      active.stopAll()
    }, true)
    register('private.resetChat', (input, caller) => {
      const value = exact(input, ['id', 'revision'])
      return active.resetChat(slotId(value.id), ticket(value.revision), caller)
    })
    for (const [request, flag] of [
      ['private.setSync', 'sync'], ['private.setMirror', 'mirror'], ['private.setUpload', 'upload']
    ] as const) {
      register(request, (input, caller) => {
        const value = exact(input, ['id', 'revision', 'on'])
        if (typeof value.on !== 'boolean') fail('invalid_input')
        return active.setFlag(slotId(value.id), ticket(value.revision), flag, value.on, caller)
      })
    }
    register('private.syncNow', (input, caller) => {
      const value = exact(input, ['id', 'revision'])
      return active.syncNow(slotId(value.id), ticket(value.revision), caller)
    })
    register('private.sendText', (input, caller) => {
      const value = exact(input, ['id', 'revision', 'text'])
      const text = textInput(value.text)
      if (!text) fail('invalid_input')
      return active.sendText(slotId(value.id), ticket(value.revision), text, caller)
    })
    register('private.prepareFile', (input, caller) => {
      const value = exact(input, ['id', 'revision', 'name'])
      return active.prepareFile(slotId(value.id), ticket(value.revision), str(value.name, 120), caller)
    })
    register('private.confirmFile', (input, caller) => active.confirmFile(ticket(exact(input, ['ticket']).ticket), caller))
    register('private.cancelFile', (input, caller) => active.cancelFile(ticket(exact(input, ['ticket']).ticket), caller), true)
    register('private.setLanguage', (input) => active.setLanguage(lang(exact(input, ['language']).language)))
    orca.commands.register('telegram-private.stop', (args, context) => {
      if ((args !== undefined && args !== null) || context.signal.aborted) return 'invalid_input'
      active.stopAll()
      return 'stopped'
    })
    orca.storage.onDidChange(({ key }) => active.indexChanged(key))
    orca.settings.onDidChange(({ key }) => {
      if (key === 'language') void ready.then(() => active.refreshLanguage()).catch(() => {})
    })
    return ready
  }

  function deactivate(): void {
    engine?.dispose()
    engine = undefined
    if (disconnect) process.removeListener('disconnect', disconnect)
    disconnect = undefined
  }

  return { default: activate, deactivate }
}

const production = createWorker()
export default production.default
export const deactivate = production.deactivate
