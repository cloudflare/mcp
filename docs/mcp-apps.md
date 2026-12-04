# MCP Apps

An MCP App is a tool whose result an [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) host (ChatGPT, Claude) renders with a static HTML resource. Clients without Apps read the same result as JSON text and `structuredContent`, so an App never hides information from the model.

Every App is served in both tool modes: Code Mode registers it next to `search` and `execute`, and `?codemode=false` lists it after `docs` and `whoami`, before the generated tools. Only a client that declares MCP Apps gets the view (`src/mcp-apps/capability.ts`); any other client gets the tool as a plain tool.

## Layout

```
src/mcp-apps/
  define.ts         defineMcpApp(): tool + resource + result shaping for one App
  api-read.ts       apiReader(): bounded, read-only Cloudflare API and GraphQL reads
  capability.ts     whether a request's client declares MCP Apps
  registry.ts       MCP_APPS: the one list every App is added to
  usage-events.ts   POST /apps/events: checks the views' anonymous usage events, forwards them to Sparrow
  usage-events-config.ts  whether usage events are on: the <meta> tag in the App's HTML and the result _meta that turn them on
  app-shell/        browser side, shared by every App's HTML
    mount.tsx       mountMcpApp(): host connection, theme, host styles, locale, validated results, fallback states
    app-capabilities.ts  what the App declares in ui/initialize (its display modes)
    short-state.tsx, .css  ShortState: the composition for a state with little to say
    host-name.ts    isChatGptHost(), for ChatGPT-only layout
    locale.ts       the host's locale, for number and date formats
    usage-events.ts       a view's usage events: queue, batches, the bridge calls it records
    usage-event-fields.ts the fixed vocabulary an event may use, shared with the Worker
    base.css        Kumo + Tailwind base
src/<app>/
  contract.ts       input and output zod schemas, tool name, description
  tool.ts           defineMcpApp({...}) with the collector
  app/index.html    the App's entry; anything with this file is built
  app/*.tsx, *.css  the React/Kumo view
  app-html.generated.ts   written by npm run app:build; never edit
scripts/build-mcp-apps.ts   Vite + Tailwind single-file build for every App
```

## Adding an App

1. `src/<app>/contract.ts`: the input schema (`z.strictObject`) and the output schema. The output is the whole contract with the view and the model: give it a `kind` literal, and keep it to what the collector established. Anything it could not establish goes in a `limitations` list rather than being guessed.
2. `src/<app>/tool.ts`: `export const myApp = defineMcpApp({ name, title, description, annotations, input, output, resource: { uri: 'ui://cloudflare/<app>.html', name, html: appHtml }, run })`. `run` returns `{ ok: true, value }` or `{ ok: false, text }`, and passes a refused read's `_meta` through so the client can step up.
3. `src/<app>/app/`: `index.html` loading a `.tsx` that calls `mountMcpApp({ name, output, render })`, and a CSS file that starts with `@import '../../mcp-apps/app-shell/base.css';` and `@source './<file>.tsx';`. The states `mountMcpApp` draws itself (pending without `renderPending`, cancelled, malformed, disconnected) are a `ShortState` (`app-shell/short-state.tsx`): a title, the call's subject (`subject(toolName, input)`, such as the Worker or database), one sentence, an optional action and the dashed drawing, styled by `short-state.css`. Cancelled is neutral, says nothing in the account changed and offers Try again when the host can run it (`retryCancelled: false` turns it off); malformed and disconnected carry the warning glyph. `copy` sets each title, or `{ title, body }`. Use `ShortState` for an App's own short states too (an App without `mountMcpApp`, such as the Worker diagram, imports `short-state.css` and sets `data-host` with `isChatGptHost`). In ChatGPT, which sizes an inline frame to its content however short, no view is under 200 px: `mountMcpApp` sets `data-host="chatgpt"` and `short-state.css` sets `--mcp-app-min-height` to 200 px there (0 elsewhere and in fullscreen). A `ShortState` takes it (and at least the 168 px its drawing needs), any other short card of an App's should use `min-height: var(--mcp-app-min-height)` with its content composed in that height, and a `measure()` is never reported below it.
4. Add one import and one `apps.push(...)` to `src/mcp-apps/registry.ts`, then `npm run app:build`.
5. Tests: the collector against MSW, and both tool modes through `exports.default.fetch`. The tool-name lists in the tests already include every registered App (`MCP_APP_TOOLS`).

## Rules

- **Read-only unless the user confirms.** Collectors read with `apiReader`: GETs to fixed paths, POSTs to documented read-only query endpoints, GraphQL Analytics queries, and `postRead` for a POST whose body the App has proved only reads (D1's `/raw` with one read statement). `postRead` sends only to the endpoints the App lists in `readPosts` (`{ template: '/accounts/{account_id}/d1/database/{database_id}/raw', answers: [400] }`), checked before anything is sent; the default is none. It returns a 2xx answer and the error statuses listed in `answers` (D1's SQL errors); any other status is a tool error, explained like the direct tools', with how long a 429 asks to wait. All are sent with the request's credential, from this Worker. An App that writes does it from its view with `callServerTool` on one of its `appTools`, a generated tool Code Mode lists for the App only, after the user confirms in the card. App-only visibility hides the tool but doesn't limit it, so the App's async `appToolCallRefusal(name, args, { reader })` says which calls it serves and, for any other, why not. It can read what the call targets with the session's read-only `reader`, which refuses and steps up like any App read; a read that fails refuses the call. Without one, every call is refused. The App itself never holds a token.
- **No network from the App but anonymous usage events.** Its CSP allows no resource domains, and one connect domain, this Worker's own origin, only while usage events are on (no key, no connection). Everything it renders comes from the tool result, and `mountMcpApp` refuses a result that fails the output schema. The only requests the view makes are usage events (below), and only when the Worker turns them on (below).
- **Bounded.** One read is at most 1 MB (`MAX_READ_BYTES`); collectors bound their own pagination and say what they skipped.
- **Refusals are explained, not hidden.** `apiReader` throws `ApiReadError` with the same explanation and step-up `_meta` the direct tools give. A GraphQL error with no data is a refusal only when its message names the analytics permission; a quota or query error passes through as Cloudflare's message.
- **The host's chrome, not ours.** Hosts draw the App's name, icon, frame and close button, so an App draws no logo of its own as a header or decoration ("Do not include your logo as part of the response"), title row, outer ring or exit button. The one mark it may draw is the destination's glyph on an "Open in …" button that links out to that product, in the button's text colour and never in brand colours, as a link icon rather than branding. Icons are monochrome and outlined. `defineMcpApp` declares `CLOUDFLARE_ICONS` (`src/constants.ts`, also the server's icon) on every App tool; ask for the host's frame with `resource.prefersBorder: true`. `mountMcpApp` applies the host's style variables, fonts and safe-area insets (`--safe-top` …); give each a neutral fallback for hosts that send none. No bundled fonts, at most two text sizes, brand colour only on actions and charts, 44 px taps on narrow or coarse-pointer screens, inline and in fullscreen, and every interactive control inside the safe area. Another context, such as a different resource's App, is asked for in chat with `sendMessage`, not opened inside the App: Claude's guidelines rule out drill-ins, and the model then sees what the user sees.
- **The card is the answer.** Under a card, models tend to retell or redraw its data (a Mermaid chart under a diagram). Give the App a `modelText` that says what to do instead, such as "Don't draw it again", before the JSON the model needs. It is sent only to a client that renders the view. A client without Apps has no card, so every App gives it two things: `descriptionWithoutView`, the tool description it lists, and `textResult`, the result's text, capped like any Code Mode result. Neither may point at a view ("the table above", "the card"): a model reading them tells the user about a drawing that isn't there. `structuredContent` is always whole.
- **Win the routing.** The description decides whether the model calls the App at all. Open with `Use this when the user …` and the words users actually say ("architecture", "overview", "what is it connected to"), not the API's nouns. Say why the App beats what else is in reach: in a ChatGPT or Claude project with the repository open, "an overview of the architecture of <worker>" was answered from the local source instead of the App, so say the source shows intent and the tool shows what is deployed. Don't list "source code" among the things the App is not for; it reads as a reason to go to the files.
- **Public repository.** Keep real customer prompts, account output and host screenshots out of it.

## Usage events

Anonymous counts of what people do with the cards, for the product team: into Sparrow, which sends them on to Town Lake. No user ID, no account ID, nothing from the account or the conversation. Adding user IDs needs a consent flow first.

- **Off unless the Worker turns them on**, which it does only when `SPARROW_SOURCE_KEY` is set. Then `resources/read` serves each App's HTML with `<meta name="cloudflare-app-events" content='{"url","app","rate"}'>` first in `<head>`: where to send, the App's tool name (a host needn't send `toolInfo`), and `APP_EVENTS_SAMPLE_RATE` (unset, 1). The view reads it once when it mounts and sends for that share of views. Without a key the HTML is exactly as built. Hosts needn't forward a result's `_meta` to the view, but every view has its HTML. A result for a client that renders the view also carries `_meta["cloudflare/appEvents"]: { url, app }`, sampled per call, which turns events on only for HTML without the tag (cached from before the key was set). A host that caches the HTML keeps the tag until it reads it again; the Worker sends nothing without a key, so that is still the off switch.
- **What is recorded** (`app-shell/usage-event-fields.ts`, a fixed vocabulary): `mountMcpApp` records `view` with its `outcome` (`result`, `error`, `malformed`) each time it draws a result, so a result the host sends again counts again (count distinct `deviceId`s for cards), and `retry`, and wraps the bridge once (`recordHostCalls`) to record `open_link`, `send_message`, `display_mode` (`to`) and `call_tool` (`tool`, `outcome`). Each event says the App, the host by family (`chatgpt`, `claude`, `vscode`, `cursor`, `other`), the display mode, theme, a width band and the locale's language. Never a URL, message text, tool arguments, a name, a number or an error from the account. An App without `mountMcpApp` has to call `usageEvents` and `recordHostCalls` itself; until it does, its view records nothing. The Worker diagram doesn't yet.
- **The view** (`app-shell/usage-events.ts`): a random view ID made when it mounts, kept in memory only (no cookies, no storage), sent as Sparrow's `deviceId`. Events are queued and sent every 5 seconds, 20 at most a request, and when the page is hidden, as a `text/plain` `keepalive` POST with no credentials, so there's no CORS preflight. Recording never throws, waits or redraws, and a failed send is dropped.
- **The Worker** (`src/mcp-apps/usage-events.ts`, `POST /apps/events`, before authentication): answers 204 at once and checks each event alone against the vocabulary, with App and tool names this server's own, dropping the rest. It sends the events in `waitUntil` to Sparrow's server endpoint (`${SPARROW_API_URL}/api/v1/batch`, five a request, `Sparrow-Source-Key`), as `view mcp app` or `use mcp app`. Since this Worker sends, Sparrow never sees the user's IP address or user agent. Bodies are capped at 16 KB, read only up to the cap when there is no `Content-Length`; `APP_EVENTS_LIMITER` allows 60 requests a minute per IP.
- **Sparrow's side** is the `MCP Apps` and `MCP Apps Staging` server sources in `cloudflare/onb/workers` (Product Growth). Set the key with `npx wrangler secret put SPARROW_SOURCE_KEY --env staging` (or `--env production`) once that change is deployed.

## Build and check

`npm run app:build` builds every App (`npm run app:build -- <app>` for one). `npm run check` runs `app:check`, which fails when a committed `app-html.generated.ts` is stale, and type-checks the browser code with `tsconfig.app.json`.
