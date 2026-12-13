import type { Agent, BindingCard, Language, Preview, Result, SetupSelection, Snapshot } from './types'

type Id = { id: string }
type Run = Id & { revision: string }
type Switch = Run & { on: boolean }
type Reply<T = null> = { output: Result<T> }
type Request<In, Out = null> = { input: In; output: Result<Out> }

declare module 'orca' {
  interface PluginRequests {
    'private.state': Reply<Snapshot>
    'private.preflight': Reply
    'private.resolveBot': Request<{ bot: string; folder: string; agent: Agent }, SetupSelection>
    'private.bind': Request<{ selection: string; ownerId: string; token: string }, Id>
    'private.review': Request<Id, BindingCard>
    'private.start': Request<Id & { ticket: string; ownerId: string }>
    'private.discardSetup': Request<{ ticket: string }>
    'private.stop': Request<Id>
    'private.revoke': Request<Id>
    'private.stopAll': Reply
    'private.resetChat': Request<Run>
    'private.setSync': Request<Switch>
    'private.setMirror': Request<Switch>
    'private.setUpload': Request<Switch>
    'private.syncNow': Request<Run>
    'private.sendText': Request<Run & { text: string }>
    'private.prepareFile': Request<Run & { name: string }, Preview>
    'private.confirmFile': Request<{ ticket: string }>
    'private.cancelFile': Request<{ ticket: string }>
    'private.setLanguage': Request<{ language: Language }>
  }

  interface PluginPanelEvents {
    'private.changed': Snapshot
  }
}
