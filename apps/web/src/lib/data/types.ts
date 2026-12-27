export type PresenceStatus = 'online' | 'idle' | 'dnd' | 'offline';
export type RoomKind = 'chat' | 'lounge' | 'stage' | 'dm' | 'discussion';
export type AudioProfile = 'voice' | 'studio';
export type Registration = 'open' | 'invite';
export type Admission = 'admitted' | 'verifyEmail' | 'emailNotAllowed' | 'inviteRequired';
export interface AccessStatus {
  registration: Registration;
  restrictedEmails: boolean;
  setup: boolean;
  admission?: Admission;
  email?: string;
}
export interface Profile {
  user: string;
  name: string;
  color: string;
  avatarUrl?: string;
  status: PresenceStatus;
  statusText: string;
}
export interface Member extends Omit<Profile, 'statusText'> {
  roles: string[];
}
export interface SpaceSummary {
  _id: string;
  name: string;
  slug: string;
  accent: string;
  iconUrl?: string;
  unread: boolean;
  mentions: number;
}
export interface Role {
  _id: string;
  space: string;
  name: string;
  color: string;
  perms: number;
  position: number;
}
export interface SpaceInfo extends SpaceSummary {
  owner: string;
  myPerms: number;
  memberCount: number;
  roles: Role[];
}
export interface VoiceParticipant {
  user: string;
  name: string;
  color: string;
  muted: boolean;
  deafened: boolean;
  sharingScreen: boolean;
  video: boolean;
}
export interface RoomSummary {
  _id: string;
  space?: string | null;
  name: string;
  topic: string;
  kind: RoomKind;
  private: boolean;
  position: number;
  unread: number;
  mentions: number;
  voice: VoiceParticipant[];
}
export interface Room extends RoomSummary {
  audioProfile: AudioProfile;
  myPerms: number;
}
export interface Attachment {
  id: string;
  url: string;
  name: string;
  contentType: string;
  size: number;
  width?: number;
  height?: number;
}
export interface MessageView {
  _id: string;
  _creationTime: number;
  room: string;
  author: Pick<Profile, 'user' | 'name' | 'color' | 'avatarUrl'>;
  body: string;
  threadRoot?: string;
  replyCount: number;
  lastReplyAt?: number;
  attachments: Attachment[];
  reactions: { emoji: string; count: number; mine: boolean }[];
  editedAt?: number;
  deleted: boolean;
  /** Task chips: tasks the message links to or was turned into. */
  links?: TaskLink[];
  /** Pages the message links to (`/s/<space>/p/<id>`), as the reader may see them. */
  pages?: PageLink[];
}
export interface InboxItem {
  _id: string;
  kind: 'mention' | 'reply' | 'dm';
  message: MessageView;
  room: Pick<Room, '_id' | 'name' | 'kind'>;
  space?: { _id: string; name: string };
  /** A comment on a task (its discussion room). */
  task?: { _id: string; key: string; title: string };
  done: boolean;
}
/** A page chip under a message; `private` when the reader can't open it. */
export interface PageLink {
  page: string;
  private: boolean;
  title?: string;
  icon?: string;
}
/** An inbox item that isn't a message (docs/API.md `notices`). */
export interface NoticeView {
  _id: string;
  kind: 'assigned' | 'dueSoon' | 'mentionedInPage' | 'unblocked';
  actor?: MessageView['author'];
  space: { _id: string; name: string };
  task?: { _id: string; key: string; title: string };
  due?: number;
  /** `task` is set when the page is a task's description: the item opens the task. */
  page?: { _id: string; title: string; icon?: string; task?: string };
  /** When it last happened. */
  at: number;
  done: boolean;
}
export interface TypingUser {
  user: string;
  name: string;
}
export interface Dm {
  room: string;
  other: Member;
  unread: number;
  lastMessageAt: number;
}

// Work (docs/API.md, boards and tasks).
export type StatusCategory = 'todo' | 'doing' | 'done' | 'canceled';
export type Priority = 'none' | 'low' | 'medium' | 'high' | 'urgent';
export interface TaskLink {
  task: string;
  created: boolean;
  private: boolean;
  key?: string;
  title?: string;
  statusName?: string;
  category?: StatusCategory;
  assignees: string[];
}
export interface BoardSummary {
  _id: string;
  space: string;
  name: string;
  icon: string;
  room?: string;
  rank: string;
}
export interface ColumnInfo {
  _id: string;
  name: string;
  category: StatusCategory;
  rank: string;
}
export interface BoardInfo extends BoardSummary {
  intake?: string;
  columns: ColumnInfo[];
  canManage: boolean;
  canEdit: boolean;
}
export interface TaskCard {
  _id: string;
  key: string;
  number: number;
  board: string;
  status: string;
  rank: string;
  title: string;
  priority: Priority;
  due?: number;
  labels: string[];
  assignees: string[];
  doneAt?: number;
  /** Messages in the task's discussion (board columns and `tasks.get`; 0 elsewhere). */
  comments: number;
  /** Linked pull requests, summed up. */
  github?: TaskGithub;
  /** Open tasks it waits for; absent when nothing holds it up. */
  blockers?: number;
  /** Subtasks closed, out of all; absent without subtasks. */
  progress?: { done: number; total: number };
  /** The task it's a subtask of. */
  parent?: string;
}
export type PrState = 'open' | 'draft' | 'merged' | 'closed';
export interface TaskGithub {
  prs: number;
  state: PrState;
  /** The furthest environment a merged PR reached. */
  env?: string;
}
export interface PrView {
  repo: string;
  number: number;
  title: string;
  url: string;
  state: PrState;
  head: string;
  base: string;
  author: string;
  envs: string[];
}
export interface EnvRule {
  name: string;
  branch?: string;
}
export interface InstallChoice {
  installation: number;
  account: string;
}
export interface GithubStatus {
  configured: boolean;
  installUrl?: string;
  installs: InstallChoice[];
  choices: InstallChoice[];
  returned: boolean;
  envs: EnvRule[];
  canManage: boolean;
}
export interface BoardGithubView {
  auto: boolean;
  review?: string;
  done?: string;
  connected: boolean;
  canManage: boolean;
}
export interface ColumnCards {
  status: string;
  cards: TaskCard[];
  count: number;
}
export interface TaskEventView {
  /** Absent when GitHub did it. */
  actor?: string;
  kind: string;
  detail: string;
  at: number;
}
export interface TaskDetail extends TaskCard {
  space: string;
  boardName: string;
  boardIcon: string;
  boardRoom?: string;
  statusName: string;
  category: StatusCategory;
  createdBy: string;
  createdAt: number;
  sourceMessage?: string;
  archived: boolean;
  canEdit: boolean;
  discussion?: string;
  /** The description page, once someone started one. */
  page?: string;
  events: TaskEventView[];
  /** Tasks it waits for, tasks waiting for it, and subtasks. Absent on a server from before them. */
  blockedBy?: TaskLink[];
  blocks?: TaskLink[];
  subtasks?: TaskLink[];
  parentTask?: TaskLink;
}
export interface TaskHit extends TaskCard {
  space: string;
  boardName: string;
  boardIcon: string;
  statusName: string;
  category: StatusCategory;
}
export type ViewLayout = 'board' | 'list';
export type ViewGroup = 'status' | 'assignee' | 'priority';
/** A board's saved view: layout, grouping and a filter the client applies to the column feeds. */
export interface ViewInfo {
  _id: string;
  board: string;
  name: string;
  shared: boolean;
  layout: ViewLayout;
  group: ViewGroup;
  mine: boolean;
  assignee?: string;
  priorities: Priority[];
  label?: string;
  canEdit: boolean;
}
// Docs (docs/API.md, pages).
/** Page covers are presets, never URLs. */
export type PageCover = 'sunset' | 'sky' | 'mint' | 'rose' | 'ocean';
export interface PageSummary {
  _id: string;
  space: string;
  parent?: string;
  rank: string;
  title: string;
  icon?: string;
  cover?: string;
  room?: string;
  /** Set on a task's description page: links to it open the task. */
  task?: string;
}
export interface PageInfo extends PageSummary {
  createdBy: string;
  canEdit: boolean;
  canManage: boolean;
}
export interface PageHit {
  page: PageSummary;
  snippet: string;
}
/** For `/live/<page>?token=…`; valid for a minute, so ask again before each reconnect. */
export interface LiveTicket {
  token: string;
  canWrite: boolean;
}
export interface TaskReference {
  message: MessageView;
  room: { _id: string; name: string; kind: RoomKind };
  created: boolean;
}
