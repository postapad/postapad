// The sidecar client's transport over the shell's preload channel. Main assigns the connection and renumbers the
// request ids, so a frame carries only `id`, `method` and `params`; cancellation goes to main as its own message.
import type { RpcTransport } from "@postapad/sidecar-client";
import type { DesktopApi } from "../platform";

export function createPreloadTransport(api: DesktopApi): RpcTransport {
  return {
    send: (frame) => {
      api.backend.request({ id: frame.id, method: frame.method, params: frame.params });
    },
    onFrame: (listener) => api.backend.onFrame(listener),
    cancel: (_conn, id) => {
      api.backend.cancel(id);
    },
  };
}
