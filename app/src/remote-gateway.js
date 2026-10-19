import net from 'node:net';
import { WebSocketServer, WebSocket } from 'ws';
import { RfbDecoder } from './rfb.js';
import { canAccessWorkspace, defaultWorkspace } from './access.js';
import { authenticateRequest, getClientIp } from './auth.js';

export class RemoteGateway {
  constructor(server, { desktopFor, canInput, auditView, sameOrigin }) {
    this.connections = new Set();
    this.pending = 0;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });
    server.on('upgrade', async (request, socket, head) => {
      if (this.pending >= 16 || this.connections.size >= 24) return socket.destroy();
      this.pending++;
      const timeout = setTimeout(() => socket.destroy(), 5000);
      try {
        const url = new URL(request.url, 'http://portal');
        if (url.pathname !== '/remote/ws' || !sameOrigin(request)) return socket.destroy();
        const user = await authenticateRequest(request);
        const workspace = url.searchParams.get('workspace') || defaultWorkspace(user?.role);
        if (!user || !canAccessWorkspace(user.role, workspace) || this.connections.size >= 24) return socket.destroy();
        const ip = getClientIp(request);
        if ([...this.connections].filter(c => c.user.id === user.id).length >= 3 || [...this.connections].filter(c => c.ip === ip).length >= 8) return socket.destroy();
        this.wss.handleUpgrade(request, socket, head, ws => {
          const target = desktopFor(workspace);
          const upstream = net.createConnection({ host: target.host, port: target.port });
          const entry = { ws, upstream, user, workspace, ip };
          this.connections.add(entry);
          const decoder = new RfbDecoder();
          let queue = Promise.resolve();
          let queuedBytes = 0;
          let queuedMessages = 0;
          let windowStart = Date.now();
          let events = 0;
          let validating = false;
          const close = () => {
            clearInterval(sessionCheck); clearTimeout(handshake);
            this.connections.delete(entry);
            upstream.destroy(); ws.terminate();
          };
          const sessionCheck = setInterval(async () => {
            if (validating) return;
            validating = true;
            const current = await authenticateRequest(request).catch(() => null);
            validating = false;
            if (!current || !canAccessWorkspace(current.role, workspace)) close();
          }, 1000);
          const handshake = setTimeout(() => { if (decoder.phase !== 'messages') close(); }, 10000);
          entry.close = close;
          request.user = user;
          auditView(request, workspace).catch(() => {});
          upstream.on('error', close); upstream.on('close', close);
          ws.on('error', close); ws.on('close', close);
          upstream.on('data', data => {
            if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount > 4 * 1024 * 1024) return close();
            ws.send(data, { binary: true }, error => { if (error) close(); });
          });
          ws.on('message', (data, binary) => {
            if (!binary || !Buffer.isBuffer(data)) return close();
            queuedBytes += data.length;
            queuedMessages++;
            if (queuedBytes > 128 * 1024 || queuedMessages > 256) return close();
            queue = queue.then(async () => {
              if (!this.connections.has(entry)) return;
              const messages = decoder.push(data);
              if (Date.now() - windowStart >= 1000) { windowStart = Date.now(); events = 0; }
              events += messages.length;
              if (events > 250) return close();
              const authorized = messages.some(m => m.input) ? await canInput(user, workspace) : false;
              for (const message of messages) {
                if (message.input && !authorized) continue;
                if (!this.connections.has(entry) || upstream.destroyed) return;
                if (upstream.writableLength > 128 * 1024) return close();
                upstream.write(message.data);
              }
            }).catch(close).finally(() => { queuedBytes -= data.length; queuedMessages--; });
          });
        });
      } catch { socket.destroy(); }
      finally { this.pending--; clearTimeout(timeout); }
    });
  }
  revokeSession(id) { for (const entry of this.connections) if (entry.user.sessionId === id) entry.close(); }
  revokeUser(id) { for (const entry of this.connections) if (entry.user.id === id) entry.close(); }
  revokeOtherSessions(id, keep) { for (const entry of this.connections) if (entry.user.id === id && entry.user.sessionId !== keep) entry.close(); }
  close() { for (const entry of this.connections) entry.close(); this.wss.close(); }
}
