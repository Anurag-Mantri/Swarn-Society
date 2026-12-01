import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { Page } from '@playwright/test';
import WebSocket from 'ws';
import * as Y from 'yjs';
import { expect, test, write } from './fixtures';

const origin = 'http://localhost:5173';
const endpoint = 'ws://127.0.0.1:3000/collaboration';

async function cookieFor(page: Page) {
  const session = (await page.context().cookies()).find(cookie => cookie.name === 'session');
  if (!session) throw new Error('Test session is missing.');
  return `session=${session.value}`;
}

function connectFile(name: string, cookie: string) {
  const transport = new HocuspocusProviderWebsocket({
    url: endpoint,
    WebSocketPolyfill: class extends WebSocket {
      constructor(url: string) { super(url, { origin, headers: { cookie } }); }
    },
  });
  const document = new Y.Doc();
  const state = { denied: false, closed: false };
  const provider = new HocuspocusProvider({
    websocketProvider: transport, name, document,
    onAuthenticationFailed: () => { state.denied = true; },
    onClose: () => { state.closed = true; },
  });
  provider.attach();
  return { state, provider, text: document.getText('content'),
    close() { provider.destroy(); transport.destroy(); document.destroy(); } };
}

test('binary workspace sessions enforce origin and session before upgrade', async ({ signIn }) => {
  const { page } = await signIn('origin-check');
  async function handshake(originHeader: string, cookie: string) {
    return new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(endpoint, { origin: originHeader, headers: { cookie } });
      ws.on('error', reject);
      ws.once('unexpected-response', (_, response) => {
        response.resume();
        resolve(response.statusCode!);
        ws.terminate();
      });
      ws.once('open', () => { ws.close(); reject(new Error('Unexpected successful upgrade')); });
    });
  }
  expect(await handshake('http://untrusted.invalid', await cookieFor(page))).toBe(403);
  expect(await handshake(origin, '')).toBe(401);
});

test('binary document sync preserves concurrent edits and enforces live permissions and size limits', async ({ signIn, database }) => {
  const owner = await signIn('editor');
  const member = await signIn('peer');
  const { id: workspace } = await write<{ id: string }>(owner.page.request, '/api/servers', { name: 'Pair' });
  const path = `/api/servers/${workspace}`;
  const { id: file } = await write<{ id: string }>(owner.page.request, path + '/files', { path: 'notes.txt' });
  const { id: role } = await write<{ id: string }>(owner.page.request, path + '/roles', { name: 'Peer', permissions: 3 });
  await write(owner.page.request, path + '/members', { userId: member.id, roleId: role });
  const sessions: ReturnType<typeof connectFile>[] = [];
  const open = async (page: Page) => {
    const session = connectFile(file, await cookieFor(page));
    sessions.push(session);
    return session;
  };
  const grant = (permissions: number) => database.query('update roles set permissions = $1 where id = $2', [permissions, role]);
  try {
    const writer = await open(owner.page);
    const peer = await open(member.page);
    await expect.poll(() => writer.provider.synced && peer.provider.synced).toBe(true);
    writer.text.insert(0, 'A');
    peer.text.insert(0, 'B');
    await expect.poll(() => writer.text.length === 2 && writer.text.toString() === peer.text.toString()).toBe(true);
    const saved = writer.text.toString();
    await expect.poll(async () => {
      const row = await database.query('select document from workspace_files where id = $1', [file]);
      if (!row.rows[0].document) return '';
      const doc = new Y.Doc();
      Y.applyUpdate(doc, row.rows[0].document);
      const value = doc.getText('content').toString();
      doc.destroy();
      return value;
    }).toBe(saved);

    await grant(1);
    const reader = await open(member.page);
    await expect.poll(() => reader.text.toString()).toBe(saved);
    reader.text.insert(0, 'ignored');
    writer.text.insert(2, 'C');
    await expect.poll(() => peer.text.toString()).toBe(saved + 'C');
    expect(writer.text.toString()).toBe(saved + 'C');

    await grant(0);
    writer.text.insert(3, 'private');
    peer.provider.forceSync();
    await expect.poll(() => peer.state.closed && reader.state.closed).toBe(true);
    expect(peer.text.toString()).not.toContain('private');
    expect(reader.text.toString()).not.toContain('private');
    const denied = await open(member.page);
    await expect.poll(() => denied.state.denied).toBe(true);
    expect(denied.text.length).toBe(0);

    const observer = await open(owner.page);
    await expect.poll(() => observer.text.toString()).toBe(saved + 'Cprivate');
    writer.text.insert(0, 'x'.repeat(195 * 1024));
    await expect.poll(() => writer.state.closed || !writer.provider.isAuthenticated).toBe(true);
    expect(observer.text.toString()).toBe(saved + 'Cprivate');
  } finally {
    for (const session of sessions) session.close();
  }
});
