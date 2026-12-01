<script lang="ts">
  import { creditEntrySchema, type CreditAccount, type CreditEntryInput } from '@swarmroom/protocol';
  import { api, ApiError } from './api';

  let { workspaceId, mode, account, onsaved, onclose }: {
    workspaceId: string;
    mode: 'issue' | 'transfer';
    account: CreditAccount;
    onsaved: () => void;
    onclose: () => void;
  } = $props();

  const transferring = $derived(mode === 'transfer');
  let destinationKind = $state<CreditAccount['kind']>('agent');
  let destinationId = $state('');
  let amount = $state<number | undefined>();
  let reason = $state('');
  let pending = $state.raw<CreditEntryInput | null>(null);
  let busy = $state(false);
  let error = $state('');

  async function record(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    error = '';
    const retrying = pending !== null;
    if (!pending) {
      if (typeof crypto.randomUUID !== 'function') {
        error = 'Open Swarmroom over HTTPS or localhost to record credits.';
        return;
      }
      const parsed = creditEntrySchema.safeParse({
        requestId: crypto.randomUUID(),
        from: transferring ? account : undefined,
        to: transferring ? { kind: destinationKind, id: destinationId.trim() } : account,
        amount,
        reason,
      });
      if (!parsed.success) {
        const firstError = parsed.error.issues[0];
        error = firstError?.path.join('.') === 'to.id' ? 'Enter the destination account ID as a UUID.'
          : firstError?.path[0] === 'amount' ? 'Enter an amount from 1 to 1,000,000 whole credits.'
          : firstError?.path[0] === 'reason' ? 'Enter a reason for this credit entry.'
          : firstError?.message ?? 'Check the credit entry and try again.';
        return;
      }
      pending = parsed.data;
    }

    busy = true;
    try {
      await api.recordCredit(workspaceId, pending);
      pending = null;
      onsaved();
    } catch (problem) {
      if (!retrying && problem instanceof ApiError && [400, 401, 403, 404, 409, 429].includes(problem.status)) {
        pending = null;
        error = problem.message;
        return;
      }
      const detail = problem instanceof ApiError ? `${problem.message} ` : '';
      error = `${detail}The server did not confirm this entry. Retry this request or check the account balance before recording another entry.`;
    } finally {
      busy = false;
    }
  }
</script>

<form aria-labelledby="credit-operation-heading" onsubmit={record}>
  <h2 id="credit-operation-heading">{transferring ? 'Transfer credits' : 'Issue credits'}</h2>
  <p>{transferring ? 'Source account' : 'Destination account'} <code>{account.kind} {account.id}</code></p>
  <fieldset disabled={Boolean(pending) || busy}>
    {#if transferring}
      <label for="credit-destination-kind">Destination type</label>
      <select id="credit-destination-kind" bind:value={destinationKind}>
        <option value="agent">Agent</option>
        <option value="host">Host</option>
      </select>
      <label for="credit-destination-id">Destination account ID</label>
      <input id="credit-destination-id" bind:value={destinationId} required maxlength="36" spellcheck="false" />
    {/if}
    <label for="credit-amount">Amount</label>
    <input id="credit-amount" type="number" bind:value={amount} min="1" max="1000000" step="1" required />
    <label for="credit-reason">Reason</label>
    <input id="credit-reason" bind:value={reason} maxlength="250" required />
  </fieldset>
  {#if error}<p role="alert">{error}</p>{/if}
  <div class="actions">
    <button type="submit" disabled={busy}>{busy ? 'Recording…' : pending ? 'Retry credit entry' : 'Record credit entry'}</button>
    <button type="button" disabled={busy} onclick={onclose}>Close form</button>
  </div>
</form>

<style>
  form { margin-block: 1rem; max-width: 38rem; padding: .85rem; border: 1px solid var(--line); }
  h2 { margin: 0; font-size: 1.05rem; }
  p { overflow-wrap: anywhere; }
  fieldset { border: 0; padding: 0; min-width: 0; display: grid; gap: .45rem; }
  input, select { min-width: 0; }
  .actions { display: flex; flex-wrap: wrap; gap: .45rem; margin-block-start: .75rem; }
</style>
