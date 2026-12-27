// Public names and shapes mirror docs/API.md. These are actual RxFerrix function references.
import { makeFunctionReference, type PaginationOpts, type PaginationResult } from '@rxferrix/client';
import { api as generated } from '../rxferrix/api';
import type {
  Profile,
  SpaceSummary,
  SpaceInfo,
  RoomSummary,
  Room,
  Member,
  MessageView,
  InboxItem,
  NoticeView,
  TypingUser,
  VoiceParticipant,
  Dm,
  RoomKind,
  AudioProfile,
  PresenceStatus,
  AccessStatus,
  BoardSummary,
  BoardInfo,
  ColumnCards,
  TaskDetail,
  TaskHit,
  TaskReference,
  StatusCategory,
  Priority,
  ViewGroup,
  ViewInfo,
  ViewLayout,
  TaskLink,
  PageSummary,
  PageInfo,
  PageHit,
  LiveTicket,
  GithubStatus,
  EnvRule,
  PrView,
  BoardGithubView,
} from './types';
const q = <A, R>(path: string) => makeFunctionReference<'query', A, R>('query', path);
const m = <A, R = void>(path: string) => makeFunctionReference<'mutation', A, R>('mutation', path);
const a = <A, R = void>(path: string) => makeFunctionReference<'action', A, R>('action', path);
type Empty = Record<string, never>;
export const api = {
  access: {
    status: q<Empty, AccessStatus>('access:status'),
  },
  profiles: {
    me: q<Empty, Profile | null>('profiles:me'),
    update: m<{ name?: string; color?: string; avatar?: string }>('profiles:update'),
  },
  spaces: {
    list: q<Empty, SpaceSummary[]>('spaces:list'),
    get: q<{ space: string }, SpaceInfo>('spaces:get'),
    create: m<{ name: string; accent?: string }, string>('spaces:create'),
    update: m<{ space: string; name?: string; accent?: string; icon?: string }>('spaces:update'),
    members: q<{ space: string }, Member[]>('spaces:members'),
    leave: m<{ space: string }>('spaces:leave'),
  },
  invites: {
    create: m<{ space: string; maxUses?: number; expiresInHours?: number }, string>('invites:create'),
    preview: q<{ code: string }, { spaceName: string; accent: string; memberCount: number } | null>(
      'invites:preview',
    ),
    accept: m<{ code: string }, string>('invites:accept'),
  },
  rooms: {
    list: q<{ space: string }, RoomSummary[]>('rooms:list'),
    get: q<{ room: string }, Room>('rooms:get'),
    create: m<{ space: string; name: string; topic?: string; kind: RoomKind; private: boolean }, string>(
      'rooms:create',
    ),
    update: m<{
      room: string;
      name?: string;
      topic?: string;
      audioProfile?: AudioProfile;
      position?: number;
    }>('rooms:update'),
    remove: m<{ room: string }>('rooms:remove'),
    markRead: m<{ room: string }>('rooms:markRead'),
  },
  dms: { open: m<{ user: string }, string>('dms:open'), list: q<Empty, Dm[]>('dms:list') },
  messages: {
    list: q<{ room: string; paginationOpts: PaginationOpts }, PaginationResult<MessageView>>('messages:list'),
    thread: q<{ root: string }, { root: MessageView; replies: MessageView[] }>('messages:thread'),
    send: m<{ room: string; body: string; threadRoot?: string; attachments?: string[] }, string>(
      'messages:send',
    ),
    edit: m<{ message: string; body: string }>('messages:edit'),
    remove: m<{ message: string }>('messages:remove'),
    search: q<{ space: string; text: string }, MessageView[]>('messages:search'),
  },
  files: { generateUploadUrl: m<Empty, string>('files:generateUploadUrl') },
  imports: {
    pages: m<
      { space: string; items: { title: string; icon?: string; parent?: string; within?: number }[] },
      string[]
    >('imports:pages'),
    content: a<{ page: string; update?: { $bytes: string } | null; file?: string | null }, null>(
      'imports:content',
    ),
    uploadUrls: m<{ space: string; count: number }, string[]>('imports:uploadUrls'),
  },
  reactions: { toggle: m<{ message: string; emoji: string }>('reactions:toggle') },
  typing: {
    start: m<{ room: string }>('typing:start'),
    list: q<{ room: string }, TypingUser[]>('typing:list'),
  },
  presence: {
    heartbeat: m<Empty>('presence:heartbeat'),
    setStatus: m<{ status: PresenceStatus; text?: string }>('presence:setStatus'),
  },
  inbox: {
    list: q<{ includeDone?: boolean; includeWork?: boolean }, InboxItem[]>('inbox:list'),
    count: q<Empty, number>('inbox:count'),
    markDone: m<{ item: string }>('inbox:markDone'),
    markRead: m<{ messages: string[] }>('inbox:markRead'),
    markAllDone: m<Empty>('inbox:markAllDone'),
    feedCount: q<{ includeUnblocked?: boolean }, number>('inbox:feedCount'),
  },
  notices: {
    list: q<{ includeDone?: boolean; includeUnblocked?: boolean }, NoticeView[]>('notices:list'),
    done: m<{ notice: string; done?: boolean }, null>('notices:done'),
    doneAll: m<Empty, null>('notices:doneAll'),
  },
  boards: {
    list: q<{ space: string }, BoardSummary[]>('boards:list'),
    get: q<{ board: string }, BoardInfo>('boards:get'),
    create: m<{ space: string; name: string; icon?: string | null; room?: string | null }, string>(
      'boards:create',
    ),
    update: m<{ board: string; name?: string | null; icon?: string | null; intake?: string | null }, null>(
      'boards:update',
    ),
    setRoom: m<{ board: string; room?: string | null }, null>('boards:setRoom'),
    reorder: m<{ board: string; before?: string | null; after?: string | null }, string>('boards:reorder'),
    remove: m<{ board: string }, null>('boards:remove'),
    addColumn: m<{ board: string; name: string; category?: StatusCategory | null }, string>(
      'boards:addColumn',
    ),
    updateColumn: m<
      {
        status: string;
        name?: string | null;
        category?: StatusCategory | null;
        before?: string | null;
        after?: string | null;
      },
      null
    >('boards:updateColumn'),
    removeColumn: m<{ status: string }, null>('boards:removeColumn'),
  },
  tasks: {
    column: q<{ board: string; status: string; limit?: number }, ColumnCards>('tasks:column'),
    get: q<{ task: string }, TaskDetail>('tasks:get'),
    find: q<{ space: string; number: number }, string | null>('tasks:find'),
    mine: q<Empty, TaskHit[]>('tasks:mine'),
    search: q<{ space: string; text: string }, TaskHit[]>('tasks:search'),
    workingOn: q<{ space: string; user: string }, TaskHit[]>('tasks:workingOn'),
    references: q<{ task: string }, TaskReference[]>('tasks:references'),
    chips: q<{ tasks: string[] }, TaskLink[]>('tasks:chips'),
    create: m<
      {
        board: string;
        title: string;
        status?: string | null;
        assignees?: string[] | null;
        priority?: Priority | null;
        due?: number | null;
        labels?: string[] | null;
        parent?: string | null;
        sourceMessage?: string | null;
      },
      { id: string; key: string }
    >('tasks:create'),
    update: m<
      {
        task: string;
        title?: string | null;
        priority?: Priority | null;
        due?: number | null;
        clearDue?: boolean | null;
        labels?: string[] | null;
      },
      null
    >('tasks:update'),
    moveTask: m<{ task: string; status: string; before?: string | null; after?: string | null }, string>(
      'tasks:moveTask',
    ),
    moveToBoard: m<{ task: string; board: string }, null>('tasks:moveToBoard'),
    moveMany: m<
      {
        tasks: string[];
        status?: string | null;
        priority?: Priority | null;
        assignee?: string | null;
        archived?: boolean | null;
      },
      null
    >('tasks:moveMany'),
    assign: m<{ task: string; user: string; on: boolean }, null>('tasks:assign'),
    depend: m<{ task: string; blocker: string; on: boolean }, null>('tasks:depend'),
    archive: m<{ task: string }, null>('tasks:archive'),
    restore: m<{ task: string }, null>('tasks:restore'),
    discussion: m<{ task: string }, string>('tasks:discussion'),
    description: m<{ task: string }, string>('tasks:description'),
  },
  github: {
    status: q<{ space: string }, GithubStatus>('github:status'),
    authorize: m<{ space: string }, string>('github:authorize'),
    connect: a<{ code: string; state: string }, string>('github:connect'),
    link: m<{ space: string; installation: number }, null>('github:link'),
    unlink: m<{ space: string; installation: number }, null>('github:unlink'),
    setEnvs: m<{ space: string; envs: EnvRule[] }, null>('github:setEnvs'),
    taskPrs: q<{ task: string }, PrView[]>('github:taskPrs'),
    boardSettings: q<{ board: string }, BoardGithubView>('github:boardSettings'),
    setBoard: m<{ board: string; auto: boolean; review?: string | null; done?: string | null }, null>(
      'github:setBoard',
    ),
  },
  calendar: generated.calendar,
  views: {
    list: q<{ board: string }, ViewInfo[]>('views:list'),
    save: m<
      {
        board: string;
        view?: string | null;
        name: string;
        shared: boolean;
        layout: ViewLayout;
        group: ViewGroup;
        mine: boolean;
        assignee?: string | null;
        priorities: Priority[];
        label?: string | null;
      },
      string
    >('views:save'),
    remove: m<{ view: string }, null>('views:remove'),
  },
  pages: {
    tree: q<{ space: string }, PageSummary[]>('pages:tree'),
    get: q<{ page: string }, PageInfo>('pages:get'),
    create: m<
      { space: string; parent?: string | null; room?: string | null; title: string; icon?: string | null },
      string
    >('pages:create'),
    update: m<{ page: string; title?: string | null; icon?: string | null; cover?: string | null }, null>(
      'pages:update',
    ),
    moveTo: m<
      { page: string; parent?: string | null; before?: string | null; after?: string | null },
      string
    >('pages:moveTo'),
    setRoom: m<{ page: string; room?: string | null }, null>('pages:setRoom'),
    meetingNotes: m<{ room: string; date: string; title: string }, { page: string; created: boolean }>(
      'pages:meetingNotes',
    ),
    remove: m<{ page: string }, null>('pages:remove'),
    restore: m<{ page: string }, null>('pages:restore'),
  },
  docs: {
    comments: q('docs:comments'),
    comment: m('docs:comment'),
    resolve: m('docs:resolve'),
    versions: q('docs:versions'),
    version: q('docs:version'),
    checkpoint: m('docs:checkpoint'),
    connect: m<{ page: string }, LiveTicket>('docs:connect'),
    search: q<{ space: string; text: string }, PageHit[]>('docs:search'),
    backlinks: q<{ page: string }, PageSummary[]>('docs:backlinks'),
    taskPages: q<{ task: string }, PageSummary[]>('docs:taskPages'),
  },
  search: generated.search,
  voice: {
    join: m<{ room: string }, import('../call/media').Admission>('voice:join'),
    participants: q<{ room: string }, VoiceParticipant[]>('voice:participants'),
  },
};
