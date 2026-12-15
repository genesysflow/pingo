// Images and files in pages. The document stores a stored file's id, never a URL: the URL comes from the server
// this client talks to (the web origin, or the desktop app's server), so pages survive a server moving and copy
// between pages. Like chat attachments, a file's URL is a capability: whoever has it can open the file.
import { isDemo, uploadFile } from '../data';
import { backend } from '../data/hooks.svelte';
import { serverOrigin } from '../desktop/bridge';

export interface PageFile {
  file: string;
  name: string;
  size: number;
  type: string;
}

export function fileUrl(id: string): string {
  if (!id) return '';
  // Demo uploads live in memory as object URLs.
  if (isDemo) return backend.state.attachments.find((a) => a.id === id)?.url ?? '';
  return `${serverOrigin()}/api/storage/${encodeURIComponent(id)}`;
}

/** Shown inline: what browsers render in an `<img>` (where SVG can't run script). */
export const showsInline = (type: string) => /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml)$/i.test(type);

/** Uploads a file the way chat does, with an upload URL from `grant`. */
export async function uploadPageFile(
  file: Blob,
  name: string,
  grant: () => Promise<string>,
): Promise<PageFile> {
  const type = file.type || 'application/octet-stream';
  const id = await uploadFile(await grant(), file, { filename: name, contentType: type });
  return { file: id, name, size: file.size, type };
}
