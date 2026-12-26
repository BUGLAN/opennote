/** Node 里没有 `EventSource`：用 `fetch` 读 SSE，给同步的实时流用（重连由 `stream.ts` 自己做，这里只管一条连接）。 */
import type { EventStreamLike } from "../src/sync/stream";

export function openNodeEventStream(url: string): EventStreamLike {
  const listeners = new Map<string, ((event: { data?: string }) => void)[]>();
  const emit = (type: string, data?: string): void => {
    for (const listener of listeners.get(type) ?? []) listener(data === undefined ? {} : { data });
  };
  const abort = new AbortController();

  void (async () => {
    try {
      const response = await fetch(url, { signal: abort.signal, headers: { accept: "text/event-stream" } });
      if (!response.ok || response.body === null) throw new Error(`SSE ${response.status}`);
      emit("open");
      const decoder = new TextDecoder();
      let buffer = "";
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop()!;
        for (const block of blocks) {
          const field = (name: string): string | undefined =>
            block.split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
          const type = field("event");
          if (type !== undefined) emit(type, field("data"));
        }
      }
      if (!abort.signal.aborted) emit("error");
    } catch (error) {
      if (!abort.signal.aborted) emit("error", String(error));
    }
  })();

  return {
    close: () => abort.abort(),
    addEventListener: (type, listener) => void listeners.set(type, [...(listeners.get(type) ?? []), listener]),
  };
}
