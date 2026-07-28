/**
 * tiny-router-spa — a client-side router from scratch.
 *
 * Server routing answers "what do I return?" once. Client routing owns
 * a STATE MACHINE across time, and that difference is where the real
 * problems live:
 *
 *   NAVIGATION IS ASYNC. Guards can await (auth checks, data preloads),
 *   so two navigations can be in flight at once. If the slow one lands
 *   last, the user sees the wrong page. Every transition carries a
 *   generation number and a stale result is discarded — the race fix
 *   most hand-rolled routers are missing.
 *
 *   GUARDS CAN REDIRECT, and redirects can chain. A hop limit turns an
 *   accidental guard cycle into a named error instead of a hung tab.
 *
 *   HISTORY IS A SIDE EFFECT. push vs replace, popstate from the back
 *   button, and scroll restoration all have to stay consistent with the
 *   route the app actually rendered.
 *
 * The History interface is injectable, so all of it is testable without
 * a browser — the tests use a from-scratch history that models the back
 * and forward stacks.
 */

export interface RouteMatch {
  path: string;
  params: Record<string, string>;
  query: URLSearchParams;
  hash: string;
  route: RouteDefinition;
}

export interface GuardContext {
  to: RouteMatch;
  from: RouteMatch | null;
}

export type GuardResult = void | boolean | string;
export type Guard = (ctx: GuardContext) => GuardResult | Promise<GuardResult>;

export interface RouteDefinition {
  /** Pattern with :params and an optional trailing *rest. */
  path: string;
  name?: string;
  guard?: Guard;
  /** Arbitrary payload — a component, a loader, whatever the app needs. */
  handler?: unknown;
}

export interface HistoryLike {
  /** Current location as a path + query + hash string. */
  current(): string;
  push(url: string): void;
  replace(url: string): void;
  /** Subscribe to back/forward. Returns an unsubscribe. */
  listen(cb: (url: string) => void): () => void;
  scrollTo?(position: number): void;
  scrollPosition?(): number;
}

export class NavigationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NavigationError';
  }
}

const MAX_REDIRECTS = 10;

// ---------------------------------------------------------------------------
// Pattern matching
// ---------------------------------------------------------------------------

interface CompiledRoute {
  def: RouteDefinition;
  segments: string[];
}

function compile(def: RouteDefinition): CompiledRoute {
  return { def, segments: def.path.split('/').filter(Boolean) };
}

function matchRoute(
  compiled: CompiledRoute,
  pathSegments: string[],
): Record<string, string> | null {
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  const { segments } = compiled;
  for (let i = 0; i < segments.length; i++) {
    const pattern = segments[i]!;
    if (pattern.startsWith('*')) {
      params[pattern.slice(1) || 'rest'] = pathSegments.slice(i).join('/');
      return params;
    }
    const actual = pathSegments[i];
    if (actual === undefined) return null;
    if (pattern.startsWith(':')) {
      let decoded: string;
      try {
        decoded = decodeURIComponent(actual);
      } catch {
        return null; // malformed escape — this route doesn't match
      }
      params[pattern.slice(1)] = decoded;
    } else if (pattern !== actual) {
      return null;
    }
  }
  return pathSegments.length === segments.length ? params : null;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

export interface RouterOptions {
  routes: RouteDefinition[];
  history: HistoryLike;
  /** Global guard, run before the matched route's own guard. */
  guard?: Guard;
  /** Called with the resolved match after every successful navigation. */
  onResolve?: (match: RouteMatch) => void;
  /** Restore scroll position on back/forward. Default true. */
  restoreScroll?: boolean;
}

export class Router {
  private readonly routes: CompiledRoute[];
  private readonly history: HistoryLike;
  private readonly globalGuard?: Guard;
  private readonly onResolve?: (match: RouteMatch) => void;
  private readonly restoreScroll: boolean;
  private readonly scrollPositions = new Map<string, number>();
  private unlisten: (() => void) | null = null;

  /** Monotonic id: only the newest navigation may commit. */
  private generation = 0;
  private currentMatch: RouteMatch | null = null;

  constructor(options: RouterOptions) {
    this.routes = options.routes.map(compile);
    this.history = options.history;
    this.globalGuard = options.guard;
    this.onResolve = options.onResolve;
    this.restoreScroll = options.restoreScroll ?? true;
  }

  get current(): RouteMatch | null {
    return this.currentMatch;
  }

  /** Resolve a URL to a match without navigating. */
  match(url: string): RouteMatch | null {
    const [pathAndQuery = '', hash = ''] = url.split('#');
    const [path = '/', queryString = ''] = pathAndQuery.split('?');
    const segments = path.split('/').filter(Boolean);
    for (const compiled of this.routes) {
      const params = matchRoute(compiled, segments);
      if (params) {
        return {
          path,
          params,
          query: new URLSearchParams(queryString),
          hash,
          route: compiled.def,
        };
      }
    }
    return null;
  }

  /** Begin listening to history and resolve the current URL. */
  async start(): Promise<void> {
    this.unlisten = this.history.listen((url) => {
      void this.navigate(url, { fromPopState: true });
    });
    await this.navigate(this.history.current(), { replace: true });
  }

  stop(): void {
    this.unlisten?.();
    this.unlisten = null;
  }

  /**
   * Navigate. Returns the committed match, or null when the navigation
   * was cancelled by a guard or superseded by a newer one.
   */
  async navigate(
    url: string,
    options: { replace?: boolean; fromPopState?: boolean } = {},
  ): Promise<RouteMatch | null> {
    const generation = ++this.generation;
    let target = url;

    for (let hop = 0; ; hop++) {
      if (hop > MAX_REDIRECTS) {
        throw new NavigationError(`Redirect loop: exceeded ${MAX_REDIRECTS} hops at ${target}`);
      }
      const match = this.match(target);
      if (!match) throw new NavigationError(`No route matches ${target}`);

      const ctx: GuardContext = { to: match, from: this.currentMatch };
      const verdict = await this.runGuards(ctx);
      // A newer navigation started while we awaited — abandon this one.
      if (generation !== this.generation) return null;
      if (verdict === false) {
        // On popstate the URL ALREADY moved, so a cancelled navigation
        // would leave the address bar showing a page we never rendered.
        // Put the committed route's URL back. (Codex P1.)
        if (options.fromPopState && this.currentMatch) {
          this.history.replace(this.locationUrl(this.currentMatch));
        }
        return null;
      }
      if (typeof verdict === 'string') {
        // A redirect during popstate must also correct the URL — the
        // browser is still sitting on the popped entry. (Codex P1.)
        if (options.fromPopState) {
          this.history.replace(verdict);
        }
        target = verdict;
        continue;
      }

      // Save the outgoing scroll position before the URL changes.
      if (this.restoreScroll && this.currentMatch && this.history.scrollPosition) {
        this.scrollPositions.set(this.locationKey(this.currentMatch), this.history.scrollPosition());
      }

      // popstate already moved history (and any redirect above already
      // corrected it); anything else must record the entry itself.
      if (!options.fromPopState) {
        const currentUrl = this.history.current();
        if (options.replace || currentUrl === target) this.history.replace(target);
        else this.history.push(target);
      }

      this.currentMatch = match;
      this.onResolve?.(match);

      if (this.restoreScroll && this.history.scrollTo) {
        const key = this.locationKey(match);
        this.history.scrollTo(options.fromPopState ? (this.scrollPositions.get(key) ?? 0) : 0);
      }
      return match;
    }
  }

  private async runGuards(ctx: GuardContext): Promise<GuardResult> {
    if (this.globalGuard) {
      const verdict = await this.globalGuard(ctx);
      if (verdict === false || typeof verdict === 'string') return verdict;
    }
    if (ctx.to.route.guard) return ctx.to.route.guard(ctx);
    return undefined;
  }

  private locationKey(match: RouteMatch): string {
    return match.path + (match.query.toString() ? `?${match.query.toString()}` : '');
  }

  /** Full URL (path + query + hash) for a committed match. */
  private locationUrl(match: RouteMatch): string {
    return this.locationKey(match) + (match.hash ? `#${match.hash}` : '');
  }
}

// ---------------------------------------------------------------------------
// Histories
// ---------------------------------------------------------------------------

/** In-memory history with real back/forward stacks — used by the tests. */
export function createMemoryHistory(initial = '/'): HistoryLike & {
  back(): void;
  forward(): void;
  entries(): string[];
} {
  const stack: string[] = [initial];
  let index = 0;
  let scroll = 0;
  const listeners = new Set<(url: string) => void>();
  const emit = (): void => {
    for (const cb of [...listeners]) cb(stack[index]!);
  };
  return {
    current: () => stack[index]!,
    push(url) {
      stack.splice(index + 1); // truncate the forward branch, like a browser
      stack.push(url);
      index = stack.length - 1;
    },
    replace(url) {
      stack[index] = url;
    },
    listen(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    scrollTo(position) {
      scroll = position;
    },
    scrollPosition: () => scroll,
    back() {
      if (index > 0) {
        index--;
        emit();
      }
    },
    forward() {
      if (index < stack.length - 1) {
        index++;
        emit();
      }
    },
    entries: () => [...stack],
  };
}

export interface HashWindow {
  location: {
    hash: string;
    /** Real browsers expose replace(); fakes may omit it. */
    href?: string;
    replace?(url: string): void;
  };
  addEventListener(type: 'hashchange', cb: () => void): void;
  removeEventListener(type: 'hashchange', cb: () => void): void;
}

/** Hash-mode history over any location-ish object (browser or fake). */
export function createHashHistory(win: HashWindow): HistoryLike {
  const read = (): string => win.location.hash.slice(1) || '/';
  return {
    current: read,
    push(url) {
      win.location.hash = url;
    },
    replace(url) {
      // Assigning location.hash pushes a NEW entry, so replace() would
      // behave exactly like push() — start() would add a spurious entry
      // and { replace: true } would stay reachable via Back. Use the real
      // replacement API when it exists. (Codex finding.)
      if (typeof win.location.replace === 'function') {
        const base = (win.location.href ?? '').split('#')[0] ?? '';
        win.location.replace(`${base}#${url}`);
        return;
      }
      win.location.hash = url;
    },
    listen(cb) {
      const handler = (): void => cb(read());
      win.addEventListener('hashchange', handler);
      return () => win.removeEventListener('hashchange', handler);
    },
  };
}
