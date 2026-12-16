// What the server this UI talks to can do. The browser UI always comes from its own server; the desktop app
// ships its UI separately and learns the server's protocol at startup (`checkServer`).
import { nativeDesktop } from './desktop/bridge';

/** Tasks, boards and docs arrived with protocol 2 (`pingo_proto::version::PROTOCOL`). */
export const WORK_PROTOCOL = 2;
export const server = $state<{ protocol: number | null }>({ protocol: nativeDesktop ? null : WORK_PROTOCOL });
/** Work features are hidden until the desktop app knows its server has them. */
export const hasWork = () => (server.protocol ?? 0) >= WORK_PROTOCOL;
