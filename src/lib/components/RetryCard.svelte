<script lang="ts">
  import type { Retry } from '../services/coaching'

  export let retry: Retry
  export let disabled = false
  export let onListen: () => void
  export let onSkip: () => void
</script>

<section
  class="self-stretch mt-4 p-4 bg-zinc-900 border border-amber-500/30 rounded-2xl space-y-3"
  aria-live="polite"
>
  <p class="text-sm font-medium text-amber-400">
    {retry.revealed ? 'Listen and say it once more' : 'Almost! Find the error and say it again'}
  </p>

  {#each retry.items as item (item.id)}
    <div class="space-y-1">
      {#if item.outcome}
        <p class="text-sm text-emerald-500 font-medium">✓ {item.corrected}</p>
      {:else}
        <p class="text-sm text-zinc-400 italic">"{item.original}"</p>
        {#if retry.revealed}
          <p class="text-sm text-emerald-500 font-medium">{item.corrected}</p>
          <p class="text-xs text-zinc-400" lang="es">{item.explanation}</p>
        {:else if item.hint}
          <p class="text-xs text-zinc-400" lang="es">{item.hint}</p>
        {/if}
      {/if}
    </div>
  {/each}

  {#if retry.heard}
    <p class="text-xs text-zinc-500">I heard: "{retry.heard}"</p>
  {/if}

  <div class="flex gap-2">
    {#if retry.revealed}
      <button
        class="h-10 px-4 text-sm font-medium rounded-lg bg-zinc-700 hover:bg-zinc-600 text-zinc-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        onclick={onListen}
        {disabled}
      >
        Listen
      </button>
    {/if}
    <button
      class="h-10 px-4 text-sm font-medium rounded-lg border border-zinc-700 text-zinc-300 hover:text-zinc-100 hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
      onclick={onSkip}
      {disabled}
    >
      Skip
    </button>
  </div>
</section>
