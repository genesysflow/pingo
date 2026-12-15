// Small page helpers shared by the sidebar, the page view and the (lazy) editor.

/** Page covers are presets on the server (docs/API.md `COVERS`); this is how each one looks. */
const covers: Record<string, string> = {
  sunset: 'linear-gradient(120deg, #f6d365, #fda085)',
  sky: 'linear-gradient(120deg, #a1c4fd, #c2e9fb)',
  mint: 'linear-gradient(120deg, #d4fc79, #96e6a1)',
  rose: 'linear-gradient(120deg, #fbc2eb, #a6c1ee)',
  ocean: 'linear-gradient(120deg, #2c3e50, #4ca1af)',
};
export const coverNames = Object.keys(covers);
export const coverStyle = (name?: string) => (name ? covers[name] : undefined);

export const pageIcons = [
  '📄',
  '📘',
  '🎨',
  '🚀',
  '🗺️',
  '📝',
  '💡',
  '✅',
  '🌱',
  '🔥',
  '📌',
  '🧭',
  '🎯',
  '🧪',
  '📣',
  '☕',
];

/** A chip whose task or page is still being created carries this id prefix until the server answers. */
export const PENDING = 'pending:';
/** What a pending chip shows meanwhile. */
export const pendingTitles = new Map<string, string>();

const seeds = new Map<string, string>();
const links = new Map<string, string[]>();

export const pageWork = {
  pendingId(title: string) {
    const id = `${PENDING}${crypto.randomUUID()}`;
    pendingTitles.set(id, title);
    return id;
  },
  /** A template for a page this client just created (meeting notes). Only this client knows the page is
   *  new, so only it may fill an empty document: the editor applies it once, after the first sync. */
  seed(page: string, html: string) {
    seeds.set(page, html);
  },
  takeSeed(page: string) {
    const html = seeds.get(page);
    seeds.delete(page);
    return html;
  },
  /** A subpage made from the tree: Notion shows it as a link at the end of its parent, added when the
   *  parent's editor next opens in this session. */
  link(parent: string, child: string) {
    links.set(parent, [...(links.get(parent) ?? []), child]);
  },
  takeLinks(parent: string) {
    const list = links.get(parent);
    links.delete(parent);
    return list;
  },
};
