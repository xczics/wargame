/**
 * Client plugin host — the browser-side mirror of the server kernel. The core only
 * wires things up; every visible feature is a client plugin that registers Vue
 * components into the layout (see ../plugins.ts and docs/design/ui.md):
 *
 * - two fixed bands: `top` (page tabs plus band items) and `bottom` (status marks);
 * - pages between them, either two columns (left 1/3, right 2/3, each scrolling on its
 *   own) filled with blocks by any plugin, or a single component that takes the page over;
 * - entries (e.g. a building): opening one on a two-column page swaps the right column for
 *   the blocks registered on that kind of entry.
 *
 * Plugins talk to each other through client services, typed by augmenting
 * `ClientServiceMap` (same pattern as the server's `ServiceMap`).
 */
import {
	computed,
	inject,
	markRaw,
	reactive,
	ref,
	shallowReactive,
	shallowRef,
	toRaw,
	watch,
	type Component,
	type InjectionKey,
	type Ref,
	type ShallowRef,
} from 'vue';
import type { ClientState, Meta, UiProps, UiWhen, ViewMap } from '../../src/shared/api';
import { type ClientPartDef, type ClientViewDef, type ClientViewGet, partsAt, viewNeeds } from '../../src/shared/client-views';
import type { UiText } from '../../src/shared/ui';
import { ApiError, bootProgress, errorText, fetchFile, holdMeta, loadMeta, request } from './api';
import { createI18n, type Messages, type TextFragment } from './i18n';
import { frameMessages } from './messages';

// The build this page's code comes from (vite.config.ts; the Worker's is the same one until the next deploy).
declare const __WARGAME_BUILD__: string | undefined;
const PAGE_BUILD = typeof __WARGAME_BUILD__ === 'string' ? __WARGAME_BUILD__ : 'dev';

/** The fixed bands above and below the page. */
export type BandName = 'top' | 'bottom';
export type ColumnName = 'left' | 'right';
/** Blocks registered for this page id appear on every two-column page. */
export const EVERY_PAGE = '*';

/** Something opened in the right column instead of the page's own blocks, e.g. a building. */
export interface Entry {
	/** Selects the blocks, e.g. `building`. */
	kind: string;
	/** Identifies this entry within its kind; opening the same one again keeps it. */
	id: string;
	/** Narrows blocks registered with `types`, e.g. the building type. */
	type?: string;
	/** Heading above the blocks. */
	label: string | UiText;
	/** Whatever the blocks need to find their data, e.g. settlement / district / slot. */
	data?: Record<string, string>;
}

/** Services client plugins expose to each other. Augmented by plugins. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ClientServiceMap {}

export interface ClientPlugin {
	id: string;
	dependsOn?: string[];
	setup(game: Game): void | Promise<void>;
}

export const defineClientPlugin = (plugin: ClientPlugin) => plugin;

/** A data view a client view reads: under the current parameters, or under its own. */
export type DataNeed = string | { view: string; params: Record<string, string> };

export interface Game {
	readonly meta: Meta;
	/** Last authoritative state from the server (null before the first sync). */
	readonly state: Readonly<ShallowRef<ClientState | null>>;
	/** Seconds since `state` arrived, ticking ~10x/s. Use it in `computed` to interpolate. */
	readonly elapsed: Readonly<Ref<number>>;
	/** Estimated server time now (ms): the state's `now` plus time elapsed since. Reactive. */
	serverNow(): number;
	/** Typed access to a view in the current state: a server view, or one worked out here (`clientView`). */
	view<K extends keyof ViewMap>(id: K): ViewMap[K] | undefined;
	/**
	 * A server view's data from the store, which keeps every view by the parameters it was fetched with (another
	 * settlement's never overwrites it). Without `params`: under the current ones. Undefined: never fetched.
	 */
	data<T = unknown>(view: string, params?: Record<string, string>): T | undefined;
	/**
	 * Show a server view's data otherwise than it came, everywhere it is read (`view`, `data`, client views, the
	 * assistant): e.g. troops of a march settled at once kept out of the garrison until they would arrive. Must be pure
	 * and return the value itself when there is nothing to change (it runs on every read). Register in `setup`.
	 */
	adjust<T = unknown>(view: string, fn: (value: T, params: Readonly<Record<string, string>>) => T): void;
	/**
	 * A view worked out in the browser (AGENTS.md: the server sends data only; every display is assembled here):
	 * `needs` names the data views it reads (fetched in the syncs wherever `id` is shown, as a server view would be;
	 * an object with `params` is fetched under those), `compute` builds what the widgets show from them and the
	 * statics. `game.view(id)` answers with it, so layouts naming `id` keep working.
	 */
	clientView(id: string, spec: ClientViewDef | { needs: (game: Game) => DataNeed[]; compute: (game: Game) => unknown }): void;
	/**
	 * Add this plugin's share to another client plugin's display at its extension point (`defineClientPart`, e.g. lines
	 * on the hero cards from data the server plugin of the same id attached). Register in `setup`.
	 */
	clientPart(def: ClientPartDef): void;
	/** The parts registered at an extension point, by id (what client views get as `parts`). */
	parts<P>(point: string): ReadonlyMap<string, P>;
	/**
	 * A view worked out here (`clientView` with a shared definition) under `params`, from what the store holds (nothing
	 * is fetched: user 2026-10-24, "小助手只是前端秘书"): e.g. the assistant's nearby camps from a map window the player saw.
	 */
	compute<T>(view: string, params: Record<string, string>): T | undefined;
	/** What client views read (the store under the current parameters and `params`, statics, meta, parts): for a widget running parts itself. */
	input(params?: Record<string, string>): ClientViewGet;
	/** Everything the store holds of a view, each with the parameters it came with and when. */
	held<T>(view: string): { params: Record<string, string>; value: T; at: number }[];
	/**
	 * A static view (`ctx.statics`: what does not depend on the player), fetched once per version and kept; undefined
	 * until it arrives. Reactive: a new version (a GM change, a deploy) is fetched when the state says so.
	 */
	static<T = unknown>(id: string): T | undefined;
	/** Numbers the client knows itself, for static views' `needs` (e.g. "resource:gold", counted on between syncs). */
	provideCounter(prefix: string, count: (rest: string) => number | undefined): void;
	counter(key: string): number | undefined;
	/** Ask for a view to be included in every state sync (call during setup). */
	need(...ids: (keyof ViewMap | string)[]): void;
	/**
	 * Fetch a view only while it can be seen: on a page (or every page), or in an entry of a kind (and types).
	 * Switching page or entry fetches at once; what other pages showed stays until they are seen again.
	 */
	needWhere(id: string, where: { page: string } | { entry: { kind: string; types?: string[] } }): void;
	/**
	 * While shown, have `view` computed again with these parameters in every sync and command (e.g. a form
	 * area's forms), read from `state.instances[key]`; one request answers for the whole screen. Returns the
	 * function to stop. A new key fetches at once (one request for everything added in the same tick).
	 */
	instance(key: string, view: string, params: Record<string, string>): () => void;
	/**
	 * What an instance shows: the server's answer, or, for a client view, its result worked out here from the data
	 * views it needs, fetched under the instance's parameters (undefined until they arrive). Reactive.
	 */
	instanceData<T = unknown>(key: string): T | undefined;
	/** Parameters sent with every sync and command (e.g. `settlement`). Setting one resyncs. */
	readonly params: Readonly<Record<string, string>>;
	/** `refresh: false`: for the next sync, without one now. */
	setParam(name: string, value: string | undefined, options?: { refresh?: boolean }): Promise<void>;
	request: typeof request;
	/**
	 * Where a file of the file bucket is (a key such as "terrain/<name>.txt"): its public URL when the deployment has
	 * one, else through the Worker (/api/files/<key>). Such files never change under their key: browsers keep them.
	 */
	fileUrl(key: string): string;
	/**
	 * Run a player command; shows a toast and resolves false on failure. With `pending` (something the player
	 * asked for, e.g. "Buying…"), that shows at once until the server answers, then a short "Done" (unless
	 * `done: false`, e.g. a notice follows). Background commands pass nothing and stay quiet.
	 */
	command(type: string, payload?: unknown, feedback?: { pending: string | UiText; done?: boolean }): Promise<boolean>;
	/**
	 * When a command of this type (or matching) succeeds, change the data held here the way it did (`patchView`): the
	 * browser knows what it asked for, so other pages show it at once without asking the server.
	 */
	afterCommand(
		type: string | ((type: string) => boolean),
		/**
		 * `reply`: what only the server knew of what it did (`api.reply` on the server), by key; `now`: the server's clock
		 * the command ran at (its `api.now`: what it set out from, e.g. a timer's start).
		 */
		run: (type: string, payload: unknown, reply: Record<string, unknown>, now: number) => void,
		options?: {
			/** Run once the answer is in the big object (to carry what it brought, e.g. a new timer, to where else it shows). */
			answered?: boolean;
		},
	): void;
	/**
	 * What only the server knows the outcome of (a fight, a roll): the view's data held here is old from now on, so
	 * where it shows next it is asked for again with that page's sync (the current page's own views come in the answer).
	 */
	markStale(view: string): void;
	/** Change a view's data held here (every parameter set it is held under) by `change` (a copy back, not in place). */
	patchView<T>(view: string, change: (value: T) => T): void;
	/**
	 * A command sent for the player without a word on the screen (the assistant): as a click (the page shown is
	 * refreshed by its answer), the server's refusal handed back as text instead of a toast; null when it went through.
	 */
	tryCommand(type: string, payload?: unknown): Promise<string | null>;
	/** A sync; `stale`: only what this browser does not hold fresh (a page switch: the bands keep what they have). */
	refresh(options?: { stale?: boolean }): Promise<void>;
	/** Resync once the server clock reaches `serverTime` (ms), e.g. when a construction finishes. */
	refreshAt(serverTime: number): void;
	/** Render `component` in a fixed band. Lower `order` renders first. */
	band(name: BandName, component: Component, options?: { order?: number; props?: UiProps }): void;
	/**
	 * Add a page tab. Without `component` the page is two columns filled by `block()`; with it, the component takes over
	 * the whole area between the bands (maps, consoles). `tab: false`: no tab in the top band; the page is opened some
	 * other way (an icon, a badge: `showPage`).
	 */
	page(id: string, label: string, options?: { order?: number; component?: Component; tab?: boolean; props?: UiProps; when?: UiWhen }): void;
	/**
	 * Put a block in a column of a page (`EVERY_PAGE` for all two-column pages). Blocks stack
	 * top to bottom by `order`; the page may be registered by another plugin, before or after.
	 */
	block(page: string, column: ColumnName, component: Component, options?: { order?: number; props?: UiProps }): void;
	/**
	 * Show `component` (it receives the entry as prop `entry`) whenever an entry of `kind` is
	 * open; `types` limits it to some entry types. The plugin that owns the kind puts its own
	 * summary first with a low `order`; others default to 0 and stack below.
	 */
	entryBlock(kind: string, component: Component, options?: { order?: number; types?: string[]; props?: UiProps }): void;
	/** Switch to a page (e.g. from a notification in a band); `entry` also opens an entry there. */
	showPage(id: string, entry?: Entry | null): void;
	/** Open an entry in the right column of the current page; null goes back to the page. */
	openEntry(entry: Entry | null): void;
	/** Open an entry as a card over the page (its blocks, e.g. the items that speed up a construction); null closes it. */
	openPopup(entry: Entry | null): void;
	/** The entry open on the current page, if any. Reactive. */
	readonly entry: Readonly<Ref<Entry | null>>;
	/** The page shown now. Reactive. */
	readonly currentPage: Readonly<Ref<string>>;
	/**
	 * Make `component` available under `name` (`<plugin>.<name>`): the server's layout (meta `ui`)
	 * says where it goes — a page, a column, an entry, a band, a slot, a kind of mail.
	 */
	widget(name: string, component: Component): void;
	/** The widget registered under `name`, if any (e.g. a mail renderer named by the server). */
	widgetOf(name: string): Component | undefined;
	/** Widgets the server put in the named slot of another widget (e.g. "user-actions"), in order, with their props. */
	slot(name: string): SlotEntry[];
	/** Replace the whole UI with `component` (e.g. a login screen) and stop booting further plugins. */
	gate(component: Component): void;
	/**
	 * Boot again (e.g. logged in on the gate's screen): in place while gated, keeping the meta, so no request is
	 * repeated; after a full boot, a page reload. `data` is handed to this plugin's next setup (`handoff()`).
	 */
	restart(data?: unknown): void;
	/** What this plugin passed to `restart` before this boot, if anything (e.g. the user a login answered with). */
	handoff<T>(): T | undefined;
	provide<K extends keyof ClientServiceMap>(name: K, impl: ClientServiceMap[K]): void;
	use<K extends keyof ClientServiceMap>(name: K): ClientServiceMap[K];
	toast(message: string | UiText, kind?: 'error' | 'info'): void;
	/** A message over the whole screen that stays until the player closes it (a purchase went through...). */
	notice(message: string | UiText): void;
	/**
	 * Translate a text into the current locale: this client plugin's own words (`messages`) first, then the
	 * server's keys and the frame's words. Reactive in templates.
	 */
	t(text: string | UiText, vars?: Record<string, string | number>): string;
	/** A server text as it is drawn: words, icons and costs (web/widgets/Txt.vue draws them). */
	fragments(text: UiText): TextFragment[];
	/** Whether a key has a translation of its own (e.g. "<pluginId>.rule:<key>"), so a fallback can be shown instead. */
	hasText(key: string): boolean;
	/**
	 * Register translations of this client plugin's own words (English text -> translation) for a locale. They
	 * are this plugin's keys ("@<plugin>.<text>"): another plugin's words never clash with them.
	 */
	messages(locale: string, messages: Messages): void;
	readonly locale: Readonly<Ref<string>>;
	setLocale(locale: string): void;
	/** The languages there are texts in (the meta's tables). */
	locales(): string[];
}

export interface LayoutEntry {
	owner: string;
	component: Component;
	order: number;
	/** What the server's declaration hands the widget (bound as props). */
	props?: UiProps;
}

export interface SlotEntry {
	component: Component;
	props?: UiProps;
}

export interface PageEntry {
	id: string;
	label: string;
	owner: string;
	order: number;
	/** Set for pages that take over the whole area; two-column pages have none. */
	component: Component | null;
	props?: UiProps;
	/** Shown as a tab in the top band. */
	tab: boolean;
	/** The tab shows only while this static view's field is true. */
	when?: UiWhen;
}

export interface BlockEntry extends LayoutEntry {
	page: string;
	column: ColumnName;
}

export interface EntryBlockEntry extends LayoutEntry {
	kind: string;
	types: string[] | null;
}

/** What the layout needs to render; not part of the plugin API. */
export interface GameUi {
	bands: Record<BandName, LayoutEntry[]>;
	pages: PageEntry[];
	blocks: BlockEntry[];
	entryBlocks: EntryBlockEntry[];
	/** The open entry per page id: each page remembers its own. */
	entries: Record<string, Entry | null>;
	page: Ref<string>;
	gate: ShallowRef<Component | null>;
	toast: Ref<{ message: string; kind: 'error' | 'info' } | null>;
	notice: Ref<string | null>;
	/** An entry opened over the page (`openPopup`). */
	popup: Ref<Entry | null>;
	/** A deploy happened since this page loaded: its code and meta are old until it reloads. */
	outdated: Ref<boolean>;
	/** What the player is waiting for now ("Buying…"), while a command they asked for runs. */
	pending: Ref<string | null>;
}

export const GameKey: InjectionKey<Game> = Symbol('game');
export const GameUiKey: InjectionKey<GameUi> = Symbol('game-ui');

/**
 * Access the game from a component of client plugin `plugin` (its `t` finds that plugin's words first). A
 * component names its plugin itself: components travel between plugins (services, slots), so where one is
 * rendered does not say whose words it shows. Without `plugin`: the core's (the frame).
 */
export function useGame(plugin?: string): Game {
	const game = inject(GameKey);
	if (!game) throw new Error('useGame() called outside the game app');
	return plugin ? scopedGames.get(game)!(plugin) : game;
}
/** Per app: the game of each client plugin. */
const scopedGames = new WeakMap<Game, (plugin: string) => Game>();

function sortPlugins(plugins: ClientPlugin[]): ClientPlugin[] {
	const byId = new Map(plugins.map((p) => [p.id, p]));
	const done = new Set<string>();
	const out: ClientPlugin[] = [];
	const visit = (p: ClientPlugin, path: string[]) => {
		if (done.has(p.id)) return;
		if (path.includes(p.id)) throw new Error(`Client plugin cycle: ${[...path, p.id].join(' -> ')}`);
		for (const dep of p.dependsOn ?? []) {
			const d = byId.get(dep);
			if (!d) throw new Error(`Client plugin "${p.id}" needs "${dep}"`);
			visit(d, [...path, p.id]);
		}
		done.add(p.id);
		out.push(p);
	};
	plugins.forEach((p) => visit(p, []));
	return out;
}

/** Carried from a gated boot to the next (`Game.restart`): its meta, and each plugin's `restart` data by plugin id. */
export interface BootCarry {
	meta: Meta;
	handoff: Record<string, unknown>;
}

/**
 * Resync with the server every `refreshMs` while the tab is visible. Values are interpolated
 * locally in between, so a slow poll is invisible to players and keeps request quotas low.
 */
export async function bootGame(
	plugins: ClientPlugin[],
	{ refreshMs = 60_000, carry, restart }: { refreshMs?: number; carry?: BootCarry; restart?: (carry: BootCarry) => void } = {},
): Promise<{ game: Game; ui: GameUi }> {
	const state = shallowRef<ClientState | null>(null);
	const elapsed = ref(0);
	let receivedAt = performance.now();
	const services = new Map<string, unknown>();
	const ui: GameUi = {
		bands: reactive({ top: [], bottom: [] }) as GameUi['bands'],
		pages: reactive([]) as PageEntry[],
		blocks: reactive([]) as BlockEntry[],
		entryBlocks: reactive([]) as EntryBlockEntry[],
		entries: reactive({}),
		page: ref(''),
		gate: shallowRef(null),
		toast: ref(null),
		notice: ref(null),
		popup: ref(null),
		outdated: ref(false),
		pending: ref(null),
	};
	let toastTimer: ReturnType<typeof setTimeout> | undefined;
	const i18n = createI18n();
	let wakeTimer: ReturnType<typeof setTimeout> | undefined;
	let wakeAt: number | null = null;
	/** A sync; or, when an alarm is overdue (a background tab's timers lag), the wake command instead (`wake`). */
	const poll = (stale = false): Promise<unknown> => {
		if (wakeAt !== null && wakeAt <= game.serverNow()) return wake();
		return game.refresh({ stale }).catch((err) => err instanceof ApiError || console.error(err));
	};
	let waking: Promise<unknown> | null = null;
	/**
	 * Something fell due: the server's wake command (meta `wake`, e.g. committing the player's due events once), its answer
	 * carrying the views a sync would, so this and every later sync read what is committed instead of working the same
	 * events out in memory each time (changelog 420). None, or refused: a sync.
	 */
	const wake = (): Promise<unknown> => {
		clearTimeout(wakeTimer);
		wakeAt = null;
		const type = game.meta.wake;
		if (!type) return game.refresh().catch((err) => err instanceof ApiError || console.error(err));
		waking ??= request<ClientState>(`/api/command?${query()}`, { method: 'POST', body: { type, payload: null } })
			.then(setState)
			.catch(() => game.refresh().catch((err) => err instanceof ApiError || console.error(err)))
			.finally(() => (waking = null));
		return waking;
	};
	/** Views fetched in every sync; and views fetched only where they can be seen (`needWhere`). */
	const needed = new Set<string>();
	const viewsWhere: { id: string; page?: string; entry?: { kind: string; types?: string[] } }[] = [];
	/** What the page shown now (and its open entry) needs, besides the views needed everywhere. */
	const viewsNow = () => {
		const out = new Set(needed);
		const page = ui.page.value;
		const entry = ui.entries[page] ?? null;
		for (const s of viewsWhere) {
			if (s.page !== undefined && (s.page === page || s.page === EVERY_PAGE)) out.add(s.id);
			if (s.entry && entry && entry.kind === s.entry.kind && (!s.entry.types || (!!entry.type && s.entry.types.includes(entry.type))))
				out.add(s.id);
		}
		return out;
	};
	const params = reactive<Record<string, string>>({});
	/** Client views (worked out here) by id. */
	const clientViews = new Map<string, { needs: (game: Game) => DataNeed[]; value: { readonly value: unknown }; def?: ClientViewDef }>();
	/** Instances of client views: their data views go as instances of their own (`<key>|<view>`), worked out here. */
	const clientInstances = new Map<string, { view: string; params: Record<string, string>; users: number }>();
	/** What a shared client view reads: under the current parameters, or under an instance's own. */
	const clientInput = (p?: Record<string, string>): ClientViewGet => ({
		data: <D>(view: string) => game.data<D>(view, p),
		static: <S>(sid: string) => game.static<S>(sid),
		params: p ? { ...params, ...p } : params,
		meta: ((key: string) => (game.meta as unknown as Record<string, unknown>)[key]) as ClientViewGet['meta'],
		parts: (point) => partsOf(point),
		latest: <D>(view: string) =>
			game
				.held<D>(view)
				.filter((x) => x.value !== null && x.value !== undefined)
				.sort((a, b) => b.at - a.at)[0]?.value,
	});
	/** Parts other client plugins add to client views (`clientPart`), all registered during the setups. */
	const clientParts: ClientPartDef[] = [];
	// By point, built once (the parts are all registered during the setups; a late one drops the cache).
	const partsByPoint = new Map<string, ReadonlyMap<string, unknown>>();
	const partsOf = <P>(point: string) => {
		if (!partsByPoint.has(point)) partsByPoint.set(point, partsAt(clientParts, point));
		return partsByPoint.get(point) as ReadonlyMap<string, P>;
	};
	/**
	 * The store: every server view by the parameters it came with ("<view>|<params json>"), with when. Views of other
	 * pages and other settlements stay until fetched again.
	 */
	// Shallow: a view's data is replaced whole when new data comes (never changed in place), so reading its fields needs
	// no proxy (2026-10-25: every field a client view read went through one, a map window's thousands).
	const store = shallowReactive(new Map<string, { value: unknown; at: number; stamp?: string }>());
	// How many times each view's entries were set: what a look over all of a view's entries depends on (not the store
	// as a whole, which any write moves).
	const versions = shallowReactive(new Map<string, number>());
	const put = (view: string, p: Record<string, string>, entry: { value: unknown; at: number; stamp?: string }) => {
		store.set(storeKey(view, p), entry);
		versions.set(view, (versions.get(view) ?? 0) + 1);
	};
	// Instances no longer shown (a map window per place looked at) by their store keys, least recently set first: the
	// latest `KEPT` stay to come back to, not every one since the page opened. Forms are small and come back often (a
	// building's entry, each time it is opened): many more of them stay (user 2026-11-20: "已经加载过的表单，数据也早在
	// 大对象里有了，但有时候还是要白很长时间才显示" — with 20 in all, a few buildings' forms pushed the first ones out, and
	// opening it again waited for the server).
	const setInstances = new Map<string, string>();
	const KEPT = 20;
	const KEPT_FORMS = 400;
	const isForm = (key: string) => key.startsWith('ui.forms|');
	/** All of a view's entries, depending on that view's only. */
	const entriesOf = (view: string) => {
		void versions.get(view);
		const prefix = `${view}|`;
		return [...toRaw(store)].filter(([k]) => k.startsWith(prefix));
	};
	/** The player's id, from the server's answers: sent back with stamps (`sync`). */
	let player: string | undefined;
	/** How views are shown otherwise than they came (`adjust`), by view. */
	const adjusters = new Map<string, ((value: unknown, p: Readonly<Record<string, string>>) => unknown)[]>();
	const adjusted = (view: string, value: unknown, p: Readonly<Record<string, string>>) => {
		if (value === undefined || value === null) return value;
		for (const fn of adjusters.get(view) ?? []) value = fn(value, p);
		return value;
	};
	const paramsKey = (p: Record<string, string>) =>
		JSON.stringify(Object.fromEntries(Object.entries(p).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
	const storeKey = (view: string, p: Record<string, string>) => `${view}|${paramsKey(p)}`;
	/**
	 * A view's data under these parameters: exactly so, else the latest fetched with these among others (a sync's
	 * settlement and hero hold for a question about the settlement alone); asked with none (`{}`), the latest of all.
	 */
	const find = (view: string, p?: Record<string, string>) => {
		// Asked with no parameters at all (the player's data whatever page fetched it, e.g. the assistant's): the newest
		// copy, not one filed under none long ago; what the server settled by the clock (an adventure ended) reaches only
		// the copy a page synced (user 2026-12-01: "英雄明明还没有派出去秘境冒险啊？……前端的数据又是最新的").
		const exact = p && Object.keys(p).length === 0 ? undefined : store.get(storeKey(view, p ?? params));
		if (exact || !p) return exact;
		let best: { value: unknown; at: number } | undefined;
		for (const [k, v] of entriesOf(view)) {
			const held = JSON.parse(k.slice(view.length + 1)) as Record<string, string>;
			if (Object.entries(p).every(([n, x]) => held[n] === x) && (!best || v.at > best.at)) best = v;
		}
		return best;
	};
	/** Instance keys -> what they were (to file their answers in the store under their own parameters). */
	const asked = new Map<string, { view: string; params: Record<string, string> }>();
	/** A client view's needs: plain ids go with the views, those with their own parameters as instances. */
	const expand = (ids: Iterable<string>) => {
		const views = new Set<string>();
		const extra = new Map<string, { view: string; params: Record<string, string> }>();
		for (const id of ids) {
			const cv = clientViews.get(id);
			if (!cv) {
				views.add(id);
				continue;
			}
			for (const need of cv.needs(game)) {
				if (typeof need === 'string') views.add(need);
				else extra.set(`need|${storeKey(need.view, need.params)}`, need);
			}
		}
		return { views, extra };
	};
	/** Shown instances by key, with how many places show each (form areas asking the same share one). */
	const instances = new Map<string, { view: string; params: Record<string, string>; users: number }>();
	let instanceFetch: ReturnType<typeof setTimeout> | undefined;
	/** A whole sync is due on the next tick (`instanceFetch` holds it): new instances wait for it. */
	let syncSoon = false;
	const newInstances = new Set<string>();
	const fetchNewInstances = () => {
		const keys = [...newInstances].filter((k) => instances.has(k));
		newInstances.clear();
		if (!keys.length) return;
		const q = new URLSearchParams(params);
		q.set('instances', JSON.stringify(keys.map((key) => ({ key, view: instances.get(key)!.view, params: instances.get(key)!.params }))));
		request<ClientState>(`/api/state?${q}`)
			.then(setState)
			.catch((err) => err instanceof ApiError || console.error(err));
	};
	let refreshing: Promise<void> | null = null;
	let refreshAgain: Promise<void> | null = null;
	/** Held and fetched within the sync interval. */
	const recent = (key: string) => (store.get(key)?.at ?? 0) > Date.now() - refreshMs;
	/**
	 * What a command did, told to the browser's own data at once (user 2026-11-20: "你告诉前端成功了，前端不就能更新了吗？"):
	 * listeners of a command type (`afterCommand`) change the views held (`patchView`) the way the command changed them,
	 * before its answer comes in, so another page shows it without asking the server; the answer then sets what it
	 * carries (the page's own views) as the server has it.
	 */
	const afterCommands: {
		match: (type: string) => boolean;
		run: (type: string, payload: unknown, reply: Record<string, unknown>, now: number) => void;
		answered: boolean;
	}[] = [];
	const told = (type: string, payload: unknown, answered: boolean, reply: Record<string, unknown> = {}, now = game.serverNow()) => {
		// Forms held for other places: what their server part sends may have changed (the current page's come in the
		// answer); shown again, they come with that page's sync. What changes with play is worked out in the browser.
		if (!answered) game.markStale('forms.patches');
		for (const a of afterCommands)
			if (a.answered === answered && a.match(type))
				try {
					a.run(type, payload, reply, now);
				} catch (err) {
					console.error(err);
				}
	};
	const query = (stale = false) => {
		const q = new URLSearchParams(params);
		const now = expand(viewsNow());
		// A page switch asks only for what is not held fresh (user 2026-10-24: the top and bottom bands' data is in the
		// store already); the minute's syncs and the commands' answers keep the rest current.
		const views = stale ? new Set([...now.views].filter((v) => !recent(storeKey(v, params)))) : now.views;
		const extra = stale ? new Map([...now.extra].filter(([, n]) => !recent(storeKey(n.view, n.params)))) : now.extra;
		const kept = stale ? new Map([...instances].filter(([, i]) => !recent(storeKey(i.view, { ...params, ...i.params })))) : instances;
		if (views.size) q.set('views', [...views].join(','));
		for (const [key, n] of extra) asked.set(key, n);
		// With the stamps held: an unchanged instance (forms, a map window) is neither worked out nor sent again.
		const heldStamps = state.value?.instanceStamps ?? {};
		const all = [
			...[...kept].map(([key, i]) => ({ key, view: i.view, params: i.params })),
			...[...extra].map(([key, n]) => ({ key, ...n })),
		].map((i) => (heldStamps[i.key] ? { ...i, stamp: heldStamps[i.key] } : i));
		if (all.length) q.set('instances', JSON.stringify(all));
		// Views with a stamp it holds: left out while unchanged (e.g. the resource pool, counted on here meanwhile). Only
		// those asked for now: a stamp names the tables its view read, and all pages' together would outgrow the URL.
		const held = state.value?.stamps ?? {};
		const stamps = Object.fromEntries([...views].filter((id) => id in held).map((id) => [id, held[id]]));
		if (Object.keys(stamps).length) q.set('stamps', JSON.stringify(stamps));
		// Who we are: the server reads our record with the session, and nothing changed, answers from that one read.
		if (player && (q.has('stamps') || all.some((i) => 'stamp' in i))) q.set('sync', player);
		// The static views' versions we hold: the same, they are not sent.
		if (state.value?.staticsVersion) q.set('sv', state.value.staticsVersion);
		return q.toString();
	};
	let currentPlugin = 'core';
	const widgets = new Map<string, { component: Component; owner: string }>();
	const slots = reactive<Record<string, SlotEntry[]>>({});

	const counterProviders = new Map<string, (rest: string) => number | undefined>();
	// Static views by "<id>/<version>": fetched once each (the browser keeps them too). Reactive by key: one arriving
	// re-runs only what asked for it.
	const statics = shallowReactive(new Map<string, unknown>());
	const fetchingStatics = new Set<string>();
	const staticVersions = shallowReactive(new Map<string, string>());
	const setState = (next: ClientState, sent: Record<string, string> = { ...params }) => {
		holdMeta(next.metaVersion);
		// A deploy since this page loaded (user 2026-11-04: shortcuts missing until a refresh): say so, with a reload.
		if (next.build && PAGE_BUILD !== 'dev' && next.build !== PAGE_BUILD) ui.outdated.value = true;
		if (next.player) player = next.player;
		const at = Date.now();
		// Stamps come without their key (`stampKey`), a left-out view's empty: its own part, held, under the new key.
		const key = next.stampKey;
		const keyed = (stamp: string, held: string | undefined) =>
			key === undefined ? stamp : `${key}~${stamp || (held ? held.slice(held.indexOf('~') + 1) : '')}`;
		const stamps = Object.fromEntries(Object.entries(next.stamps ?? {}).map(([v, s]) => [v, keyed(s, state.value?.stamps?.[v])]));
		const instanceStamps = Object.fromEntries(
			Object.entries(next.instanceStamps ?? {}).map(([k, s]) => [k, keyed(s, state.value?.instanceStamps?.[k])]),
		);
		for (const [view, value] of Object.entries(next.views ?? {})) put(view, sent, { value, at, stamp: stamps[view] });
		// Left out, stamped: unchanged as of now (confirmed under the server's record of the player).
		for (const [view, stamp] of Object.entries(stamps)) {
			const held = view in (next.views ?? {}) ? undefined : store.get(storeKey(view, sent));
			if (held) Object.assign(held, { at, stamp });
		}
		for (const [key, value] of Object.entries(next.instances ?? {})) {
			const i = instances.get(key) ?? asked.get(key);
			if (!i) continue;
			put(i.view, { ...sent, ...i.params }, { value, at });
			if (!instances.has(key)) continue;
			setInstances.delete(key);
			setInstances.set(key, storeKey(i.view, { ...sent, ...i.params }));
		}
		// Views of pages not shown now were not asked for: they keep what they last had until seen again.
		state.value = {
			...next,
			views: { ...(state.value?.views ?? {}), ...next.views },
			instances: { ...(state.value?.instances ?? {}), ...(next.instances ?? {}) },
			stamps: { ...(state.value?.stamps ?? {}), ...stamps },
			instanceStamps: { ...(state.value?.instanceStamps ?? {}), ...instanceStamps },
			// Left out: the same as held.
			statics: next.statics ?? state.value?.statics,
		};
		const forms = [...setInstances.keys()].filter(isForm).length;
		for (const [kind, keep, count] of [
			[true, KEPT_FORMS, forms],
			[false, KEPT, setInstances.size - forms],
		] as const)
			for (let over = count - keep, all = [...setInstances].filter(([k]) => isForm(k) === kind); over > 0 && all.length;) {
				const [key, stored] = all.shift()!;
				if (instances.has(key)) continue;
				setInstances.delete(key);
				store.delete(stored);
				delete state.value.instances![key];
				delete state.value.instanceStamps![key];
				over--;
			}
		// Only the versions that changed: a sync re-runs only what read a static view whose version moved.
		for (const [id, v] of Object.entries(next.statics ?? {})) if (staticVersions.get(id) !== v) staticVersions.set(id, v);
		receivedAt = performance.now();
		elapsed.value = 0;
	};

	const game: Game = {
		meta: carry?.meta ?? (await loadMeta<Meta>()),
		state,
		elapsed,
		serverNow: () => (state.value?.now ?? Date.now()) + elapsed.value * 1000,
		view: (id) => (clientViews.has(id) ? clientViews.get(id)!.value.value : adjusted(id, state.value?.views[id], params)) as never,
		data<T>(view: string, p?: Record<string, string>) {
			const held = find(view, p);
			if (held) return adjusted(view, held.value, p ?? params) as T;
			return p ? undefined : (adjusted(view, state.value?.views[view], params) as T | undefined);
		},
		adjust(view, fn) {
			adjusters.set(view, [...(adjusters.get(view) ?? []), fn as (value: unknown, p: Readonly<Record<string, string>>) => unknown]);
		},
		clientView(id, spec) {
			if (clientViews.has(id)) throw new Error(`Client view "${id}" registered twice`);
			if ('id' in spec) {
				// A shared definition (src/shared/client-views.ts): reads the store under the current parameters, the statics, the
				// parameters and the meta.
				const get = clientInput();
				// (Its parts' needs: every part is registered by the time a page asks, during the setups.)
				clientViews.set(id, { needs: () => viewNeeds(spec, clientParts), value: computed(() => spec.compute(get)), def: spec });
			} else clientViews.set(id, { needs: spec.needs, value: computed(() => spec.compute(game)) });
		},
		parts: (point) => partsOf(point),
		clientPart(def) {
			if (clientParts.some((d) => d.point === def.point && d.id === def.id))
				throw new Error(`Client part "${def.id}" at "${def.point}" registered twice`);
			clientParts.push(def);
			partsByPoint.clear();
		},
		input: (p) => clientInput(p),
		compute<T>(view: string, p: Record<string, string>) {
			const def = clientViews.get(view)?.def;
			return def ? (def.compute(clientInput(p)) as T | undefined) : undefined;
		},
		held<T>(view: string) {
			const out: { params: Record<string, string>; value: T; at: number }[] = [];
			for (const [k, v] of entriesOf(view)) out.push({ params: JSON.parse(k.slice(view.length + 1)), value: v.value as T, at: v.at });
			return out;
		},
		provideCounter(prefix, count) {
			counterProviders.set(prefix, count);
		},
		counter(key) {
			for (const [prefix, count] of counterProviders) if (key.startsWith(prefix)) return count(key.slice(prefix.length));
			return undefined;
		},
		static<T>(id: string) {
			const version = staticVersions.get(id);
			if (!version) return undefined;
			const key = `${id}/${version}`;
			if (!statics.has(key) && !fetchingStatics.has(key)) {
				fetchingStatics.add(key);
				void (
					state.value?.filesBase
						? fetchFile<unknown>(`${state.value.filesBase}/static/${encodeURIComponent(id)}/${encodeURIComponent(version)}.json`)
						: request<unknown>(`/api/static/${encodeURIComponent(id)}/${encodeURIComponent(version)}`)
				)
					.then((body) => void statics.set(key, body))
					.catch(() => {})
					.finally(() => fetchingStatics.delete(key));
			}
			return statics.get(key) as T | undefined;
		},
		need: (...ids) => ids.forEach((id) => needed.add(id)),
		needWhere: (id, where) => void viewsWhere.push({ id, ...where }),
		instance(key, view, params) {
			const cv = clientViews.get(view);
			if (cv) {
				// Worked out here: its data views go to the server as instances under the same parameters.
				const ci = clientInstances.get(key);
				if (ci) ci.users++;
				else clientInstances.set(key, { view, params, users: 1 });
				const stops = cv
					.needs(game)
					.map((need) =>
						typeof need === 'string'
							? game.instance(`${key}|${need}`, need, params)
							: game.instance(`${key}|${need.view}`, need.view, { ...params, ...need.params }),
					);
				let stopped = false;
				return () => {
					if (stopped) return;
					stopped = true;
					stops.forEach((stop) => stop());
					const i = clientInstances.get(key);
					if (i && --i.users <= 0) clientInstances.delete(key);
				};
			}
			const known = instances.get(key);
			if (known) known.users++;
			else {
				instances.set(key, { view, params, users: 1 });
				// Not in the last sync: fetch the new ones of this tick, and only them (1.4.1: a tile's forms opened on the
				// map no longer resync the whole page, its grid included); later syncs carry them with the rest.
				// A whole sync already on its way (the first one, a page switch) carries them: not replaced by a fetch of
				// only these (1.4.1: the first sync then asked for no views and the City page stayed empty until a switch).
				if (!(key in (state.value?.instances ?? {})) && !syncSoon) {
					newInstances.add(key);
					clearTimeout(instanceFetch);
					instanceFetch = setTimeout(fetchNewInstances, 0);
				}
			}
			let stopped = false;
			return () => {
				if (stopped) return;
				stopped = true;
				const i = instances.get(key);
				if (i && --i.users <= 0) instances.delete(key);
			};
		},
		instanceData<T>(key: string) {
			const ci = clientInstances.get(key);
			if (!ci) return state.value?.instances?.[key] as T | undefined;
			const def = clientViews.get(ci.view)?.def;
			// Under the parameters it was fetched with: the current ones and its own (a sync's settlement goes with every
			// instance). Its own alone matched the latest fetched for any settlement: a resource fortress showed the forms
			// the capital had (2026-11-05, "gather resources here" with the capital's troops).
			return def?.compute(clientInput({ ...params, ...ci.params })) as T | undefined;
		},
		params,
		async setParam(name, value, { refresh = true } = {}) {
			if (value === undefined) delete params[name];
			else params[name] = value;
			if (refresh) await game.refresh();
		},
		request,
		fileUrl: (key) => `${state.value?.filesBase ?? '/api/files'}/${key}`,
		afterCommand(type, run, { answered = false } = {}) {
			afterCommands.push({ match: typeof type === 'string' ? (t) => t === type : type, run, answered });
		},
		markStale(view) {
			for (const [key, entry] of store) if (key.startsWith(`${view}|`)) entry.at = 0;
		},
		patchView(view, change) {
			// One change for each object held (the shown state and the store may share it).
			const done = new Map<unknown, unknown>();
			const apply = (v: unknown) => {
				if (v === undefined || v === null) return v;
				if (!done.has(v)) done.set(v, change(v as never));
				return done.get(v);
			};
			for (const [key, entry] of store) if (key.startsWith(`${view}|`)) store.set(key, { ...entry, value: apply(entry.value) });
			versions.set(view, (versions.get(view) ?? 0) + 1);
			if (state.value && view in state.value.views)
				state.value = { ...state.value, views: { ...state.value.views, [view]: apply(state.value.views[view]) } };
		},
		async command(type, payload, feedback) {
			// Shown at once, so a slow answer never looks like a click that did nothing.
			const waiting = feedback ? (typeof feedback.pending === 'string' ? i18n.t(feedback.pending) : i18n.text(feedback.pending)) : null;
			if (waiting) ui.pending.value = waiting;
			try {
				const answer = await request<ClientState>(`/api/command?${query()}`, { method: 'POST', body: { type, payload } });
				told(type, payload, false, answer.reply, answer.now);
				setState(answer);
				told(type, payload, true, answer.reply, answer.now);
				if (feedback && feedback.done !== false) game.toast('Done', 'info');
				return true;
			} catch (err) {
				game.toast(errorText(err));
				// The client's picture was probably stale (that's often why it failed): resync.
				poll();
				return false;
			} finally {
				if (waiting && ui.pending.value === waiting) ui.pending.value = null;
			}
		},
		async tryCommand(type, payload) {
			try {
				const answer = await request<ClientState>(`/api/command?${query()}`, { method: 'POST', body: { type, payload } });
				told(type, payload, false, answer.reply, answer.now);
				setState(answer);
				told(type, payload, true, answer.reply, answer.now);
				return null;
			} catch (err) {
				return game.t(errorText(err)) || game.t('Failed');
			}
		},
		refresh({ stale = false } = {}) {
			// One request at a time: asked again while one runs (forms appearing, a page switch), one more after it, for all.
			if (!refreshing) {
				refreshing = request<ClientState>(`/api/state?${query(stale)}`)
					.then(setState)
					.finally(() => (refreshing = null));
				return refreshing;
			}
			refreshAgain ??= refreshing
				.catch(() => {})
				.then(() => {
					refreshAgain = null;
					return game.refresh();
				});
			return refreshAgain;
		},
		refreshAt(serverTime) {
			// Keep only the earliest pending wake-up; a small margin lets the server see it as due.
			if (wakeAt !== null && wakeAt <= serverTime) return;
			clearTimeout(wakeTimer);
			wakeAt = serverTime;
			wakeTimer = setTimeout(() => void wake(), Math.max(0, serverTime - game.serverNow()) + 500);
		},
		band(name, component, { order = 0, props } = {}) {
			ui.bands[name].push({ owner: currentPlugin, component: markRaw(component), order, props });
			ui.bands[name].sort((a, b) => a.order - b.order);
		},
		page(id, label, { order = 0, component, tab = true, props, when } = {}) {
			if (ui.pages.some((p) => p.id === id)) throw new Error(`Page "${id}" registered twice`);
			ui.pages.push({ id, label, owner: currentPlugin, component: component ? markRaw(component) : null, order, tab, props, when });
			ui.pages.sort((a, b) => a.order - b.order);
			ui.page.value = (ui.pages.find((p) => p.tab) ?? ui.pages[0]).id;
		},
		block(page, column, component, { order = 0, props } = {}) {
			ui.blocks.push({ page, column, owner: currentPlugin, component: markRaw(component), order, props });
			ui.blocks.sort((a, b) => a.order - b.order);
		},
		entryBlock(kind, component, { order = 0, types, props } = {}) {
			ui.entryBlocks.push({ kind, types: types ?? null, owner: currentPlugin, component: markRaw(component), order, props });
			ui.entryBlocks.sort((a, b) => a.order - b.order);
		},
		openEntry(entry) {
			ui.entries[ui.page.value] = entry;
		},
		openPopup(entry) {
			ui.popup.value = entry;
		},
		entry: computed(() => ui.entries[ui.page.value] ?? null),
		currentPage: computed(() => ui.page.value),
		showPage(id, entry) {
			if (!ui.pages.some((p) => p.id === id)) throw new Error(`No page "${id}"`);
			ui.page.value = id;
			if (entry !== undefined) ui.entries[id] = entry;
		},
		widget(name, component) {
			if (widgets.has(name)) throw new Error(`Widget "${name}" registered twice`);
			widgets.set(name, { component: markRaw(component), owner: currentPlugin });
		},
		widgetOf: (name) => widgets.get(name)?.component,
		slot: (name) => slots[name] ?? [],
		restart: (data) => restartWith('core', data),
		handoff: () => carry?.handoff.core as never,
		gate(component) {
			ui.gate.value = markRaw(component);
		},
		provide(name, impl) {
			if (services.has(name)) throw new Error(`Client service "${String(name)}" provided twice`);
			services.set(name, impl);
		},
		use(name) {
			if (!services.has(name)) throw new Error(`Client service "${String(name)}" not provided`);
			return services.get(name) as never;
		},
		t: (text, vars) => (typeof text === 'string' ? i18n.t(text, vars) : i18n.text(text)),
		fragments: (text) => i18n.fragments(text),
		hasText: (key) => i18n.has(key),
		messages: (locale, messages) => i18n.add(locale, messages),
		locale: i18n.locale,
		setLocale: (locale) => i18n.setLocale(locale),
		locales: () => i18n.locales(),
		toast(message, kind = 'error') {
			ui.toast.value = { message: typeof message === 'string' ? i18n.t(message) : i18n.text(message), kind };
			clearTimeout(toastTimer);
			toastTimer = setTimeout(() => (ui.toast.value = null), 2500);
		},
		notice(message) {
			ui.notice.value = typeof message === 'string' ? i18n.t(message) : i18n.text(message);
		},
	};

	// A gated boot started nothing (no timers, listeners or syncs): it can simply be dropped for a new one.
	function restartWith(plugin: string, data: unknown) {
		if (!ui.gate.value || !restart) return location.reload();
		restart({ meta: game.meta, handoff: data === undefined ? {} : { [plugin]: data } });
	}

	// The game as client plugin `plugin` sees it: its own words first.
	const scoped = new Map<string, Game>();
	scopedGames.set(game, (plugin) => {
		let g = scoped.get(plugin);
		if (!g) {
			g = Object.create(game) as Game;
			Object.assign(g, {
				t: (text: string | UiText, vars?: Record<string, string | number>) =>
					typeof text === 'string' ? i18n.t(text, vars, plugin) : i18n.text(text, plugin),
				fragments: (text: UiText) => i18n.fragments(text, plugin),
				hasText: (key: string) => i18n.has(key, plugin),
				messages: (locale: string, messages: Messages) => i18n.add(locale, messages, plugin),
				toast: (message: string | UiText, kind?: 'error' | 'info') =>
					game.toast(typeof message === 'string' ? i18n.t(message, undefined, plugin) : i18n.text(message, plugin), kind),
				notice: (message: string | UiText) =>
					game.notice(typeof message === 'string' ? i18n.t(message, undefined, plugin) : i18n.text(message, plugin)),
				restart: (data?: unknown) => restartWith(plugin, data),
				handoff: () => carry?.handoff[plugin] as never,
			});
			scoped.set(plugin, g);
		}
		return g;
	});

	// The server plugins' words (their content and messages, "<pluginId>.<key>") and the frame's; client
	// plugins add their own.
	for (const [locale, messages] of Object.entries(game.meta.i18n ?? {})) i18n.add(locale, messages);
	for (const [locale, messages] of Object.entries(frameMessages)) i18n.add(locale, messages, 'core');
	i18n.setNames(game.meta.heroNames ?? {});
	const pluginIds = new Set((game.meta.plugins ?? []).map((p) => p.id));
	i18n.setNamespaces([...pluginIds]);
	const sorted = sortPlugins(plugins);
	for (const [i, plugin] of sorted.entries()) {
		currentPlugin = plugin.id;
		bootProgress(
			0.9 + (0.1 * i) / sorted.length,
			`准备界面 ${i + 1}/${sorted.length}`,
			`Getting the screens ready ${i + 1}/${sorted.length}`,
		);
		await plugin.setup(scopedGames.get(game)!(plugin.id));
		if (ui.gate.value) return { game, ui };
	}
	layOut(game, widgets, slots);

	// The first sync once the page is mounted and its form areas have registered (the same timer as theirs): one request.
	const syncNext = () => {
		syncSoon = true;
		newInstances.clear();
		clearTimeout(instanceFetch);
		instanceFetch = setTimeout(() => ((syncSoon = false), poll()), 0);
	};
	syncNext();
	// Another page or entry: what it shows comes from the store when all of it was fetched within the last sync period
	// (user 2026-10-21: "请求一次之后，难道不该全部缓存到浏览器吗？"); what changes meanwhile comes with commands' answers, the
	// wake-ups at known times (`refreshAt`) and the regular poll. Otherwise one request, after the page's widgets have
	// registered their instances (the map's window): the same timer as theirs.
	const fresh = () => {
		const { views, extra } = expand(viewsNow());
		return (
			[...views].every((v) => recent(storeKey(v, params))) &&
			[...extra.values()].every((n) => recent(storeKey(n.view, n.params))) &&
			[...instances.values()].every((i) => recent(storeKey(i.view, { ...params, ...i.params })))
		);
	};
	watch(
		() => `${ui.page.value}|${JSON.stringify(ui.entries[ui.page.value] ?? null)}`,
		() => {
			syncSoon = true;
			newInstances.clear();
			clearTimeout(instanceFetch);
			instanceFetch = setTimeout(() => {
				syncSoon = false;
				if (!fresh()) poll(true);
			}, 0);
		},
	);
	setInterval(() => document.visibilityState === 'visible' && poll(), refreshMs);
	// Coming back to the tab: resync at once instead of waiting for the next tick.
	document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && poll());
	setInterval(() => (elapsed.value = (performance.now() - receivedAt) / 1000), 100);
	return { game, ui };
}

/**
 * Place the widgets where the server's layout says (meta `ui`). A widget the client lacks is
 * skipped: e.g. the GM console registers its widgets only for the GM.
 */
function layOut(game: Game, widgets: Map<string, { component: Component; owner: string }>, slots: Record<string, SlotEntry[]>) {
	const layout = game.meta.ui;
	if (!layout) return;
	// A widget reading a view (props.view, more in props.views) gets it in the syncs while it can be seen: bands and slots always,
	// blocks with their page, entry widgets with entries of their kind.
	type Where = Parameters<Game['needWhere']>[1] | 'always';
	const get = (name: string, props: UiProps | undefined, where: Where) => {
		const c = widgets.get(name)?.component;
		if (c)
			for (const view of [props?.view, ...(props?.views ?? [])])
				if (typeof view === 'string') {
					if (where === 'always') game.need(view);
					else game.needWhere(view, where);
				}
		return c;
	};
	for (const p of layout.pages) {
		if (p.widget && !get(p.widget, p.props, { page: p.id })) continue;
		game.page(p.id, p.label, {
			order: p.order,
			tab: p.tab,
			props: p.props,
			when: p.when,
			...(p.widget ? { component: widgets.get(p.widget)?.component } : {}),
		});
	}
	for (const b of layout.blocks) {
		const c = get(b.widget, b.props, { page: b.page });
		if (c) game.block(b.page, b.column, c, { order: b.order, props: b.props });
	}
	for (const e of layout.entries) {
		const c = get(e.widget, e.props, { entry: { kind: e.kind, ...(e.types ? { types: e.types } : {}) } });
		if (c && (!e.types || e.types.length))
			game.entryBlock(e.kind, c, { order: e.order, props: e.props, ...(e.types ? { types: e.types } : {}) });
	}
	for (const b of layout.bands) {
		const c = get(b.widget, b.props, 'always');
		if (c) game.band(b.band, c, { order: b.order, props: b.props });
	}
	for (const s of [...layout.slots].sort((a, b) => a.order - b.order)) {
		const c = get(s.widget, s.props, 'always');
		if (c) slots[s.slot] = [...(slots[s.slot] ?? []), { component: c, props: s.props }];
	}
}
