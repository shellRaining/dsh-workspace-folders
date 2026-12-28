/**
 * Workspace folders, Host half: the `workspaceFolders` Remote namespace over
 * one storage domain (`workspace_folders` under the Harness storages root).
 * Each call applies one change and answers the whole state, so several
 * browsers editing at once never overwrite each other's folders.
 *
 * A folder belongs to a Workspace id. Its record also keeps a directory, for
 * the two cases an id cannot answer: records written on DSH 0.3, which named
 * only the directory, and a Workspace that is removed and added again, which
 * gets a new id. The version stays 1 and the added fields are optional, so
 * the DSH 0.3 releases of this package still open the file.
 */
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { FOLDER_NAME_MAX_LENGTH, type WorkspaceFolder, type WorkspaceFolderState } from './types.ts'

export type { WorkspaceFolder, WorkspaceFolderState } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Host owner of the `workspaceFolders` Remote namespace. */
    workspaceFolders: WorkspaceFoldersController
  }
}

/** A stored folder record; the table key is the folder id. */
interface StoredFolder {
  /** Main directory of the owner when the folder was created, or when the owner was removed. */
  readonly workspacePath: string
  readonly name: string
  readonly createdAt: number
  /** The owning Workspace; absent from a record written on DSH 0.3. */
  readonly workspaceId?: string
  /** Since when no registered Workspace owns the folder, in epoch milliseconds. */
  readonly releasedAt?: number
}

/** One KV table of the domain, as far as this owner uses it. */
interface FolderTable<V> {
  get(key: string): V | undefined
  entries(): IterableIterator<[string, V]>
  put(key: string, value: V): Promise<void>
  delete(key: string): Promise<boolean>
  deleteMany(keys: readonly string[]): Promise<number>
}

/** The opened domain: folder records and Session memberships (Session id to folder id). */
interface FolderDomain {
  table(name: 'folders'): FolderTable<StoredFolder>
  table(name: 'members'): FolderTable<string>
  close(): Promise<void>
}

/** The Host `storageDomain` facility, reduced to the one call this owner makes. */
interface FolderStorage {
  open(spec: typeof folderDomain): Promise<FolderDomain>
}

/** A registered Workspace, as far as this owner reads it. */
interface RegisteredWorkspace {
  readonly id: string
  readonly defaultEnvironmentId: string
  /** ISO-8601 instant of the registration. */
  readonly createdAt: string
}

/** The Host `workspaceRegistry`, reduced to the reads this owner makes. */
interface WorkspaceRegistry {
  get(id: string): RegisteredWorkspace | undefined
  list(): readonly RegisteredWorkspace[]
  resolveBySession(sessionId: string): RegisteredWorkspace | undefined
  readonly environments: { mainDirectory(environmentId: string): string }
}

/** One durable write of any storage domain, as `domain/changed` reports it. */
interface DomainChange {
  readonly domain: string
  readonly table: string
  readonly key: string
  readonly operation: 'put' | 'deleted'
}

/** The Host facilities of this owner; the upstream manifest does not depend on the packages declaring them. */
interface FolderHost {
  readonly storageDomain: FolderStorage
  readonly workspaceRegistry: WorkspaceRegistry
  on(name: 'domain/changed', listener: (change: DomainChange) => void): unknown
}

/**
 * Parsers the domain loader validates stored records with. A failing record
 * fails the open loudly: folders are user data, so nothing is skipped.
 */
const storedFolder = {
  parse(raw: unknown): StoredFolder {
    if (typeof raw !== 'object' || raw === null) throw new TypeError('folder record is not an object')
    const { workspacePath, name, createdAt, workspaceId, releasedAt } = raw as Record<string, unknown>
    if (typeof workspacePath !== 'string' || workspacePath === '') throw new TypeError('folder workspacePath is invalid')
    if (typeof name !== 'string' || name.trim() === '') throw new TypeError('folder name is invalid')
    if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) throw new TypeError('folder createdAt is invalid')
    if (workspaceId !== undefined && (typeof workspaceId !== 'string' || workspaceId === '')) throw new TypeError('folder workspaceId is invalid')
    if (releasedAt !== undefined && (typeof releasedAt !== 'number' || !Number.isFinite(releasedAt))) throw new TypeError('folder releasedAt is invalid')
    return {
      workspacePath, name, createdAt,
      ...workspaceId === undefined ? {} : { workspaceId },
      ...releasedAt === undefined ? {} : { releasedAt },
    }
  },
}

const storedMember = {
  parse(raw: unknown): string {
    if (typeof raw !== 'string' || raw === '') throw new TypeError('folder membership is invalid')
    return raw
  },
}

const folderDomain = {
  name: 'workspace_folders',
  version: 1,
  tables: {
    folders: { valueSchema: storedFolder },
    members: { valueSchema: storedMember },
  },
} as const

/** Longest accepted Session id. */
const IDENTITY_MAX_LENGTH = 4096

function invalid(message: string): RemoteError<'workspaceFolders/invalid'> {
  return new RemoteError('workspaceFolders/invalid', message, {})
}

function notFound(): RemoteError<'workspaceFolders/not-found'> {
  return new RemoteError('workspaceFolders/not-found', 'The folder no longer exists', {})
}

function identity(value: string, label: string): string {
  if (value === '' || value.length > IDENTITY_MAX_LENGTH) throw invalid(`${label} is invalid`)
  return value
}

function folderName(value: string): string {
  const name = value.trim()
  if (name === '' || name.length > FOLDER_NAME_MAX_LENGTH) throw invalid('Folder name is blank or too long')
  return name
}

/** A fresh folder id: 96 random bits in hex. */
function folderId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** Host service backing the `workspaceFolders` Remote namespace. */
export default class WorkspaceFoldersController extends TypertRemoteService {
  static inject = ['typert', 'storageDomain', 'workspaceRegistry']

  private readonly registry: WorkspaceRegistry
  /** Current main directory of every registered Workspace; a removal reports only the id. */
  private readonly directories = new Map<string, string>()
  /** The opened domain, once every folder has an owner or the time it lost one. */
  private readonly ready: Promise<FolderDomain>
  /** Operations run one at a time, so a uniqueness or existence check still holds when its write lands. */
  private queue: Promise<unknown> = Promise.resolve()

  /** @param ctx - Host context carrying the storage domain facility and the Workspace registry. */
  constructor(ctx: Context) {
    super(ctx, 'workspaceFolders', { namespace: 'workspaceFolders' })
    const host = ctx as unknown as FolderHost
    this.registry = host.workspaceRegistry
    for (const workspace of this.registry.list()) this.directories.set(workspace.id, this.directoryOf(workspace))
    host.on('domain/changed', (change) => { this.workspaceChanged(change) })
    const opened = host.storageDomain.open(folderDomain)
    this.ready = opened.then(async (domain) => {
      await this.assignOwners(domain, this.registry.list())
      return domain
    })
    // An open failure surfaces through every Remote call; this keeps it from
    // also reporting as an unhandled rejection.
    this.ready.catch((error: unknown) => { ctx.logger.error('workspace folders: storage unavailable', error) })
    ctx.effect(() => async () => {
      await this.ready.catch(() => undefined)
      const domain = await opened.catch(() => undefined)
      await domain?.close()
    }, 'workspace-folders: storage domain')
  }

  /**
   * Read the folders of every registered Workspace and every membership. A
   * Workspace registered before the call already has the folders it takes over.
   * @returns the current state.
   */
  @Remote
  read(): Promise<WorkspaceFolderState> {
    return this.serial(domain => this.snapshot(domain))
  }

  /**
   * Create a folder in one Workspace, optionally moving one Session into it.
   * @param workspaceId - registered Workspace that owns the folder.
   * @param name - folder name; surrounding whitespace is dropped.
   * @param sessionId - Session to move into the new folder, or null.
   * @returns the state after the change.
   */
  @Remote
  create(workspaceId: string, name: string, sessionId: string | null): Promise<WorkspaceFolderState> {
    const title = folderName(name)
    const member = sessionId === null ? null : identity(sessionId, 'Session id')
    return this.serial(async (domain) => {
      const workspacePath = this.directories.get(workspaceId)
      if (workspacePath === undefined) throw invalid('The Workspace is not registered')
      this.assertUnique(domain, workspaceId, title, undefined)
      const id = folderId()
      await domain.table('folders').put(id, { workspacePath, name: title, createdAt: Date.now(), workspaceId })
      if (member !== null) await domain.table('members').put(member, id)
      return this.snapshot(domain)
    })
  }

  /**
   * Rename one folder.
   * @param folderId - folder to rename.
   * @param name - new name; surrounding whitespace is dropped.
   * @returns the state after the change.
   */
  @Remote
  rename(folderId: string, name: string): Promise<WorkspaceFolderState> {
    const title = folderName(name)
    return this.serial(async (domain) => {
      const folder = this.requireFolder(domain, folderId)
      this.assertUnique(domain, folder.workspaceId, title, folderId)
      await domain.table('folders').put(folderId, { ...folder, name: title })
      return this.snapshot(domain)
    })
  }

  /**
   * Delete one folder. Its Sessions return to the Workspace; none is deleted or archived.
   * @param folderId - folder to delete.
   * @returns the state after the change.
   */
  @Remote
  delete(folderId: string): Promise<WorkspaceFolderState> {
    return this.serial(async (domain) => {
      const members = domain.table('members')
      const released = [...members.entries()].filter(([, owner]) => owner === folderId).map(([sessionId]) => sessionId)
      await members.deleteMany(released)
      await domain.table('folders').delete(folderId)
      return this.snapshot(domain)
    })
  }

  /**
   * Move one Session into a folder, or out of every folder.
   * @param sessionId - Session to move.
   * @param folderId - destination folder, or null to leave the current folder.
   * @returns the state after the change.
   */
  @Remote
  move(sessionId: string, folderId: string | null): Promise<WorkspaceFolderState> {
    const member = identity(sessionId, 'Session id')
    return this.serial(async (domain) => {
      if (folderId === null) {
        await domain.table('members').delete(member)
      } else {
        this.requireFolder(domain, folderId)
        await domain.table('members').put(member, folderId)
      }
      return this.snapshot(domain)
    })
  }

  /** Run one operation after every earlier one settled. */
  private serial<T>(operation: (domain: FolderDomain) => T | Promise<T>): Promise<T> {
    const next = this.queue.then(async () => await operation(await this.ready))
    this.queue = next.catch(() => undefined)
    return next
  }

  private directoryOf(workspace: RegisteredWorkspace): string {
    return this.registry.environments.mainDirectory(workspace.defaultEnvironmentId)
  }

  /** The registered Workspace a folder belongs to. */
  private ownerOf(folder: StoredFolder): RegisteredWorkspace | undefined {
    return folder.workspaceId === undefined ? undefined : this.registry.get(folder.workspaceId)
  }

  private snapshot(domain: FolderDomain): WorkspaceFolderState {
    const folders: WorkspaceFolder[] = []
    for (const [id, folder] of domain.table('folders').entries()) {
      const owner = this.ownerOf(folder)
      if (owner !== undefined) folders.push({ id, workspaceId: owner.id, name: folder.name, createdAt: folder.createdAt })
    }
    const members: Record<string, string> = {}
    for (const [sessionId, folderId] of domain.table('members').entries()) members[sessionId] = folderId
    return { folders, members }
  }

  /** Follow the registry's writes: a new Workspace, a removed one, or a changed list of directories. */
  private workspaceChanged({ domain, table, key, operation }: DomainChange): void {
    if (domain !== 'workspace') return
    if (table === 'environments' && operation === 'put') {
      for (const id of this.directories.keys()) {
        const workspace = this.registry.get(id)
        if (workspace?.defaultEnvironmentId === key) this.directories.set(id, this.directoryOf(workspace))
      }
      return
    }
    if (table !== 'workspaces') return
    const directory = this.directories.get(key)
    if (operation === 'deleted') {
      if (directory === undefined) return
      const releasedAt = Date.now()
      this.directories.delete(key)
      this.follow(domain => this.releaseFolders(domain, key, directory, releasedAt))
      return
    }
    // Session accounting and renames write the same table; only an unseen id is a new Workspace.
    const added = directory === undefined ? this.registry.get(key) : undefined
    if (added === undefined) return
    this.directories.set(key, this.directoryOf(added))
    this.follow(domain => this.assignOwners(domain, [added]))
  }

  /** Queue the folder writes that follow a registry write; no caller waits for them. */
  private follow(operation: (domain: FolderDomain) => Promise<void>): void {
    this.serial(operation).catch((error: unknown) => { this.ctx.logger.error('workspace folders: following a workspace change failed', error) })
  }

  /**
   * Give each folder without a registered owner to one of `workspaces`, or
   * record that it has none from now on.
   *
   * A folder met here for the first time goes to the Workspace accounting a
   * Session filed under its directory: that finds the owner of a DSH 0.3 record
   * whose main directory was changed before this package ran, and of any record
   * after the registry was rebuilt with new ids. Without such a Session, a DSH
   * 0.3 record goes to the first Workspace starting in its directory. A folder
   * whose Workspace was removed goes only to one registered in that directory
   * afterwards, so it never appears in another Workspace that merely shares the
   * directory; a removal this package did not observe counts from the folder's
   * creation.
   */
  private async assignOwners(domain: FolderDomain, workspaces: readonly RegisteredWorkspace[]): Promise<void> {
    const table = domain.table('folders')
    const accounted = this.accountedDirectories(domain)
    for (const [id, folder] of table.entries()) {
      if (this.ownerOf(folder) !== undefined) continue
      const { workspacePath, name, createdAt, workspaceId, releasedAt } = folder
      const since = releasedAt ?? (workspaceId === undefined ? 0 : createdAt)
      const owner = (releasedAt === undefined ? accounted.get(workspacePath) : undefined) ?? workspaces.find(workspace =>
        this.directoryOf(workspace) === workspacePath && Date.parse(workspace.createdAt) >= since)?.id
      if (owner !== undefined) await table.put(id, { workspacePath, name, createdAt, workspaceId: owner })
      else if (releasedAt === undefined) await table.put(id, { ...folder, releasedAt: Date.now() })
    }
  }

  /** The Workspace accounting a Session filed under each directory whose folders {@link assignOwners} meets for the first time. */
  private accountedDirectories(domain: FolderDomain): ReadonlyMap<string, string> {
    const owners = new Map<string, string>()
    for (const [sessionId, folderId] of domain.table('members').entries()) {
      const folder = domain.table('folders').get(folderId)
      if (folder === undefined || folder.releasedAt !== undefined || owners.has(folder.workspacePath)) continue
      if (this.ownerOf(folder) !== undefined) continue
      const owner = this.registry.resolveBySession(sessionId)
      if (owner !== undefined) owners.set(folder.workspacePath, owner.id)
    }
    return owners
  }

  /** Keep a removed Workspace's folders under the directory it had, for a Workspace registered there later. */
  private async releaseFolders(domain: FolderDomain, workspaceId: string, workspacePath: string, releasedAt: number): Promise<void> {
    const table = domain.table('folders')
    for (const [id, folder] of table.entries()) {
      if (folder.workspaceId === workspaceId) await table.put(id, { ...folder, workspacePath, releasedAt })
    }
  }

  /** A folder of a registered Workspace; one that no browser shows counts as gone. */
  private requireFolder(domain: FolderDomain, folderId: string): StoredFolder {
    const folder = domain.table('folders').get(folderId)
    if (folder === undefined || this.ownerOf(folder) === undefined) throw notFound()
    return folder
  }

  private assertUnique(domain: FolderDomain, workspaceId: string | undefined, name: string, self: string | undefined): void {
    for (const [id, folder] of domain.table('folders').entries()) {
      if (id !== self && folder.workspaceId === workspaceId && folder.name === name) {
        throw new RemoteError('workspaceFolders/duplicate', 'A folder with this name already exists', {})
      }
    }
  }
}
