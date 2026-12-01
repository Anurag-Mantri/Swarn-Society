<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { creditAccountSchema, type CreditAccount, type CreditAccountPage, type CreditLedger } from '@swarmroom/protocol';
  import { api } from './api';
  import CreditOperation from './CreditOperation.svelte';

  let { workspaceId }: { workspaceId: string } = $props();
  let kind = $state<CreditAccount['kind']>('agent');
  let accountId = $state('');
  let accounts = $state<CreditAccountPage['accounts']>([]);
  let nextCursor = $state<string | null>(null);
  let ledger = $state<CreditLedger | null>(null);
  let opened = $state<CreditAccount | null>(null);
  let accountRequest = $state.raw<AbortController | null>(null);
  let ledgerRequest = $state.raw<AbortController | null>(null);
  let accountError = $state('');
  let ledgerError = $state('');
  let operation = $state<{ kind: 'issue' | 'transfer'; account: CreditAccount } | null>(null);
  let operationNotice = $state('');

  function message(problem: unknown, fallback: string) {
    return problem instanceof Error ? problem.message : fallback;
  }

  async function loadAccounts(after: string | null = null) {
    accountRequest?.abort();
    const controller = new AbortController();
    accountRequest = controller;
    accountError = '';
    try {
      const page = await api.creditAccounts(workspaceId, kind, after, controller.signal);
      controller.signal.throwIfAborted();
      accounts = after ? [...accounts, ...page.accounts] : page.accounts;
      nextCursor = page.nextCursor;
    } catch (problem) {
      if (!controller.signal.aborted) accountError = message(problem, 'Could not load credit accounts.');
    } finally {
      if (accountRequest === controller) accountRequest = null;
    }
  }

  function chooseKind(event: Event & { currentTarget: HTMLSelectElement }) {
    kind = event.currentTarget.value === 'host' ? 'host' : 'agent';
    accountId = '';
    accounts = [];
    nextCursor = null;
    ledgerRequest?.abort();
    ledger = null;
    opened = null;
    ledgerError = '';
    void loadAccounts();
  }

  function openLedger(event: SubmitEvent) {
    event.preventDefault();
    const account = creditAccountSchema.safeParse({ kind, id: accountId.trim() });
    if (!account.success) {
      ledgerError = 'Enter the account ID as a UUID.';
      return;
    }
    void loadLedger(account.data);
  }

  async function loadLedger(account: CreditAccount) {
    ledgerRequest?.abort();
    ledger = null;
    opened = null;
    ledgerError = '';
    const controller = new AbortController();
    ledgerRequest = controller;
    try {
      const result = await api.creditLedger(workspaceId, account, controller.signal);
      controller.signal.throwIfAborted();
      ledger = result;
      opened = account;
    } catch (problem) {
      if (!controller.signal.aborted) ledgerError = message(problem, 'Could not load the credit ledger.');
    } finally {
      if (ledgerRequest === controller) ledgerRequest = null;
    }
  }

  function startOperation(kind: 'issue' | 'transfer', account: CreditAccount) {
    operationNotice = '';
    operation = { kind, account };
  }

  function creditSaved() {
    operation = null;
    operationNotice = 'Credit entry recorded.';
    if (opened) void loadLedger(opened);
  }

  onMount(() => { void loadAccounts(); });
  onDestroy(() => {
    accountRequest?.abort();
    ledgerRequest?.abort();
  });
</script>

<section class="credits" aria-label="Workspace credit ledger">
  <h1>Internal credits</h1>
  <form onsubmit={openLedger}>
    <label for="credit-kind">Account type</label>
    <select id="credit-kind" value={kind} onchange={chooseKind}>
      <option value="agent">Agent</option>
      <option value="host">Host</option>
    </select>

    <label for="credit-account">Known accounts</label>
    <select id="credit-account" value={accountId} onchange={(event) => { accountId = event.currentTarget.value; }}
      disabled={!accounts.length}>
      <option value="">Choose an account</option>
      {#each accounts as account (account.id)}
        <option value={account.id}>{account.label} ({account.id})</option>
      {/each}
    </select>

    {#if accountRequest}
      <p role="status">Loading credit accounts…</p>
    {:else if accountError}
      <p role="alert">{accountError}</p>
      <button type="button" onclick={() => loadAccounts(nextCursor)}>Retry account list</button>
    {:else if nextCursor}
      <button type="button" onclick={() => loadAccounts(nextCursor)}>Load more accounts</button>
    {/if}

    <label for="credit-id">Account ID</label>
    <input id="credit-id" bind:value={accountId} required maxlength="36" spellcheck="false" />
    <button type="submit" disabled={Boolean(ledgerRequest) || !accountId.trim()}>View ledger</button>
  </form>
  {#if ledgerRequest}<p role="status">Loading ledger…</p>{/if}
  {#if ledgerError}<p role="alert">{ledgerError}</p>{/if}

  {#if operationNotice}<p role="status">{operationNotice}</p>{/if}
  {#if operation}
    <CreditOperation {workspaceId} mode={operation.kind} account={operation.account}
      onsaved={creditSaved} onclose={() => { operation = null; }} />
  {/if}
  {#if ledger && opened}
    <section aria-label="Account entries">
      <h2>{accounts.find((account) => account.id === opened?.id)?.label ?? opened.id}</h2>
      <p>Account ID <code>{opened.id}</code></p>
      <p>Balance <strong>{ledger.balance} credits</strong></p>
      {#if !operation}
        {@const account = opened}
        <button type="button" onclick={() => startOperation('issue', account)}>Issue credits</button>
        <button type="button" disabled={ledger.balance === '0'} onclick={() => startOperation('transfer', account)}>Transfer credits</button>
      {/if}
      <h3>Recent activity</h3>
      {#if ledger.entries.length}
        <ul>
          {#each ledger.entries as entry (entry.id)}
            {@const sent = entry.fromKind === opened.kind && entry.fromId === opened.id}
            <li>
              <strong>{sent ? '−' : '+'}{entry.amount}</strong>
              <span>{entry.fromKind ? (sent ? 'Transferred out' : 'Transferred in') : 'Issued'}</span>
              <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
              <p>{entry.reason}</p>
            </li>
          {/each}
        </ul>
      {:else}
        <p>This account has no credit activity.</p>
      {/if}
    </section>
  {/if}
</section>

<style>
  .credits { flex: 1; overflow: auto; padding: 1.25rem; }
  h1 { margin: 0; font-size: 1.25rem; }
  h2, h3 { font-size: 1.05rem; overflow-wrap: anywhere; }
  form { display: grid; gap: .45rem; margin-block: 1rem; max-width: 38rem; }
  button { justify-self: start; }
  select, input { min-width: 0; max-width: 100%; }
  ul { padding: 0; list-style: none; }
  li { border-top: 1px solid var(--line); padding-block: .55rem; overflow-wrap: anywhere; }
  li p { margin: .3rem 0 0; }
  time { color: var(--muted); margin-inline-start: .5rem; }
</style>
