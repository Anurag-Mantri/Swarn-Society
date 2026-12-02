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

test('persists binary edits and coalesced provenance together after a failed store', async ({ signIn, database }) => {
  const author = await signIn('file-author');
  const peer = await signIn('file-peer');
  const { id: workspace } = await write<{ id: string }>(author.page.request, '/api/servers', { name: 'Edit provenance' });
  const base = `/api/servers/${workspace}`;
  await write(author.page.request, base + '/members', { userId: peer.id });
  const { id: file } = await write<{ id: string }>(author.page.request, base + '/files', { path: 'text.txt' });
  const writer = connectFile(file, await cookieFor(author.page));
  const reader = connectFile(file, await cookieFor(peer.page));
  const documentText = async () => {
    const result = await database.query('select document from workspace_files where id = $1', [file]);
    const doc = new Y.Doc();
    try {
      if (result.rows[0].document) Y.applyUpdate(doc, result.rows[0].document);
      return doc.getText('content').toString();
    } finally { doc.destroy(); }
  };
  const events = async () => (await database.query(
    "select event from knowledge_sources where server_id = $1 and source_id like 'edited:%'", [workspace],
  )).rows.map(row => row.event);
  try {
    await expect.poll(() => writer.provider.synced && reader.provider.synced).toBe(true);
    // A sequence survives rollback and signals that persistence actually failed.
    await database.query(`create schema store_failure_test;
      create sequence store_failure_test.attempt;
      create table store_failure_test.files(id uuid primary key);
      create function store_failure_test.reject_edit() returns trigger language plpgsql as $$
      begin
        if exists(select 1 from store_failure_test.files where id::text = new.event->>'fileId') then
          perform nextval('store_failure_test.attempt');
          raise exception 'Fixture store failure';
        end if;
        return new;
      end $$;
      create trigger test_edit_store before insert on knowledge_sources for each row
        execute function store_failure_test.reject_edit();`);
    await database.query('insert into store_failure_test.files values ($1)', [file]);
    writer.text.insert(0, 'hello');
    writer.text.insert(5, ' world');
    await expect.poll(async () => (await database.query('select is_called from store_failure_test.attempt')).rows[0].is_called).toBe(true);
    expect(await documentText()).toBe('');
    expect(await events()).toEqual([]);

    await database.query('delete from store_failure_test.files where id = $1', [file]);
    await expect.poll(() => reader.text.toString()).toBe('hello world');
    reader.text.insert(11, '!');
    await expect.poll(documentText).toBe('hello world!');
    const edits = await events();
    expect(new Set(edits.map(event => event.actor.id))).toEqual(new Set([author.id, peer.id]));
    expect(new Set(edits.map(event => event.sourceId)).size).toBe(edits.length);
    for (const event of edits) {
      const minute = Date.parse(event.occurredAt);
      expect(minute % 60000).toBe(0);
      expect(event).toEqual({ type: 'file.changed', fileId: file, serverId: workspace, actor: { kind: 'person', id: event.actor.id },
        occurredAt: event.occurredAt, sourceId: `edited:${file}:${event.actor.id}:${minute}` });
    }
  } finally {
    writer.close();
    reader.close();
    await database.query('drop schema if exists store_failure_test cascade');
  }
});
