// SPDX-License-Identifier: AGPL-3.0-only
import '@fontsource-variable/inter';
import './styles.css';
import { mount } from 'svelte';
import App from './App.svelte';
import { applySavedTheme } from './lib/theme';

applySavedTheme();

mount(App, { target: document.getElementById('app')! });
// Only now: if starting the app fails, the message in index.html is all there is to see.
document.getElementById('not-started')?.remove();

// Installable app: open the dashboard offline with the last data it showed (see public/sw.js).
// Not under the Vite dev server (it serves /src/*.ts, which the cache must not keep).
if (!document.querySelector('script[src^="/src/"]') && 'serviceWorker' in navigator) {
  addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
