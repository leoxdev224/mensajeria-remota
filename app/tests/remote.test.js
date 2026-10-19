import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { WebSocket } from 'ws';
Object.assign(process.env, {
  DB_HOST:'127.0.0.1', DB_NAME:'test', DB_USER:'test', DB_PASSWORD:'test-only-password',
  JWT_SECRET:'test-only-session-signing-secret-long-enough',
  DESKTOP_HOST:'127.0.0.1',DESKTOP_CONTROL_TOKEN:'test-only-desktop-secret-long-enough',COOKIE_SECURE:'false'
});
const { pool } = await import('../src/db.js');
const { createSessionToken } = await import('../src/auth.js');
const { RemoteGateway } = await import('../src/remote-gateway.js');
test('gateway enforces input authorization, revocation and resource limits', { timeout: 15000 }, async (context) => {
  const received=[];
  const upstream=net.createServer(socket => socket.on('data', data => received.push(data)));
  upstream.listen(0,'127.0.0.1'); await once(upstream,'listening');
  const server=http.createServer(); server.listen(0,'127.0.0.1'); await once(server,'listening');
  const user={id:'test-user',session_id:'test-session',username:'observer',role:'cashier',enabled:true};
  mock.method(pool,'query',async()=>({ rows:[user] }));
  const gateway=new RemoteGateway(server,{ desktopFor:()=>({host:'127.0.0.1',port:upstream.address().port}), canInput:async()=>false, sameOrigin:()=>true,auditView:async()=>{} });
  let client;
  try {
    client=new WebSocket(`ws://127.0.0.1:${server.address().port}/remote/ws?workspace=main`,{headers:{Cookie:`shared_messenger_session=${createSessionToken(user,'test-session')}`}});
    await once(client,'open');
    const safe=Buffer.from([3,1,0,0,0,0,0,1,0,1]);
    client.send(Buffer.concat([Buffer.from('RFB 003.008\n'),Buffer.from([1,0]),safe,Buffer.from([4,1,0,0,0,0,0,65])]));
    await new Promise((resolve,reject)=>{
      const deadline=setTimeout(()=>{clearInterval(timer);reject(Error('upstream timeout'));},1500);
      const timer=setInterval(()=>{if(Buffer.concat(received).length>=24){clearTimeout(deadline);clearInterval(timer);resolve();}},5);
    });
    assert.deepEqual(Buffer.concat(received),Buffer.concat([Buffer.from('RFB 003.008\n'),Buffer.from([1,1]),safe]));
    const closed=once(client,'close');
    gateway.revokeSession('test-session');
    await closed;
    assert.equal(gateway.connections.size,0);
    const open = async () => {
      const connection = new WebSocket(`ws://127.0.0.1:${server.address().port}/remote/ws`, { headers: { Cookie: `shared_messenger_session=${createSessionToken(user,'test-session')}` } });
      await once(connection, 'open'); return connection;
    };
    await context.test('oversized WebSocket payload is disconnected', async () => {
      client = await open();
      const closed = once(client,'close');
      client.send(Buffer.alloc(65 * 1024));
      await closed;
      assert.equal(gateway.connections.size,0);
    });
    await context.test('fourth connection from the same user is rejected', async () => {
      const viewers=[];
      try {
        for(let i=0;i<3;i++) viewers.push(await open());
        const rejected = new WebSocket(`ws://127.0.0.1:${server.address().port}/remote/ws`, { headers: { Cookie: `shared_messenger_session=${createSessionToken(user,'test-session')}` } });
        await once(rejected,'error');
        assert.equal(gateway.connections.size,3);
      } finally {
        const closed=viewers.map(connection=>once(connection,'close'));
        gateway.revokeUser(user.id);
        await Promise.all(closed);
      }
    });
    await context.test('out-of-band account disable closes existing observers', async () => {
      client = await open();
      const closed = once(client,'close');
      user.enabled=false;
      await closed;
      assert.equal(gateway.connections.size,0);
    });
  } finally {
    client?.terminate(); gateway.close();
    await new Promise(resolve=>server.close(resolve));
    await new Promise(resolve=>upstream.close(resolve));
    mock.restoreAll(); await pool.end();
  }
});
