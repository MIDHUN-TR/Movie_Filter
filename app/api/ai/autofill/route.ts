import { NextResponse } from "next/server";
import { Type, type Schema } from "@google/genai";
import { ContentType, type ISeason } from "@/types/content";
import { GeminiError, encodeUtf8, generateStructuredJSON } from "@/lib/gemini";

interface AutofillRequestBody {
    title?: unknown;
    type?: unknown;
}

interface GeminiAutofillSeason {
    seasonNumber?: number;
    name?: string | null;
    numberOfEpisodes?: number;
}

interface GeminiAutofillPayload {
    title: string;
    type: ContentType;
    genres: string[];
    cast: string[];
    originalLanguage: string;
    countryOfOrigin: string;
    releaseDate?: string | null;
    runtime?: number | null;
    seasons?: GeminiAutofillSeason[] | null;
}

export interface AutofillResponseData {
    title: string;
    type: ContentType;
    genres: string[];
    cast: string[];
    originalLanguage: string;
    countryOfOrigin: string;
    releaseDate?: string;
    runtime?: number;
    numberOfSeasons?: number;
    seasons?: ISeason[];
}

const VALID_CONTENT_TYPES = new Set<string>(Object.values(ContentType));

const AUTOFILL_RESPONSE_SCHEMA: Schema = {
    type: Type.OBJECT,
    description: "Structured metadata for a movie, series, anime, or TV show.",
    properties: {
        title: {
            type: Type.STRING,
            description: "Canonical English or widely recognized title of the content.",
        },
        type: {
            type: Type.STRING,
            format: "enum",
            enum: [
                ContentType.MOVIE,
                ContentType.SERIES,
                ContentType.ANIME,
                ContentType.TV_SHOW,
            ],
            description:
                "Content category: 'movie' for films, 'anime' for Japanese animation, 'series' for scripted/streaming series, 'tv' for traditional TV shows/reality/talk shows.",
        },
        genres: {
            type: Type.ARRAY,
            description: "1 to 5 concise genre names (e.g., Action, Sci-Fi, Drama).",
            items: { type: Type.STRING },
        },
        cast: {
            type: Type.ARRAY,
            description: "3 to 6 main cast members or lead voice actors.",
            items: { type: Type.STRING },
        },
        originalLanguage: {
            type: Type.STRING,
            description: "Primary original language in English (e.g., English, Japanese, Korean).",
        },
        countryOfOrigin: {
            type: Type.STRING,
            description: "Primary country of origin in English (e.g., United States, Japan, South Korea).",
        },
        releaseDate: {
            type: Type.STRING,
            nullable: true,
            description: "Release date in YYYY-MM-DD format when type is 'movie'; otherwise null.",
        },
        runtime: {
            type: Type.INTEGER,
            nullable: true,
            description: "Runtime in whole minutes when type is 'movie'; otherwise null.",
        },
        seasons: {
            type: Type.ARRAY,
            nullable: true,
            description: "List of seasons when type is 'series', 'anime', or 'tv'; otherwise null.",
            items: {
                type: Type.OBJECT,
                properties: {
                    seasonNumber: {
                        type: Type.INTEGER,
                        description: "1-based season number.",
                    },
                    name: {
                        type: Type.STRING,
                        nullable: true,
                        description:
                            "Official season or arc title (especially useful for anime); null or empty if numbered normally.",
                    },
                    numberOfEpisodes: {
                        type: Type.INTEGER,
                        description: "Total episode count for this season (at least 1).",
                    },
                },
                required: ["seasonNumber", "numberOfEpisodes"],
            },
        },
    },
    required: [
        "title",
        "type",
        "genres",
        "cast",
        "originalLanguage",
        "countryOfOrigin",
    ],
};

function sanitizeStringList(values: unknown, maxItems: number): string[] {
    if (!Array.isArray(values)) return [];
    const seen = new Set<string>();
    const result: string[] = [];

    for (const entry of values) {
        if (typeof entry !== "string") continue;
        const trimmed = entry.trim();
        if (!trimmed) continue;
        const key = trimmed.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(trimmed);
        if (result.length >= maxItems) break;
    }

    return result;
}

function normalizeReleaseDate(raw: unknown): string | undefined {
    if (typeof raw !== "string") return undefined;
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
    if (/^\d{4}$/.test(trimmed)) return `${trimmed}-01-01`;
    return undefined;
}

function normalizeSeasons(
    rawSeasons: GeminiAutofillSeason[] | null | undefined,
    contentType: ContentType
): ISeason[] {
    if (!Array.isArray(rawSeasons) || rawSeasons.length === 0) {
        return [
            {
                seasonNumber: 1,
                name: contentType === ContentType.ANIME ? "Season 1" : "",
                numberOfEpisodes: 1,
                watchedEpisodes: 0,
            },
        ];
    }

    return rawSeasons.map((season, index) => {
        const episodes =
            typeof season.numberOfEpisodes === "number" && Number.isFinite(season.numberOfEpisodes)
                ? Math.max(1, Math.round(season.numberOfEpisodes))
                : 1;

        const seasonName =
            typeof season.name === "string" && season.name.trim()
                ? season.name.trim()
                : "";

        return {
            seasonNumber: index + 1,
            name: seasonName,
            numberOfEpisodes: episodes,
            watchedEpisodes: 0,
        };
    });
}

function normalizeAutofillResult(
    raw: GeminiAutofillPayload,
    fallbackTitle: string,
    requestedType?: ContentType
): AutofillResponseData {
    const detectedType = VALID_CONTENT_TYPES.has(raw.type)
        ? (raw.type as ContentType)
        : ContentType.MOVIE;

    const resolvedType = requestedType ?? detectedType;

    const genres = sanitizeStringList(raw.genres, 5);
    const cast = sanitizeStringList(raw.cast, 6);

    const base: AutofillResponseData = {
        title: raw.title?.trim() || fallbackTitle,
        type: resolvedType,
        genres: genres.length > 0 ? genres : ["Drama"],
        cast,
        originalLanguage: raw.originalLanguage?.trim() || "English",
        countryOfOrigin: raw.countryOfOrigin?.trim() || "United States",
    };

    if (resolvedType === ContentType.MOVIE) {
        const releaseDate = normalizeReleaseDate(raw.releaseDate);
        if (releaseDate) {
            base.releaseDate = releaseDate;
        }
        if (typeof raw.runtime === "number" && Number.isFinite(raw.runtime) && raw.runtime >= 1) {
            base.runtime = Math.round(raw.runtime);
        }
    } else {
        const seasons = normalizeSeasons(raw.seasons, resolvedType);
        base.seasons = seasons;
        base.numberOfSeasons = seasons.length;
    }

    return base;
}

function utf8JsonResponse(payload: unknown, status = 200): NextResponse {
    const utf8Bytes = encodeUtf8(JSON.stringify(payload));
    return new NextResponse(Buffer.from(utf8Bytes), {
        status,
        headers: {
            "Content-Type": "application/json; charset=utf-8",
        },
    });
}

export async function POST(request: Request) {
    try {
        const body: AutofillRequestBody = await request.json();

        const rawTitle = typeof body.title === "string" ? body.title.trim() : "";
        if (!rawTitle) {
            return utf8JsonResponse(
                { success: false, error: "Title is required for AI auto-fill." },
                400
            );
        }

        if (rawTitle.length > 200) {
            return utf8JsonResponse(
                { success: false, error: "Title must be 200 characters or fewer." },
                400
            );
        }

        let requestedType: ContentType | undefined;
        if (body.type !== undefined && body.type !== null && body.type !== "") {
            if (typeof body.type !== "string" || !VALID_CONTENT_TYPES.has(body.type)) {
                return utf8JsonResponse(
                    {
                        success: false,
                        error: `Invalid content type. Expected one of: ${Array.from(VALID_CONTENT_TYPES).join(", ")}.`,
                    },
                    400
                );
            }
            requestedType = body.type as ContentType;
        }

        const typeHint = requestedType
            ? `The user indicated the content type is "${requestedType}". Return metadata matching this type.`
            : "Determine the most accurate content type among 'movie', 'series', 'anime', or 'tv'.";

        const prompt = [
            `Look up accurate metadata for the title: "${rawTitle}".`,
            typeHint,
            "For movies, provide releaseDate (YYYY-MM-DD) and runtime (minutes), and set seasons to null.",
            "For series, anime, or tv, provide the released seasons list with seasonNumber, optional season name (helpful for anime arcs), and numberOfEpisodes, and set releaseDate and runtime to null.",
        ].join("\n");

        const rawMetadata = await generateStructuredJSON<GeminiAutofillPayload>({
            prompt,
            responseSchema: AUTOFILL_RESPONSE_SCHEMA,
            systemInstruction:
                "You are a factual entertainment metadata assistant for a personal movie, series, anime, and TV show watchlist app. Return accurate, concise structured JSON matching the requested schema.",
            temperature: 0.1,
        });

        const data = normalizeAutofillResult(rawMetadata, rawTitle, requestedType);

        return utf8JsonResponse({ success: true, data }, 200);
    } catch (error: unknown) {
        if (error instanceof SyntaxError) {
            return utf8JsonResponse(
                { success: false, error: "Invalid JSON request body." },
                400
            );
        }

        if (error instanceof GeminiError) {
            return utf8JsonResponse(
                { success: false, error: error.message },
                error.statusCode
            );
        }

        return utf8JsonResponse(
            {
                success: false,
                error: error instanceof Error ? error.message : "Failed to auto-fill metadata.",
            },
            500
        );
    }
}

