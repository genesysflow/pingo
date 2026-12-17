/** Only known HTTPS embed endpoints can ever become frames, including after paste or remote edits. */
export function embedUrl(input: string): string | null {
  try {
    const u = new URL(input);
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
    const host = u.hostname;
    const id =
      host === 'youtu.be'
        ? u.pathname.slice(1)
        : ['www.youtube.com', 'youtube.com', 'www.youtube-nocookie.com'].includes(host)
          ? u.searchParams.get('v') || u.pathname.match(/^\/(?:shorts|embed)\/([\w-]+)/)?.[1]
          : null;
    if (id && /^[\w-]{11}$/.test(id)) return 'https://www.youtube-nocookie.com/embed/' + id;
    if (['www.figma.com', 'figma.com'].includes(host) && /^\/(file|design|proto|board)\//.test(u.pathname))
      return 'https://www.figma.com/embed?embed_host=pingo&url=' + encodeURIComponent(u.href);
    const google = u.pathname.match(/^\/(document|spreadsheets|presentation)\/d\/([\w-]+)/);
    if (host === 'docs.google.com' && google) return u.origin + google[0] + '/preview';
    if (host === 'vimeo.com' && /^\/\d+$/.test(u.pathname))
      return 'https://player.vimeo.com/video' + u.pathname;
  } catch {}
  return null;
}
export function csv(rows: string[][]) {
  return rows
    .map((row) =>
      row
        .map((raw) => {
          const value = /^[\s]*[=+@-]/.test(raw) ? "'" + raw : raw;
          return '"' + value.replaceAll('"', '""') + '"';
        })
        .join(','),
    )
    .join('\r\n');
}
export function download(name: string, data: string, type: string) {
  const a = document.createElement('a');
  a.download = name.replace(/[\\/]/g, '-');
  a.href = URL.createObjectURL(new Blob([data], { type }));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
