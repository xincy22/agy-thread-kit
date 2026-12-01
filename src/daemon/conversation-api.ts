/**
 * 官方 `product.v1.ConversationService` HTTP+JSON 客户端。
 */

export interface ConversationMetadata {
  readonly createTime?: string
  readonly projectId?: string
  readonly environmentId?: string
  readonly parentConversationId?: string
  readonly rootConversationId?: string
  readonly tags?: readonly string[]
}

export interface ConversationAnnotations {
  readonly title?: string
  readonly tags?: readonly string[]
  readonly archived?: boolean
  readonly pinned?: boolean
  readonly starred?: boolean
  readonly conversationGroupId?: string
}

export interface ConversationState {
  readonly summary?: string
  readonly runState?: string
  readonly updateTime?: string
}

export interface ConversationRecord {
  readonly id: string
  readonly metadata?: ConversationMetadata
  readonly annotations?: ConversationAnnotations
  readonly state?: ConversationState
}

export interface CreateConversationInput {
  readonly projectId?: string
  readonly environmentId?: string
  readonly title?: string
  readonly tags?: readonly string[]
  readonly model?: string
  readonly prompt?: ReadonlyArray<{ readonly text: string }>
}

export interface ConversationApiClientOptions {
  readonly lsAddress?: string
  readonly csrfToken?: string
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

export class ConversationServiceError extends Error {
  public readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.name = 'ConversationServiceError'
    this.status = status
  }
}

function normalizeLsAddress(raw: string | undefined): string {
  return (raw ?? '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
}

export class ConversationServiceClient {
  private readonly explicitLsAddress?: string
  private readonly explicitCsrfToken?: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: ConversationApiClientOptions = {}) {
    this.explicitLsAddress = options.lsAddress !== undefined ? normalizeLsAddress(options.lsAddress) : undefined
    this.explicitCsrfToken = options.csrfToken !== undefined ? options.csrfToken.trim() : undefined
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? 8000
  }

  private resolveCredentials(): { lsAddress: string; csrfToken: string } {
    const lsAddress =
      this.explicitLsAddress !== undefined
        ? this.explicitLsAddress
        : normalizeLsAddress(process.env.ANTIGRAVITY_LS_ADDRESS)
    const csrfToken =
      this.explicitCsrfToken !== undefined
        ? this.explicitCsrfToken
        : (process.env.ANTIGRAVITY_CSRF_TOKEN ?? '').trim()
    return { lsAddress, csrfToken }
  }

  public isConfigured(): boolean {
    const { lsAddress, csrfToken } = this.resolveCredentials()
    return Boolean(lsAddress && csrfToken && typeof this.fetchImpl === 'function')
  }

  private async call<TRes>(method: string, body: Record<string, unknown>): Promise<TRes> {
    const { lsAddress, csrfToken } = this.resolveCredentials()
    if (!lsAddress || !csrfToken) {
      throw new ConversationServiceError(
        'Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN in sidecar environment',
      )
    }
    const url = `http://${lsAddress}/product.v1.ConversationService/${method}`
    const res = await this.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrfToken,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const text = await res.text()
    let parsed: Record<string, unknown> = {}
    if (text.trim()) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>
      } catch {
        // non-JSON body
      }
    }
    if (!res.ok) {
      const msg =
        (typeof parsed.message === 'string' && parsed.message) ||
        text.trim() ||
        `HTTP ${res.status}`
      throw new ConversationServiceError(`${method} failed: ${msg}`, res.status)
    }
    return parsed as TRes
  }

  public async getConversation(conversationId: string): Promise<ConversationRecord> {
    const res = await this.call<ConversationRecord | { conversation: ConversationRecord }>(
      'GetConversation',
      { conversationId },
    )
    if ('conversation' in res && res.conversation) return res.conversation
    return res as ConversationRecord
  }

  public async listConversationsPage(
    params: {
      pageSize?: number
      pageToken?: string
      projectId?: string
      tags?: readonly string[]
      includeArchived?: boolean
    } = {},
  ): Promise<{ conversations: ConversationRecord[]; nextPageToken?: string }> {
    const res = await this.call<{ conversations?: ConversationRecord[]; nextPageToken?: string }>(
      'ListConversations',
      {
        pageSize: params.pageSize ?? 50,
        includeArchived: Boolean(params.includeArchived),
        ...(params.pageToken ? { pageToken: params.pageToken } : {}),
        ...(params.projectId ? { projectId: params.projectId } : {}),
        ...(params.tags && params.tags.length > 0 ? { tags: params.tags } : {}),
      },
    )
    return {
      conversations: Array.isArray(res.conversations) ? res.conversations : [],
      nextPageToken: typeof res.nextPageToken === 'string' && res.nextPageToken ? res.nextPageToken : undefined,
    }
  }

  public async listConversations(
    params: { pageSize?: number; projectId?: string; tags?: readonly string[]; includeArchived?: boolean } = {},
  ): Promise<ConversationRecord[]> {
    const page = await this.listConversationsPage(params)
    return page.conversations
  }

  public async createConversation(input: CreateConversationInput): Promise<ConversationRecord> {
    const res = await this.call<{ conversation?: ConversationRecord }>('CreateConversation', {
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.environmentId ? { environmentId: input.environmentId } : {}),
      ...(input.title ? { title: input.title } : {}),
      ...(input.tags && input.tags.length > 0 ? { tags: input.tags } : {}),
      ...(input.model ? { model: input.model } : {}),
      ...(input.prompt && input.prompt.length > 0 ? { prompt: input.prompt } : {}),
    })
    if (!res.conversation?.id) {
      throw new ConversationServiceError('CreateConversation returned an empty conversation id')
    }
    return res.conversation
  }

  public async updateConversation(
    conversationId: string,
    annotations: ConversationAnnotations,
  ): Promise<ConversationRecord> {
    const res = await this.call<ConversationRecord | { conversation: ConversationRecord }>(
      'UpdateConversation',
      { conversationId, annotations },
    )
    if ('conversation' in res && res.conversation) return res.conversation
    return res as ConversationRecord
  }

  public async deleteConversation(conversationId: string): Promise<void> {
    await this.call<Record<string, unknown>>('DeleteConversation', { conversationId })
  }
}
