import WebSocket, { type RawData } from "ws";

export function connectWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.once("open", () => resolve(socket));
    socket.once("error", reject);
  });
}

export function nextWebSocketFrame(
  socket: WebSocket,
  description: string,
  matches: (frame: unknown) => boolean,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${description}; received ${JSON.stringify(received)}`));
    }, 10_000);
    const received: unknown[] = [];
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    };
    const onMessage = (raw: RawData) => {
      let frame: unknown;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return;
      }
      received.push(frame);
      if (!matches(frame)) return;
      cleanup();
      resolve(frame);
    };
    const onClose = (code: number, reason: Buffer) => {
      cleanup();
      reject(new Error(`WebSocket closed before ${description}: ${code} ${reason.toString()}`));
    };
    socket.on("message", onMessage);
    socket.once("close", onClose);
  });
}
