// [INPUT]: Upstream Godwit core.Service JSON schema and Rust overlay ProfileView/EngineStatus responses.
// [OUTPUT]: Strict TypeScript interfaces shared across overlay/web modules.
// [POS]: Contract types between the Tauri IPC bridge (api.ts) and UI state/render layers.
// [PROTOCOL]: Update this header and overlay/web/CLAUDE.md when Rust command or Godwit RPC schemas change.

export type ProxyMode = "system" | "direct" | "custom" | "pool";

export interface ProfileView {
  id: string;
  name: string;
  proxyMode: ProxyMode;
  proxyUrl?: string | null;
  proxyPoolId?: string | null;
  proxyLabel: string;
  running: boolean;
  version?: string | null;
  dataDir: string;
  createdAtMs: number;
}

export interface MailProfileInput {
  name: string;
  proxyMode: ProxyMode;
  proxyUrl?: string | null;
  proxyPoolId?: string | null;
}

export interface EngineStatus {
  profileId: string;
  running: boolean;
  version?: string | null;
  proxyLabel: string;
  dataDir: string;
  lastError?: string | null;
}

export interface ProxyPoolOption {
  id: string;
  name: string;
  manualCount: number;
  subscriptionCount: number;
  activeLocalCount: number;
  dynamicRotating: boolean;
}

export interface StagedAttachment {
  path: string;
  filename: string;
  size: number;
}

export interface GodwitServer {
  Protocol?: string;
  Host: string;
  Port: number;
  Security: string;
  Path?: string;
  Auth?: string;
}

export interface GodwitAccount {
  ID: number;
  Email: string;
  Name: string;
  Alias: string;
  Username: string;
  IsDefault: boolean;
  AuthType: string;
  Status: string;
  StatusDetail: string;
  Provider: string;
  Kind: string;
  ReceiveOnly: boolean;
  Receiving: GodwitServer;
  Sending: GodwitServer;
}

export interface GodwitAccountInput {
  Email: string;
  Name?: string;
  Username?: string;
  Password?: string;
  Receiving: GodwitServer;
  Sending: GodwitServer;
  Provider?: string;
  OAuthFlowID?: string;
  ReceiveOnly?: boolean;
}

export interface AuthProviderEntry {
  Protocol: string;
  Host: string;
  Port: number;
  Security: string;
  Login: string;
}

export interface AuthOAuthConfig {
  ClientID: string;
  AuthURL: string;
  TokenURL: string;
  DeviceURL?: string;
  Public?: { ID: string; Secret: string } | null;
}

export interface AuthProvider {
  ID: string;
  Name: string;
  Domains?: string[] | null;
  Entries?: AuthProviderEntry[] | null;
  HelpURL?: string;
  OAuth?: AuthOAuthConfig | null;
}

export interface GodwitFolder {
  ID: number;
  AccountID: number;
  Name: string;
  Role: string;
  Delim?: string;
  Unread: number;
  Total: number;
}

export interface GodwitView {
  FolderID?: number;
  Unified?: string;
  LabelID?: number;
  AccountID?: number;
}

export interface ThreadSummary {
  ID: number;
  AccountID: number;
  Subject: string;
  Snippet: string;
  From: string;
  Participants?: string[] | null;
  Count: number;
  Unread: number;
  Flagged: number;
  LastDate: string;
  HasAttachments: boolean;
}

export interface ThreadPage {
  Items: ThreadSummary[] | null;
  NextCursor: string;
}

export interface AttachmentInfo {
  ID: number;
  Filename: string;
  ContentType: string;
  Size: number;
  Inline: boolean;
}

export interface MessageSummary {
  ID: number;
  ThreadID: number;
  FolderID: number;
  Subject: string;
  From: string;
  FromName: string;
  Snippet: string;
  To?: string[] | null;
  Cc?: string[] | null;
  Date: string;
  Flags?: string[] | null;
  HasAttachments: boolean;
}

export interface GodwitMessage extends MessageSummary {
  ReplyTo?: string;
  HTML: string;
  Text: string;
  Truncated: boolean;
  RemoteImagesBlocked: number;
  TrackersBlocked: number;
  InJunk: boolean;
  Attachments?: AttachmentInfo[] | null;
}

export interface OpenedThread {
  Thread: {
    ID: number;
    Subject: string;
    Messages: MessageSummary[] | null;
    ReplyTarget: number;
  };
  MessageID: number;
  Message: GodwitMessage;
  ImagesAllowed: boolean;
}

export interface DraftAttachment {
  ID: number;
  Filename: string;
  ContentType: string;
  Size: number;
  ContentID?: string;
}

export interface GodwitDraft {
  ID: number;
  AccountID: number;
  Mode: string;
  SourceMessageID: number;
  To?: string[] | null;
  Cc?: string[] | null;
  Bcc?: string[] | null;
  ReplyTo?: string;
  Subject: string;
  HTML: string;
  Attachments?: DraftAttachment[] | null;
  Revision: number;
}

export interface FindResult {
  Mail: {
    Items: MessageSummary[] | null;
    Total: number;
  };
}

export interface CheckReport {
  Steps?: Array<{ Name?: string; OK: boolean; Error?: string; Skipped?: boolean }> | null;
}

export interface MailEventEnvelope {
  profileId: string;
  event: {
    Type: string;
    AccountID?: number;
    FolderID?: number;
    ThreadIDs?: number[];
    MessageIDs?: number[];
    Error?: string;
  };
}

export type ActiveNav =
  | { kind: "unified"; id: "inbox" | "starred" }
  | { kind: "folder"; accountId: number; folderId: number; label: string };

export interface ComposeDraftState {
  draftId: number | null;
  accountId: number;
  mode: "new" | "reply" | "reply_all" | "forward";
  sourceMessageId: number;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  bodyText: string;
  quotedHtml: string;
  attachments: DraftAttachment[];
  showCcBcc: boolean;
  busy: boolean;
  error: string;
}

export interface AddAccountState {
  email: string;
  name: string;
  providerId: string;
  username: string;
  password: string;
  imapHost: string;
  imapPort: string;
  imapSecurity: string;
  smtpHost: string;
  smtpPort: string;
  smtpSecurity: string;
  recvProtocol: string;
  sendProtocol: string;
  oauthFlowId: string;
  oauthEmail: string;
  oauthBusy: boolean;
  customClientId: string;
  customClientSecret: string;
  showAdvanced: boolean;
  busy: boolean;
  notice: string;
  error: string;
}

export interface ProfilesModalState {
  editingId: string | null;
  creating: boolean;
  name: string;
  proxyMode: ProxyMode;
  proxyUrl: string;
  proxyPoolId: string;
  busy: boolean;
  error: string;
  confirmDeleteId: string | null;
}

export type MailModal =
  | { kind: "none" }
  | { kind: "compose"; data: ComposeDraftState }
  | { kind: "add-account"; data: AddAccountState }
  | { kind: "profiles"; data: ProfilesModalState }
  | { kind: "accounts"; confirmRemoveId: number | null; busy: boolean; error: string };
