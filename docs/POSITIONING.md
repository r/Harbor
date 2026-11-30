# Harbor Positioning (2026)

**Status:** Internal reference. It drives the website copy, talks and external materials.
**Last updated:** 30 November 2026. This revision recasts Harbor as implementing the emerging standards, refreshes the standards landscape from primary sources, and separates what Harbor ships from what's experimental. The landscape entries for AI browsers and assistants were last checked in May 2026.

This document captures the current landscape, why Harbor matters in it, and the language we use to describe Harbor. "We" means the people working on Harbor. It doesn't mean Mozilla. Read it before you write a deck, a blog post or a landing page about Harbor.

**Where this lives in the wider repo:**

- The **public site** (`whitepaper/index.html`, `landscape.html`, `spec.html`, `build.html`) is the rendered version of the framing on this page. If you change the framing here, carry it there.
- The **README** (`README.md`) and the **spec README** (`spec/README.md`) carry the short version of the same argument.
- The **changelog** records when the framing changes meaningfully. Add an entry when the differentiation argument or the differentiation table moves.

For the literal copy that ships on the site, read `whitepaper/index.html` directly. It's hand-written HTML, not generated, so the words on the page are the words in the file.

---

## The one-line summary

> Harbor explores how people can bring their own intelligence to the web, and how the web can work with their personal agents.

The longer version:

> We implement emerging standards where they exist and experiment with new capabilities where they don't. Our goal is a web where developers build against common interfaces, users choose their intelligence, and agents and websites can work together without depending on a single vendor. Harbor is a working experiment intended to inform that future.

---

## What we believe

These principles come before any API. When a design choice is unclear, check it against them.

- **The web developer should not choose the user's model**, just as they don't choose the user's browser.
- **Websites state their requirements. The user agent decides how to meet them.**
- **People can pick local, remote, proprietary or open-weight models.**
- **Websites don't need to know which model, inference provider or credentials the person has set up.**
- **Implementations compete on model quality and collaborate on the interface.**
- **Interoperability doesn't require identical outputs.** Different implementations can give different answers, as different speech synthesizers or geolocation sources do, and still be interoperable.
- **A website can ask to use the person's own intelligence, behind real permissions and resource controls.**

One motivation sits under all of these. When open-weight models improve, existing web apps should get better without their developers rewriting the integration.

---

## What Harbor is

Harbor is an independent implementation that the person controls. It's a browser extension today. It does two different things, and copy should keep them apart.

### Track A: implement the emerging standards

Where an emerging web standard covers a capability, Harbor implements it rather than a lookalike of its own. These are Community Group drafts, not settled standards, and two browser engines oppose them (see [where the browser engines stand](#where-the-browser-engines-stand)). Harbor implements them to help find out whether they can work across implementations.

| Capability | Standard | Direction |
|---|---|---|
| Inference the person provides | **Prompt API** (`LanguageModel`) | Website → the person's chosen model or agent |
| Functionality the website provides | **WebMCP** (`document.modelContext`) | Agent → the live website |

What Harbor adds is in the **implementation**, not the API: the person picks the backend. That could be a local model (Ollama, llamafile), a hosted one, an open-weight model, or the agent they already use. The website writes against the standard interface and never sees which one it got.

### Track B: experiment where no standard exists

The standards don't yet cover **permissioned access to a person's own agent**, as opposed to a bare model session. A personal agent brings persistent context, preferences, tools, memory and the ability to act for the person. That makes it a different thing from a language model session.

| Capability | Interface | Direction |
|---|---|---|
| The person's own agent | **Experimental Agent API** (`window.agent`) | Website → the person's agent |

This track is an experiment. Its shape isn't settled, and it isn't an adopted standard. Say "experimental" or "proposed" every time.

The Agent API is being narrowed to what only the person's agent can do:

- **`agent.run()`:** hand a task to the person's agent.
- **`agent.chat.open()`:** hand the conversation to the surface's own chat.
- **`agent.sessions`:** longer-lived conversations with the person's agent.
- **`agent.mcp.register()` and `discover()`:** point the agent to the site's own MCP server.
- **Permissions:** the grants behind all of the above.

Two parts are being removed:

- **`agent.tools.list()` and `tools.call()`.** A page reaches its own tools through WebMCP. It reaches the person's installed tools only through the person's agent, never directly.
- **The multi-agent API (`agent.agents.*`).** Work across several sites is orchestrated by the person's agent, which holds the person's authority, not by a website. A site that wants to plan a trip across vendors hands the plan to the person's agent.

Browser control (`agent.browser.*`) stays a stopgap outside the proposal.

The security problems here are real. Each needs an explicit answer:

- Instructions from a website must stay distinguishable from the person's instructions.
- Permission to request inference must not imply permission to reach personal memory or tools.
- The agent decides what personal information to disclose.
- Actions with side effects need their own authorization.
- Origins, scopes, provenance and revocation must be explicit.

A dedicated interface gives these interactions a place to be governed. It doesn't eliminate prompt injection by itself.

Today Harbor answers only some of these. In particular, when the person routes a site's model requests to their own agent, the site's prompt reaches an agent that has its own memory and tools. Harbor's consent prompt says the site gets the agent's full powers, and Harbor labels the prompt as the site's. Separating "may prompt a model" from "may use my agent's memory and tools" is open work.

### Where the page is shown doesn't matter

The page a person and their agent share (the *surface*) is a web rendering, in Gecko, WebKit or Blink. It can be a tab in an ordinary browser or a surface inside an agent's own app. Each agent decides where to put it, and Harbor doesn't prescribe the container.

**Browser control is a stopgap.** Harbor also lets an agent click, fill and navigate in a page (`agent.browser.*`). It's needed for now, but it isn't the model. Those actions run under the person's login, and the site can't tell them from the person's own. When the agent acts through the page's tools instead, the site's code can tell the agent's actions from the person's by the channel each arrives on.

### What's shipped, what's demonstrated, what's next

Keep these apart in every piece of copy. Don't promote something to a higher group until it's there.

**Ships in Harbor today** (on `main`, in Firefox and Chrome):

- **WebMCP page tools.** Pages register tools with `document.modelContext.registerTool()`. The person's agent can call them, whether it's Harbor's built-in agent or their own ACP agent. A hand-run interop test drives a real site's WebMCP tools (tale.fyi) through Harbor.
- **Your agent, from outside the browser.** An agent the person runs outside the browser (goose, Claude Code, Codex) can open pages and call their tools through `harbor-mcp`. It's off by default.
- **Bring your own agent over ACP.** The sidebar's Agent panel connects goose, Claude Code, Codex or any [Agent Client Protocol](https://agentclientprotocol.com/get-started/introduction) agent. With an agent selected, every model request a site makes goes to it.
- **A site's own MCP server.** A page can point to its MCP server with a `<link rel="mcp-server">` or `rel="mcp"` tag (`agent.mcp.discover()`) or register it (`agent.mcp.register()`). After the person allows it, the server's tools reach the person's agent alongside the page's tools.
- **Provenance.** Harbor tells the person's agent that a prompt or tool came from a site, and which one. The draft ACP proposal for carrying this is `docs/rfds/provenance.md`.
- **Per-origin consent.** Harbor shows a consent prompt, keeps per-site grants and an audit log, and gives the person a record of what their agent did for each site.
- **Model access through `window.ai`.** This is an older shape of the Prompt API, which Chrome has since dropped.

**In progress:**

- **Replacing `window.ai` with the Prompt API's `LanguageModel` itself.** Code written for Chrome's Prompt API will then run on Harbor unchanged, on Harbor's built-in model or the person's own agent. Pages will no longer list or pick models; the person picks in Harbor. `LanguageModel.create()` asks the person for consent the first time a site uses it. The first version is text only, with no `tools` option.
- **Aligning `document.modelContext` with the current WebMCP draft.** This removes Harbor's older `navigator.modelContext`, `addTool` and `removeTool`, and runs the applicable WebMCP Web Platform Tests.

**Demonstrated in related prototypes, outside Harbor:**

- **A modified goose harness** with a web pane, where the person and their agent use a website together. It reads the same MCP server link tags as Harbor and calls the page's tools.
- **Tale's WebMCP tools in ChatGPT Work**, in the built-in browser of ChatGPT's desktop app (November 2026). The same page tools Harbor's interop test uses worked in another vendor's agent without a bespoke integration.

**Next to explore:**

- Prompt API conformance: run the Web Platform Tests and report the results.
- Representative web apps run against several models with unchanged prompts, with public results on where portability holds and where it breaks.
- Discovering a site's remote MCP server from HTTP `Link` headers or a `/.well-known` file, once one of those proposals settles.
- The other built-in AI task APIs (Summarizer, Writer, Rewriter, Proofreader, Translator, Language Detector).

---

## How Harbor ships: one extension, your agent

**The pitch:** *Let websites use your agent.* Use it for the extension's store listing and anywhere else with room for one short line.

**One extension.** Harbor is a single browser extension, the thing a person installs from an extension store. It holds models, tools, permissions and the sidebar, and it puts the page-facing APIs on pages itself. There's one install, and one place to see which sites can use your agent and to take their access away.

**Names.**

- **Prompt API** and **WebMCP** are the standards Harbor implements. Use their names. Don't rename them, and don't call Harbor's support for them "Harbor's API".
- **The Web Agent API** is the spec in `spec/`. Its own proposal is the experimental Agent API (`window.agent`). `LanguageModel` belongs to the Prompt API and `document.modelContext` to WebMCP. Neither is part of Harbor's proposal.
- **Harbor** is the implementation.

Don't use "Web Agents API" (plural) in pitches, site copy, decks or posts. It's one letter away from the spec's name.

**Harbor decides whether a site may use your agent, and the agent does the work.** That decision is the browser's job. Until browsers make it themselves, Harbor makes it for them, with per-site, per-scope grants, the consent prompt, policy rules and the audit log. The agent does the work the site asked for, using the person's model or their own agent. How the agent does that work is up to the agent's harness: its sandbox, approvals and tools. Harbor doesn't constrain it.

---

## Introducing Harbor on the public site

The homepage is a provocation about who gets to act on the reader's behalf. The capability Harbor implements is permissioned access to the reader's own AI. A site asks to use it, and the browser brings that request to the reader, as it does for camera or location access.

- Lead with the reader's ownership of their intelligence, and make the case before offering setup instructions.
- Use a concrete example to show what each party controls. A newspaper could expose its archive search as WebMCP tools to a reader's chosen agent. The archive supplies the tools, the reader grants access, and the agent works with the results.
- For a hands-on introduction today, point readers to the Page Summarizer bookmarklet, and explain the developer setup it needs.
- Keep the detailed market comparison in the landscape essay.

---

## The standards, November 2026

This is the part of the landscape Harbor participates in. Describe each draft as a specification, separately from any one vendor's implementation of it.

### Prompt API

- **What it is:** a JavaScript interface (`LanguageModel.create()`, `availability()`, `prompt()`, `promptStreaming()`) for prompting "a browser-provided language model". Draft Community Group Report, W3C Web Machine Learning Community Group, 9 November 2026. It isn't on the W3C Standards Track.
- **It doesn't pick a model.** The spec abstracts away templating and tokenization and leaves the model to the implementation. **Don't say the Prompt API "standardizes one model" or "is a Gemini API".** That confuses Chrome's implementation with the spec.
- **Chrome** implements it with Gemini Nano, on the web from Chrome 148 and in extensions from Chrome 138. **Edge** didn't turn the API on with Chrome 148. In May 2026, citing interoperability concerns, it said it would keep the API behind a flag. Since November 2026 it has offered the Prompt API to live sites through an origin trial, on its own model, Aion Instruct (2.3B parameters). That model replaced Phi-4-mini, and Microsoft has released its weights. Two engines now run the same API on different models, which makes Edge a natural partner on interoperability evidence.
- **Google's polyfill** (Thomas Steiner and the Chrome team, open source) implements the spec on cloud backends (Gemini API, OpenAI) and locally (Transformers.js). In the polyfill, the website developer configures the backend. Harbor's difference is that the person picks it.
- **Chromium is working on interoperability in the open.** In the Intent to Ship thread (May 2026), the Blink API owners asked the Chrome team for four things:
  - an open, high-quality evaluation suite under open governance, with results tracked publicly
  - willingness to change the API, and the models behind it, where that improves interoperability
  - a fully open-source implementation in upstream Chromium
  - public sharing of compatibility problems when Chrome's model changes

  Chrome's Built-in AI team agreed in June 2026. It said an open-source implementation in upstream Chromium is "part of our plan of record" and named the "shift toward open-weight models like Gemma 4". It also committed to public reporting of breakages and to work through the Web Machine Learning Community Group. As of the team's last update (21 June 2026), timelines weren't set. Describe all of this as plans and commitments, not delivered work, until there's evidence otherwise.

Google could have exposed a proprietary Gemini API. It chose an implementation-independent one, in an open venue, and Harbor can build on that. Collaborating on a common interface doesn't require sharing any vendor's business model.

### WebMCP

- **What it is:** `document.modelContext.registerTool()` lets a page declare JavaScript tools that an agent can discover and call. Draft Community Group Report, W3C Web Machine Learning Community Group, 29 November 2026.
- **Browsers:** origin trials in Chrome 149 and Edge 150. Polyfills supply `document.modelContext` elsewhere.
- **Agents already use it.** In ChatGPT's desktop app, the built-in browser exposes page tools as "Site tools", which ChatGPT Work and Codex can discover and call. Other agents (Brave Leo, Meta AI on Ray-Ban Display) have announced support. Keep two things separate: a browser putting `document.modelContext` on pages, and an agent that can actually find and call those tools.

This adoption helps Harbor's case. An independent website can expose its functionality through an open interface once and work with several agents, without a bespoke integration for each. Say so, and don't imply that existing agents can't do this.

### MCP and finding a site's tools

- **Model Context Protocol (MCP)** is the open protocol agents use to talk to tool servers.
- **Finding a site's MCP server** without manual setup is complementary to WebMCP. An agent visiting a site finds the site's remote tools, and the person doesn't configure an integration for every site. Several proposals exist: link tags, HTTP `Link` headers and `/.well-known` server cards. Harbor reads link tags today.

### Where the browser engines stand

Mozilla and WebKit have serious reservations about both drafts. State them fairly, and in their terms.

| | Prompt API | WebMCP |
|---|---|---|
| **Mozilla** | Negative ([#1213](https://github.com/mozilla/standards-positions/issues/1213)) | Neutral, still open ([#1412](https://github.com/mozilla/standards-positions/issues/1412)) |
| **WebKit** | Oppose ([#495](https://github.com/WebKit/standards-positions/issues/495)) | Oppose ([#670](https://github.com/WebKit/standards-positions/issues/670)) |

The concerns about the Prompt API include:

- prompts tuned to one model's quirks, which entrench that model
- behavior that differs between implementations and regresses when a model is upgraded
- developers sniffing for the model
- vendor usage policies attached to an implementation
- silent inference that spends the person's battery and compute with no consent

WebKit's WebMCP position lists concerns about security, privacy, meaningful user consent, use cases, duplication of existing APIs, portability, internationalization and venue.

**How Harbor engages with them:** as questions an independent implementation can help answer with evidence. These are arguments we'd test, not rebuttals:

- **Other capabilities already vary by implementation.** Geolocation delegates acquisition and accuracy. Speech synthesis delegates voice and quality. Rendering, fonts and notifications all vary by client. The web absorbs that variation.
- **A vendor's terms aren't the spec's.** Mozilla's position cites Chrome's requirement to acknowledge Google's Generative AI Prohibited Uses Policy. That's a term of Chrome's implementation, not of the Prompt API. An independent implementation doesn't inherit it.
- **Consent and cost.** Harbor asks the person before a site prompts their model. The person chooses and pays for their own inference, which can be local and free.
- **Independent implementations are how interoperability problems get found.** Harbor can be one: run the same prompts across many models and publish what breaks, including results that support the concerns.

**Don't present Harbor's exploratory position as Mozilla's position.** Harbor isn't a Mozilla product. Don't turn copy into an argument against individual people or browser vendors.

---

## The rest of the landscape

The AI-browser and assistant entries below were last checked in May 2026. Recheck them before quoting product details.

### AI-native browsers: the vendor's agent is the browser

ChatGPT Atlas (OpenAI), Comet (Perplexity), Dia (The Browser Company), Copilot Mode in Edge (Microsoft), Gemini in Chrome (Google).

**Pattern:** the browser company picks the model, and your context and task history stay with that vendor. Several of these vendors are also where WebMCP adoption is happening, which is welcome: a site's tools work with their agents too.

### Browser AI assistants: a sidebar, sometimes with your own model

Brave Leo (bring your own model; WebMCP support announced), Mozilla's AI Window and AI Controls in Firefox.

**Pattern:** the person gets a choice of assistant, but websites can't use the assistant's model. AI is a feature *for the person*, not yet a *capability of the platform*.

### Bring your own key in developer tools

VS Code's Language Model Chat Provider, JetBrains, Vercel AI Gateway, GitHub Copilot SDK.

**Pattern:** letting people bring their own keys is common inside developer tools. Harbor brings the same idea to the open web, behind standard interfaces.

### Agent-to-company protocols

Remote MCP servers, A2A (Agent2Agent), the Personal Agent Protocol, UCP (Universal Commerce Protocol) and Web Bot Auth.

**Pattern:** these define how an agent reaches a company. They're complementary to Harbor. Whatever agent a person uses with these protocols could be the agent a Harbor page talks to.

---

## What's still missing

The standards cover a lot. These are the gaps Harbor works on:

1. **Implementations where the person picks the backend.** The Prompt API leaves the model to the implementation. In the implementations we know of, the browser vendor picks it or, in the polyfill, the website developer does. Harbor's is in progress.
2. **Evidence about portability.** It's an open question whether the same prompts give acceptable results across models, and where they don't. That needs independent implementations and published results, not argument.
3. **Permissioned access to the person's own agent**, not just a model session: context, memory and tools, behind explicit scopes, provenance and revocation. No standard covers this yet. It's Harbor's experimental track.
4. **One consent model across the three capabilities.** A site asking for inference, an agent calling a site's tools, and a site asking for the person's agent should go through one permission boundary per origin, as `geolocation` and `camera` do.
5. **An adoption path today.** Harbor runs as an extension in Firefox and Chrome now, while browsers decide what to build in.

---

## How we say the differentiation

Three sentences, in order of importance:

1. **"Harbor implements the web's emerging AI standards, but you choose the model or agent behind them, not the website and not the browser vendor."**
2. **"Websites build against the Prompt API and WebMCP. Harbor runs them on your intelligence, local or hosted, proprietary or open-weight, and aims to publish what it learns about interoperability."**
3. **"Where no standard exists yet, such as letting a site work with your own agent, Harbor experiments in the open, so the standards conversation has something concrete to work with."**

If we have one minute, we say all three. If we have ten seconds, we say the first.

---

## Differentiation table

This table goes on the website and in decks. Columns separate a **specification** from a **vendor's implementation** of it.

| | Vendor agent browsers (Atlas, Comet, Gemini in Chrome) | Chrome's implementation of the Prompt API | Prompt API and WebMCP specs | **Harbor** |
|---|---|---|---|---|
| Who picks the model | The browser vendor | Chrome (Gemini Nano) | Left to the implementation | **The person: local, hosted, open-weight or their own agent** (for model calls, once `LanguageModel` lands) |
| Who pays for inference | Mixed (the vendor often subsidizes) | No fee; runs on the person's device | Left to the implementation | **The person: local or hosted** |
| Can a website use the model? | Through the vendor's product, on the vendor's terms | Yes, in Chrome | Yes, through `LanguageModel` | **Yes, in Firefox and Chrome** (moving from `window.ai` to `LanguageModel` is in progress) |
| Page-declared tools (WebMCP) | Some, increasingly | Origin trial (Chrome 149) | `document.modelContext` | **Implemented. Your own agent can call them, in or outside the browser.** |
| Can a site use the person's own agent? | No, only the vendor's | No | Not in scope | **Experimental (`window.agent`), over ACP** |
| Consent before inference | Vendor-specific | Chrome's choice | Left to the implementation | **Asks per origin; grants are revocable** |

---

## What we are not

- **Not a competing standard.** Where the Prompt API or WebMCP covers a capability, Harbor implements it and aims to contribute back rather than invent an alternative.
- **Not a browser.** Harbor runs inside Firefox, Chrome and others.
- **Not an agent.** Harbor implements the interfaces that web pages and the person's agent talk through. "Your agent" always means the person's own agent, whichever one they use.
- **Not a model provider.** Harbor connects to the models and agents people bring.
- **Not a Mozilla product,** and not Mozilla's position on any standard. It's an experiment by people who care about user-controlled AI on the open web.
- **Not finished.** The experimental track in particular is meant to change with feedback.

---

## Where Harbor sits relative to the standards

| Layer | Standard | Harbor's stance |
|---|---|---|
| Page calls a model | **Prompt API** (`LanguageModel`), W3C Web Machine Learning CG | Implement the spec itself, with the person's choice of backend. Replacing `window.ai` is in progress. Contribute conformance and portability evidence. |
| Page declares tools | **WebMCP** (`document.modelContext`), W3C Web Machine Learning CG | Implemented, and reachable by the person's own agent. Aligning with the current draft and its tests. |
| Agent finds a site's tools | MCP, with server discovery still being proposed | Reads MCP server link tags today. Will follow whichever discovery proposal settles. |
| Agent reaches a company | Remote MCP, A2A, the Personal Agent Protocol, UCP, Web Bot Auth | Complementary. Harbor doesn't implement them. They're how the person's agent reaches companies directly. |
| Page works with the person's own agent, under permissions | **No standard yet** | Experimental Agent API (`window.agent`). This is what Harbor would bring to a standards venue, as a proposal. |

---

## The two-paragraph elevator

> Websites that want AI features face a bad choice today. They can ask people for API keys, run their own AI backend, or embed someone else's. The web is working on a better answer. The Prompt API gives pages a standard way to ask for a language model, and WebMCP gives agents a standard way to call a page's tools. Agents in ChatGPT and elsewhere already call WebMCP tools, though Mozilla and WebKit have real reservations about both drafts. The open question is who chooses the intelligence behind those interfaces: the browser vendor, the website, or the person.
>
> Harbor's answer is the person. It's a browser extension for Firefox and Chrome that implements WebMCP and is moving to the Prompt API, and runs them on whatever the person brings: a local model, a hosted one, an open-weight model or the agent they already use. Websites write to the standard and never handle credentials. Harbor also experiments, openly, with the layer the standards don't cover yet: letting a site work with the person's own agent, under explicit permissions. It's a working experiment meant to inform the standards, not a product competing with them.

---

## Talking points by audience

### For developers building web apps

- Write to the standard. `await LanguageModel.create()` is the same code for Chrome's model and for whatever the person has chosen in Harbor. No keys, no backend, no billing per user. (Harbor's move from `window.ai` to `LanguageModel` is in progress.)
- State what your app needs. Don't pick the model. Feature-detect with `availability()`, and let the person's user agent decide how to meet the request.
- Expose your site's functionality with `document.modelContext.registerTool()`. The same tools work in ChatGPT's built-in browser, in Chrome's and Edge's trials, and through Harbor with the person's own agent.
- Point agents to your MCP server with a link tag, and they can find your remote tools without the person setting anything up.

### For people thinking about security and privacy

- A site's request goes through an interface with per-origin, per-scope, revocable grants, so it can be governed: consented to, audited and attributed. That's an improvement over an agent reading the whole DOM. It's not immunity. Text from a page or a tool result can still try to steer the agent, and Harbor's threat model assumes the agent will sometimes be tricked.
- Harbor tells the person's agent which site a prompt or tool came from (provenance), so the agent and its harness can apply rules by origin instead of trusting a tool's name.
- Permission to prompt a model should not mean access to the person's memory or tools. Harbor's scopes separate them, with one gap today: when the person routes model requests to their own agent, the site's prompt reaches that agent, memory and tools included. The consent prompt says so, and closing the gap is open work.
- Local-first is real. With Ollama or llamafile, the data never leaves the machine. Cloud is a choice, not the default.
- Browser control (click, fill) is the exception. It runs under the person's login, and it's a stopgap.

### For browser vendors and standards people

- Harbor implements the drafts and doesn't compete with them. It's an independent WebMCP implementation, with a Prompt API implementation in progress, where the person chooses the backend.
- We want to help with interoperability: conformance runs, the same apps tested against many models with unchanged prompts, and published results on where portability holds and where it breaks. That evidence bears on the concerns the Chromium API owners, Mozilla and WebKit have raised.
- Some of Mozilla's and WebKit's concerns can be tested: prompts tuned to one model, upgrade regressions, consent, cost and vendor terms. An implementation with many backends and a consent prompt is one way to test them. Results may support the concerns.
- The experimental Agent API is offered as input, not as a finished proposal. Feedback that changes it is the point.

### For Mozilla, open-source and "user-controlled AI" people

- Harbor tests whether a shared interface with the intelligence chosen by the person works in practice, today.
- Open-weight models improve quickly. If web apps are written to a standard interface, and prompts port well enough, those gains can reach existing sites without a rewrite. The portability evals are how we'd find out.
- Harbor is not a Mozilla product and doesn't speak for Mozilla's standards positions. It's an experiment that can inform them.

### For people building agents or agent protocols

- Harbor is the client; your agent does the work. Any ACP agent can serve websites through Harbor today, with Harbor handling each site's consent.
- Your agent can call a page's WebMCP tools from outside the browser through `harbor-mcp`, the same tools other agents call natively.
- Agent-to-company protocols cover how your agent reaches a company. Harbor covers how a page and your agent work together once the page is open. The two fit together.
- We don't mind where the page is rendered: the person's browser, or a surface in your agent's own app.

---

## Headlines and taglines we like

- **"Let websites use your agent."** (the extension's pitch)
- **"Common interfaces. Your intelligence."**
- **"The website asks. You choose who answers."**
- **"Your model. Your credentials. Your context. Every website."**
- **"The web doesn't have to pick an AI vendor."**
- **"AI on your side."** (carried over from the existing whitepaper)

## Headlines we avoid

- "Harbor is an AI browser." (It isn't a browser.)
- "Harbor's alternative to the Prompt API" or "Harbor's `window.ai`". (Harbor implements the Prompt API itself.)
- "The Prompt API is Google's Gemini API." (It's a specification. Chrome's implementation uses Gemini Nano.)
- "Agents can't use WebMCP yet." (Several can.)
- "Web Agents API" as a product name. (Say Harbor. "Web Agent API" is the spec.)
- "Harbor is a Mozilla product" or "Mozilla's answer to Chrome." (It isn't.)
- "Harbor prevents prompt injection." (It makes requests governable and attributable. It doesn't make them safe.)
- "Harbor is secure because it has fewer features." (Lead with the positive security story.)

---

## How Harbor sounds

Harbor sounds like the trusted captain of a dolphin-spotting tour. The captain has done this a thousand times, so you can relax. They keep watch, tell you plainly what's happening, and check with you before anything changes course. The trip is a pleasure, and you might see something wonderful. The captain is there so you can enjoy the water.

This applies to everything a person sees: the sidebar, the permission prompts, the directory, the demos and the site.

- **Calm and sure.** Short sentences, no alarm. "Calm seas today", not "Bridge: Connected".
- **Plain about safety.** When something matters, the captain says exactly what it is. A permission prompt names the site, the person's agent and what the site gets, in ordinary words, with no metaphor in the grant itself.
- **The person's agent is theirs.** Say "your agent", and name it ("goose"). Not "helper", "assistant" or "AI".
- **Warm, first person where it helps.** Harbor may speak as "I" in welcomes and status ("I'll keep watch while you browse"), never in consent text.
- **Delight is in the setting, not the jokes.** Open water, a horizon, a low sun, a ripple: the feeling that something might surface. Never draw the dolphin, use mascots or emoji, or pun.
- **Calm screens.** One thing at a time on the first screen: who's helping, what this site can do, what happened. Technical controls live in Settings. Icons come from one library (Lucide), never emoji.
- **No protocol names.** People see their agent's name, not ACP, MCP or "the bridge", except in Settings, where the technical words are useful.

---

## Source list (for fact-checking copy)

**Standards**

- Prompt API, Draft CG Report (9 Nov 2026): https://webmachinelearning.github.io/prompt-api/
- WebMCP, Draft CG Report (29 Nov 2026): https://webmachinelearning.github.io/webmcp/
- WebMCP implementation status: https://github.com/webmachinelearning/webmcp/blob/main/implementation-status.md
- Web Machine Learning Community Group: https://webmachinelearning.github.io/

**Implementations**

- Chrome Prompt API: https://developer.chrome.com/docs/ai/prompt-api
- Prompt API polyfill (May 2026): https://developer.chrome.com/docs/ai/prompt-api-polyfill
- Edge Prompt API docs (updated 23 Nov 2026): https://learn.microsoft.com/en-us/microsoft-edge/web-platform/prompt-api
- Edge, "Introducing Aion Instruct and Prompt API in Microsoft Edge" (19 Nov 2026): https://blogs.windows.com/msedgedev/2026/11/19/hybrid-intelligence-on-the-web-introducing-aion-instruct-and-prompt-api-in-microsoft-edge/
- ChatGPT site tools (WebMCP): https://learn.chatgpt.com/docs/webmcp

**Interoperability discussion and positions**

- Blink Intent to Ship, Prompt API: https://groups.google.com/a/chromium.org/g/blink-dev/c/iR6R7-nQeHI. The API owners' requests are dated 23 May 2026, Chrome's reply 3 June, and the latest status 21 June.
- Mozilla on the Prompt API: https://github.com/mozilla/standards-positions/issues/1213. Its reasoning is in [this comment](https://github.com/mozilla/standards-positions/issues/1213#issuecomment-4347988313).
- Mozilla on WebMCP: https://github.com/mozilla/standards-positions/issues/1412
- WebKit on the Prompt API: https://github.com/WebKit/standards-positions/issues/495
- WebKit on WebMCP: https://github.com/WebKit/standards-positions/issues/670

**Agent protocols**

- Agent Client Protocol (ACP): https://agentclientprotocol.com/get-started/introduction
- goose over ACP: https://goose-docs.ai/docs/gdk/acp/
- A2A (Agent2Agent): https://a2a-protocol.org
- Personal Agent Protocol 1.0 spec (14 Nov 2026): https://personalagentprotocol.org/docs/1.0/spec
- Universal Commerce Protocol: https://ucp.dev
- Web Bot Auth (IETF draft): https://datatracker.ietf.org/doc/draft-ietf-webbotauth-httpsig-protocol/

**Security research on agentic browsers**

- Chrome's agentic security architecture (8 Dec 2025): https://blog.google/security/architecting-security-for-agentic/
- Edge, "Considerations for Safe Agentic Browsing" (23 Oct 2025): https://blogs.windows.com/msedgedev/2025/10/23/considerations-for-safe-agentic-browsing/
- Trail of Bits' Comet audit (20 Feb 2026): https://blog.trailofbits.com/2026/02/20/using-threat-modeling-and-prompt-injection-to-audit-comet/
- Same-origin policy bypass research: https://agent-security.cs.washington.edu/agentic_browsers_sop.html

**Browser assistants (May 2026)**

- Mozilla AI Window (13 Nov 2025): https://blog.mozilla.org/en/firefox/ai-window/
- Mozilla AI Controls in Firefox 148 (Feb 2026): https://blog.mozilla.org/firefox/ai-controls/
- Brave Leo BYOM: https://brave.com/blog/byom-nightly
