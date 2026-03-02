import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import { authorizeHttpGatewayConnect } from "./auth.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { getBearerToken } from "./http-utils.js";
import { VoiceLiveProxy } from "./voice-live-proxy.js";

const VOICE_LIVE_PATH = "/voice/live";

const wss = new WebSocketServer({ noServer: true });

/**
 * Handles the WebSocket upgrade for /voice/live.
 * Returns true if the request was handled (path matched), false to pass through.
 */
export async function handleVoiceLiveUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  opts: {
    auth: ResolvedGatewayAuth;
    trustedProxies: string[];
    allowRealIpFallback: boolean;
    /** Absolute path to the active agent's workspace directory. */
    workspace?: string;
  },
): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== VOICE_LIVE_PATH) return false;

  const token = getBearerToken(req) ?? url.searchParams.get("token") ?? undefined;
  const authResult = await authorizeHttpGatewayConnect({
    auth: opts.auth,
    connectAuth: token ? { token, password: token } : null,
    req,
    trustedProxies: opts.trustedProxies,
    allowRealIpFallback: opts.allowRealIpFallback,
  });

  if (!authResult.ok) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return true;
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    const proxy = new VoiceLiveProxy(ws, { workspace: opts.workspace });
    proxy.start();
  });
  return true;
}
