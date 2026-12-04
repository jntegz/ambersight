<!-- Copies text to the clipboard and says whether it worked. The text is built when pressed. -->
<!-- SPDX-License-Identifier: AGPL-3.0-only -->
<script lang="ts">
  import Icon from './Icon.svelte';

  let { text, title, label = '', ghost = false }: {
    text: () => string;
    /** What gets copied. Also the name of the button when it shows only its icon. */
    title: string;
    label?: string;
    /** Without a border, next to other buttons that have none. */
    ghost?: boolean;
  } = $props();

  let result = $state<'' | 'copied' | 'failed'>('');
  const said = $derived({ '': '', copied: 'Copied', failed: 'Could not copy' }[result]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  async function copy() {
    try {
      await navigator.clipboard.writeText(text());
      result = 'copied';
    } catch {
      // No permission, or a page opened over plain HTTP, where browsers have no clipboard.
      result = 'failed';
    }
    clearTimeout(timer);
    timer = setTimeout(() => (result = ''), result === 'copied' ? 1500 : 4000);
  }
</script>

<button type="button" class:ghost class:icon={!label && result !== 'failed'} class:failed={result === 'failed'} {title} aria-label={label ? undefined : title} onclick={copy}>
  <Icon name={result === 'copied' ? 'check' : result === 'failed' ? 'warning' : 'copy'} size={ghost ? 14 : 16} />
  {#if label || result === 'failed'}{said || label}{/if}
</button>
<span class="sr-only" role="status">{said}</span>

<style>
  button { gap: 6px; font-size: 13px; min-height: 32px; padding: 0 10px; background: transparent; color: var(--ink-muted); white-space: nowrap; }
  button:hover { color: var(--ink); background: var(--surface); }
  .icon { width: 32px; padding: 0; }
  .ghost { min-height: 36px; padding: 0 14px; font-size: 14px; }
  button.failed { color: var(--warning-text); }
</style>
