import type { Context } from '@deepseek-ai/cordis'
import type { SessionHeader, SessionId } from '@deepseek-ai/dsh-session'
import type { EmbeddedSdkSessionScope } from './server.ts'

interface OwnershipUnit {
  loadAll(): Promise<{ tables: Record<string, Record<string, unknown>> }>
  putRecord(table: string, key: string, value: unknown): Promise<void>
}

const ROOT_RECORD = 'embedded-sdk-root'
const ROOT_ID = /^[a-zA-Z0-9_-]{1,128}$/

/** Durable root ownership for one embedded, deployment-owned SDK adapter. */
export class EmbeddedSdkOwnership implements EmbeddedSdkSessionScope {
  private readonly pending = new Map<string, Promise<void>>()
  private readonly webCreations = new Map<SessionId, number>()
  private readonly uncertain = new Set<string>()

  private constructor(
    private readonly ctx: Context,
    private readonly unit: OwnershipUnit,
    private readonly roots: Set<string>,
  ) {}

  /**
   * Read this adapter's root records before opening either request surface.
   * @param ctx - Host providing live and persisted Session headers.
   * @param unit - Dedicated durable unit with a `roots` table.
   * @returns The authority that must be shared by the Host's admission paths.
   */
  static async open(ctx: Context, unit: OwnershipUnit): Promise<EmbeddedSdkOwnership> {
    if (ctx.get('sessions') === undefined || ctx.get('sessionPersistence') === undefined) {
      throw new Error('embedded SDK ownership requires Session storage and persistence')
    }
    const { tables } = await unit.loadAll()
    const roots = new Set<string>()
    for (const [id, value] of Object.entries(tables.roots ?? {})) {
      if (!ROOT_ID.test(id) || value !== ROOT_RECORD) throw new Error('invalid embedded SDK root ownership record')
      roots.add(id)
    }
    return new EmbeddedSdkOwnership(ctx, unit, roots)
  }

  /**
   * Check only a committed root for SDK writes and monitoring.
   * @param sessionId - The root identity proposed by the SDK adapter.
   * @returns Whether this adapter durably owns the root.
   */
  ownsRoot(sessionId: string): boolean { return this.roots.has(sessionId) }

  /**
   * Include pending or uncertain claims when fencing other creators.
   * @param sessionId - The root targeted by a different Host surface.
   * @returns Whether that surface must not create or adopt the identity.
   */
  reservesRoot(sessionId: string): boolean {
    return this.roots.has(sessionId) || this.pending.has(sessionId) || this.uncertain.has(sessionId)
  }

  /**
   * Hold an ordinary Web creation or adoption against a concurrent SDK reservation.
   * @param sessionId - identity the Web operation may publish.
   * @param create - operation that settles after creation or adoption completes.
   * @returns the result of the guarded operation.
   */
  async withWebCreation<T>(sessionId: SessionId, create: () => Promise<T>): Promise<T> {
    this.webCreations.set(sessionId, (this.webCreations.get(sessionId) ?? 0) + 1)
    try {
      return await create()
    } finally {
      const remaining = (this.webCreations.get(sessionId) ?? 1) - 1
      if (remaining === 0) this.webCreations.delete(sessionId)
      else this.webCreations.set(sessionId, remaining)
    }
  }

  /**
   * Assign an unoccupied root before the adapter begins user work. The Host
   * must exclude concurrent non-SDK creators of this ID while it is reserved.
   * @param sessionId - The caller's root Session identity.
   */
  async reserveRoot(sessionId: SessionId): Promise<void> {
    if (!ROOT_ID.test(sessionId)) throw new Error('invalid embedded SDK root Session ID')
    if (this.roots.has(sessionId)) return
    if (this.webCreations.has(sessionId)) throw new Error('Session already has a Web creation in progress')
    const existing = this.pending.get(sessionId)
    if (existing !== undefined) return existing
    if (this.uncertain.has(sessionId)) throw new Error('embedded SDK root ownership requires recovery')
    const claim = this.persistNewRoot(sessionId)
    this.pending.set(sessionId, claim)
    try {
      await claim
    } finally {
      this.pending.delete(sessionId)
    }
  }

  private async persistNewRoot(id: SessionId): Promise<void> {
    if (await this.readHeader(id) !== undefined) throw new Error('Session already exists outside SDK scope')
    try {
      await this.unit.putRecord('roots', String(id), ROOT_RECORD)
    } catch (error) {
      // A failed acknowledgement is not proof the record did not reach storage.
      this.uncertain.add(id)
      throw error
    }
    this.roots.add(id)
  }

  /**
   * Authorize request-view reads by the Session's durable lineage, not its ID spelling.
   * @param sessionId - A root or descendant requested by the adapter.
   * @returns False for absent or unrelated Sessions and invalid lineage.
   */
  async canRead(sessionId: SessionId): Promise<boolean> {
    const seen = new Set<SessionId>()
    let current: SessionId | undefined = sessionId
    while (current !== undefined && !seen.has(current)) {
      if (this.ownsRoot(current)) return true
      seen.add(current)
      current = (await this.readHeader(current))?.parentSession
    }
    return false
  }

  private async readHeader(id: SessionId): Promise<SessionHeader | undefined> {
    const live = this.ctx.get('sessions')?.get(id)
    if (live !== undefined) return live.header
    const persistence = this.ctx.get('sessionPersistence')
    if (persistence === undefined) throw new Error('embedded SDK ownership lost Session persistence')
    return (await persistence.stat(id))?.header
  }
}
