import type {
  ClientStateSnapshot,
  ConversationSummary,
  FeatureId,
  ForestResult,
} from '../../core/types.ts'
import type { PopoverManager } from '../components/popover.ts'
import type { ToastController } from '../components/toast.ts'
import type { HostBridge } from '../host-bridge.ts'
import type { UiStrings } from '../i18n.ts'
import type { RpcClient } from '../rpc-client.ts'

export interface UiContext {
  readonly doc: Document
  readonly win: Window
  readonly host: HostBridge
  readonly rpc: RpcClient
  readonly toast: ToastController
  readonly popovers: PopoverManager
  readonly getState: () => ClientStateSnapshot
  readonly applyState: (next: ClientStateSnapshot) => void
  readonly getStrings: () => UiStrings
  readonly getConversationsAndForest: () => {
    readonly conversations: readonly ConversationSummary[]
    readonly forest: ForestResult
  }
  readonly syncAll: () => void
}

/**
 * 独立功能模块契约：每个文件只负责一项能力，互相零直接引用，可由开关控制实时挂载或卸载。
 */
export interface FeatureModule {
  readonly id: FeatureId
  mount?: (ctx: UiContext) => void
  sync: (ctx: UiContext) => void
  unmount: (ctx: UiContext) => void
}
