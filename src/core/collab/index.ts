// The collaboration engine: artifacts with immutable versions, asks with question cards, responses,
// annotations, private drafts and the per-viewer inbox. It reaches the board service through CollabHost.
import type { Access, CallerContext, StoredMessage } from '../board-service.ts'
import type { MessageView } from '../schemas.ts'
import { getArtifact, getArtifactContent, listArtifacts, publishArtifact } from './artifacts.ts'
import { listDrafts, messageCollabFields, postAsk, respondToAsk, withdrawAskOfDeletedMessageInTx, type RespondResult } from './asks.ts'
import type { CollabHost } from './host.ts'
import { getInboxRows, inboxDigest, listAsks } from './inbox.ts'
import type {
  AgentInboxCollabFields,
  ArtifactBytes,
  ArtifactDetail,
  ArtifactView,
  AskListItem,
  AskRecipientView,
  DraftView,
  InboxRowsPage,
  MessageCollabFields,
  PublishedArtifact,
} from './schemas.ts'

export type { CollabHost } from './host.ts'
export type { RespondResult } from './asks.ts'

export class CollabService {
  private readonly host: CollabHost

  constructor(host: CollabHost) {
    this.host = host
  }

  publishArtifact(caller: CallerContext, input: unknown): PublishedArtifact {
    return publishArtifact(this.host, caller, input)
  }

  listArtifacts(caller: CallerContext, query?: unknown): { artifacts: ArtifactView[] } {
    return listArtifacts(this.host, caller, query)
  }

  getArtifact(caller: CallerContext, id: string, query?: unknown): ArtifactDetail {
    return getArtifact(this.host, caller, id, query)
  }

  getArtifactContent(caller: CallerContext, id: string, query?: unknown): ArtifactBytes {
    return getArtifactContent(this.host, caller, id, query)
  }

  postAsk(caller: CallerContext, input: unknown): { message: MessageView; recipients: AskRecipientView[] } {
    return postAsk(this.host, caller, input)
  }

  respondToAsk(caller: CallerContext, ask: string | number, input: unknown): RespondResult {
    return respondToAsk(this.host, caller, ask, input)
  }

  listAsks(caller: CallerContext, query?: unknown): { asks: AskListItem[] } {
    return listAsks(this.host, caller, query)
  }

  listDrafts(caller: CallerContext, query?: unknown): { drafts: DraftView[] } {
    return listDrafts(this.host, caller, query)
  }

  getInboxRows(caller: CallerContext, query?: unknown): InboxRowsPage {
    return getInboxRows(this.host, caller, query)
  }

  /** What a message view gains: its artifacts, its ask, the response it delivered. */
  messageFields(msg: StoredMessage, access: Access, viewer?: CallerContext): MessageCollabFields {
    return messageCollabFields(this.host, msg, access, viewer)
  }

  /** What the agent inbox digest gains: asks waiting on the caller, the caller's asks, nudges. */
  digest(caller: CallerContext, access: Access, channel?: string): AgentInboxCollabFields {
    return inboxDigest(this.host, caller, access, channel)
  }

  /** Called inside a message delete: an open ask on that message is withdrawn with it. */
  onMessageDeletedInTx(messageId: number, byActor: string): void {
    withdrawAskOfDeletedMessageInTx(this.host, messageId, byActor)
  }
}
