// Reading a request body without trusting its size: the sign-in routes and the MCP server take one
// from anyone who can reach them, and a Worker has 128 MB for everything it does at once.
// SPDX-License-Identifier: AGPL-3.0-only

/** What a request may send. Only the settings and a list of finding ids can need more. */
export const MAX_BODY = 64 * 1024;
export const MAX_LARGE_BODY = 1024 * 1024;

/** The body as text, or null when it is longer than allowed, whatever its length header says. */
export async function readBody(req: Request, max = MAX_BODY): Promise<string | null> {
  if (Number(req.headers.get('Content-Length') ?? 0) > max) return null;
  const reader = req.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let text = '';
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}
