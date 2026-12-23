import { GoogleGenAI, type Schema } from "@google/genai";

/**
 * Custom error for Gemini API failures with an HTTP-friendly status code.
 */
export class GeminiError extends Error {
    statusCode: number;

    constructor(message: string, statusCode = 500) {
        super(message);
        this.name = "GeminiError";
        this.statusCode = statusCode;
    }
}

interface GeminiCache {
    client: GoogleGenAI | null;
    apiKey: string | null;
}

declare global {
    var geminiCache: GeminiCache | undefined;
}

const cached: GeminiCache = global.geminiCache || { client: null, apiKey: null };

if (!global.geminiCache) {
    global.geminiCache = cached;
}

/**
 * Returns a cached GoogleGenAI client using GEMINI_API_KEY from the environment.
 */
export function getGeminiClient(): GoogleGenAI {
    const apiKey = process.env.GEMINI_API_KEY?.trim();

    if (!apiKey) {
        throw new GeminiError(
            "GEMINI_API_KEY is not configured. Add it to your .env file.",
            500
        );
    }

    if (!cached.client || cached.apiKey !== apiKey) {
        cached.client = new GoogleGenAI({ apiKey });
        cached.apiKey = apiKey;
    }

    return cached.client;
}

/**
 * Returns the configured Gemini model name or a sensible default.
 */
export function getDefaultGeminiModel(): string {
    return process.env.GEMINI_MODEL?.trim() || "gemini-3.5-flash-lite";
}

export interface StructuredJSONOptions {
    prompt: string;
    responseSchema: Schema;
    systemInstruction?: string;
    model?: string;
    temperature?: number;
}

/**
 * Encodes a string into UTF-8 bytes before any byte/Buffer/bytestring conversion.
 */
export function encodeUtf8(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

/**
 * Normalizes text through a strict UTF-8 encode/decode pass so lone surrogates
 * or non-UTF-8 sequences are sanitized before parsing or downstream byte conversion.
 */
export function ensureUtf8Text(text: string): string {
    const utf8Bytes = encodeUtf8(text);
    return new TextDecoder("utf-8", { fatal: true }).decode(utf8Bytes);
}

/**
 * Generates a schema-validated JSON response from Gemini and parses it safely.
 */
export async function generateStructuredJSON<T>({
    prompt,
    responseSchema,
    systemInstruction,
    model,
    temperature = 0.2,
}: StructuredJSONOptions): Promise<T> {
    const ai = getGeminiClient();
    const targetModel = model?.trim() || getDefaultGeminiModel();

    try {
        const response = await ai.models.generateContent({
            model: targetModel,
            contents: prompt,
            config: {
                systemInstruction,
                temperature,
                responseMimeType: "application/json",
                responseSchema,
            },
        });

        const rawText = response.text?.trim();
        if (!rawText) {
            throw new GeminiError("Gemini returned an empty response.", 502);
        }

        // Strip defensive markdown code fences if a model still wraps JSON
        const cleaned = rawText
            .replace(/^```(?:json)?\s*/i, "")
            .replace(/\s*```$/, "");

        // Encode as UTF-8 bytes before decoding/parsing to guarantee valid UTF-8
        const utf8Text = ensureUtf8Text(cleaned);

        return JSON.parse(utf8Text) as T;
    } catch (error: unknown) {
        if (error instanceof GeminiError) {
            throw error;
        }

        const status = extractStatusCode(error);
        const rawMessage = error instanceof Error ? error.message : "Gemini request failed";

        if (status === 429) {
            throw new GeminiError(
                "Gemini API rate limit exceeded. Please wait a moment and try again.",
                429
            );
        }

        if (status === 401 || status === 403) {
            throw new GeminiError(
                "Gemini API authentication failed. Check GEMINI_API_KEY in .env.",
                status
            );
        }

        if (status === 404) {
            throw new GeminiError(
                `Configured Gemini model "${targetModel}" was not found. Check GEMINI_MODEL in .env.`,
                400
            );
        }

        if (error instanceof SyntaxError) {
            throw new GeminiError("Failed to parse structured JSON from Gemini.", 502);
        }

        throw new GeminiError(rawMessage, status ?? 502);
    }
}

function extractStatusCode(error: unknown): number | undefined {
    if (typeof error !== "object" || error === null) return undefined;
    const record = error as Record<string, unknown>;
    if (typeof record.status === "number") return record.status;
    if (typeof record.statusCode === "number") return record.statusCode;
    return undefined;
}

