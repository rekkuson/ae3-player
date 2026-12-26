/* Pictures and audio from containers that the other libraries do not scan.
 *
 * Each collection is read from the disc the first time it is opened. Picture
 * collections are cached as one payload file plus an index. Cutscene audio is
 * larger, so only the index is cached up front and each WAV when it is played. */

import {
    BlobSource,
    decodeFontPage,
    decodeTim2,
    demuxCutscene,
    inflateSz,
    fmvLanguage,
    FMV_PAL_AUDIO_LANGUAGES,
    inspectClt2,
    inspectCutscene,
    inspectFont,
    inspectIpc,
    inspectTim2,
    locateCutscenes,
    locateShopGalleries,
    openDisc,
    OpfsCache,
    memberBytes,
    parseFmvSubtitles,
    readNestedAssets,
    readPaletteSwaps,
    readShopGallery,
    recolorTim2,
    typeOf,
    unpackPck,
    type FmvHeader,
    type FmvSubtitleAsset,
    type SubtitleCue,
    type Vfi,
    type VfiEntry,
} from "./vendor/extract/index.ts";
import {
    contentFingerprintMatches, fingerprintBytes, isContentFingerprint,
    type ContentFingerprint,
} from "./content-identity.ts";
import { IMAGE_TYPE_LABELS } from "./images.ts";
import { assertAttachedDiscIdentity, assertCacheSourceIdentity } from "./disc-identity.ts";

export type ExtrasType = "tm2" | "ipc" | "cl2" | "apefnt" | "audio";

export interface ExtrasTrack {
    /** Language directory or suffix on the disc, such as `uk`. */
    locale: string;
    cues: SubtitleCue[];
}

export interface ExtrasItem {
    /** Source name. Not unique within a collection. */
    name: string;
    type: ExtrasType;
    title: string | null;
    caption: string | null;
    /** Page of a font; zero for everything else. */
    page: number;
    /** Texture that a palette recolors: its name and range in the payload. */
    base: { name: string; offset: number; size: number } | null;
    /** Pixel size; zero for audio. */
    width: number;
    height: number;
    /** Range in the collection payload; for audio, the source stream's size. */
    offset: number;
    size: number;
    /** Every place on the disc that holds this exact file. */
    sources: string[];
    /** Audio tracks in stream order; empty for pictures. */
    tracks: ExtrasTrack[];
    /** Source stream header; null for pictures. */
    stream: FmvHeader | null;
}

export interface ExtrasCatalog {
    v: 4;
    sourceKey: string;
    collection: string;
    /** Null when the items are not stored in a payload file. */
    payload: ContentFingerprint | null;
    items: ExtrasItem[];
}

export type ExtrasProgress = (done: number, total: number) => void;

interface FoundItem extends Pick<ExtrasItem, "name" | "type">,
        Partial<Pick<ExtrasItem, "title" | "caption" | "page">> {
    source: string;
    bytes: Uint8Array;
    base?: { name: string; bytes: Uint8Array };
}

export interface ExtrasCollection {
    id: string;
    label: string;
    description: string;
    /** Items are read in the order that the game shows them, so keep it. */
    gameOrder?: true;
    /** Differs by language, so show one language at a time. */
    localized?: true;
    locate(vfi: Vfi): VfiEntry[];
    /** Absent for audio, which is read one stream at a time. */
    read?(vfi: Vfi, entry: VfiEntry): AsyncIterable<FoundItem>;
}

function matching(pattern: RegExp): (vfi: Vfi) => VfiEntry[] {
    return vfi => vfi.entries.filter(entry => pattern.test(`/${entry.path}`));
}

async function* nestedPictures(vfi: Vfi, entry: VfiEntry,
                               type?: "tm2" | "ipc"): AsyncGenerator<FoundItem> {
    for await (const asset of readNestedAssets(vfi, entry)) {
        if (asset.type !== "tm2" && asset.type !== "ipc") continue;
        if (type && asset.type !== type) continue;
        yield {
            name: asset.name,
            type: asset.type,
            source: asset.slot === null ? entry.path : `${entry.path} [${asset.slot}]`,
            bytes: asset.bytes,
        };
    }
}

async function* galleryPictures(vfi: Vfi, entry: VfiEntry): AsyncGenerator<FoundItem> {
    for (const picture of await readShopGallery(vfi, entry))
        yield {
            name: picture.name,
            type: "tm2",
            title: picture.title,
            caption: picture.caption,
            source: `${entry.path} [${picture.slot}]`,
            bytes: picture.bytes,
        };
}

async function* packageStills(vfi: Vfi, entry: VfiEntry): AsyncGenerator<FoundItem> {
    const pck = await inflateSz(await vfi.read(entry), entry.path);
    for (const member of unpackPck(pck, entry.path) ?? [])
        if (typeOf(member.attrs) === "ipc")
            yield {
                name: member.name, type: "ipc", source: entry.path,
                bytes: memberBytes(pck, member),
            };
}

/* A palette whose package lacks the texture is skipped: there is nothing to color.
 * On the US disc each of those is a copy of one that is listed. */
async function* recoloredTextures(vfi: Vfi, entry: VfiEntry): AsyncGenerator<FoundItem> {
    for (const swap of await readPaletteSwaps(vfi, entry))
        if (swap.base)
            yield {
                name: swap.name, type: "cl2", source: entry.path, bytes: swap.palette,
                base: { name: swap.baseName, bytes: swap.base },
            };
}

async function* fontPages(vfi: Vfi, entry: VfiEntry): AsyncGenerator<FoundItem> {
    const bytes = await vfi.read(entry);
    const font = inspectFont(bytes, entry.path);
    for (let page = 0; page < font.pageCount; page++)
        yield {
            name: `${font.name}_${String(page).padStart(2, "0")}`, type: "apefnt",
            source: entry.path, bytes, page,
        };
}

export const EXTRAS_COLLECTIONS: readonly ExtrasCollection[] = [
    {
        id: "shop-gallery", label: "Shop gallery",
        description: "Pictures sold in the shop, with their titles and captions",
        gameOrder: true, localized: true,
        locate: locateShopGalleries, read: galleryPictures,
    }, {
        id: "monkey-stages", label: "Monkey stages",
        description: "Stage title pictures from the monkey book",
        localized: true,
        locate: matching(/\/monkeybook\/viewer\/stage_tm2\.bin$/i), read: nestedPictures,
    }, {
        id: "monkey-backgrounds", label: "Monkey backgrounds",
        description: "The still behind each monkey in the monkey book",
        locate: matching(/\/monkeybook\/mpack_book\.dat$/i),
        read: (vfi, entry) => nestedPictures(vfi, entry, "ipc"),
    }, {
        id: "monkey-textures", label: "Monkey textures",
        description: "Textures of the monkey book models",
        locate: matching(/\/monkeybook\/mpack_book\.dat$/i),
        read: (vfi, entry) => nestedPictures(vfi, entry, "tm2"),
    }, {
        id: "theater", label: "Theater pictures",
        description: "Studio pictures for the movie editor",
        locate: matching(/\/cinema\/static\/str\/studio_sel\.bin$/i), read: nestedPictures,
    }, {
        id: "cutscene-textures", label: "Cutscene textures",
        description: "Textures stored with the real-time cutscenes",
        locate: matching(/\/demo\/[^/]+\.rdi$/i), read: nestedPictures,
    }, {
        id: "effect-textures", label: "Effect textures",
        description: "Particle and effect textures",
        locate: matching(/\.eft(?:\.sz)?$/i), read: nestedPictures,
    }, {
        id: "alternate-colors", label: "Alternate colors",
        description: "Textures drawn with the spare palettes stored next to them",
        locate: matching(/\.pck(?:\.sz)?$/i), read: recoloredTextures,
    }, {
        id: "wait-screen", label: "Wait screen",
        description: "The still named \"wait\" in the character packages",
        locate: matching(/\/character\.pck\.sz$/i), read: packageStills,
    }, {
        id: "fonts", label: "Fonts",
        description: "Glyph pages of the game's bitmap fonts",
        locate: matching(/\.apefnt$/i), read: fontPages,
    }, {
        id: "cutscene-audio", label: "Cutscene audio",
        description: "Voice and music from the real-time cutscenes, with captions",
        localized: true,
        locate: vfi => locateCutscenes(vfi).map(scene => scene.stream),
    },
];

function hasIntegers(value: Record<string, unknown>, fields: readonly string[]): boolean {
    return fields.every(field =>
        Number.isSafeInteger(value[field]) && (value[field] as number) >= 0);
}

function isCue(value: unknown): value is SubtitleCue {
    if (value === null || typeof value !== "object") return false;
    const cue = value as Partial<SubtitleCue>;
    return typeof cue.start === "number" && typeof cue.end === "number"
        && typeof cue.text === "string";
}

function isTrack(value: unknown): value is ExtrasTrack {
    if (value === null || typeof value !== "object") return false;
    const track = value as Partial<ExtrasTrack>;
    return typeof track.locale === "string"
        && Array.isArray(track.cues) && track.cues.every(isCue);
}

const STREAM_FIELDS = [
    "fields", "groups", "sampleRate", "channels", "interleave", "audioBlock",
    "preload", "audioBytes",
] as const;

function isStream(value: unknown): value is FmvHeader {
    if (value === null || typeof value !== "object") return false;
    const header = value as Record<string, unknown>;
    return hasIntegers(header, STREAM_FIELDS) && typeof header.fieldRate === "number";
}

const PICTURE_TYPES: ReadonlySet<ExtrasType> = new Set(["tm2", "ipc", "cl2", "apefnt"]);

function isBase(value: unknown, required: boolean, payloadBytes: number | null): boolean {
    if (!required) return value === null;
    if (value === null || typeof value !== "object") return false;
    const base = value as NonNullable<ExtrasItem["base"]>;
    return typeof base.name === "string"
        && hasIntegers(value as Record<string, unknown>, ["offset", "size"])
        && base.offset + base.size <= payloadBytes!;
}

function isItem(value: unknown, payloadBytes: number | null): value is ExtrasItem {
    if (value === null || typeof value !== "object") return false;
    const item = value as Partial<ExtrasItem>;
    return typeof item.name === "string"
        && (payloadBytes === null ? item.type === "audio"
            : PICTURE_TYPES.has(item.type!))
        && (item.title === null || typeof item.title === "string")
        && (item.caption === null || typeof item.caption === "string")
        && hasIntegers(item as Record<string, unknown>, ["width", "height", "offset", "size", "page"])
        && isBase(item.base, item.type === "cl2", payloadBytes)
        && (payloadBytes === null || item.offset! + item.size! <= payloadBytes)
        && Array.isArray(item.sources) && item.sources.length > 0
        && item.sources.every(source => typeof source === "string")
        && Array.isArray(item.tracks) && item.tracks.every(isTrack)
        && (item.tracks.length > 0) === (item.type === "audio")
        && (payloadBytes === null ? isStream(item.stream) : item.stream === null);
}

function isCatalog(value: unknown, sourceKey: string,
                   collection: ExtrasCollection): value is ExtrasCatalog {
    if (value === null || typeof value !== "object") return false;
    const catalog = value as Partial<ExtrasCatalog>;
    if (catalog.v !== 4 || catalog.sourceKey !== sourceKey
            || catalog.collection !== collection.id || !Array.isArray(catalog.items))
        return false;
    if (collection.read ? !isContentFingerprint(catalog.payload) : catalog.payload !== null)
        return false;
    const payloadBytes = catalog.payload?.bytes ?? null;
    return catalog.items.every(item => isItem(item, payloadBytes));
}

function pictureSize(item: FoundItem): { width: number; height: number } {
    if (item.type === "ipc") return inspectIpc(item.bytes, item.name);
    if (item.type === "apefnt") return inspectFont(item.bytes, item.name);
    return inspectTim2(item.base?.bytes ?? item.bytes, item.name)[0]!;
}

/** Read a picture collection, keeping one copy of each identical file. */
async function readPictures(vfi: Vfi, collection: ExtrasCollection, progress: ExtrasProgress):
        Promise<{ items: ExtrasItem[]; payload: Uint8Array }> {
    const entries = collection.locate(vfi);
    const items = new Map<string, ExtrasItem>();
    const chunks: Uint8Array[] = [];
    const stored = new Map<string, number>();
    let offset = 0;
    const store = (bytes: Uint8Array, sha256: string): { offset: number; size: number } => {
        let start = stored.get(sha256);
        if (start === undefined) {
            start = offset;
            stored.set(sha256, start);
            chunks.push(bytes.slice());
            offset += bytes.length;
        }
        return { offset: start, size: bytes.length };
    };
    for (const [index, entry] of entries.entries()) {
        progress(index, entries.length);
        for await (const found of collection.read!(vfi, entry)) {
            const { name, type, source, bytes, base } = found;
            const { title = null, caption = null, page = 0 } = found;
            const { sha256 } = await fingerprintBytes(bytes);
            const baseSha256 = base ? (await fingerprintBytes(base.bytes)).sha256 : "";
            /* Merging languages would break the order within each of them. */
            const locale = collection.localized ? localeOf(source) : "";
            const key = JSON.stringify([locale, name, title, caption, page, sha256, baseSha256]);
            const known = items.get(key);
            if (known) {
                known.sources.push(source);
                continue;
            }
            const { width, height } = pictureSize(found);
            items.set(key, {
                name, type, title, caption, page, width, height,
                ...store(bytes, sha256),
                base: base ? { name: base.name, ...store(base.bytes, baseSha256) } : null,
                sources: [source], tracks: [], stream: null,
            });
        }
    }
    const payload = new Uint8Array(offset);
    let write = 0;
    for (const chunk of chunks) {
        payload.set(chunk, write);
        write += chunk.length;
    }
    progress(entries.length, entries.length);
    return { items: [...items.values()], payload };
}

async function readCues(vfi: Vfi, pair: FmvSubtitleAsset | undefined): Promise<SubtitleCue[]> {
    if (!pair) return [];
    const [bin, sbt] = [await vfi.read(pair.bin), await vfi.read(pair.sbt)];
    try {
        /* A blank cue only marks a pause. */
        return parseFmvSubtitles(bin, sbt, pair.id).filter(cue => cue.text);
    } catch (error) {
        console.warn(`${pair.bin.path}: captions cannot be read`, error);
        return [];
    }
}

async function readCutscenes(vfi: Vfi): Promise<ExtrasItem[]> {
    const items: ExtrasItem[] = [];
    for (const { name, stream, subtitles } of locateCutscenes(vfi)) {
        const { header, audioTracks } = await inspectCutscene(vfi, stream);
        const locales = audioTracks === 1 ? [localeOf(stream.path)] : FMV_PAL_AUDIO_LANGUAGES;
        const tracks: ExtrasTrack[] = [];
        for (const locale of locales) {
            const pair = subtitles.find(({ id }) => id.endsWith(`_${locale}`))
                ?? (audioTracks === 1 ? subtitles[0] : undefined);
            tracks.push({ locale, cues: await readCues(vfi, pair) });
        }
        items.push({
            name, type: "audio", title: null, caption: null, page: 0, base: null,
            width: 0, height: 0, offset: 0, size: stream.size, sources: [stream.path],
            tracks, stream: header,
        });
    }
    return items;
}

/** Language directory of a disc path, such as `uk` in `debug/uk/demo/x.str`. */
function localeOf(path: string): string {
    return path.split("/")[1] ?? "";
}

export function itemLocales(item: ExtrasItem): string[] {
    return item.type === "audio" ? item.tracks.map(track => track.locale)
        : item.sources.map(localeOf);
}

/** Languages to choose from, in the order of the PAL disc. Empty unless there are several. */
export function catalogLocales(collection: ExtrasCollection, catalog: ExtrasCatalog): string[] {
    if (!collection.localized) return [];
    const found = [...new Set(catalog.items.flatMap(itemLocales))];
    const rank = (locale: string): number => {
        const index = (FMV_PAL_AUDIO_LANGUAGES as readonly string[]).indexOf(locale);
        return index < 0 ? FMV_PAL_AUDIO_LANGUAGES.length : index;
    };
    return found.length > 1 ? found.sort((left, right) => rank(left) - rank(right)) : [];
}

/** Number of items, counting one language of a localized collection. */
export function catalogCount(collection: ExtrasCollection, catalog: ExtrasCatalog): number {
    const locale = catalogLocales(collection, catalog)[0];
    return locale === undefined ? catalog.items.length
        : catalog.items.filter(item => itemLocales(item).includes(locale)).length;
}

export function localeLabel(locale: string): string {
    return fmvLanguage(locale).label;
}

export class ExtrasStore {
    private cache: OpfsCache | null;
    private vfi: Vfi | null;
    private readonly cacheKey: string;
    private opening: Promise<unknown> = Promise.resolve();
    private current: { catalog: ExtrasCatalog; payload: Uint8Array | null } | null = null;

    constructor(cache: OpfsCache | null, vfi: Vfi | null, cacheKey: string) {
        assertCacheSourceIdentity(cache, cacheKey);
        this.cache = cache;
        this.vfi = vfi;
        this.cacheKey = cacheKey;
    }

    hasIso(): boolean { return this.vfi !== null; }

    async attachIso(file: File): Promise<void> {
        const disc = await openDisc(new BlobSource(file));
        assertAttachedDiscIdentity(this.cacheKey, disc.cacheKey);
        this.vfi = disc.vfi;
    }

    private cacheFailed(error: unknown): void {
        console.warn("OPFS extras cache failed; using the attached ISO", error);
        this.cache = null;
    }

    private async cached(collection: ExtrasCollection): Promise<boolean> {
        if (!this.cache) return false;
        try {
            const catalog = await this.readCatalog(collection);
            if (!catalog) return false;
            let payload: Uint8Array | null = null;
            if (catalog.payload) {
                payload = await this.cache.read(`extras/${collection.id}.bin`);
                if (!payload || !contentFingerprintMatches(
                    catalog.payload, await fingerprintBytes(payload))) return false;
            }
            this.current = { catalog, payload };
            return true;
        } catch (error) {
            /* A damaged index is rebuilt below; without the ISO the caller asks for it. */
            console.warn(`Cached ${collection.id} is unreadable`, error);
            return false;
        }
    }

    /** Item count of a collection that was opened before; null when unknown. */
    async count(collection: ExtrasCollection): Promise<number | null> {
        if (this.current?.catalog.collection === collection.id)
            return catalogCount(collection, this.current.catalog);
        const catalog = await this.readCatalog(collection).catch(() => null);
        return catalog && catalogCount(collection, catalog);
    }

    private async readCatalog(collection: ExtrasCollection): Promise<ExtrasCatalog | null> {
        const raw = await this.cache?.read(`extras/${collection.id}.json`);
        if (!raw) return null;
        const catalog: unknown = JSON.parse(new TextDecoder().decode(raw));
        return isCatalog(catalog, this.cacheKey, collection) ? catalog : null;
    }

    /** Null means the collection is not cached and no ISO is attached.
     *  Calls run in order, so the last collection requested stays open. */
    open(collection: ExtrasCollection,
         progress?: ExtrasProgress): Promise<ExtrasCatalog | null> {
        const opened = this.opening.then(() => this.load(collection, progress));
        this.opening = opened.catch(() => {});
        return opened;
    }

    private async load(collection: ExtrasCollection,
                       progress: ExtrasProgress = () => {}): Promise<ExtrasCatalog | null> {
        if (this.current?.catalog.collection === collection.id) return this.current.catalog;
        if (await this.cached(collection)) return this.current!.catalog;
        if (!this.vfi) return null;

        const { items, payload } = collection.read
            ? await readPictures(this.vfi, collection, progress)
            : { items: await readCutscenes(this.vfi), payload: null };
        const catalog: ExtrasCatalog = {
            v: 4,
            sourceKey: this.cacheKey,
            collection: collection.id,
            payload: payload && await fingerprintBytes(payload),
            items,
        };
        if (this.cache) {
            try {
                if (payload) await this.cache.write(`extras/${collection.id}.bin`, payload);
                await this.cache.write(`extras/${collection.id}.json`,
                                       new TextEncoder().encode(JSON.stringify(catalog)));
            } catch (error) {
                this.cacheFailed(error);
            }
        }
        this.current = { catalog, payload };
        return catalog;
    }

    /** Original bytes of a picture in the open collection. */
    read(item: ExtrasItem): Uint8Array {
        const payload = this.current?.payload;
        if (!payload || !this.current!.catalog.items.includes(item))
            throw new Error("the picture is not in the open collection");
        return payload.subarray(item.offset, item.offset + item.size);
    }

    /** Decode a TIM2, recolored or font picture. IPC stills need the IPU decoder. */
    async decode(item: ExtrasItem): Promise<ImageData> {
        const bytes = this.read(item);
        const rgba = item.type === "apefnt" ? await decodeFontPage(bytes, item.page, item.name)
            : item.base ? recolorTim2(this.readBase(item)!, bytes, item.name).rgba
                : decodeTim2(bytes, 0, item.name).rgba;
        return new ImageData(new Uint8ClampedArray(rgba), item.width, item.height);
    }

    /** Original bytes of the texture that a palette recolors. */
    readBase(item: ExtrasItem): Uint8Array | null {
        if (!item.base) return null;
        this.read(item);
        const { offset, size } = item.base;
        return this.current!.payload!.subarray(offset, offset + size);
    }

    /** Decoded cutscene audio; null when it needs the ISO. */
    async readWav(item: ExtrasItem, track = 0): Promise<Uint8Array | null> {
        const suffix = item.tracks.length > 1 ? `.${item.tracks[track]!.locale}` : "";
        const name = `extras/cutscene-audio/${item.sources[0]}${suffix}.wav`;
        if (this.cache) {
            try {
                const cached = await this.cache.read(name);
                if (cached?.length) return cached;
            } catch (error) {
                this.cacheFailed(error);
            }
        }
        const entry = this.vfi?.entries.find(candidate => candidate.path === item.sources[0]);
        if (!this.vfi || !entry) return null;
        const { wav } = demuxCutscene(await this.vfi.read(entry), item.name, track);
        if (this.cache) {
            try {
                await this.cache.write(name, wav);
            } catch (error) {
                this.cacheFailed(error);
            }
        }
        return wav;
    }
}

function hex(value: number, width: number): string {
    return `0x${value.toString(16).toUpperCase().padStart(width, "0")}`;
}

function byteCount(value: number): string {
    return `${value.toLocaleString("en-US")} (${hex(value, 0)})`;
}

function typeLabel(type: number): string {
    return IMAGE_TYPE_LABELS[type] ?? `type ${type}`;
}

/** Values stored in the item's own header. `bytes` is the picture's original file, and
 *  `base` the texture that a palette recolors. */
export function extrasDetails(item: ExtrasItem, bytes: Uint8Array | null,
                              base: Uint8Array | null = null, track = 0): [string, string][] {
    if (item.stream) {
        const header = item.stream;
        return [
            ["Codec", "PS-ADPCM"],
            ["Channels", String(header.channels)],
            ["Sample rate", `${header.sampleRate} Hz`],
            ["Interleave", byteCount(header.interleave)],
            ["Audio block", byteCount(header.audioBlock)],
            ["Preload", byteCount(header.preload)],
            ["Compressed audio", byteCount(header.audioBytes)],
            ["Fields", `${header.fields} at ${header.fieldRate} Hz`],
            ["Groups", String(header.groups)],
            ["Captions", String(item.tracks[track]?.cues.length ?? 0)],
            ["Audio tracks", String(item.tracks.length)],
            [".str size", byteCount(item.size)],
        ];
    }
    if (!bytes) return [];
    if (item.type === "ipc") {
        const ipc = inspectIpc(bytes, item.name);
        return [
            ["Format", "IPC"],
            ["Dimensions", `${ipc.width} × ${ipc.height}`],
            ["Version", hex(ipc.version, 4)],
            ["Format code", hex(ipc.format, 4)],
            ["IPU control", hex(ipc.control, 4)],
            ["Decode command", hex(ipc.decodeCommand, 2)],
            ["DMA qwords", String(ipc.qwordCount)],
            ["Frame data", byteCount(ipc.frameDataSize)],
            ["Qword padding", byteCount(ipc.paddingSize)],
            ["Source bytes", byteCount(item.size)],
        ];
    }
    if (item.type === "apefnt") {
        const font = inspectFont(bytes, item.name);
        return [
            ["Format", "APEFNT"],
            ["Font", font.name],
            ["Character set", font.charset],
            ["Page", `${item.page + 1} of ${font.pageCount}`],
            ["Dimensions", `${font.width} × ${font.height}`],
            ["Source bytes", byteCount(item.size)],
        ];
    }
    if (item.base && base) {
        const palette = inspectClt2(bytes, item.name);
        const texture = inspectTim2(base, item.base.name)[0]!;
        return [
            ["Format", "CLT2"],
            ["Recolors", item.base.name],
            ["Dimensions", `${texture.width} × ${texture.height}`],
            ["Pixel format", typeLabel(texture.imageType)],
            ["Palette", `${palette.colorCount} colors, ${typeLabel(palette.clutType & 0x3f)}`],
            ["Source bytes", byteCount(item.size)],
        ];
    }
    const pictures = inspectTim2(bytes, item.name);
    const picture = pictures[0]!;
    return [
        ["Format", "TIM2"],
        ["Pictures", String(pictures.length)],
        ["Dimensions", `${picture.width} × ${picture.height}`],
        ["Pixel format", typeLabel(picture.imageType)],
        ...(picture.colorCount > 0 ? [
            ["Palette", `${picture.colorCount} colors, ${typeLabel(picture.clutType & 0x3f)}`],
        ] as [string, string][] : []),
        ["Mipmap levels", String(picture.mipmapCount)],
        ["Source bytes", byteCount(item.size)],
    ];
}

/** Unique, path-safe export names in item order. */
export function extrasFileNames(items: readonly ExtrasItem[], extension: string): string[] {
    const used = new Set<string>();
    return items.map(item => {
        const stem = item.name.replace(/[^\w.-]+/g, "_") || "item";
        let name = `${stem}.${extension}`;
        for (let copy = 2; used.has(name.toLowerCase()); copy++)
            name = `${stem}_${copy}.${extension}`;
        used.add(name.toLowerCase());
        return name;
    });
}
