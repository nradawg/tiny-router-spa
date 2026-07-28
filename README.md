# tiny-router-spa

A client-side SPA router from scratch in TypeScript — history and hash modes, async navigation guards, redirects, scroll restoration, and **race-safe transitions**. History is injectable, so all 22 tests run without a browser.

Part of a build-your-own-x series: rebuild the tool to understand the tool.

```ts
import { Router, createMemoryHistory } from 'tiny-router-spa-history';

const router = new Router({
  history: createBrowserHistory(),
  routes: [
    { path: '/', handler: Home },
    { path: '/users/:id', handler: User },
    { path: '/admin', guard: async () => (await isAdmin()) || '/login' },
    { path: '/files/*rest', handler: Files },
  ],
  onResolve: (match) => render(match.route.handler, match.params),
});
await router.start();
```

## Why client routing is harder than server routing

Server routing answers "what do I return?" once. Client routing owns a **state machine across time**, and that's where the real bugs live:

**Navigation is async.** Guards await — auth checks, data preloads — so two navigations can be in flight simultaneously. If the slow one lands last, the user sees the wrong page. Every transition here carries a generation number; a stale result is discarded rather than committed. There's a test that starts a hanging navigation, completes a faster one, then releases the first and asserts it resolves to `null` and never fired `onResolve`.

**Guards can redirect, and redirects chain.** A hop limit turns an accidental guard cycle into a named `NavigationError` instead of a hung tab.

**History is a side effect that can desync from what you rendered.** This is the part most hand-rolled routers get wrong, and it's what the adversarial review caught here.

## What the adversarial review caught (2 P1s + 1)

1. **Cancelled back-navigation left the address bar lying.** On `popstate` the URL has *already* moved; a guard returning `false` kept the old route rendered while the bar showed the new URL. The committed route's URL is now restored.
2. **Redirecting during back/forward skipped all history updates** — the router committed `/about` while the browser stayed on the popped `/old`. The redirect target now replaces that entry.
3. **Hash-mode `replace()` was really a push**: assigning `location.hash` always adds an entry, so `start()` created a spurious one and `{ replace: true }` stayed reachable via Back. Now uses `location.replace()` when available, with a fallback for fake windows.

All three regression-tested — and #1 and #2 are precisely the class of bug my in-memory tests were structurally blind to, which is the argument for the review gate.

## Also here

Param decoding (malformed escapes fail the match rather than throwing), null-prototype param objects, query/hash splitting, scroll positions saved per location and restored only on back/forward, and a memory history with real back/forward stacks including forward-branch truncation.

## Test

```bash
npm install
npm test   # 22 tests: matching, guards, redirect loops, races, scroll, hash mode
```

## License

MIT
