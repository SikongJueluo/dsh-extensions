# @dsh-extensions/ui

Shared browser-half UI for this repository's DSH plugins. It is a private
workspace package: each plugin bundles the components it uses into its own
`lib/client.js`, so there is no shared UI bundle to install or enable.

The stack is shadcn/ui composition on **Base UI** primitives
(`@base-ui/react`), **Tailwind CSS v4** utilities, and the public DSH theme
tokens. It is not a general-purpose component library.

The one exception is `src/host/primitives.ts`: it re-exports the host's own
`@deepseek-ai/dsh-client-ui-primitives` for controls whose look and keyboard
behavior must match the stock UI. That package is pinned to the host release,
requested from the shell's frozen module table at runtime, and never bundled.
Import it from the `@dsh-extensions/ui/host` subpath so plugins that do not use
it never request the module. Those devDependencies below `@shikijs/langs` exist
only because the published primitives manifest omits its own runtime imports;
they serve Storybook and the jsdom tests and never reach a production bundle.

## Layout

| Path | Purpose |
| --- | --- |
| `src/components/*.tsx` | shadcn-style components (Button, Input, Field, Card, Badge, Alert, Progress, Spinner, Switch, Select, Dialog, Table, Toast) |
| `src/theme.css` | `@theme inline` mappings from `--dsw-alias-*` tokens, scoped base rules |
| `src/lib/cn.ts` | `clsx` + `tailwind-merge`, configured for the `dshx:` utility prefix |
| `src/types.ts` | the client-half context contract (`apply(ctx)` surface) |
| `src/host/primitives.ts` | the pinned host `dsh-client-ui-primitives` re-exports, exposed as `@dsh-extensions/ui/host` |
| `src/host/anchored-surface.tsx` | `AnchoredSurface`: CSS anchor positioning and host-menu material, exposed as `@dsh-extensions/ui/host/anchored-surface` |
| `src/host/menu-panel.tsx` | `MenuPanel`: anchored host-menu card (header, scrolling viewport, footer) exposed as `@dsh-extensions/ui/host/menu-panel` |
| `src/host/tool-call-record.ts` | `ExternalToolCallRecord` and its helper types: the host-recorded shape of one external tool call, exposed as `@dsh-extensions/ui/host/tool-call-record` |
| `src/host/tool-call-node.ts` | `createHostToolCallDefinition`: projects that record stream into the host's own `tool-call` chat node so the stock `ToolCallTree`/`ToolRow` renders it, exposed as `@dsh-extensions/ui/host/tool-call-node` |

## Rules

1. **Scope shared controls with `<Root>`.** `Root` adds the `dshx-root`
   class for the scoped reset and `dshx:` utilities. Host controls and
   third-party slot contributions stay outside that scope. Never import
   Tailwind Preflight or style `body`, `html`, or host classes.
2. **Only public alias tokens.** Color decisions use the mapped classes
   (`bg-surface`, `text-fg-muted`, `border-border-strong`, `bg-brand`, …),
   which resolve to `--dsw-alias-*`. Do not hard-code a hex color or reach for
   an internal host variable.
3. **Prefix every utility with `dshx:`.** Variants come after the prefix:
   `dshx:hover:bg-surface-2`, `dshx:pointer-coarse:min-h-11`,
   `dshx:data-[checked]:bg-brand`.
4. **Notices render in their owning slot.** `ToastProvider`, `useToastManager`,
   and `ToastViewport` let a plugin display local notifications in `shell.overlay`.
   The viewport scopes its styles under `Root` and stays in the slot subtree.
   `ConfigStatusToast` uses the same viewport and shares it across config sources.
   Every plugin bundle registers
   its status URL in one page-wide coordinator (a `globalThis` property), and
   the first mounted component renders the single viewport and polls all URLs,
   so two broken configs stack instead of covering each other. It shows the
   current error on mount, does not repeat a dismissed error within one DSH
   connection generation, and re-announces current errors only after a new
   generation is established (never on loss) and the fresh status confirms
   they are still present.
   Recovery is announced only for a real invalid → valid transition of a
   plugin file; a changed error updates the open notice, and a plugin that
   unloads is removed silently.
5. **Interactive controls are Base UI by default.** `Switch`, `Select`, and
   `Dialog` are the shared wrappers. Their popups portal into a container inside
   the component subtree, not `document.body`, so theme inheritance and slot DOM
   ownership stay intact. That container also joins the browser **top layer**
   (`popover="manual"` + `showPopover`, see `src/lib/top-layer.ts`) while the
   popup is open: a top-layer box paints above every stacking context and
   ignores ancestor `transform` / `filter` / `contain` / `overflow`, so a host
   surface that is animated, blurred or scroll-clipped cannot cover or cut the
   popup — the failure mode the fixed-position portal had before. New in-subtree
   popup portals use `useTopLayer` on a zero-sized anchor, with `z-index` only as
   the pre-top-layer fallback. The preset-kit model menu instead mounts in its
   own `shell.overlay` target: this escapes composer clipping without painting
   over the team contribution's host-managed tooltip.
   Dialogs keep Base UI's focus trap, Escape handling, and focus return. `Select` defaults to an `align="start"` popup and offers
   `variant="ghost"` for DSH inline selectors; it stays the shared control for
   ordinary selects. Pass `align="end"` when the control sits at the right edge
   so the popup keeps its right edge fixed and expands left.
   Use `MenuPanel` (`@dsh-extensions/ui/host/menu-panel`) for an anchored host
   menu with a fixed header and footer and a scrolling
   `.dshx-menu-panel-viewport`. Compose `AnchoredSurface`
   (`@dsh-extensions/ui/host/anchored-surface`) directly when a view owns its
   page roles and scroll regions, as the preset-kit model menu does. Pass
   `align="end"` to align the right edges. The card opens above the trigger
   and flips below if needed. Keep scrolling inside the card. `MenuSurface`
   paints the material as an absolutely positioned child, so a scrolling card
   loses its background below the first screen of rows.
   The jj-workspace worktree option uses the host `Menu`
   and `Tooltip` through `@dsh-extensions/ui/host`, renders the menu in place,
   flips to the side with room, and caps the list height instead of portaling
   out of the hero scroll container. The host `MenuSurface` itself still
   portals one inert `aria-hidden` `[data-menu-backing]` decoration to the body
   (removed on close/unmount); that host-managed node is the only approved body
   exception, and plugin code must not add body nodes itself.
6. **Touch first.** Click handlers only; hover is an enhancement. Shared
   controls add `pointer-coarse` minimum targets. Tests for a new component
   should cover disabled, loading/empty, error, and long-content states.
7. **Reuse the host Tool row instead of rebuilding it.** An external tool
   source (an ACP agent, a remote runner) should publish
   `ExternalToolCallRecord` values and let `createHostToolCallDefinition`
   register a Definition on `ctx.uiConversation.events`; the node it emits is
   the host's `tool-call` kind, so `ToolCallTree` and `ToolRow` render it with
   no plugin component, CSS, or `dsh-client-ui-primitives` dependency. Keep
   the Definition `kind` unique (never `tool-call`); only the emitted node kind
   is `tool-call`. `argsRaw`, result `content`, and `meta` carry the facts the
   stock card models read, so normalize them there rather than styling.
8. **Styles follow the bundle.** `vite.config.ts` inlines the extracted CSS
   into the factory and inserts a `<style data-plugin="<package>">` element
   while the module materializes; the DSH loader claims that tag and removes
   it when the plugin is disabled or reloaded. Do not ship a CSS asset next to
   `client.js`.
9. **Build for the server render too.** `pnpm check:client` materializes every
   registered slot component through `react-dom/server`, so a
   `useSyncExternalStore` subscription needs its third `getServerSnapshot`
   argument (the same reader is fine when the store exists only in the
   browser). jsdom, by contrast, ignores CSS when deciding focusability:
   `focus()` moves into a `visibility: hidden` subtree. A component test that
   asserts focus must guard hidden ancestors (see
   `packages/reme/test/recall-popover.test.mjs`); otherwise only the browser
   acceptance catches that defect.

## Client build

Each browser-half plugin has:

```text
src/client/index.tsx    # exports apply + inject
src/client/styles.css   # Tailwind theme entry, @source lines
vite.client.config.ts   # defineClientConfig({ id, entry })
tsconfig.client.json    # tsconfig.client.base.json + src/client
```

`styles.css` is the standard three-import header:

```css
@layer theme, base, components, utilities;
@import "tailwindcss/theme.css" layer(theme) prefix(dshx);
@import "tailwindcss/utilities.css" layer(utilities) prefix(dshx);
@import "@dsh-extensions/ui/theme.css";

@source "./**/*.tsx";
@source "../../../ui/src/**/*.tsx";
```

A client with no UI at all (a pure `ctx.uiConversation.events` Definition)
needs neither `styles.css` nor a slot registration; its bundle is the loader
wrapper around plain TS. `pnpm check:client` accepts that shape and still
checks the wrapper, the registered id, the `require` allowlist, and unload
cleanup.

`pnpm build` runs tsdown for the host half and `vite build --config vite.client.config.ts` for the client half (the client-only name keeps Vitest from loading the library build settings). Vite
externalizes only the frozen platform table (`react`, `react/jsx-runtime`,
`react/jsx-dev-runtime`, `react-dom`, `react-dom/client`) plus an exact host
module a package declares in `dsh.client.external` (today only
`@deepseek-ai/dsh-client-ui-primitives`); Base UI, CVA, tailwind-merge, and
lucide are bundled. `pnpm check:client` rejects a request that is neither a
platform module nor a declared external.

## Adding a control

Add it only when a second consumer needs it. Keep the shadcn composition API
(subcomponents and `className`), put variant decisions in `cva`, and use the
existing token classes. Components that render overlays must accept the
in-subtree portal container pattern used by `Select` and `Dialog`.
