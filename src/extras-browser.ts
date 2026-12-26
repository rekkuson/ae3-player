import { download } from "./export.ts";
import {
    catalogCount,
    catalogLocales,
    EXTRAS_COLLECTIONS,
    extrasDetails,
    extrasFileNames,
    itemLocales,
    localeLabel,
    type ExtrasCatalog,
    type ExtrasCollection,
    type ExtrasItem,
    type ExtrasStore,
} from "./extras.ts";
import { plainText, rubyNodes } from "./ruby.ts";
import {
    StagePreviewDecodeCancelledError,
    StagePreviewDecoder,
} from "./stage-preview-decoder.ts";
import { subtitlesToSrt, type SubtitleCue } from "./vendor/extract/index.ts";
import { storeZipBlob } from "./zip.ts";

export interface ExtrasBrowserHooks {
    status(message: string, error?: boolean): void;
    friendlyError(cause: unknown): string;
    /** Called before cutscene audio starts, so that one thing plays at a time. */
    beforePlay(): void;
}

const $ = <T extends HTMLElement>(id: string): T =>
    document.getElementById(id) as T;

function element<K extends keyof HTMLElementTagNameMap>(
    tag: K, text = "", className = "",
): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = className;
    return node;
}

function rubyElement(tag: "span" | "h3" | "p", text: string): HTMLElement {
    const node = element(tag);
    node.append(...rubyNodes(text));
    return node;
}

function drawImage(canvas: HTMLCanvasElement, image: ImageData): void {
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("2D canvas is unavailable");
    context.putImageData(image, 0, 0);
}

async function pngBytes(image: ImageData): Promise<Uint8Array> {
    const canvas = document.createElement("canvas");
    drawImage(canvas, image);
    const { promise, resolve, reject } = Promise.withResolvers<Blob>();
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG encoding failed")),
                  "image/png");
    return new Uint8Array(await (await promise).arrayBuffer());
}

function clock(seconds: number): string {
    const whole = Math.floor(seconds);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

type ExtrasView = "grid" | "list";

const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const FORMAT_LABELS: Record<ExtrasItem["type"], string> = {
    tm2: "TIM2", ipc: "IPC", cl2: "CLT2", apefnt: "APEFNT", audio: "PS-ADPCM",
};

export class ExtrasBrowser {
    readonly #hooks: ExtrasBrowserHooks;
    readonly #thumbnails: IntersectionObserver;
    #store: ExtrasStore | null = null;
    #collection: ExtrasCollection = EXTRAS_COLLECTIONS[0]!;
    #catalog: ExtrasCatalog | null = null;
    #visible: ExtrasItem[] = [];
    #selected: ExtrasItem | null = null;
    #image: ImageData | null = null;
    #decoder: StagePreviewDecoder | null = null;
    /* Separate, because each decoder cancels its previous request. */
    #thumbnailDecoder: StagePreviewDecoder | null = null;
    #thumbnailQueue: Promise<void> = Promise.resolve();
    #view: ExtrasView = "grid";
    #ascending = true;
    /** Kept between collections; empty until one is chosen. */
    #locale = "";
    #audioUrl: string | null = null;
    #loadGeneration = 0;
    #selectGeneration = 0;
    #loading: ExtrasCollection | null = null;
    #exporting = false;
    #open = false;

    constructor(hooks: ExtrasBrowserHooks) {
        this.#hooks = hooks;
        const source = $<HTMLSelectElement>("extras-collection");
        source.replaceChildren(...EXTRAS_COLLECTIONS.map(collection =>
            new Option(collection.label.toUpperCase(), collection.id)));
        source.onchange = () => {
            this.#collection = EXTRAS_COLLECTIONS.find(collection =>
                collection.id === source.value)!;
            this.#updateSortButton();
            void this.#load();
        };
        $<HTMLInputElement>("extras-search").oninput = () => this.#renderList();
        $("extras-sort").onclick = () => {
            this.#ascending = !this.#ascending;
            this.#updateSortButton();
            this.#renderList();
        };
        this.#updateSortButton();
        $<HTMLSelectElement>("extras-language").onchange = event => {
            this.#locale = (event.currentTarget as HTMLSelectElement).value;
            /* The same position is the same picture in every language. */
            const index = this.#selected ? this.#visible.indexOf(this.#selected) : 0;
            this.#renderList();
            const item = this.#visible[index] ?? this.#visible[0];
            if (item) void this.#select(item);
        };
        $("extras-view-switch").onclick = event => {
            const button = (event.target as Element).closest<HTMLElement>("[data-extras-view]");
            if (!button) return;
            this.#view = button.dataset.extrasView as ExtrasView;
            for (const option of $("extras-view-switch").children as Iterable<HTMLElement>)
                option.setAttribute("aria-pressed",
                                    String(option.dataset.extrasView === this.#view));
            this.#renderList();
        };
        $("extras-list").onclick = event => {
            const row = (event.target as Element).closest<HTMLElement>("[data-extras-index]");
            const item = this.#visible[Number(row?.dataset.extrasIndex ?? -1)];
            if (item) void this.#select(item);
        };
        $("extras-cues").onclick = event => {
            const cue = (event.target as Element).closest<HTMLElement>("[data-start]");
            if (cue) $<HTMLAudioElement>("extras-audio").currentTime = Number(cue.dataset.start);
        };
        $<HTMLAudioElement>("extras-audio").onplay = () => this.#hooks.beforePlay();
        $<HTMLAudioElement>("extras-audio").ontimeupdate = () => this.#highlightCue();
        $("extras-export").onclick = () => void this.#export("converted");
        $("extras-export-source").onclick = () => void this.#export("source");
        $("extras-export-all").onclick = () => void this.#export("all");
        $<HTMLInputElement>("extras-iso").onchange = () => void this.#reconnectIso();
        this.#thumbnails = new IntersectionObserver(entries => {
            for (const entry of entries)
                if (entry.isIntersecting) {
                    const canvas = entry.target as HTMLCanvasElement;
                    this.#thumbnails.unobserve(canvas);
                    this.#thumbnailQueue = this.#thumbnailQueue.then(
                        () => this.#drawThumbnail(canvas));
                }
        }, { root: $("extras-list"), rootMargin: "200px" });
        this.#updateActions();
    }

    setStore(store: ExtrasStore): void {
        if (this.#store === store) return;
        this.#store = store;
        this.#reset();
        for (const collection of EXTRAS_COLLECTIONS) {
            this.#showCount(collection, null);
            void store.count(collection).then(count => {
                if (this.#store === store && count !== null) this.#showCount(collection, count);
            });
        }
        if (this.#open) void this.#load();
    }

    open(): void {
        this.#open = true;
        if (!this.#catalog && !this.#loading) void this.#load();
    }

    close(): void {
        this.#open = false;
        $<HTMLAudioElement>("extras-audio").pause();
    }

    dispose(): void {
        this.close();
        this.#store = null;
        this.#reset();
        this.#thumbnails.disconnect();
        this.#decoder?.dispose();
        this.#decoder = null;
        this.#thumbnailDecoder?.dispose();
        this.#thumbnailDecoder = null;
    }

    snapshot(): object {
        return {
            collection: this.#collection.id,
            items: this.#catalog?.items.length ?? null,
            visible: this.#visible.length,
            view: this.#view,
            locale: this.#activeLocale(),
            sort: this.#ascending ? "asc" : "desc",
            selected: this.#selected?.name ?? null,
            decoded: this.#image && [this.#image.width, this.#image.height],
            loading: this.#loading !== null,
            exporting: this.#exporting,
        };
    }

    handleKey(event: KeyboardEvent): boolean {
        switch (event.key) {
            case "ArrowUp":
            case "ArrowDown": {
                if (!this.#visible.length) return false;
                const step = event.key === "ArrowUp" ? -1 : 1;
                const from = this.#selected ? this.#visible.indexOf(this.#selected) : -step;
                const index = (from + step + this.#visible.length) % this.#visible.length;
                void this.#select(this.#visible[index]!);
                $("extras-list").children[index]?.scrollIntoView({ block: "nearest" });
                return true;
            }
            case " ": {
                if (this.#audioUrl === null) return false;
                const audio = $<HTMLAudioElement>("extras-audio");
                if (audio.paused) void audio.play(); else audio.pause();
                return true;
            }
            case "e":
            case "E":
                void this.#export("converted");
                return true;
            case "x":
            case "X":
                void this.#export("source");
                return true;
            case "a":
            case "A":
                void this.#export("all");
                return true;
            default:
                return false;
        }
    }

    /** Counts are known once a collection has been read from the disc. */
    #showCount(collection: ExtrasCollection, count: number | null): void {
        const option = $<HTMLSelectElement>("extras-collection")
            .options[EXTRAS_COLLECTIONS.indexOf(collection)]!;
        option.textContent = collection.label.toUpperCase()
            + (count === null ? "" : ` · ${count.toLocaleString()}`);
    }

    #showLocales(): void {
        const locales = this.#catalog ? catalogLocales(this.#collection, this.#catalog) : [];
        const select = $<HTMLSelectElement>("extras-language");
        select.hidden = locales.length === 0;
        select.replaceChildren(...locales.map(locale =>
            new Option(localeLabel(locale).toUpperCase(), locale)));
        if (locales.includes(this.#locale)) select.value = this.#locale;
    }

    /** The chosen language, or null when the collection has only one. */
    #activeLocale(): string | null {
        const select = $<HTMLSelectElement>("extras-language");
        return select.hidden ? null : select.value;
    }

    #trackIndex(item: ExtrasItem): number {
        const locale = this.#activeLocale();
        return Math.max(0, item.tracks.findIndex(track => track.locale === locale));
    }

    #localeItems(): ExtrasItem[] {
        const locale = this.#activeLocale();
        const items = this.#catalog?.items ?? [];
        return locale === null ? items
            : items.filter(item => itemLocales(item).includes(locale));
    }

    #updateSortButton(): void {
        const [label, order] = this.#collection.gameOrder
            ? this.#ascending ? ["1–9", "in game order"] : ["9–1", "in reverse game order"]
            : this.#ascending ? ["A–Z", "by name A to Z"] : ["Z–A", "by name Z to A"];
        const button = $("extras-sort");
        button.textContent = label;
        button.setAttribute("aria-label", `Extras sorted ${order}; activate to reverse`);
        button.title = `Sorted ${order}; click to reverse`;
    }

    #reset(): void {
        this.#loadGeneration++;
        this.#loading = null;
        this.#catalog = null;
        this.#showLocales();
        this.#clearSelection();
        this.#renderList();
    }

    #clearSelection(): void {
        this.#selectGeneration++;
        this.#selected = null;
        this.#image = null;
        const audio = $<HTMLAudioElement>("extras-audio");
        audio.pause();
        audio.removeAttribute("src");
        if (this.#audioUrl) URL.revokeObjectURL(this.#audioUrl);
        this.#audioUrl = null;
        audio.hidden = true;
        $("extras-canvas").hidden = true;
        $("extras-cues").replaceChildren();
        $("extras-inspector").replaceChildren();
        this.#updateActions();
    }

    #setup(message: string, options: { error?: boolean; progress?: number | null;
                                       reconnect?: boolean } = {}): void {
        $("extras-setup").hidden = message.length === 0;
        $("extras-workspace").hidden = message.length > 0;
        const status = $("extras-setup-status");
        status.textContent = message;
        status.classList.toggle("err", options.error ?? false);
        const progress = $<HTMLProgressElement>("extras-progress");
        progress.hidden = options.progress === undefined;
        if (options.progress == null) progress.removeAttribute("value");
        else progress.value = options.progress;
        $("extras-iso-pick").hidden = !options.reconnect;
    }

    async #load(): Promise<void> {
        const store = this.#store;
        const collection = this.#collection;
        if (!store) return;
        this.#reset();
        const generation = this.#loadGeneration;
        const isCurrent = (): boolean => generation === this.#loadGeneration;
        this.#loading = collection;
        $("extras-title").textContent = collection.label.toUpperCase();
        $("extras-kicker").textContent = "EXTRAS";
        /* Audio has no picture to show in a grid. */
        $("extras-view-switch").hidden = !collection.read;
        this.#setup(`Reading ${collection.label.toLowerCase()}…`, { progress: null });
        try {
            const catalog = await store.open(collection, (done, total) => {
                if (isCurrent() && total > 1)
                    this.#setup(`Reading ${collection.label.toLowerCase()}… ${done}/${total}`,
                                { progress: done / total });
            });
            if (!isCurrent()) return;
            if (!catalog) {
                this.#setup("This collection is not cached yet. Reconnect the same ISO to load it once.",
                            { reconnect: true });
                return;
            }
            this.#showCount(collection, catalogCount(collection, catalog));
            if (catalog.items.length === 0) {
                this.#setup("This disc does not have this collection.");
                return;
            }
            this.#catalog = catalog;
            this.#showLocales();
            this.#setup("");
            this.#renderList();
            this.#hooks.status(`${this.#localeItems().length} items · ${collection.description}`);
            void this.#select(this.#visible[0] ?? catalog.items[0]!);
        } catch (cause) {
            if (!isCurrent()) return;
            const message = this.#hooks.friendlyError(cause);
            this.#setup(message, { error: true, reconnect: !store.hasIso() });
            this.#hooks.status(message, true);
        } finally {
            if (isCurrent()) this.#loading = null;
        }
    }

    #renderList(): void {
        const query = $<HTMLInputElement>("extras-search").value.trim().toLowerCase();
        const items = this.#localeItems();
        this.#visible = items.filter(item =>
            [item.name, item.title, item.caption, ...item.sources,
             ...item.tracks[this.#trackIndex(item)]?.cues.map(cue => cue.text) ?? []]
                .some(text => text && [text, plainText(text)].some(form =>
                    form.toLowerCase().includes(query))))
            .sort(this.#collection.gameOrder ? () => 0 : (left, right) =>
                (this.#ascending ? 1 : -1) * COLLATOR.compare(left.name, right.name));
        if (this.#collection.gameOrder && !this.#ascending) this.#visible.reverse();
        const view = this.#collection.read ? this.#view : "list";
        this.#thumbnails.disconnect();
        const list = $("extras-list");
        list.scrollTop = 0;
        list.className = `image-${view}`;
        list.replaceChildren(...this.#visible.map((item, index) => {
            const row = element("li", "", `extras-row image-row image-${view}-row`);
            const button = element("button");
            button.type = "button";
            button.dataset.extrasIndex = String(index);
            const size = item.type === "audio" ? `${item.tracks[this.#trackIndex(item)]!.cues.length} captions`
                : `${item.width}×${item.height}`;
            button.title = `${item.sources[0]} · ${size}`;
            const label = element("span", "", "image-row-copy");
            label.append(element("strong", item.title ? plainText(item.title) : item.name),
                         element("small", view === "grid" ? size : item.sources[0]));
            if (view === "grid") {
                const thumbnail = element("canvas", "", "image-thumbnail");
                thumbnail.dataset.index = String(index);
                thumbnail.setAttribute("aria-hidden", "true");
                button.append(thumbnail, label);
                this.#thumbnails.observe(thumbnail);
            } else {
                button.append(label, element("span", size, "image-size"));
            }
            row.append(button);
            return row;
        }));
        $("extras-count").textContent = items.length
            ? `${this.#visible.length.toLocaleString()} of ${items.length.toLocaleString()} items` : "";
        this.#markSelected();
    }

    #markSelected(): void {
        const rows = $("extras-list").children;
        for (const [index, item] of this.#visible.entries())
            rows[index]?.classList.toggle("selected", item === this.#selected);
    }

    async #drawThumbnail(canvas: HTMLCanvasElement): Promise<void> {
        const item = this.#visible[Number(canvas.dataset.index)];
        if (!item || !this.#store || !canvas.isConnected) return;
        try {
            const full = document.createElement("canvas");
            const decoder = item.type === "ipc"
                ? this.#thumbnailDecoder ??= new StagePreviewDecoder() : undefined;
            drawImage(full, await this.#decode(this.#store, item, decoder));
            const scale = Math.min(112 / full.width, 84 / full.height, 1);
            canvas.width = Math.max(1, Math.round(full.width * scale));
            canvas.height = Math.max(1, Math.round(full.height * scale));
            canvas.getContext("2d")?.drawImage(full, 0, 0, canvas.width, canvas.height);
            canvas.classList.add("ready");
        } catch (cause) {
            if (cause instanceof StagePreviewDecodeCancelledError || !canvas.isConnected) return;
            canvas.classList.add("failed");
            console.warn(`thumbnail failed for ${item.name}`, cause);
        }
    }

    async #select(item: ExtrasItem): Promise<void> {
        const store = this.#store;
        if (!store) return;
        this.#clearSelection();
        const generation = this.#selectGeneration;
        const track = this.#trackIndex(item);
        this.#selected = item;
        $("extras-kicker").textContent = `EXTRAS / ${FORMAT_LABELS[item.type]}`;
        this.#markSelected();
        this.#renderInspector(item, item.type === "audio" ? extrasDetails(item, null, null, track)
            : extrasDetails(item, store.read(item), store.readBase(item)));
        this.#setState(item.type === "audio" ? `Decoding ${item.name}…` : "");
        try {
            if (item.type === "audio") {
                const wav = await store.readWav(item, track);
                if (generation !== this.#selectGeneration) return;
                if (!wav) {
                    this.#setState("This cutscene is not cached yet. Reconnect the same ISO to play it.");
                    $("extras-iso-pick-audio").hidden = false;
                    return;
                }
                const audio = $<HTMLAudioElement>("extras-audio");
                this.#audioUrl = URL.createObjectURL(
                    new Blob([wav as BlobPart], { type: "audio/wav" }));
                audio.src = this.#audioUrl;
                audio.hidden = false;
                $("extras-cues").replaceChildren(...item.tracks[track]!.cues.map(cue => {
                    const row = element("li");
                    const button = element("button");
                    button.type = "button";
                    button.dataset.start = String(cue.start);
                    button.append(element("time", clock(cue.start)), rubyElement("span", cue.text));
                    row.append(button);
                    return row;
                }));
            } else {
                const image = await this.#decode(store, item);
                if (generation !== this.#selectGeneration) return;
                this.#image = image;
                drawImage($<HTMLCanvasElement>("extras-canvas"), image);
                $("extras-canvas").hidden = false;
            }
            this.#setState("");
            this.#updateActions();
        } catch (cause) {
            if (generation !== this.#selectGeneration
                || cause instanceof StagePreviewDecodeCancelledError) return;
            const message = this.#hooks.friendlyError(cause);
            this.#setState(message, true);
            this.#hooks.status(message, true);
        }
    }

    async #decode(store: ExtrasStore, item: ExtrasItem,
                  decoder?: StagePreviewDecoder): Promise<ImageData> {
        if (item.type !== "ipc") return store.decode(item);
        return (decoder ?? (this.#decoder ??= new StagePreviewDecoder()))
            .decode(store.read(item), item.name);
    }

    #renderInspector(item: ExtrasItem, details: [string, string][]): void {
        const nodes: HTMLElement[] = [];
        if (item.title) nodes.push(rubyElement("h3", item.title));
        if (item.caption) nodes.push(rubyElement("p", item.caption));
        const facts = element("dl");
        const rows: [string, string][] = [["Name", item.name], ...details];
        rows.push([item.sources.length > 1 ? `Found in ${item.sources.length} places` : "Source",
                   item.sources.join("\n")]);
        for (const [label, value] of rows) {
            const row = element("div");
            row.append(element("dt", label), element("dd", value));
            facts.append(row);
        }
        nodes.push(facts);
        $("extras-inspector").replaceChildren(...nodes);
    }

    #selectedCues(): readonly SubtitleCue[] {
        return this.#selected?.tracks[this.#trackIndex(this.#selected)]?.cues ?? [];
    }

    #highlightCue(): void {
        const time = $<HTMLAudioElement>("extras-audio").currentTime;
        const rows = $("extras-cues").children;
        for (const [index, cue] of this.#selectedCues().entries())
            rows[index]?.classList.toggle("on", time >= cue.start && time < cue.end);
    }

    #setState(message: string, error = false): void {
        const state = $("extras-state");
        state.textContent = message;
        state.hidden = message.length === 0;
        state.classList.toggle("err", error);
        $("extras-iso-pick-audio").hidden = true;
    }

    #updateActions(): void {
        const audio = !this.#collection.read;
        const ready = !this.#exporting && (audio ? this.#audioUrl !== null : this.#image !== null);
        const converted = $<HTMLButtonElement>("extras-export");
        converted.textContent = audio ? "EXPORT WAV" : "EXPORT PNG";
        converted.disabled = !ready;
        const source = $<HTMLButtonElement>("extras-export-source");
        source.textContent = audio ? "EXPORT .SRT"
            : `EXPORT .${(this.#selected?.type ?? "tm2").toUpperCase()}`;
        source.disabled = !ready || (audio && !this.#selectedCues().length);
        const all = $<HTMLButtonElement>("extras-export-all");
        all.hidden = audio;
        all.disabled = this.#exporting || !this.#catalog;
    }

    async #export(kind: "converted" | "source" | "all"): Promise<void> {
        const store = this.#store;
        const catalog = this.#catalog;
        const item = this.#selected;
        const button = { converted: "extras-export", source: "extras-export-source",
                         all: "extras-export-all" }[kind];
        if (!store || !catalog || !item || $<HTMLButtonElement>(button).disabled
            || $(button).hidden) return;
        this.#exporting = true;
        this.#updateActions();
        try {
            const locale = this.#activeLocale();
            const track = this.#trackIndex(item);
            let name = extrasFileNames([item], "")[0]!;
            if (item.type === "audio" && locale !== null)
                name = name.replace(/\.$/, `-${locale}.`);
            if (kind === "all") {
                name = `${catalog.collection}${locale === null ? "" : `-${locale}`}.zip`;
                download(await this.#zip(store, catalog, this.#localeItems()), name, "application/zip");
            } else if (item.type === "audio") {
                name += kind === "source" ? "srt" : "wav";
                if (kind === "source")
                    download(subtitlesToSrt(this.#selectedCues()), name, "application/x-subrip");
                else
                    download((await store.readWav(item, track))!, name, "audio/wav");
            } else {
                /* The original of a font page is the whole font. */
                if (kind === "source" && item.type === "apefnt")
                    name = name.replace(/_\d+\.$/, ".");
                name += kind === "source" ? item.type : "png";
                if (kind === "source")
                    download(store.read(item).slice(), name, "application/octet-stream");
                else
                    download(await pngBytes(this.#image!), name, "image/png");
            }
            this.#hooks.status(`EXPORTED ${name}`);
        } catch (cause) {
            this.#hooks.status(this.#hooks.friendlyError(cause), true);
        } finally {
            this.#exporting = false;
            this.#updateActions();
        }
    }

    async #zip(store: ExtrasStore, catalog: ExtrasCatalog,
               items: readonly ExtrasItem[]): Promise<Blob> {
        const names = extrasFileNames(items, "png");
        const files: [string, Uint8Array][] = [];
        /* Its own decoder: selecting a picture cancels the preview decoder's work. */
        const decoder = items.some(item => item.type === "ipc")
            ? new StagePreviewDecoder() : undefined;
        try {
            for (const [index, item] of items.entries()) {
                if (this.#catalog !== catalog)
                    throw new Error("export stopped because the collection changed");
                if (index % 20 === 0) {
                    this.#hooks.status(`Converting ${index}/${items.length}…`);
                    await new Promise(resolve => setTimeout(resolve));
                }
                files.push([names[index]!, await pngBytes(await this.#decode(store, item, decoder))]);
            }
        } finally {
            decoder?.dispose();
        }
        return storeZipBlob(files);
    }

    async #reconnectIso(): Promise<void> {
        const input = $<HTMLInputElement>("extras-iso");
        const file = input.files?.[0];
        const store = this.#store;
        input.value = "";
        if (!file || !store) return;
        try {
            await store.attachIso(file);
            if (this.#catalog && this.#selected) await this.#select(this.#selected);
            else await this.#load();
        } catch (cause) {
            const message = this.#hooks.friendlyError(cause);
            if (this.#catalog) this.#setState(message, true);
            else this.#setup(message, { error: true, reconnect: true });
            this.#hooks.status(message, true);
        }
    }
}
