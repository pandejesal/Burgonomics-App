# Routes

TanStack **Router** generates this route tree at build time from the files in
this directory (`@tanstack/router-plugin/vite` writes `src/routeTree.gen.ts`),
and `src/router.tsx` mounts that tree on a hash-history `createRouter` as a
static SPA (`dist` for CI, `dist/mobile` for the deployed artifact). There is no
server runtime and no SSR. Every `.tsx` file here (except
`*.test.tsx`) defines a route. Do **not** create `src/pages/`,
`src/routes/_app/index.tsx`, or `app/layout.tsx` — those are Next.js / Remix
conventions. The only root layout is `src/routes/__root.tsx`.

## Conventions

| File                     | URL                                                     |
| ------------------------ | ------------------------------------------------------- |
| `index.tsx`              | `/`                                                     |
| `about.tsx`              | `/about`                                                |
| `users/index.tsx`        | `/users`                                                |
| `users/$id.tsx`          | `/users/:id` (dynamic — bare `$`, no curly braces)      |
| `posts/{-$category}.tsx` | `/posts/:category?` (optional segment)                  |
| `files/$.tsx`            | `/files/*` (splat — read via `_splat` param, never `*`) |
| `_layout.tsx`            | layout route (renders children via `<Outlet />`)        |
| `__root.tsx`             | app shell — wraps every page; preserve `<Outlet />`     |

`routeTree.gen.ts` is auto-generated. Don't edit it by hand.
