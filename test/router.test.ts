import { describe, expect, it, vi } from 'vitest';
import {
  NavigationError,
  Router,
  createHashHistory,
  createMemoryHistory,
  type RouteDefinition,
  type RouteMatch,
} from '../src/index.js';

const routes: RouteDefinition[] = [
  { path: '/', name: 'home' },
  { path: '/about', name: 'about' },
  { path: '/users/:id', name: 'user' },
  { path: '/users/:id/posts/:postId', name: 'post' },
  { path: '/files/*rest', name: 'files' },
];

const setup = (extra: Partial<ConstructorParameters<typeof Router>[0]> = {}) => {
  const history = createMemoryHistory('/');
  const resolved: RouteMatch[] = [];
  const router = new Router({
    routes,
    history,
    onResolve: (m) => resolved.push(m),
    ...extra,
  });
  return { history, router, resolved };
};

describe('matching', () => {
  it('resolves static, param, and wildcard routes', () => {
    const { router } = setup();
    expect(router.match('/')?.route.name).toBe('home');
    expect(router.match('/about')?.route.name).toBe('about');
    expect(router.match('/users/42')?.params).toEqual({ id: '42' });
    expect(router.match('/users/42/posts/7')?.params).toEqual({ id: '42', postId: '7' });
    expect(router.match('/files/a/b/c.txt')?.params).toEqual({ rest: 'a/b/c.txt' });
    expect(router.match('/nope')).toBeNull();
  });

  it('splits query and hash out of the path', () => {
    const { router } = setup();
    const m = router.match('/users/9?tab=posts&sort=new#section');
    expect(m?.params).toEqual({ id: '9' });
    expect(m?.query.get('tab')).toBe('posts');
    expect(m?.query.get('sort')).toBe('new');
    expect(m?.hash).toBe('section');
    expect(m?.path).toBe('/users/9');
  });

  it('decodes params; malformed escapes do not match', () => {
    const { router } = setup();
    expect(router.match('/users/n%40me')?.params).toEqual({ id: 'n@me' });
    expect(router.match('/users/bad%zz')).toBeNull();
  });

  it('param objects have no prototype (no __proto__ surprises)', () => {
    const { router } = setup();
    const params = router.match('/users/x')!.params;
    expect(Object.getPrototypeOf(params)).toBeNull();
  });
});

describe('navigation and history', () => {
  it('start resolves the initial URL without pushing a duplicate entry', async () => {
    const { history, router, resolved } = setup();
    await router.start();
    expect(resolved[0]!.route.name).toBe('home');
    expect(history.entries()).toEqual(['/']);
  });

  it('navigate pushes; replace does not grow the stack', async () => {
    const { history, router } = setup();
    await router.start();
    await router.navigate('/about');
    await router.navigate('/users/1');
    expect(history.entries()).toEqual(['/', '/about', '/users/1']);
    await router.navigate('/users/2', { replace: true });
    expect(history.entries()).toEqual(['/', '/about', '/users/2']);
  });

  it('back and forward drive the router through popstate', async () => {
    const { history, router, resolved } = setup();
    await router.start();
    await router.navigate('/about');
    await router.navigate('/users/5');

    history.back();
    await Promise.resolve();
    await Promise.resolve();
    expect(router.current?.path).toBe('/about');

    history.forward();
    await Promise.resolve();
    await Promise.resolve();
    expect(router.current?.path).toBe('/users/5');
    expect(resolved.map((r) => r.path)).toEqual(['/', '/about', '/users/5', '/about', '/users/5']);
  });

  it('unknown routes throw a named error', async () => {
    const { router } = setup();
    await router.start();
    await expect(router.navigate('/missing')).rejects.toBeInstanceOf(NavigationError);
  });

  it('stop() detaches from history', async () => {
    const { history, router } = setup();
    await router.start();
    await router.navigate('/about');
    router.stop();
    history.back();
    await Promise.resolve();
    expect(router.current?.path).toBe('/about'); // unchanged
  });
});

describe('guards', () => {
  it('a false verdict cancels navigation and leaves the URL alone', async () => {
    const { history, router } = setup({
      routes: [...routes, { path: '/admin', guard: () => false }],
    });
    await router.start();
    expect(await router.navigate('/admin')).toBeNull();
    expect(router.current?.path).toBe('/');
    expect(history.current()).toBe('/');
  });

  it('a string verdict redirects', async () => {
    const { router } = setup({
      routes: [...routes, { path: '/admin', guard: () => '/about' }],
    });
    await router.start();
    const match = await router.navigate('/admin');
    expect(match?.route.name).toBe('about');
    expect(router.current?.path).toBe('/about');
  });

  it('the global guard runs before the route guard and can redirect', async () => {
    const order: string[] = [];
    const { router } = setup({
      guard: ({ to }) => {
        order.push('global');
        return to.path === '/users/1' ? '/about' : undefined;
      },
      routes: routes.map((r) =>
        r.path === '/about' ? { ...r, guard: () => void order.push('route') } : r,
      ),
    });
    await router.start();
    await router.navigate('/users/1');
    expect(router.current?.path).toBe('/about');
    // Every hop is a fresh guard pass: start(/), /users/1, then the
    // redirected /about — where the route's own guard finally runs.
    expect(order).toEqual(['global', 'global', 'global', 'route']);
  });

  it('guards receive both to and from', async () => {
    const seen: Array<string | null> = [];
    const { router } = setup({
      guard: ({ to, from }) => void seen.push(`${from?.path ?? 'null'}->${to.path}`),
    });
    await router.start();
    await router.navigate('/about');
    expect(seen).toEqual(['null->/', '/->/about']);
  });

  it('redirect loops throw instead of hanging', async () => {
    const { router } = setup({
      routes: [
        { path: '/a', guard: () => '/b' },
        { path: '/b', guard: () => '/a' },
      ],
    });
    await expect(router.navigate('/a')).rejects.toThrow(/Redirect loop/);
  });

  it('async guards are awaited', async () => {
    const { router } = setup({
      routes: [
        ...routes,
        {
          path: '/slow',
          guard: async () => {
            await new Promise((r) => setTimeout(r, 20));
            return true;
          },
        },
      ],
    });
    await router.start();
    const match = await router.navigate('/slow');
    expect(match?.path).toBe('/slow');
  });
});

describe('race safety', () => {
  it('a slow navigation cannot overwrite a newer one', async () => {
    let releaseSlow: () => void = () => {};
    const { router, resolved } = setup({
      routes: [
        ...routes,
        {
          path: '/slow',
          guard: () => new Promise<void>((resolve) => (releaseSlow = () => resolve())),
        },
      ],
    });
    await router.start();

    const slow = router.navigate('/slow'); // starts, awaits its guard
    const fast = await router.navigate('/about'); // finishes first
    expect(fast?.path).toBe('/about');

    releaseSlow(); // the stale navigation finally resolves
    expect(await slow).toBeNull(); // discarded, not committed
    expect(router.current?.path).toBe('/about');
    expect(resolved.map((r) => r.path)).toEqual(['/', '/about']);
  });
});

describe('codex review findings', () => {
  const popped = async (history: ReturnType<typeof createMemoryHistory>): Promise<void> => {
    history.back();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  it('a guard cancelling a BACK navigation restores the URL (P1)', async () => {
    const history = createMemoryHistory('/');
    const router = new Router({
      routes: [...routes, { path: '/locked', guard: () => false }],
      history,
    });
    await router.start();
    // Reach /locked with the guard temporarily satisfied by navigating
    // directly through history, then go forward to /about and come back.
    history.push('/locked');
    history.push('/about');
    await router.navigate('/about', { fromPopState: true });
    expect(router.current?.path).toBe('/about');

    await popped(history); // back to /locked — guard says no
    expect(router.current?.path).toBe('/about'); // route unchanged
    expect(history.current()).toBe('/about'); // and the URL agrees
  });

  it('a guard redirecting a BACK navigation corrects the URL (P1)', async () => {
    const history = createMemoryHistory('/');
    const router = new Router({
      routes: [...routes, { path: '/old', guard: () => '/about' }],
      history,
    });
    await router.start();
    history.push('/old');
    history.push('/users/1');
    await router.navigate('/users/1', { fromPopState: true });

    await popped(history); // back to /old → guard redirects to /about
    expect(router.current?.path).toBe('/about');
    expect(history.current()).toBe('/about'); // URL follows the render
  });

  it('hash replace() uses location.replace, not a hash assignment', async () => {
    const calls: string[] = [];
    const win = {
      location: {
        hash: '#/about',
        href: 'https://app.test/index.html#/about',
        replace: (url: string) => {
          calls.push(url);
          win.location.hash = `#${url.split('#')[1] ?? ''}`;
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const router = new Router({ routes, history: createHashHistory(win) });
    await router.start(); // start() replaces — must not push
    expect(calls).toEqual(['https://app.test/index.html#/about']);

    await router.navigate('/users/7', { replace: true });
    expect(calls[1]).toBe('https://app.test/index.html#/users/7');
    expect(win.location.hash).toBe('#/users/7');
  });

  it('falls back to hash assignment when replace() is unavailable', async () => {
    const win = {
      location: { hash: '#/about' },
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const router = new Router({ routes, history: createHashHistory(win) });
    await router.start();
    await router.navigate('/users/2');
    expect(win.location.hash).toBe('/users/2');
  });
});

describe('scroll restoration', () => {
  it('restores position on back, resets to top on push', async () => {
    const history = createMemoryHistory('/');
    const router = new Router({ routes, history });
    await router.start();
    history.scrollTo(0);

    await router.navigate('/about');
    history.scrollTo(450); // user scrolls down on /about
    await router.navigate('/users/1');
    expect(history.scrollPosition()).toBe(0); // new page starts at the top

    history.back();
    await Promise.resolve();
    await Promise.resolve();
    expect(router.current?.path).toBe('/about');
    expect(history.scrollPosition()).toBe(450); // restored
  });
});

describe('hash history', () => {
  it('reads, writes, and listens through a location-like object', async () => {
    const listeners: Array<() => void> = [];
    const win = {
      location: { hash: '#/about' },
      addEventListener: (_t: 'hashchange', cb: () => void) => void listeners.push(cb),
      removeEventListener: vi.fn(),
    };
    const history = createHashHistory(win);
    const router = new Router({ routes, history });
    await router.start();
    expect(router.current?.route.name).toBe('about');

    await router.navigate('/users/3');
    expect(win.location.hash).toBe('/users/3');

    win.location.hash = '#/';
    listeners.forEach((cb) => cb());
    await Promise.resolve();
    await Promise.resolve();
    expect(router.current?.route.name).toBe('home');
  });
});
