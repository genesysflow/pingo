import { Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Collaboration from '@tiptap/extension-collaboration';
import CollaborationCaret from '@tiptap/extension-collaboration-caret';
import * as Y from 'yjs';
import { WebsocketProvider } from 'y-websocket';

export interface EditorOptions {
  element: HTMLElement;
  url: string;
  page: string;
  token: string;
  user: { name: string; color: string };
  onStatus?: (status: string) => void;
}

export function startEditor(o: EditorOptions) {
  const doc = new Y.Doc();
  const provider = new WebsocketProvider(o.url, o.page, doc, { params: { token: o.token } });
  provider.on('status', (e: { status: string }) => o.onStatus?.(e.status));
  let synced = false;
  provider.on('sync', (s: boolean) => (synced = s));
  const editor = new Editor({
    element: o.element,
    extensions: [
      // Collaboration brings its own (Yjs) undo history.
      StarterKit.configure({ undoRedo: false }),
      Collaboration.configure({ document: doc }),
      CollaborationCaret.configure({ provider, user: o.user }),
    ],
  });
  return {
    editor,
    doc,
    provider,
    text: () => editor.getText({ blockSeparator: '\n' }),
    connected: () => provider.wsconnected,
    synced: () => synced,
    peers: () => provider.awareness.getStates().size,
    /** Swap in a fresh token before the provider's next reconnect (tokens expire after 60 s). */
    setToken: (t: string) => {
      provider.params = { token: t };
    },
  };
}
